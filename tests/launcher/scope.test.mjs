import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { planLaunch } from "../../launcher/launcher.mjs";
import { Client, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const fixtures = join(import.meta.dirname, "fixtures");
// The tests change a component on disk, and the launcher writes into its work directory, so both are copies.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "angular-zed-scope-")));
const workDir = join(scratch, "work");
cpSync(join(fixtures, "work"), workDir, { recursive: true });
// The launcher dies by SIGKILL, so its ngserver can still write its compile cache here while the copy is removed.
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10 }));
const options = { timeout: 20_000 };
let projects = 0;

// An editor on a copy of the `scoped` fixture, served by the fake ngserver and the fake TypeScript in it.
// `setting` is the `template_project_scope` setting. `angular` replaces the config of the application,
// `configs` adds files next to it, `root` replaces the config of the root, and `languageService` installs
// a language service of that version in the project. `installed` gives a package of the project another version.
// `lateDiagnostics` makes the server keep its diagnostics until `fake/flush`.
async function start(
	t,
	{ setting = true, typescript = "", args = [], folder = `project-${projects++}`, angular, configs = {}, root, languageService, installed = {}, lateDiagnostics = false } = {},
) {
	const project = join(scratch, folder);
	cpSync(join(fixtures, "scoped"), project, { recursive: true });
	if (angular !== undefined) writeFileSync(join(project, "apps/shop/tsconfig.json"), typeof angular === "string" ? angular : JSON.stringify({ files: [], angularCompilerOptions: angular }));
	if (root !== undefined) writeFileSync(join(project, "tsconfig.json"), JSON.stringify(root));
	for (const [name, content] of Object.entries(configs)) {
		mkdirSync(dirname(join(project, "apps/shop", name)), { recursive: true });
		writeFileSync(join(project, "apps/shop", name), typeof content === "string" ? content : JSON.stringify(content));
	}
	const install = (name, version) => {
		mkdirSync(join(project, "node_modules", name), { recursive: true });
		writeFileSync(join(project, "node_modules", name, "package.json"), JSON.stringify({ name, version, main: "./index.js" }));
	};
	for (const [name, version] of Object.entries(installed)) install(name, version);
	if (languageService) {
		install("@angular/language-service", languageService);
		writeFileSync(join(project, "node_modules/@angular/language-service/index.js"), "");
	}
	const { ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE: inherited, ANGULAR_ZED_TEMPLATE_EDIT_REUSE: inheritedReuse, ...env } = process.env;
	if (setting) env.ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE = "1";
	if (lateDiagnostics) env.FAKE_HOLD_DIAGNOSTICS = "1";
	const client = new Client(process.execPath, [launcher, project, workDir, ...args], { env: { ...env, FAKE_TYPESCRIPT: typescript } });
	t.after(() => client.kill());
	await client.initialize(project);
	const file = (name) => join(project, "apps/shop/src", name);
	const name = (document) => relative(file("."), fileURLToPath(document));
	return {
		client,
		project,
		file,
		config: (...folders) => join(project, ...folders, "tsconfig.json"),
		open: (document, languageId, text = readFileSync(file(document), "utf8")) =>
			client.notify("textDocument/didOpen", { textDocument: { uri: uri(file(document)), languageId, version: 1, text } }),
		close: (document) => client.notify("textDocument/didClose", { textDocument: { uri: uri(file(document)) } }),
		// What ngserver has open: [file name, language id, text, config file] for each document.
		async serverHas() {
			const documents = await client.request("fake/open");
			return documents.map(({ uri: document, languageId, text, config }) => [name(document), languageId, text, config]);
		},
		// The files ngserver was told to close, in order.
		closed: async () => (await client.request("fake/closed")).map(name),
		// The configs of the projects that tsserver created, in order.
		created: () => client.request("fake/projects"),
		// The configs of the projects whose Angular plugin was told to check templates strictly.
		strict: () => client.request("fake/strict"),
		// The files whose diagnostics reached the editor, in order.
		async diagnosed() {
			await client.request("fake/open");
			return client.notifications.filter((n) => n.method === "textDocument/publishDiagnostics").map((n) => name(n.params.uri));
		},
	};
}

async function eventually(read, expected) {
	let actual;
	for (let waited = 0; waited < 10_000; waited += 100) {
		actual = await read();
		if (JSON.stringify(actual) === JSON.stringify(expected)) break;
		await delay(100);
	}
	assert.deepEqual(actual, expected);
}

const component = 'export class Card {\n\tlabel = "card";\n}\n';
const template = "<p>{{ label }}</p>\n";

test("without the setting ngserver gets its flags and no channel, and a template is opened alone", options, async (t) => {
	const editor = await start(t, { setting: false, args: ["--forceStrictTemplates"] });
	editor.open("card.html", "html");

	assert.deepEqual(await editor.serverHas(), [["card.html", "html", template, editor.config()]]);
	assert.deepEqual(await editor.client.request("fake/process"), {
		execArgv: ["--import", pathToFileURL(launcher).href],
		argv: planLaunch(editor.project, workDir, ["--forceStrictTemplates"]).plan.ngserverArgs,
		ipc: false,
		env: [],
	});
	editor.close("card.html");
	assert.deepEqual(await editor.closed(), ["card.html"]);
});

test("with the setting the launcher loads itself into ngserver and opens a channel to it", options, async (t) => {
	const editor = await start(t);

	assert.deepEqual(await editor.client.request("fake/process"), {
		execArgv: ["--import", pathToFileURL(launcher).href],
		argv: planLaunch(editor.project, workDir).plan.ngserverArgs,
		ipc: true,
		env: ["ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE"],
	});
});

test("a template is opened after its component, and its config comes from its own project", options, async (t) => {
	const editor = await start(t);
	editor.open("card.html", "html");

	assert.deepEqual(await editor.serverHas(), [
		["card.ts", "typescript", component, editor.config()],
		["card.html", "html", template, editor.config("apps/shop")],
	]);
	assert.deepEqual(await editor.diagnosed(), ["card.html"]);
});

test("a template with no component file is opened as before", options, async (t) => {
	const editor = await start(t);
	editor.open("index.html", "html");

	assert.deepEqual(await editor.serverHas(), [["index.html", "html", "<!doctype html>\n", editor.config()]]);
});

// What ngserver ends up with after `card.html` opens: its documents with their configs, the files it was told to close,
// and the configs of the projects that tsserver created.
const own = (editor) => [editor.config(), editor.config("apps/shop")];
const scoped = {
	title: "is served from its own project",
	has: (editor) => [
		["card.ts", editor.config()],
		["card.html", editor.config("apps/shop")],
	],
	closed: [],
	created: own,
};
const asBefore = {
	title: "is opened as before, after its component was opened and closed",
	has: (editor) => [["card.html", editor.config()]],
	closed: ["card.ts"],
	created: own,
};
const untouched = { title: "is opened as before, and its component never reaches ngserver", has: asBefore.has, closed: [], created: (editor) => [editor.config()] };
const strict = { ...scoped, title: "is served from its own project, which is told to check strictly", strict: (editor) => [editor.config("apps/shop")] };
const strictOff = { strictTemplates: false };
const strictOn = { strictTemplates: true };
const fullOnly = { fullTemplateTypeCheck: true, strictTemplates: false };
const forced = ["--forceStrictTemplates"];
// The root config of the fixture holds nothing. Release 22 checks its templates strictly, and the releases before do not.
// [language service, Angular options of the application's config, ngserver flags, outcome]
const rule = [
	["22.3.2", {}, [], scoped],
	["22.3.2", strictOff, [], strict],
	["22.3.2", strictOff, forced, scoped],
	["22.3.2", fullOnly, [], strict],
	["22.0.0", strictOn, [], scoped],
	["22.0.0", {}, [], asBefore],
	["21.2.6", fullOnly, [], scoped],
	["21.2.6", strictOff, [], untouched],
	["21.2.6", strictOff, forced, scoped],
	["21.2.6", {}, [], untouched],
	["21.2.6", {}, forced, scoped],
	["21.2.6", strictOn, [], scoped],
	["16.0.0", {}, [], untouched],
	["15.0.0", fullOnly, [], scoped],
	["15.0.0", {}, [], asBefore],
	["23.0.0", strictOn, [], untouched],
	["23.0.0", strictOn, forced, untouched],
	["22.3.2", "{ not json", [], asBefore],
];

async function opensCard(t, setup, outcome) {
	const editor = await start(t, setup);
	editor.open("card.html", "html");

	await eventually(async () => (await editor.serverHas()).map(([name, , , config]) => [name, config]), outcome.has(editor));
	assert.deepEqual(await editor.closed(), outcome.closed);
	assert.deepEqual(await editor.created(), outcome.created(editor));
	// Under the flag ngserver tells every project to check strictly.
	const toldStrict = setup.args?.includes("--forceStrictTemplates") ? outcome.created(editor) : (outcome.strict?.(editor) ?? []);
	assert.deepEqual(await editor.strict(), toldStrict);
}

for (const [languageService, angular, args, outcome] of rule) {
	const flags = args.length ? ` and ${args.join(" ")}` : "";
	test(`under language service ${languageService} with ${JSON.stringify(angular)}${flags} a template ${outcome.title}`, options, (t) =>
		opensCard(t, { languageService, angular, args }, outcome));
}

// The stand-in for the language service reads the options of the application's config alone. A template that
// `untouched` describes was therefore decided from the config files, before anything was opened.
const angularOptions = (angularCompilerOptions) => ({ angularCompilerOptions });
const off = angularOptions(strictOff);
const on = angularOptions(strictOn);
const solution = { files: [], references: [{ path: "./tsconfig.app.json" }], ...off };
const fromPackage = { extends: "shared-config/tsconfig.json", files: [] };
const commented = '{\n\t// "strictTemplates" is off, see /* below */\n\t"files": [],\n\t"angularCompilerOptions": { /* off */ "strictTemplates": false, },\n}\n';
// [what the application's config does, its tsconfig.json, the files next to it, ngserver flags, outcome]
const configFiles = [
	["extends a config that turns strictTemplates off", { extends: "./base.json", files: [] }, { "base.json": off }, [], strict],
	["extends such a config by a name without .json", { extends: "./base", files: [] }, { "base.json": off }, [], strict],
	["extends such a config under --forceStrictTemplates", { extends: "./base.json", files: [] }, { "base.json": off }, forced, scoped],
	["turns on what the config it extends turns off", { extends: "./base.json", files: [], ...on }, { "base.json": off }, [], scoped],
	["extends a list that ends with strictTemplates off", { extends: ["./on.json", "./off.json"], files: [] }, { "on.json": on, "off.json": off }, [], strict],
	["extends a list that ends with strictTemplates on", { extends: ["./off.json", "./on.json"], files: [] }, { "on.json": on, "off.json": off }, [], scoped],
	["has comments and trailing commas", commented, {}, [], strict],
	["extends a file that is missing", { extends: "./missing.json", files: [], ...off }, {}, [], asBefore],
	["extends a package", { ...fromPackage, ...off }, { "node_modules/shared-config/tsconfig.json": off }, [], asBefore],
	["extends a package and turns strictTemplates on", { ...fromPackage, ...on }, { "node_modules/shared-config/tsconfig.json": off }, [], scoped],
	["extends itself", { extends: "./tsconfig.json", files: [], ...off }, {}, [], asBefore],
	["references a config that extends it", solution, { "tsconfig.app.json": { extends: "./tsconfig.json" } }, [], strict],
	["references a config with other options", solution, { "tsconfig.app.json": {} }, [], asBefore],
	["references a folder whose config turns strictTemplates on", { ...solution, references: [{ path: "./editor" }] }, { "editor/tsconfig.json": on }, [], asBefore],
	["references a config that is missing", solution, {}, [], asBefore],
];

for (const [title, config, files, args, outcome] of configFiles) {
	test(`a template whose application config ${title} ${outcome.title}`, options, (t) => opensCard(t, { configs: { "tsconfig.json": config, ...files }, args }, outcome));
}

// The application turns `strictTemplates` off in a config with `"files": []`, under language service 22.3.2,
// TypeScript 6.0.3 and `@angular/core` 22.3.2, below a root config that holds nothing. Without the scope the root config
// then serves its templates and checks them strictly. Each case changes one thing.
const badge = (metadata) => `import { Component } from "@angular/core";\n\n@Component({ selector: "x-badge", ${metadata} })\nexport class Badge {}\n`;
const strictRoot = { root: on };
// A root config that extends `config/base.json`, which sets this `exclude`.
const inherits = (exclude) => ({ root: { extends: "./config/base.json" }, configs: { "../../config/base.json": { exclude } } });
const release21 = { languageService: "21.2.6" };
const core21 = { installed: { "@angular/core": "21.2.6" } };
// [what changes, the setup of the editor, outcome]
const withoutScope = [
	["the layout as it is", {}, strict],
	["a root config that turns strictTemplates off", { root: off }, untouched],
	["a root config with an include", { root: { include: ["apps"] } }, untouched],
	["a root config that excludes node_modules", { root: { exclude: ["node_modules"] } }, strict],
	["a root config that excludes dist and node_modules", { root: { exclude: ["dist", "node_modules"] } }, strict],
	["a root config that excludes the application folder", { root: { exclude: ["apps/shop"] } }, untouched],
	["a root config that excludes the folder above the application", { root: { exclude: ["./apps/"] } }, untouched],
	["a root config that excludes that folder under another case", { root: { exclude: ["Apps"] } }, untouched],
	["a root config that excludes a folder of the application", { root: { exclude: ["apps/shop/src"] } }, untouched],
	["a root config that excludes templates by a wildcard", { root: { exclude: ["**/*.html"] } }, untouched],
	["a root config whose outDir is dist", { root: { compilerOptions: { outDir: "dist" } } }, strict],
	["a root config whose outDir is the folder above the application", { root: { compilerOptions: { outDir: "apps" } } }, untouched],
	["a root config whose declarationDir is the folder above the application", { root: { compilerOptions: { declarationDir: "apps" } } }, untouched],
	["a root config whose outDir is that folder, with an exclude of node_modules", { root: { compilerOptions: { outDir: "apps" }, exclude: ["node_modules"] } }, strict],
	["a root config that inherits an exclude of node_modules", inherits(["../node_modules"]), strict],
	["a root config that inherits an exclude of an apps folder next to the inherited config", inherits(["apps"]), strict],
	["a root config that inherits an exclude of the folder above the application", inherits(["../apps"]), untouched],
	["a root config that inherits an exclude of that folder below ${configDir}", inherits(["${configDir}/apps"]), untouched],
	["a root config that inherits an exclude with a wildcard", inherits(["../**/*.html"]), untouched],
	["a root config that extends one with files", { root: { extends: "./base.json" }, configs: { "../../base.json": { files: [] } } }, untouched],
	["a jsconfig.json between the application and the root config", { configs: { "../jsconfig.json": {} } }, untouched],
	["an application config with no files and no include", { configs: { "tsconfig.json": off } }, untouched],
	["an application config that includes a folder", { configs: { "tsconfig.json": { include: ["src"], ...off } } }, untouched],
	["an application config that includes templates", { configs: { "tsconfig.json": { include: ["src/**/*.ts", "src/**/*.html"], ...off } } }, untouched],
	["an application config that includes TypeScript files", { configs: { "tsconfig.json": { include: ["src/**/*.ts"], ...off } } }, strict],
	["a referenced config that includes every file", { configs: { "tsconfig.json": solution, "tsconfig.app.json": { extends: "./tsconfig.json", include: ["src/**/*"] } } }, untouched],
	["a component with an inline template", { configs: { "src/badge.ts": badge('template: "<b>badge</b>"') } }, strict],
	["typeCheckHostBindings in the application", { angular: { strictTemplates: false, typeCheckHostBindings: true } }, untouched],
	["TypeScript 5.5", { installed: { typescript: "5.5.4" } }, untouched],
	["@angular/core 21, for which the language service turns an absent strictTemplates off", core21, untouched],
	["@angular/core 21 and a root config that turns strictTemplates on", { ...core21, ...strictRoot }, strict],
	["language service 21.2.6, which checks strictly only when asked", release21, untouched],
	["language service 21.2.6 and a root config that turns strictTemplates on", { ...release21, ...strictRoot }, strict],
	["language service 21.2.6, such a root config, and fullTemplateTypeCheck off", { ...release21, ...strictRoot, angular: { strictTemplates: false, fullTemplateTypeCheck: false } }, untouched],
];

for (const [change, setup, outcome] of withoutScope) {
	test(`with ${change}, a template of an application that turns strictTemplates off ${outcome.title}`, options, (t) => opensCard(t, { angular: strictOff, ...setup }, outcome));
}

// The stand-in suggests strict templates here, and no config file says so.
const refusedAfterOpen = { languageService: "22.0.0", angular: {} };

test("after one template is opened as before, the next one under the same config gets no component", options, async (t) => {
	const editor = await start(t, refusedAfterOpen);
	editor.open("card.html", "html");
	await eventually(editor.closed, ["card.ts"]);
	editor.open("list.html", "html");

	assert.deepEqual(
		(await editor.serverHas()).map(([name, , , config]) => [name, config]),
		[
			["card.html", editor.config()],
			["list.html", editor.config()],
		],
	);
	assert.deepEqual(await editor.closed(), ["card.ts"]);
	assert.deepEqual(await editor.diagnosed(), ["card.html", "list.html"]);
});

test("templates opened in one burst are opened as before, and only a component that the editor has open stays open", options, async (t) => {
	const editor = await start(t, refusedAfterOpen);
	editor.open("card.ts", "typescript");
	editor.open("card.html", "html");
	editor.open("list.html", "html");

	await eventually(editor.closed, ["list.ts"]);
	assert.deepEqual(
		(await editor.serverHas()).map(([name, , , config]) => [name, config]),
		[
			["card.ts", editor.config()],
			["card.html", editor.config()],
			["list.html", editor.config()],
		],
	);
	assert.deepEqual(await editor.diagnosed(), ["card.ts", "card.html", "list.html"]);
});

test("diagnostics of a component that arrive after the relay closed it stay in the relay", options, async (t) => {
	const editor = await start(t, { ...refusedAfterOpen, lateDiagnostics: true });
	editor.open("card.ts", "typescript");
	editor.open("card.html", "html");
	editor.open("list.html", "html");
	await eventually(editor.closed, ["list.ts"]);
	await editor.client.request("fake/flush");

	assert.deepEqual(await editor.diagnosed(), ["card.ts", "card.html", "list.html"]);
});

test("diagnostics of a component that arrive after the editor closed its template stay in the relay", options, async (t) => {
	const editor = await start(t, { lateDiagnostics: true });
	editor.open("card.html", "html");
	editor.close("card.html");
	await eventually(editor.closed, ["card.html", "card.ts"]);
	await editor.client.request("fake/flush");

	assert.deepEqual(await editor.diagnosed(), ["card.html"]);
});

test("under configs that turn strictTemplates off, only a component that the editor has open reaches ngserver", options, async (t) => {
	const editor = await start(t, { angular: strictOff, root: off });
	editor.open("card.ts", "typescript");
	editor.open("card.html", "html");
	editor.open("list.html", "html");

	assert.deepEqual(
		(await editor.serverHas()).map(([name, , , config]) => [name, config]),
		[
			["card.ts", editor.config()],
			["card.html", editor.config()],
			["list.html", editor.config()],
		],
	);
	assert.deepEqual(await editor.closed(), []);
	assert.deepEqual(await editor.diagnosed(), ["card.ts", "card.html", "list.html"]);
	editor.close("card.ts");
	assert.deepEqual(await editor.closed(), ["card.ts"]);
});

test("the component follows the file on disk until the editor opens it, and again after the editor closes it", options, async (t) => {
	const editor = await start(t);
	editor.open("card.html", "html");
	await editor.serverHas();

	writeFileSync(editor.file("card.ts"), "export class Card {}\n");
	await eventually(async () => (await editor.serverHas())[0][2], "export class Card {}\n");

	editor.open("card.ts", "typescript", "export class Card { unsaved = true }\n");
	assert.equal((await editor.serverHas())[0][2], "export class Card { unsaved = true }\n");
	assert.deepEqual(await editor.diagnosed(), ["card.html", "card.ts"]);
	writeFileSync(editor.file("card.ts"), "export class Card { saved = true }\n");
	await delay(1_500);
	assert.equal((await editor.serverHas())[0][2], "export class Card { unsaved = true }\n");

	editor.close("card.ts");
	assert.deepEqual(
		(await editor.serverHas()).map(([name, , text]) => [name, text]),
		[
			["card.ts", "export class Card { saved = true }\n"],
			["card.html", template],
		],
	);
	assert.deepEqual(await editor.closed(), []);
	assert.deepEqual(await editor.diagnosed(), ["card.html", "card.ts"]);
});

test("the component closes after its template, unless the editor has it open", options, async (t) => {
	const editor = await start(t);
	editor.open("card.html", "html");
	editor.close("card.html");
	assert.deepEqual(await editor.serverHas(), []);
	assert.deepEqual(await editor.closed(), ["card.html", "card.ts"]);

	editor.open("card.ts", "typescript");
	editor.open("card.html", "html");
	editor.close("card.html");
	assert.deepEqual(
		(await editor.serverHas()).map(([name]) => name),
		["card.ts"],
	);
	assert.deepEqual(await editor.closed(), ["card.html", "card.ts", "card.html"]);
});

test("closing a file that is no template leaves the component of an open template open", options, async (t) => {
	const editor = await start(t);
	editor.open("card.html", "html");
	editor.open("cards.css", "css", "p {}\n");
	editor.close("cards.css");

	assert.deepEqual(
		(await editor.serverHas()).map(([name]) => name),
		["card.ts", "card.html"],
	);
	assert.deepEqual(await editor.closed(), ["cards.css"]);
});

test("diagnostics that ngserver reports under its own spelling of a URI stay in the relay for a held component", options, async (t) => {
	const editor = await start(t, { folder: "@scope" });
	editor.open("card.html", "html");
	assert.deepEqual(await editor.diagnosed(), ["card.html"]);

	editor.open("card.ts", "typescript");
	assert.deepEqual(await editor.diagnosed(), ["card.html", "card.ts"]);
});

test("a component that is deleted is closed", options, async (t) => {
	const editor = await start(t);
	editor.open("card.html", "html");
	await editor.serverHas();

	rmSync(editor.file("card.ts"));
	await eventually(async () => (await editor.serverHas()).map(([name]) => name), ["card.html"]);
});

test("a TypeScript whose openClientFile takes other parameters gets every template as before", options, async (t) => {
	const editor = await start(t, { typescript: "three-parameters" });
	editor.open("card.html", "html");

	assert.deepEqual(await editor.serverHas(), [["card.html", "html", template, editor.config()]]);
});

test("a TypeScript that searches above the project root gets the next template as before", options, async (t) => {
	const editor = await start(t, { typescript: "unbounded" });
	editor.open("card.html", "html");
	await editor.serverHas();
	editor.open("list.html", "html");

	assert.deepEqual(
		(await editor.serverHas()).map(([name, , , config]) => [name, config]),
		[
			["card.ts", editor.config()],
			["card.html", editor.config()],
			["list.html", editor.config()],
		],
	);
});

test("with --tsdk every template is opened as before", options, async (t) => {
	const editor = await start(t, { args: ["--tsdk", "node_modules/typescript/lib"] });
	editor.open("card.html", "html");

	assert.deepEqual(await editor.serverHas(), [["card.html", "html", template, editor.config()]]);
});
