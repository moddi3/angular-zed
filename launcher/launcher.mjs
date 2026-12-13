import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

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
function relay(server) {
	const toServer = forwardTo(server.stdin, process.stdin, SERVER_BACKLOG);
	const toClient = forwardTo(process.stdout, server.stdout);
	const documents = new Map();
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

	function track(method, { textDocument, contentChanges }) {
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
		if (method.startsWith("textDocument/did")) track(method, params);
		return false;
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
	const ngserver = [...process.execArgv, outcome.entry, ...outcome.plan.ngserverArgs];
	// Node 22.1 and later keep compiled code in this directory, which shortens the next start. Older ones ignore it.
	const env = { ...process.env, NODE_COMPILE_CACHE: resolve(workDir, "compile-cache") };
	relay(spawn(process.execPath, ngserver, { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
	main(process.argv.slice(2));
}
