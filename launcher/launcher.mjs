import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, unwatchFile, watchFile } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

// ngserver's own rules, from @angular/language-server 22.3.2:
// vscode-ng-language-service/server/src/version_provider.ts and common/resolver.ts.
const MIN_TYPESCRIPT = "5.0";
const MIN_LANGUAGE_SERVICE = "15.0";

function versionParts(version) {
	const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => {
		const number = parseInt(part, 10);
		return Number.isNaN(number) ? -1 : number;
	});
	return [major, minor, patch];
}

function meetsMinimum(version, minimum) {
	const parts = versionParts(version);
	if (parts.every((part) => part === 0)) return true;
	const min = versionParts(minimum);
	for (let i = 0; i < 3; i++) {
		if (parts[i] !== min[i]) return parts[i] > min[i];
	}
	return true;
}

function findPackage(name, request, location) {
	try {
		const manifest = require.resolve(`${name}/package.json`, { paths: [location] });
		const { version } = JSON.parse(readFileSync(manifest, "utf8"));
		require.resolve(request, { paths: [location] });
		return { version, path: dirname(manifest) };
	} catch {
		return null;
	}
}

function pick(name, request, minimum, projectRoot, workDir) {
	for (const [from, location] of [["project", projectRoot], ["bundled", workDir]]) {
		const found = findPackage(name, request, location);
		if (found && meetsMinimum(found.version, minimum)) return { version: found.version, from };
	}
	return null;
}

export function planLaunch(projectRoot, workDir, extraArgs = []) {
	const entry = join(workDir, "node_modules", "@angular", "language-server", "index.js");
	const typescript = pick("typescript", "typescript/lib/tsserverlibrary", MIN_TYPESCRIPT, projectRoot, workDir);
	const languageService = pick("@angular/language-service", "@angular/language-service", MIN_LANGUAGE_SERVICE, projectRoot, workDir);
	if (!existsSync(entry) || !typescript || !languageService) {
		return {
			kind: "refuse",
			problem: "missing-server",
			message: `The Angular language server is not installed in ${workDir}. Reinstall the Angular extension.`,
		};
	}
	const angularCore = findPackage("@angular/core", "@angular/core/package.json", projectRoot);
	if (!angularCore) {
		return {
			kind: "refuse",
			problem: "missing-dependencies",
			message: `@angular/core is not installed in ${projectRoot}. Install the project's dependencies, then restart the Angular language server.`,
		};
	}
	const probes = `${projectRoot},${workDir}`;
	return {
		kind: "start",
		entry,
		plan: {
			angularCore,
			typescript,
			languageService,
			ngserverArgs: [
				"--stdio",
				"--tsProbeLocations",
				probes,
				"--ngProbeLocations",
				probes,
				"--angularCoreVersion",
				angularCore.version,
				"--includeCompletionsWithSnippetText",
				"--includeAutomaticOptionalChainCompletions",
				...extraArgs,
			],
		},
	};
}

function frame(message) {
	const body = JSON.stringify({ jsonrpc: "2.0", ...message });
	return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function readFrames(stream, handle) {
	let buffer = Buffer.alloc(0);
	stream.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const length = Number(/content-length: *(\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
			const bodyEnd = headerEnd + 4 + length;
			if (buffer.length < bodyEnd) return;
			const raw = buffer.subarray(0, bodyEnd);
			buffer = buffer.subarray(bodyEnd);
			handle(raw, raw.subarray(headerEnd + 4).toString());
		}
	});
}

function serveWithoutNgserver(message) {
	const send = (payload) => process.stdout.write(frame(payload));
	const handle = ({ id, method }) => {
		if (id === undefined) {
			if (method === "initialized" && message) send({ method: "window/showMessage", params: { type: 1, message } });
			if (method === "exit") process.exit(0);
			return;
		}
		if (method === "initialize") send({ id, result: { capabilities: {} } });
		else if (method === "shutdown") send({ id, result: null });
		else send({ id, error: { code: -32601, message: message ?? `Unhandled method ${method}` } });
	};
	readFrames(process.stdin, (raw, body) => handle(JSON.parse(body)));
	process.stdin.on("end", () => process.exit(0));
}

const REQUEST_CANCELLED = -32800;
const EOL = /\r\n|\r|\n/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const TYPED_CHARACTER = /^[\w$]$/;
// The keywords of the Angular expression lexer (packages/compiler/src/expression_parser/lexer.ts).
// ngserver 22.3.2 answers them differently from the identifiers they start.
const KEYWORDS = new Set(["var", "let", "as", "null", "undefined", "true", "false", "if", "else", "this", "typeof", "void", "in", "instanceof"]);
// A tag or attribute name selects directives, so ngserver's list for it changes with the typed word.
const MARKUP_KINDS = new Set(["attribute", "html attribute", "component", "directive", "element", "event"]);
// The editor is read while ngserver is busy, up to this many bytes ahead of it.
const SERVER_BACKLOG = 16 * 1024 * 1024;
// How often the relay checks a component that it holds open for a change on disk.
const HELD_COMPONENT_POLL_MS = 1000;
// The extension sets this to "1" when the `template_project_scope` setting is on.
const SCOPE_SETTING = "ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE";
// The launcher passes `{ tsserverlibrary, languageService }` to its copy inside ngserver in this variable.
const SCOPE_PRELOAD = "ANGULAR_ZED_SCOPE_PRELOAD";

const componentOf = (template) => `${template.slice(0, -".html".length)}.ts`;
// Windows paths differ in case between the editor's URIs and ngserver's.
const pathKey = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

function uriKey(uri) {
	try {
		return pathKey(fileURLToPath(uri));
	} catch {
		return undefined;
	}
}

// The nearest folder above a file that has a tsconfig.json.
function configFolder(fileName) {
	for (let folder = dirname(fileName); folder !== dirname(folder); folder = dirname(folder)) {
		if (existsSync(join(folder, "tsconfig.json"))) return folder;
	}
	return undefined;
}

// The Angular language service reports this suggestion among the option diagnostics of a project:
// "Some language features are not available. To access all features, enable `strictTemplates`".
// It is `ngErrorCode(ErrorCode.SUGGEST_STRICT_TEMPLATES)` in packages/compiler-cli/src/ngtsc/diagnostics.
const SUGGEST_STRICT_TEMPLATES = -9910001;

// Whether the language service reports the suggestion for every project whose compiler leaves the bodies
// of templates and blocks unchecked. A template has no hover, definition or diagnostics inside such a body.
// `getTypeCheckingConfig` in packages/compiler-cli/src/ngtsc/core/src/compiler.ts sets `checkTemplateBodies`,
// and `getCompilerOptionsDiagnostics` in packages/language-service/src/language_service.ts adds the suggestion,
// both from the options that the language service read along `extends` and changed for `--forceStrictTemplates`:
//   15.0.0 to 21.2.6  bodies are checked under `strictTemplates || fullTemplateTypeCheck`, and the suggestion is its negation
//   22.0.0            bodies are checked under `strictTemplates !== false`, the suggestion appears under `!strictTemplates`
//   22.1.0 to 22.3.2  bodies are checked under `strictTemplates !== false`, the suggestion appears under `strictTemplates === false`
function suggestionCoversUncheckedBodies(languageServiceVersion) {
	const major = parseInt(languageServiceVersion, 10);
	return major >= 15 && major <= 22;
}

// A tsconfig is JSON with comments and trailing commas. Both patterns match a string first, so that it is kept.
const COMMENT = /"(?:[^"\\]|\\.)*"|\/\/.*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA = /"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g;
const unlessString = (replacement) => (token) => (token[0] === '"' ? token : replacement);

function readConfig(file) {
	const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	const config = JSON.parse(text.replace(COMMENT, unlessString(" ")).replace(TRAILING_COMMA, unlessString("")));
	if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error(`${file} holds no object`);
	return config;
}

// The file that an `extends` names by path. Throws for the values that TypeScript and the releases of the language
// service resolve in different ways: a package name, a relative path that starts with neither `./` nor `../`,
// and a name that exists both with and without `.json`.
function extendedConfig(from, value) {
	if (typeof value !== "string" || !(isAbsolute(value) || /^\.\.?\//.test(value))) throw new Error(`${from} extends no path`);
	const path = resolve(dirname(from), value);
	if (value.endsWith(".json")) return path;
	if (existsSync(path)) throw new Error(`${from} extends a name with two readings`);
	return `${path}.json`;
}

// The Angular options of a config as `readConfiguration` (packages/compiler-cli/src/perform_compile.ts) merges them
// along `extends`: a config over what it extends, and a later entry of a list over an earlier one.
function angularOptions(file, config, chain = []) {
	if (chain.includes(file)) throw new Error(`${file} extends itself`);
	const inherited = (config.extends ? [config.extends].flat() : []).map((value) => {
		const parent = extendedConfig(file, value);
		return angularOptions(parent, readConfig(parent), [...chain, file]);
	});
	return Object.assign({}, ...inherited, config.angularCompilerOptions ?? config.bazelOptions?.angularCompilerOptions);
}

// Whether the config files settle that no project of a folder type-checks template bodies, by the table above.
// tsserver can serve a component from the folder's tsconfig.json or from any config that it references,
// directly or through another one, so each of them must leave the bodies unchecked.
// False when a file is missing or is not JSON, when `extendedConfig` throws, and under release 15,
// which follows no list in `extends`. The wrapper then decides after the scoped open, as it does
// when the language service sets `strictTemplates` itself.
function configsLeaveBodiesUnchecked(folder, languageServiceVersion) {
	const major = parseInt(languageServiceVersion, 10);
	const unchecked = ({ strictTemplates, fullTemplateTypeCheck }) =>
		major === 22 ? strictTemplates === false : major >= 16 && major <= 21 && !strictTemplates && !fullTemplateTypeCheck;
	try {
		const files = [join(folder, "tsconfig.json")];
		for (const file of files) {
			const config = readConfig(file);
			if (!unchecked(angularOptions(file, config))) return false;
			for (const { path } of config.references ?? []) {
				const referenced = resolve(dirname(file), path);
				const next = referenced.endsWith(".json") ? referenced : join(referenced, "tsconfig.json");
				if (!files.includes(next)) files.push(next);
			}
		}
		return true;
	} catch {
		return false;
	}
}

// Runs inside ngserver, which loads this file with `--import`.
//
// tsserver looks for the config of an opened file in every folder above it, since TypeScript 5.6 also above
// a config that does not include the file. ngserver registers `.html` as an extra file extension, so a config
// with no `files` or `include` includes every template below it. At the root of a monorepo its program is
// the whole repository, and ngserver serves the template from that program.
//
// `projectRootPath` is the fourth parameter of `ProjectService.openClientFile` and bounds that search.
// For a template whose component is open the wrapper passes the nearest folder with a tsconfig.json.
// tsserver then finds no config above that folder, and ngserver serves the template from the project of its component.
//
// The project that then serves the template may not type-check template bodies. The wrapper asks the Angular
// language service of that project for its option diagnostics. When they hold the suggestion above, or anything
// about them cannot be read, the wrapper closes the template, opens it as ngserver asked, and leaves every later
// template of that folder alone.
//
// The relay decides first, from the config files, where they settle the answer (`configsLeaveBodiesUnchecked`).
// It then opens no component, so the wrapper passes no folder and tsserver loads no project of the component.
//
// The relay hears what the wrapper does:
//   { scoping: boolean }           whether the wrapper is in place, so the relay holds components only then
//   { refused: { template, root } } this template and later ones under `root` are opened as ngserver asked
function scopeTemplates({ tsserverlibrary, languageService }) {
	const report = (message) => process.send(message, () => {});
	const { ProjectService, ProjectKind } = require(tsserverlibrary).server ?? {};
	const methods = ProjectService?.prototype;
	const open = methods?.openClientFile;
	const complete = ["getScriptInfo", "findProject", "closeClientFile"].every((name) => typeof methods?.[name] === "function");
	if (typeof open !== "function" || open.length !== 4 || !complete || !suggestionCoversUncheckedBodies(languageService)) return;
	const refused = new Set();

	// The project is the one ngserver picks after `openClientFile` in `onDidOpenTextDocument` (server/src/session.ts),
	// and `getTcb` is how ngserver tells the Angular language service from the one of TypeScript.
	const bodiesChecked = (projects, fileName, config) => {
		try {
			const ofComponent = () => projects.getScriptInfo(componentOf(fileName)).containingProjects.find((project) => project.projectKind === ProjectKind.Configured);
			const project = config ? projects.findProject(config) : ofComponent();
			const angular = project.getLanguageService();
			if (!project.languageServiceEnabled || !("getTcb" in angular)) return false;
			return !angular.getCompilerOptionsDiagnostics().some((diagnostic) => diagnostic.code === SUGGEST_STRICT_TEMPLATES);
		} catch {
			return false;
		}
	};

	methods.openClientFile = function (fileName, content, scriptKind, projectRootPath) {
		const componentOpen = projectRootPath === undefined && fileName.endsWith(".html") && this.getScriptInfo(componentOf(fileName))?.isScriptOpen();
		const root = componentOpen ? configFolder(fileName) : undefined;
		if (root === undefined) return open.call(this, fileName, content, scriptKind, projectRootPath);
		if (!refused.has(root)) {
			const result = open.call(this, fileName, content, scriptKind, root);
			const config = result?.configFileName;
			// A config from above the root means that this TypeScript no longer stops the search there.
			if (config && !resolve(config).startsWith(resolve(root) + sep)) {
				methods.openClientFile = open;
				report({ scoping: false });
				return result;
			}
			if (bodiesChecked(this, fileName, config)) return result;
			refused.add(root);
			this.closeClientFile(fileName);
		}
		report({ refused: { template: fileName, root } });
		return open.call(this, fileName, content, scriptKind);
	};
	report({ scoping: true });
}

function edited(lines, { range, text }) {
	if (!range) return text.split(EOL);
	const head = (lines[range.start.line] ?? "").slice(0, range.start.character);
	const tail = (lines[range.end.line] ?? "").slice(range.end.character);
	return [...lines.slice(0, range.start.line), ...(head + text + tail).split(EOL), ...lines.slice(range.end.line + 1)];
}

// The column where the word starts, when the list is one that stays valid while the word is typed:
// every item is an expression completion that replaces exactly the word ending at the session's anchor
// and resolves at the anchor.
function replacedWordStart(items, { line, anchor }) {
	const start = Array.isArray(items) ? items[0]?.textEdit?.range?.start?.character : undefined;
	const at = (position, character) => position?.line === line && position.character === character;
	const replacesWord = ({ detail, textEdit, data }) =>
		!MARKUP_KINDS.has(detail) && at(textEdit?.range?.start, start) && at(textEdit.range.end, anchor) && at(data?.position, anchor);
	return Number.isInteger(start) && start < anchor && items.every(replacesWord) ? start : undefined;
}

function movedTo(item, line, character) {
	const end = { line, character };
	return { ...item, textEdit: { ...item.textEdit, range: { ...item.textEdit.range, end } }, data: { ...item.data, position: end } };
}

function forwardTo(sink, source, backlog = 0) {
	sink.on("drain", () => source.resume());
	return (raw) => {
		if (!sink.write(raw) && sink.writableLength > backlog) source.pause();
	};
}

// ngserver runs as a child process, so the relay keeps answering while a request blocks the server.
// It passes every message between the editor and ngserver unchanged, with two exceptions.
// A response whose error has no message gets one, because JSON-RPC requires it.
// A completion request for the word being typed is answered from the list ngserver computed for that word.
// ngserver returns a complete list, which LSP lets a client keep while the user types on in the same word.
//
// Accepted difference: ngserver omits `false`, `null`, `true` and `undefined` when the word equals a template variable, and a reused list does not follow that.
//
// A session is one such word in an open html document:
//   { uri, line, anchor, end, lead, parked, start, items }
// `lead` is the id of the completion request sent to ngserver with the cursor at column `anchor`.
// `end` is where the cursor is now, after single identifier characters typed or deleted at the end of the word.
// Until the lead is answered, completion requests at `end` wait in `parked`. The editor cancels most of them,
// and the relay answers those itself. Once the lead's list is in `items`, requests at `end` are answered from it,
// with the replaced range and the resolve position moved from `anchor` to `end`.
// A parked request goes to ngserver in its original order when the document changes first
// or when the lead's list cannot be reused.
//
// The session ends on any other change, any other notification from the editor except `$/` ones,
// and any `angular/` notification from ngserver.
//
// While ngserver scopes templates, the relay holds the component of every open template open in ngserver:
//   held: path of the component -> { uri, path, reread }
// It opens the component with its text on disk before the template, reads it again when the file changes,
// and closes it after the template. It holds no component under a folder in `refusedRoots`: one whose configs
// leave template bodies unchecked (`uncheckedByConfig`), or one that the wrapper refused.
// A component that the editor has open keeps the editor's text.
// When the editor closes it, ngserver gets the text on disk in place of the `didClose`.
// ngserver publishes diagnostics only for open files and publishes nothing when a file closes, so its diagnostics
// for a file in `fromDisk`, which the relay opened and the editor has not opened since, stay in the relay.
// They stay after the relay closes the file too, because the wrapper reports a refusal over IPC, and that
// report can arrive before diagnostics that ngserver wrote earlier.
// `held`, `opened` and `fromDisk` are keyed by path, because ngserver encodes a URI differently from the editor.
function relay(server, uncheckedByConfig) {
	const toServer = forwardTo(server.stdin, process.stdin, SERVER_BACKLOG);
	const toClient = forwardTo(process.stdout, server.stdout);
	const documents = new Map();
	const opened = new Set();
	const fromDisk = new Set();
	const held = new Map();
	const refusedRoots = new Set();
	let holding = false;
	let session = null;

	const release = () => {
		for (const { raw } of session?.parked.splice(0) ?? []) toServer(raw);
	};
	const endSession = () => {
		release();
		session = null;
	};

	function complete(message, raw) {
		const { uri } = message.params.textDocument;
		const { line, character } = message.params.position;
		const atWordEnd = session?.uri === uri && session.line === line && session.end === character;
		if (atWordEnd && !session.items) {
			session.parked.push({ message, raw });
			return true;
		}
		if (atWordEnd) {
			const word = documents.get(uri)?.lines[line]?.slice(session.start, character) ?? "";
			if (!IDENTIFIER.test(word) || KEYWORDS.has(word)) return false;
			toClient(frame({ id: message.id, result: session.items.map((item) => movedTo(item, line, character)) }));
			return true;
		}
		endSession();
		if (documents.has(uri)) session = { uri, line, anchor: character, end: character, lead: message.id, parked: [] };
		return false;
	}

	function settle(result) {
		const parked = session.parked.splice(0);
		const start = replacedWordStart(result, session);
		if (start === undefined) session = null;
		else Object.assign(session, { start, items: result, lead: undefined });
		for (const { message, raw } of parked) if (!complete(message, raw)) toServer(raw);
	}

	function typedStep({ textDocument, contentChanges }) {
		if (textDocument.uri !== session?.uri || contentChanges.length !== 1) return 0;
		const [{ range, text }] = contentChanges;
		if (range?.start.line !== session.line || range.end.line !== session.line) return 0;
		const from = range.start.character;
		const to = range.end.character;
		if (from === session.end && to === session.end && TYPED_CHARACTER.test(text)) return 1;
		if (from === to - 1 && to === session.end && from >= session.anchor && text === "") return -1;
		return 0;
	}

	// False when the file cannot be read.
	function openFromDisk({ uri, path }) {
		try {
			const textDocument = { uri, languageId: "typescript", version: 0, text: readFileSync(path, "utf8") };
			toServer(frame({ method: "textDocument/didOpen", params: { textDocument } }));
			fromDisk.add(uriKey(uri));
			return true;
		} catch {
			return false;
		}
	}

	function stopHolding(key) {
		const { uri, path, reread } = held.get(key);
		unwatchFile(path, reread);
		held.delete(key);
		if (!opened.has(key)) toServer(frame({ method: "textDocument/didClose", params: { textDocument: { uri } } }));
	}

	function hold(template) {
		const uri = componentOf(template);
		const key = holding ? uriKey(uri) : undefined;
		if (key === undefined || held.has(key)) return;
		const path = fileURLToPath(uri);
		const root = configFolder(path);
		const rootKey = root && pathKey(root);
		if (root && !refusedRoots.has(rootKey) && uncheckedByConfig(root)) refusedRoots.add(rootKey);
		if (refusedRoots.has(rootKey)) return;
		if (!opened.has(key) && !openFromDisk({ uri, path })) return;
		// The listener also runs when only the access time changes.
		const reread = (now, before) => {
			if (opened.has(key) || now.mtimeMs === before.mtimeMs) return;
			endSession();
			if (!openFromDisk({ uri, path })) stopHolding(key);
		};
		watchFile(path, { interval: HELD_COMPONENT_POLL_MS, persistent: false }, reread);
		held.set(key, { uri, path, reread });
	}

	function unhold(template) {
		const key = uriKey(componentOf(template));
		if (held.has(key)) stopHolding(key);
	}

	server.on("message", (message) => {
		const { scoping, refused } = message ?? {};
		if (scoping !== undefined) holding = scoping === true;
		if (!refused) return;
		refusedRoots.add(pathKey(refused.root));
		const key = pathKey(componentOf(refused.template));
		if (!held.has(key)) return;
		endSession();
		stopHolding(key);
	});

	// True when the relay sent ngserver the message itself, or another in its place.
	function track(method, { textDocument, contentChanges }, raw) {
		const { uri, version } = textDocument;
		const document = documents.get(uri);
		if (method === "textDocument/didOpen" && textDocument.languageId === "html") {
			documents.set(uri, { version, lines: textDocument.text.split(EOL) });
		} else if (method === "textDocument/didChange" && document?.version < version) {
			document.version = version;
			for (const change of contentChanges) document.lines = edited(document.lines, change);
		} else if (method !== "textDocument/didSave") {
			documents.delete(uri);
		}
		if (method !== "textDocument/didOpen" && method !== "textDocument/didClose") return false;
		const key = uriKey(uri);
		if (method === "textDocument/didOpen") {
			opened.add(key);
			fromDisk.delete(key);
			if (uri.endsWith(".html")) hold(uri);
			return false;
		}
		opened.delete(key);
		if (held.has(key)) {
			if (!openFromDisk(held.get(key))) stopHolding(key);
			return true;
		}
		toServer(raw);
		if (uri.endsWith(".html")) unhold(uri);
		return true;
	}

	// True when the relay answered or parked the message itself.
	function intercepted(message, raw) {
		const { id, method, params } = message;
		if (method === "$/cancelRequest") {
			const index = session?.parked.findIndex((request) => request.message.id === params.id) ?? -1;
			if (index < 0) return false;
			session.parked.splice(index, 1);
			toClient(frame({ id: params.id, error: { code: REQUEST_CANCELLED, message: "Request cancelled" } }));
			return true;
		}
		if (id !== undefined) return method === "textDocument/completion" && complete(message, raw);
		if (method.startsWith("$/")) return false;
		const step = method === "textDocument/didChange" ? typedStep(params) : 0;
		if (step) {
			release();
			session.end += step;
		} else {
			endSession();
		}
		return method.startsWith("textDocument/did") && track(method, params, raw);
	}

	function unsure() {
		endSession();
		documents.clear();
	}

	readFrames(process.stdin, (raw, body) => {
		try {
			if (intercepted(JSON.parse(body), raw)) return;
		} catch {
			unsure();
		}
		toServer(raw);
	});

	readFrames(server.stdout, (raw, body) => {
		let message;
		try {
			message = JSON.parse(body);
		} catch {}
		const isResponse = message?.id !== undefined && message.method === undefined;
		if (isResponse && message.error && typeof message.error.message !== "string") {
			message.error.message = message.error.code === REQUEST_CANCELLED ? "Request cancelled" : "Request failed";
			raw = frame(message);
		}
		if (String(message?.method).startsWith("angular/")) endSession();
		const about = message?.method === "textDocument/publishDiagnostics" ? uriKey(message.params?.uri) : undefined;
		if (fromDisk.has(about)) return;
		toClient(raw);
		if (!isResponse || !session || message.id !== session.lead) return;
		try {
			settle(message.result);
		} catch {
			unsure();
		}
	});

	process.stdin.on("end", () => server.stdin.end());
	server.stdin.on("error", () => {});
	process.on("exit", () => server.kill());
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));
	const drained = new Promise((resolve) => server.stdout.on("end", resolve));
	server.on("exit", async (code) => {
		await drained;
		process.stdout.write("", () => process.exit(code ?? 1));
	});
}

function main([projectRoot, workDir, ...extraArgs]) {
	if (projectRoot === "--idle") {
		serveWithoutNgserver();
		return;
	}
	if (!projectRoot || !workDir) {
		process.stderr.write("[angular-zed] usage: node launcher.mjs <projectRoot> <workDir> [ngserver args...] | --idle\n");
		process.exitCode = 2;
		return;
	}
	const outcome = planLaunch(resolve(projectRoot), resolve(workDir), extraArgs);
	if (outcome.kind === "refuse") {
		process.stderr.write(`[angular-zed] ${outcome.message}\n`);
		serveWithoutNgserver(outcome.message);
		return;
	}
	process.stderr.write(`[angular-zed] launch plan: ${JSON.stringify(outcome.plan)}\n`);
	// Node 22.1 and later keep compiled code in this directory, which shortens the next start. Older ones ignore it.
	const env = { ...process.env, NODE_COMPILE_CACHE: resolve(workDir, "compile-cache") };
	const ngserver = [...process.execArgv, outcome.entry, ...outcome.plan.ngserverArgs];
	const stdio = ["pipe", "pipe", "inherit"];
	// `--tsdk` makes ngserver load a TypeScript that the plan does not know.
	if (env[SCOPE_SETTING] === "1" && !extraArgs.includes("--tsdk") && process.allowedNodeEnvironmentFlags.has("--import")) {
		const { typescript, languageService } = outcome.plan;
		const location = resolve(typescript.from === "project" ? projectRoot : workDir);
		const tsserverlibrary = require.resolve("typescript/lib/tsserverlibrary", { paths: [location] });
		env[SCOPE_PRELOAD] = JSON.stringify({ tsserverlibrary, languageService: languageService.version });
		ngserver.splice(process.execArgv.length, 0, "--import", pathToFileURL(import.meta.filename).href);
		stdio.push("ipc");
	}
	// The flag turns the check of template bodies on, whatever the configs say.
	const uncheckedByConfig = (folder) => !extraArgs.includes("--forceStrictTemplates") && configsLeaveBodiesUnchecked(folder, outcome.plan.languageService.version);
	relay(spawn(process.execPath, ngserver, { env, stdio, windowsHide: true }), uncheckedByConfig);
}

if (process.env[SCOPE_PRELOAD] && process.send) {
	const preload = process.env[SCOPE_PRELOAD];
	delete process.env[SCOPE_PRELOAD];
	try {
		scopeTemplates(JSON.parse(preload));
	} catch {}
} else if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
	main(process.argv.slice(2));
}
