import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, unwatchFile, watchFile } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
// The extension sets this to "0" when the `template_project_scope` setting is off.
const SCOPE_SETTING = "ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE";
// The extension sets this to "0" when the `template_edit_reuse` setting is off.
const REUSE_SETTING = "ANGULAR_ZED_TEMPLATE_EDIT_REUSE";
// The launcher tells its copy inside ngserver what to do there, as JSON in this variable.
// Each key names an entry of `PRELOAD_PARTS`, and its value is the argument of that part.
const PRELOAD = "ANGULAR_ZED_PRELOAD";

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

// The name under which ngserver loads the Angular language service as a plugin of tsserver (server/src/server.ts).
const ANGULAR_PLUGIN = "@angular/language-service";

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

// What `pick` takes from a config and its file, merged along `extends`: a config over what it extends, and a later
// entry of a list over an earlier one.
function alongExtends(file, config, pick, chain = []) {
	if (chain.includes(file)) throw new Error(`${file} extends itself`);
	const inherited = (config.extends ? [config.extends].flat() : []).map((value) => {
		const parent = extendedConfig(file, value);
		return alongExtends(parent, readConfig(parent), pick, [...chain, file]);
	});
	return Object.assign({}, ...inherited, pick(config, file));
}

// The Angular options of a config as `readConfiguration` (packages/compiler-cli/src/perform_compile.ts) merges them.
const angularOptions = (file, config) => alongExtends(file, config, (own) => own.angularCompilerOptions ?? own.bazelOptions?.angularCompilerOptions);

// `files`, `include` and `exclude` of a config. TypeScript takes each of them from the nearest config that sets it
// (`applyExtendedConfig` in src/compiler/commandLineParser.ts). `excludeFrom` is the config that sets `exclude`.
const fileSpecs = (file, config) =>
	alongExtends(file, config, (own, from) => ({
		...Object.fromEntries(["files", "include", "exclude"].filter((key) => own[key]).map((key) => [key, own[key]])),
		...(own.exclude && { excludeFrom: from }),
	}));

// At the start of an `exclude` entry, the folder of the config that tsserver loads, whichever config sets the entry.
const CONFIG_DIR = "${configDir}";

// Whether one of two paths is the other or lies below it. TypeScript compares the paths of a case-insensitive
// file system without their case, so two paths that differ only in case count as one on every system.
function onOnePath(a, b) {
	const below = (path, folder) => {
		const rest = relative(folder.toLowerCase(), path.toLowerCase());
		return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
	};
	return below(a, b) || below(b, a);
}

// `outDir` and `declarationDir` of a config, each with the config that sets it.
const outputDirs = (file, config) =>
	alongExtends(file, config, (own, from) =>
		Object.fromEntries(["outDir", "declarationDir"].filter((key) => typeof own.compilerOptions?.[key] === "string").map((key) => [key, { entry: own.compilerOptions[key], from }])),
	);

// Whether a config with these `fileSpecs` and `outputDirs` includes every template below a folder. It has no `files`
// and no `include`, and no entry of its `exclude` is on one path with the folder. Without `exclude`, TypeScript
// excludes `outDir` and `declarationDir` (`getConfigFileSpecs` in src/compiler/commandLineParser.ts), and they count
// as its entries. An entry without a wildcard excludes its path and everything below it (`getSubPatternFromSpec`
// in src/compiler/utilities.ts), and a relative entry starts from the folder of the config that sets it. TypeScript
// reads `\` in an entry as `/`. False for an entry with a wildcard, which can match any template.
function includesEveryTemplate(file, { files, include, exclude, excludeFrom }, outputs, folder) {
	if (files !== undefined || include !== undefined) return false;
	const entries = exclude ? exclude.map((entry) => ({ entry, from: excludeFrom })) : Object.values(outputs);
	return entries.every(({ entry, from }) => {
		if (/[*?]/.test(entry)) return false;
		const path = entry.replaceAll("\\", "/");
		const excluded = path.startsWith(CONFIG_DIR) ? resolve(dirname(file), `.${path.slice(CONFIG_DIR.length)}`) : resolve(dirname(from), path);
		return !onOnePath(excluded, folder);
	});
}

// The folder's tsconfig.json and every config that it references, directly or through another one, each with
// its Angular options. tsserver can serve a component of the folder from the project of any of them.
function configsOf(folder) {
	const files = [join(folder, "tsconfig.json")];
	const configs = [];
	for (const file of files) {
		const config = readConfig(file);
		configs.push({ file, config, angular: angularOptions(file, config) });
		for (const { path } of config.references ?? []) {
			const referenced = resolve(dirname(file), path);
			const next = referenced.endsWith(".json") ? referenced : join(referenced, "tsconfig.json");
			if (!files.includes(next)) files.push(next);
		}
	}
	return configs;
}

// Whether the config files settle that no project of a folder type-checks template bodies, by the table above:
// each config of the folder must leave the bodies unchecked.
// False when a file is missing or is not JSON, when `extendedConfig` throws, and under release 15,
// which follows no list in `extends`. The wrapper then decides after the scoped open, as it does
// when the language service sets `strictTemplates` itself.
function configsLeaveBodiesUnchecked(folder, languageServiceVersion) {
	const major = parseInt(languageServiceVersion, 10);
	const unchecked = ({ strictTemplates, fullTemplateTypeCheck }) =>
		major === 22 ? strictTemplates === false : major >= 16 && major <= 21 && !strictTemplates && !fullTemplateTypeCheck;
	try {
		return configsOf(folder).every(({ angular }) => unchecked(angular));
	} catch {
		return false;
	}
}

// A file name or an `include` pattern that ends in an extension other than `.html` names no template.
const NAMES_NO_TEMPLATE = /\.(?!html$)[a-z0-9]+$/i;

// The configs of a folder whose projects the launcher tells to check templates strictly. Their own options leave
// template bodies unchecked, so the templates of the folder would otherwise stay on the config above the folder.
// Empty unless the files settle each point below. Under them an external template of the folder gets the diagnostics
// and definitions that it has without the scope. Its hovers can print an import path another way, because the
// program of the folder resolves the import with its own `paths`.
//   - Without the scope, the config above the folder serves the templates of the folder. TypeScript 5.6 and later
//     look above the folder, because no config of the folder includes a template. The config above includes every
//     template below the folder (`includesEveryTemplate`).
//   - That config checks strictly. Its `strictTemplates` is true. Under release 22 the key can also be absent,
//     with an `@angular/core` of 22 or later, for which the language service leaves an absent key alone.
//   - No config of the folder sets `typeCheckHostBindings`. A project of the folder answers for the TypeScript files
//     too, and the strict check would report new errors in their host bindings.
//   - Before release 22 no config of the folder sets `fullTemplateTypeCheck` to false, which is an error next to
//     a true `strictTemplates`.
// An inline template of the folder is in a TypeScript file, which a project of the folder serves with and without
// the scope. It gets the strict check that the config above already gives the external templates. That check can
// report new errors in it, and it adds hover and definition inside its blocks.
// `versions` holds the versions of the language service, of TypeScript, and of the `@angular/core` that ngserver is told.
function strictConfigs(folder, { languageService, typescript, core }) {
	const major = parseInt(languageService, 10);
	try {
		if (!meetsMinimum(typescript, "5.6") || !configsLeaveBodiesUnchecked(folder, languageService)) return [];
		const configs = configsOf(folder);
		const namesNoTemplate = ({ files, include }) => (files ?? include) !== undefined && [...(files ?? []), ...(include ?? [])].every((spec) => NAMES_NO_TEMPLATE.test(spec));
		if (!configs.every(({ file, config }) => namesNoTemplate(fileSpecs(file, config)))) return [];
		if (configs.some(({ angular }) => angular.typeCheckHostBindings || (major < 22 && angular.fullTemplateTypeCheck === false))) return [];

		const above = configFolder(folder);
		if (above === undefined) return [];
		for (let between = dirname(folder); between !== above; between = dirname(between)) {
			if (existsSync(join(between, "jsconfig.json"))) return [];
		}
		const file = join(above, "tsconfig.json");
		const config = readConfig(file);
		if (!includesEveryTemplate(file, fileSpecs(file, config), outputDirs(file, config), folder)) return [];
		const { strictTemplates } = angularOptions(file, config);
		const coreAbove = findPackage("@angular/core", "@angular/core/package.json", above)?.version ?? core;
		if (strictTemplates !== true && !(major === 22 && strictTemplates === undefined && parseInt(coreAbove, 10) >= 22)) return [];

		return configs.map((each) => each.file);
	} catch {
		return [];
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
// Some folders leave template bodies unchecked while the config above them checks their templates strictly.
// `strictConfigs` names the configs of such a folder. The wrapper tells the Angular plugin of their projects to check
// strictly, so a template of the folder keeps the scope and the check that it has without the scope.
//
// The relay hears what the wrapper does:
//   { scoping: boolean }           whether the wrapper is in place, so the relay holds components only then
//   { refused: { template, root } } this template and later ones under `root` are opened as ngserver asked
function scopeTemplates({ tsserverlibrary, ...versions }) {
	const report = (message) => process.send(message, () => {});
	const { ProjectService, ProjectKind, Project } = require(tsserverlibrary).server ?? {};
	const methods = ProjectService?.prototype;
	const open = methods?.openClientFile;
	const enable = Project?.prototype?.enableProxy;
	const complete = ["getScriptInfo", "findProject", "closeClientFile"].every((name) => typeof methods?.[name] === "function");
	if (typeof open !== "function" || open.length !== 4 || typeof enable !== "function" || !complete || !suggestionCoversUncheckedBodies(versions.languageService)) return;
	const refused = new Set();

	// tsserver creates the language service of a plugin in `Project.enableProxy`, each time it loads the config of
	// a project, and passes the configuration that ngserver set for the plugin. `--forceStrictTemplates` is the key
	// `forceStrictTemplates` of that configuration, which the Angular language service reads for each project
	// (`parseNgCompilerOptions` in packages/language-service/src/language_service.ts).
	const strict = (project, plugin) => {
		try {
			if (plugin.name !== ANGULAR_PLUGIN || plugin.forceStrictTemplates === true || project.projectKind !== ProjectKind.Configured) return false;
			const config = pathKey(resolve(project.getConfigFilePath()));
			return strictConfigs(configFolder(config), versions).some((file) => pathKey(file) === config);
		} catch {
			return false;
		}
	};
	Project.prototype.enableProxy = function (factory, plugin) {
		return enable.call(this, factory, strict(this, plugin) ? { ...plugin, forceStrictTemplates: true } : plugin);
	};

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
				Project.prototype.enableProxy = enable;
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

// Runs inside the language service, in `CompilerFactory.getOrCreate` (packages/language-service/src/compiler_factory.ts),
// when the program of the project is another object than the program of the compiler. Its text is copied into the bundle,
// so it uses nothing but its parameters: the factory, the new program, the resources that changed since the compiler
// read them, and `names`, which holds what the bundle itself calls `resourceChangeTicket`, `PerfPhase.ResourceUpdate`
// and `TraitState.Resolved`.
//
// Without it `getOrCreate` builds an incremental compiler: it analyzes every file again that uses a changed resource,
// resolves every class of the program again, and starts a new template type checker. True means that this function
// brought the compiler to the state which that would give, so `getOrCreate` keeps the compiler. False means that it
// changed nothing that the incremental compiler reads, and `getOrCreate` goes on as it does without this function.
// ARCHITECTURE.md gives the argument for each step.
function updateResourcesInPlace(factory, program, modified, names) {
	const compiler = factory.compiler;
	const current = compiler.getCurrentProgram();
	const traits = compiler.compilation?.traitCompiler;
	const checker = compiler.compilation?.templateTypeChecker;
	const graph = compiler.incrementalCompilation?.depGraph?.nodes;
	const mode = compiler.options?.compilationMode;
	// TypeScript hands this object from a program to the next one only when it reuses the whole structure of the program:
	// the same files, and for each file the same answer to every import.
	const structure = (of) => (typeof of?.getFileIncludeReasons === "function" ? of.getFileIncludeReasons() : undefined);
	const none = (list) => list === null || list === undefined || list.length === 0;
	const absent = (value) => value === null || value === undefined;

	// Whether two values that the compiler derived from the same source are alike. A syntax node of a file is alike
	// only to itself. A node that the compiler made is alike to another of the same kind, text and origin.
	const pairs = new Map();
	const made = ["kind", "escapedText", "text", "original", "expression", "name", "left", "right", "typeName"];
	const alike = (a, b) => {
		if (a === b) return true;
		if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
		if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
		if (pairs.get(a) === b) return true;
		pairs.set(a, b);
		if (typeof a.kind === "number" && typeof a.pos === "number" && typeof a.end === "number") {
			return a.pos < 0 && b.pos < 0 && made.every((key) => alike(a[key], b[key]));
		}
		if (a instanceof Map || a instanceof Set) {
			const left = [...a];
			const right = [...b];
			return left.length === right.length && left.every((entry, index) => alike(entry, right[index]));
		}
		const keys = Object.keys(a);
		return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && alike(a[key], b[key]));
	};

	// What `register` of a handler tells the rest of the compilation about a class: every call that it makes on
	// a part of the handler, with the arguments. The calls are recorded and not made.
	const registered = (handler, clazz, analysis) => {
		const calls = [];
		if (typeof handler.register !== "function") return calls;
		const part = (name) => new Proxy({}, { get: (_, method) => (...args) => void calls.push([name, method, args]) });
		const recording = new Proxy(handler, {
			get: (target, name) => (target[name] !== null && typeof target[name] === "object" ? part(name) : target[name]),
		});
		handler.register.call(recording, clazz, analysis);
		return calls;
	};

	try {
		// The compiler has analyzed the program, compiles in full mode, and has the parts that this function works on.
		if (!(traits?.fileToClasses instanceof Map) || !(traits.classes instanceof Map) || !(graph instanceof Map)) return false;
		if (typeof checker?.invalidateClass !== "function" || !("currentProgram" in compiler)) return false;
		if (mode !== undefined && mode !== "full") return false;
		// The new program has the structure, the options and the files of the compiler's program, except for resource files.
		if (structure(program) === undefined || structure(program) !== structure(current)) return false;
		if (current.getCompilerOptions() !== program.getCompilerOptions()) return false;
		const oldFiles = current.getSourceFiles();
		const newFiles = program.getSourceFiles();
		if (oldFiles.length !== newFiles.length) return false;
		for (let index = 0; index < newFiles.length; index++) {
			const file = newFiles[index];
			if (file !== oldFiles[index] && !(file.fileName === oldFiles[index].fileName && factory.adapter.isResource(file))) return false;
		}

		// The work below counts as a resource update in the log, as it does in `NgCompiler.updateWithChangedResources`.
		const { perfRecorder } = names.ticket(compiler, modified);
		compiler.livePerfRecorder = perfRecorder;
		compiler.delegatingPerfRecorder.target = perfRecorder;
		return perfRecorder.inPhase(names.phase, () => {
			// The incremental compiler would analyze again every file that uses a changed resource,
			// and every file whose analysis failed before. A failed file without a class gives it nothing to analyze.
			const files = new Set();
			for (const [file, node] of graph) {
				if (node.failedAnalysis && traits.fileToClasses.has(file)) files.add(file);
				for (const resource of modified) if (node.usesResources.has(resource)) files.add(file);
			}
			compiler.resourceManager.invalidate();
			const classes = [];
			const fresh = [];
			for (const file of files) {
				const declared = traits.fileToClasses.get(file);
				if (declared === undefined) return false;
				for (const clazz of declared) {
					const record = traits.classes.get(clazz);
					// No class of the file has a diagnostic now, and none gets one below, so the diagnostics of the file stay empty.
					if (record === undefined || !none(record.metaDiagnostics)) return false;
					classes.push(clazz);
					for (const trait of record.traits) {
						if (trait.state !== names.resolved || !none(trait.analysisDiagnostics) || !none(trait.resolveDiagnostics)) return false;
						// Only a handler with `updateResources` reads resources. Its trait is analyzed and resolved again,
						// with the functions that the incremental compiler would call.
						const { handler } = trait;
						if (handler.updateResources === undefined) continue;
						if (trait.analysis === null || trait.resolution === null || typeof handler.resolve !== "function") return false;
						const analyzed = handler.analyze(clazz, trait.detected.metadata);
						const { analysis } = analyzed;
						if (absent(analysis) || !none(analyzed.diagnostics)) return false;
						// The resolve of a component with deferred imports reads what the resolve of other components wrote.
						if (!absent(trait.analysis.rawDeferredImports) || !absent(analysis.rawDeferredImports)) return false;
						// Other classes keep what they derived from this component, so it must tell them what it told them before.
						if (!alike(registered(handler, clazz, trait.analysis), registered(handler, clazz, analysis))) return false;
						const symbol = trait.symbol === null ? null : handler.symbol(clazz, analysis);
						if (trait.symbol !== null && symbol === null) return false;
						const resolved = handler.resolve(clazz, analysis, symbol);
						if (absent(resolved.data) || !none(resolved.diagnostics) || resolved.reexports !== undefined) return false;
						fresh.push({ trait, analysis, resolution: resolved.data, symbol });
					}
				}
			}
			// Nothing above changed what the incremental compiler reads. From here on the compiler takes the new state.
			for (const { trait, analysis, resolution, symbol } of fresh) {
				trait.analysis = analysis;
				trait.resolution = resolution;
				if (symbol !== null) Object.assign(trait.symbol, symbol);
			}
			for (const clazz of classes) checker.invalidateClass(clazz);
			compiler.currentProgram = program;
			return true;
		});
	} catch {
		return false;
	}
}

// The test in `CompilerFactory.getOrCreate` that keeps the compiler for the same program. The fast path goes before it.
const SAME_PROGRAM = "if (this.compiler !== null && program === this.compiler.getCurrentProgram()) {";
const LANGUAGE_SERVICE_BUNDLE = join("@angular", "language-service", "bundles", "language-service.js");
// The texts of the bundle that follow the names which the fast path needs: its `PerfPhase` and its `TraitState`.
// They are in `NgCompiler.updateWithChangedResources` (packages/compiler-cli/src/ngtsc/core/src/compiler.ts)
// and `TraitCompiler.updateResources` (packages/compiler-cli/src/ngtsc/transform/src/compilation.ts).
const AFTER_PERF_PHASE = ".ResourceUpdate, () => {";
const AFTER_TRAIT_STATE = ".Resolved || trait.handler.updateResources === undefined) {";
// Every other name of the language service that `updateResourcesInPlace` reads or writes, as the bundle spells it.
// Each release from 17.0.0 to 22.3.3 that ARCHITECTURE.md lists holds them.
const BUNDLE_NAMES = [
	"const ticket = resourceChangeTicket(this.compiler, modifiedResourceFiles);",
	"this.livePerfRecorder = perfRecorder;",
	"this.delegatingPerfRecorder.target = perfRecorder;",
	"this.resourceManager.invalidate();",
	"this.compilation.traitCompiler.updateResources(clazz);",
	"this.compilation.templateTypeChecker.invalidateClass(clazz);",
	"this.currentProgram = inputProgram;",
	"this.incrementalCompilation.depGraph",
	"usesResources: new Set(),",
	"failedAnalysis: false,",
	"metaDiagnostics: null,",
	"this.analysisDiagnostics = ",
	"this.resolveDiagnostics = ",
	"this.resolution = resolution;",
	"trait.handler.analyze(clazz, trait.detected.metadata",
	"handler.resolve(clazz, trait.analysis, trait.symbol);",
	"const symbol = handler.symbol(decl, analysis);",
	"trait.handler.register(clazz, result.analysis);",
];

// Gives the memory of a buffer back at once. Without it a process that loaded the bundle kept 25 MB more
// for the two buffers below. A small buffer shares its memory with other buffers, so it is left to Node.
function release(buffer) {
	if (buffer.buffer.byteLength === buffer.byteLength) buffer.buffer.transfer?.(0);
}

// The name that a bundle puts right before a text which it holds exactly once.
function nameBefore(bundle, text) {
	const at = bundle.indexOf(text);
	if (at < 0 || at !== bundle.lastIndexOf(text)) return undefined;
	return /[\w$]+$/.exec(bundle.subarray(Math.max(0, at - 64), at).toString())?.[0];
}

// A bundle that reports a diagnostic for deferred imports holds the first text, and the fast path then needs the second
// to find the components that have such imports.
const DEFERRED_IMPORTS_DIAGNOSTIC = "getNonRemovableDeferredImports(";
const DEFERRED_IMPORTS_OF_ANALYSIS = "analysis.rawDeferredImports";

// `recordDependencyAnalysisFailure` marks the analysis of a file as failed, and the fast path analyzes such a file again.
// Each release from 17.0.0 to 22.3.3 holds the method and the four callers that ARCHITECTURE.md lists, 5 texts in all.
// A bundle with another caller loads as it is.
const FAILURE_MARK = "recordDependencyAnalysisFailure(";
const FAILURE_MARKS = 5;

function occurrences(bundle, text) {
	let count = 0;
	for (let at = bundle.indexOf(text); at >= 0; at = bundle.indexOf(text, at + 1)) count++;
	return count;
}

// The text of a language service bundle with the fast path in `getOrCreate`.
// Undefined for a release other than 17 to 22, for a bundle that does not hold the test exactly once, lacks
// a name that the fast path uses, or marks a failed analysis in more places, and when anything cannot be read. The answers of releases 15 and 16 were not
// compared with and without the fast path, so they load as they are.
//
// `LanguageServiceAdapter.readResource` (packages/language-service/src/adapters.ts) adds every template it reads
// as a root file of the project. An edit of a template therefore creates a new `ts.Program`, the test fails,
// and `getOrCreate` builds an incremental compiler. The compiler reads a resource through the adapter and not
// from the program, so such a program is a resource change.
function withFastPath(bundleFile) {
	try {
		const major = parseInt(JSON.parse(readFileSync(join(dirname(bundleFile), "..", "package.json"), "utf8")).version, 10);
		if (!(major >= 17 && major <= 22)) return undefined;
		// The bundle is changed as bytes, and Node keeps the text of so large a buffer outside the JavaScript heap,
		// as it does for the file. A string put together in JavaScript would add 28 MB to the heap of ngserver.
		const bundle = readFileSync(bundleFile);
		const at = bundle.indexOf(SAME_PROGRAM);
		if (at < 0 || at !== bundle.lastIndexOf(SAME_PROGRAM) || !BUNDLE_NAMES.every((name) => bundle.includes(name))) return undefined;
		if (bundle.includes(DEFERRED_IMPORTS_DIAGNOSTIC) && !bundle.includes(DEFERRED_IMPORTS_OF_ANALYSIS)) return undefined;
		if (occurrences(bundle, FAILURE_MARK) > FAILURE_MARKS) return undefined;
		const phase = nameBefore(bundle, AFTER_PERF_PHASE);
		const state = nameBefore(bundle, AFTER_TRAIT_STATE);
		if (phase === undefined || state === undefined) return undefined;
		const names = `{ ticket: resourceChangeTicket, phase: ${phase}.ResourceUpdate, resolved: ${state}.Resolved }`;
		const fastPath = `if (this.compiler !== null && program !== this.compiler.getCurrentProgram() && (${updateResourcesInPlace})(this, program, modifiedResourceFiles, ${names})) { return this.compiler; } `;
		const changed = Buffer.concat([bundle.subarray(0, at), Buffer.from(fastPath), bundle.subarray(at)]);
		release(bundle);
		const text = changed.toString();
		release(changed);
		return text;
	} catch {
		return undefined;
	}
}

// Runs inside ngserver, which loads this file with `--import`.
// ngserver loads the language service with `require`, from the project or from the work dir.
// Every other file, and a bundle that `withFastPath` leaves alone, loads as it does without this function.
function reuseCompilerOnResourceEdits() {
	const load = require.extensions[".js"];
	if (typeof load !== "function" || typeof require("node:module").prototype._compile !== "function") return;
	require.extensions[".js"] = (module, fileName) => {
		const bundle = fileName.endsWith(LANGUAGE_SERVICE_BUNDLE) ? withFastPath(fileName) : undefined;
		if (bundle === undefined) return load(module, fileName);
		module._compile(bundle, fileName);
	};
}

// What the launcher's copy does inside ngserver, by the key of the preload that asks for it.
const PRELOAD_PARTS = { reuse: reuseCompilerOnResourceEdits, scope: scopeTemplates };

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
// leave template bodies unchecked and get no strict check from the wrapper (`uncheckedByConfig`), or one that
// the wrapper refused.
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
	const preload = {};
	if (env[REUSE_SETTING] !== "0") preload.reuse = true;
	const { typescript, languageService, angularCore } = outcome.plan;
	const versions = { languageService: languageService.version, typescript: typescript.version, core: angularCore.version };
	// `--tsdk` makes ngserver load a TypeScript that the plan does not know.
	if (env[SCOPE_SETTING] !== "0" && !extraArgs.includes("--tsdk")) {
		const location = resolve(typescript.from === "project" ? projectRoot : workDir);
		const tsserverlibrary = require.resolve("typescript/lib/tsserverlibrary", { paths: [location] });
		preload.scope = { tsserverlibrary, ...versions };
	}
	if (Object.keys(preload).length > 0 && process.allowedNodeEnvironmentFlags.has("--import")) {
		env[PRELOAD] = JSON.stringify(preload);
		ngserver.splice(process.execArgv.length, 0, "--import", pathToFileURL(import.meta.filename).href);
		// The scope reports to the relay over this channel.
		if (preload.scope) stdio.push("ipc");
	}
	// The flag turns the check of template bodies on, whatever the configs say. So does the wrapper for a folder
	// whose configs `strictConfigs` names.
	const uncheckedByConfig = (folder) =>
		!extraArgs.includes("--forceStrictTemplates") && configsLeaveBodiesUnchecked(folder, versions.languageService) && strictConfigs(folder, versions).length === 0;
	relay(spawn(process.execPath, ngserver, { env, stdio, windowsHide: true }), uncheckedByConfig);
}

if (process.env[PRELOAD]) {
	const preload = process.env[PRELOAD];
	delete process.env[PRELOAD];
	// A part that fails leaves ngserver as it is without that part.
	for (const [part, argument] of Object.entries(JSON.parse(preload))) {
		try {
			PRELOAD_PARTS[part](argument);
		} catch {}
	}
} else if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
	main(process.argv.slice(2));
}
