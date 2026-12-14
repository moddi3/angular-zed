import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, position, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const live = join(import.meta.dirname, "../../.cache/live");
const workDir = join(live, "server");
const project = join(live, "ng22");
// A project that brings its own language service, so ngserver runs the compiler of Angular 21.
const angular21 = join(import.meta.dirname, "../../.cache/live-angular21");

const run = (command, args, cwd) =>
	execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "pipe"], timeout: 300_000, env: { ...process.env, NG_CLI_ANALYTICS: "false" } });

function buildOnce(folder, build) {
	if (existsSync(folder)) return;
	const partial = `${folder}.partial`;
	rmSync(partial, { recursive: true, force: true });
	mkdirSync(partial, { recursive: true });
	build(partial);
	renameSync(partial, folder);
}

function buildLiveProject(partial) {
	mkdirSync(join(partial, "server"));
	writeFileSync(join(partial, "server", "package.json"), '{"private":true}');
	run("npm", ["install", "--no-audit", "--no-fund", "@angular/language-server@22.3.2"], join(partial, "server"));
	run("npx", ["-y", "@angular/cli@22.3.0", "new", "ng22", "--defaults", "--skip-git", "--ssr=false", "--style=css", "--routing=false", "--package-manager=npm", "--interactive=false", "--ai-config=none"], partial);
	cpSync(join(import.meta.dirname, "fixtures", "bench"), join(partial, "ng22", "src", "app", "bench"), { recursive: true });
}

function buildAngular21(partial) {
	writeFileSync(join(partial, "package.json"), '{"private":true}');
	run("npm", ["install", "--no-audit", "--no-fund", "@angular/core@21.2.6", "@angular/compiler@21.2.6", "@angular/language-service@21.2.6", "typescript@5.9.3", "rxjs@7.8.2", "tslib@2.8.1"], partial);
}

// The packages of Angular 21 without its language service, so ngserver runs the one it comes with.
const angular21Alone = mkdtempSync(join(tmpdir(), "angular-zed-angular21-"));
after(() => rmSync(angular21Alone, { recursive: true, force: true }));

function linkWithoutLanguageService() {
	const from = join(angular21, "node_modules");
	const to = join(angular21Alone, "node_modules");
	mkdirSync(join(to, "@angular"), { recursive: true });
	for (const name of readdirSync(from)) if (!name.startsWith(".") && name !== "@angular") symlinkSync(join(from, name), join(to, name));
	for (const name of readdirSync(join(from, "@angular"))) if (name !== "language-service") symlinkSync(join(from, "@angular", name), join(to, "@angular", name));
}

// The environment of a launcher under the `template_project_scope` and `template_edit_reuse` settings.
function settings({ scope = true, reuse = true } = {}) {
	const { ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE: inheritedScope, ANGULAR_ZED_TEMPLATE_EDIT_REUSE: inheritedReuse, ...env } = process.env;
	if (!scope) env.ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE = "0";
	if (!reuse) env.ANGULAR_ZED_TEMPLATE_EDIT_REUSE = "0";
	return env;
}
const scopeOff = settings({ scope: false });

before(() => {
	buildOnce(live, buildLiveProject);
	buildOnce(angular21, buildAngular21);
	linkWithoutLanguageService();
});

test("ngserver's list for a word answers the characters typed while it was computing", { timeout: 120_000 }, async (t) => {
	const template = join(project, "src/app/bench/named-card.html");
	const document = { uri: uri(template) };
	const text = `${readFileSync(template, "utf8")}<p>{{  }}</p>\n`;
	const line = text.split("\n").length - 2;
	const client = new Client(process.execPath, [launcher, project, workDir], { cwd: project, env: settings() });
	t.after(() => client.kill());

	await client.initialize(project);
	client.notify("textDocument/didOpen", { textDocument: { ...document, languageId: "html", version: 1, text } });
	await client.notification("textDocument/publishDiagnostics", (params) => params.uri === document.uri && params.diagnostics.length > 0, 60_000);

	let version = 1;
	let character = 6;
	const complete = () => {
		const id = client.nextId;
		const answer = client.request("textDocument/completion", { textDocument: document, position: { line, character } }, 60_000);
		return { id, answer: answer.catch((error) => error) };
	};
	const typed = [];
	for (const letter of "use") {
		if (typed.length > 0) client.notify("$/cancelRequest", { id: typed.at(-1).id });
		const range = { start: { line, character }, end: { line, character } };
		client.notify("textDocument/didChange", { textDocument: { ...document, version: ++version }, contentChanges: [{ range, text: letter }] });
		character += 1;
		typed.push(complete());
	}
	const [, superseded, last] = await Promise.all(typed.map((request) => request.answer));
	assert.deepEqual([superseded.code, superseded.message], [-32800, "Request cancelled"]);
	const user = last.find((item) => item.label === "user");
	assert.deepEqual(user.textEdit.range, { start: { line, character: 6 }, end: { line, character: 9 } });

	client.notify("workspace/didChangeConfiguration", { settings: {} });
	assert.deepEqual(last, await complete().answer);
	const resolved = await client.request("completionItem/resolve", user);
	assert.match(resolved.detail, /NamedCard\.user: BenchUser/);
	assert.equal((await client.shutdown()).code, 0);
});

// What ngserver answers on a template of the `ng new` project that is opened before its component:
// the diagnostics of the template, and a definition and a hover in it.
async function answersOfNamedCard(t, env) {
	const template = join(project, "src/app/bench/named-card.html");
	const component = join(project, "src/app/bench/named-card.ts");
	const text = readFileSync(template, "utf8");
	const client = new Client(process.execPath, [launcher, project, workDir, "--logToConsole"], { cwd: project, env });
	t.after(() => client.kill());

	await client.initialize(project);
	client.open(template, "html");
	const { diagnostics } = await client.notification(
		"textDocument/publishDiagnostics",
		(params) => params.uri === uri(template) && params.diagnostics.some((d) => d.message.includes("'missingField'")),
		60_000,
	);

	const definition = await client.request("textDocument/definition", {
		textDocument: { uri: uri(template) },
		position: position(text, "user.name", 1),
	});
	assert.ok([definition].flat().some((link) => (link.targetUri ?? link.uri) === uri(component)));

	const hover = await client.request("textDocument/hover", {
		textDocument: { uri: uri(template) },
		position: position(text, "user.name", 6),
	});
	assert.match(JSON.stringify(hover.contents), /BenchUser\.name: string/);

	const plan = JSON.parse(/^\[angular-zed\] launch plan: (.*)$/m.exec(client.stderr)[1]);
	const logs = client.notifications.filter((n) => n.method === "window/logMessage").map((n) => n.params.message);
	assert.ok(logs.includes(`Imported typescript/lib/tsserverlibrary is version ${plan.typescript.version}.`));
	const languageServiceRoot = realpathSync(plan.languageService.from === "project" ? project : workDir);
	assert.ok(logs.some((m) => m.startsWith(`Using @angular/language-service v${plan.languageService.version} from ${languageServiceRoot}/`)));

	assert.equal((await client.shutdown()).code, 0);
	return { diagnostics, definition, hover };
}

test("ngserver answers on a template opened before its component, and the same with template_project_scope off", { timeout: 120_000 }, async (t) => {
	assert.deepEqual(await answersOfNamedCard(t, settings()), await answersOfNamedCard(t, scopeOff));
});

const cardTemplate = '<x-badge [count]="label" />\n@if (label) {\n\t<b>{{ label }}</b>\n}\n';
// A component with an inline template. The block of the template holds an error, which only a check of template bodies reports.
const badgeSource =
	'import { Component, input } from "@angular/core";\n\n@Component({ selector: "x-badge", template: "@if (count()) {<b>{{ count().missing }}</b>}" })\nexport class Badge {\n\treadonly count = input(0);\n}\n';

// Two applications under a root config that has no `files` or `include`, so the root config includes every template
// that its `exclude` leaves. `root` and `app` are their Angular options. An application's options reach its project
// along two `extends`, one of them a list. With `fromPackage` they come from a package that the list names.
function buildMonorepo(dependencies, { root, app, fromPackage = false, exclude }) {
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "angular-zed-monorepo-")));
	const write = (path, content) => {
		mkdirSync(dirname(join(workspace, path)), { recursive: true });
		writeFileSync(join(workspace, path), typeof content === "string" ? content : JSON.stringify(content));
	};
	symlinkSync(join(dependencies, "node_modules"), join(workspace, "node_modules"));
	const compilerOptions = { strict: true, experimentalDecorators: true, target: "ES2022", module: "preserve", moduleResolution: "bundler", skipLibCheck: true };
	write("tsconfig.json", { compilerOptions, angularCompilerOptions: root, exclude });
	for (const name of ["shop", "admin"]) {
		write(`apps/${name}/tsconfig.angular.json`, fromPackage ? { extends: "shared-config/tsconfig.json" } : { angularCompilerOptions: app });
		if (fromPackage) write(`apps/${name}/node_modules/shared-config/tsconfig.json`, { angularCompilerOptions: app });
		write(`apps/${name}/tsconfig.json`, { extends: ["./tsconfig.angular.json"], compilerOptions, files: [], references: [{ path: "./tsconfig.app.json" }] });
		write(`apps/${name}/tsconfig.app.json`, { extends: "./tsconfig.json", compilerOptions: { types: [] }, include: ["src/**/*.ts"] });
		write(`apps/${name}/src/badge.ts`, badgeSource);
		write(
			`apps/${name}/src/card.ts`,
			'import { Component } from "@angular/core";\nimport { Badge } from "./badge";\n\n@Component({ selector: "x-card", imports: [Badge], templateUrl: "./card.html" })\nexport class Card {\n\tlabel = "card";\n}\n',
		);
		write(`apps/${name}/src/card.html`, cardTemplate);
	}
	return workspace;
}

// An editor on such a monorepo. `loaded` lists the configs whose projects tsserver has created, in order.
function openMonorepo(t, dependencies, options, { args = [], env = settings() } = {}) {
	const workspace = buildMonorepo(dependencies, options);
	const log = join(workspace, "tsserver.log");
	const client = new Client(process.execPath, [launcher, workspace, workDir, "--logFile", log, "--logVerbosity", "normal", ...args], { cwd: workspace, env });
	t.after(() => {
		client.kill();
		rmSync(workspace, { recursive: true, force: true });
	});
	const card = (name, extension) => join(workspace, "apps", name, `src/card.${extension}`);
	const badge = (name) => join(workspace, "apps", name, "src/badge.ts");
	// What hover and definition answer on the identifier that follows `{{ ` in a file.
	const inside = async (file, text, needle) => {
		const at = { textDocument: { uri: uri(file) }, position: position(text, needle, 4) };
		const hover = await client.request("textDocument/hover", at, 60_000);
		const definition = await client.request("textDocument/definition", at, 60_000);
		return { hover: JSON.stringify(hover?.contents ?? null), definition: [definition ?? []].flat().map((link) => link.targetUri ?? link.uri) };
	};
	return {
		client,
		workspace,
		card,
		badge,
		loaded: () => [...readFileSync(log, "utf8").matchAll(/Creating ConfiguredProject: (\S+),/g)].map(([, config]) => config.slice(workspace.length + 1)),
		// The answers on `label` inside the `@if` block of an application's template.
		insideBlock: (name) => inside(card(name, "html"), cardTemplate, "{{ label"),
		// The answers on `count` inside the `@if` block of the inline template of an application's badge.
		insideInlineBlock: (name) => inside(badge(name), badgeSource, "{{ count"),
	};
}

test("a template in a monorepo is checked by its application's config, and its project stays loaded", { timeout: 120_000 }, async (t) => {
	const { client, workspace, card, loaded, insideBlock } = openMonorepo(t, project, { root: { strictTemplates: false }, app: { strictTemplates: true } });
	const strictError = (name) =>
		client.notification(
			"textDocument/publishDiagnostics",
			(params) => params.uri === uri(card(name, "html")) && params.diagnostics.some((d) => d.message.includes("'string' is not assignable to type 'number'")),
			60_000,
		);

	await client.initialize(workspace);
	client.open(card("shop", "html"), "html");
	await strictError("shop");
	assert.deepEqual((await insideBlock("shop")).definition, [uri(card("shop", "ts"))]);

	client.open(card("admin", "html"), "html");
	await strictError("admin");
	assert.deepEqual((await insideBlock("shop")).definition, [uri(card("shop", "ts"))]);

	const reported = client.notifications.filter((n) => n.method === "textDocument/publishDiagnostics").map((n) => n.params.uri);
	assert.deepEqual([...new Set(reported)].sort(), [uri(card("admin", "html")), uri(card("shop", "html"))]);
	assert.deepEqual(loaded(), ["apps/shop/tsconfig.json", "apps/shop/tsconfig.app.json", "apps/admin/tsconfig.json", "apps/admin/tsconfig.app.json"]);
	assert.equal((await client.shutdown()).code, 0);
});

const strictOff = { strictTemplates: false };
const hostBindings = { strictTemplates: false, typeCheckHostBindings: true };
const applicationOnly = ["apps/shop/tsconfig.json", "apps/shop/tsconfig.app.json"];
// The projects that tsserver creates for the first template of an application, by what the launcher does with the template.
const outcomes = {
	scoped: { title: "is served from its application's project", loaded: applicationOnly },
	refusedFromConfigs: { title: "stays on the root config, and its component's project is never loaded", loaded: ["apps/shop/tsconfig.json", "tsconfig.json"] },
	refusedAfterOpen: { title: "stays on the root config, after its component's project was loaded", loaded: [...applicationOnly, "tsconfig.json"] },
};
const angular22 = { angular: 22, dependencies: () => project, languageService: "22.3.2", root: {} };
const angular21Strict = { angular: 21, dependencies: () => angular21, languageService: "21.2.6", root: { strictTemplates: true } };
const angular21Alone22 = { angular: 21, dependencies: () => angular21Alone, languageService: "22.3.2", root: { strictTemplates: true } };
const forced = ["--forceStrictTemplates"];
// Each root config here checks templates strictly, and each application has a component with an inline template.
// An application that turns `strictTemplates` off is told to check strictly too. It stays on the root config when
// its options come from a package, when it sets `typeCheckHostBindings`, or when the root config excludes by a wildcard.
// [Angular with its language service and the options of the root config, Angular options of the application, whether they come from a package, ngserver flags, outcome, `exclude` of the root config]
const cases = [
	[angular22, strictOff, false, [], "scoped"],
	[angular22, strictOff, false, [], "scoped", ["dist", "node_modules"]],
	[angular22, strictOff, false, [], "refusedFromConfigs", ["**/*.spec.ts"]],
	[angular22, hostBindings, false, [], "refusedFromConfigs"],
	[angular22, strictOff, false, forced, "scoped"],
	[angular22, strictOff, true, [], "refusedAfterOpen"],
	[angular22, strictOff, true, forced, "scoped"],
	[angular22, {}, false, [], "scoped"],
	[angular22, {}, true, [], "scoped"],
	[angular21Strict, { fullTemplateTypeCheck: true, strictTemplates: false }, false, [], "scoped"],
	[angular21Strict, strictOff, false, [], "scoped"],
	[angular21Strict, hostBindings, false, [], "refusedFromConfigs"],
	[angular21Strict, strictOff, false, forced, "scoped"],
	[angular21Alone22, strictOff, false, [], "scoped"],
	[angular21Alone22, { fullTemplateTypeCheck: true }, false, [], "refusedAfterOpen"],
	[angular21Alone22, { strictTemplates: true }, false, [], "scoped"],
];

// Opens the template of one application and asks inside its `@if` block. Returns the projects that tsserver created.
async function firstTemplate(t, { dependencies, languageService, root }, application, editorOptions) {
	const { client, workspace, card, loaded, insideBlock } = openMonorepo(t, dependencies(), { root, ...application }, editorOptions);

	await client.initialize(workspace);
	client.open(card("shop", "html"), "html");
	const answers = await insideBlock("shop");

	assert.match(answers.hover, /Card\.label: string/);
	assert.deepEqual(answers.definition, [uri(card("shop", "ts"))]);
	assert.equal(JSON.parse(/^\[angular-zed\] launch plan: (.*)$/m.exec(client.stderr)[1]).languageService.version, languageService);
	const created = loaded();
	assert.equal((await client.shutdown()).code, 0);
	return created;
}

for (const [layout, app, fromPackage, args, outcome, exclude] of cases) {
	const flags = args.length ? ` and ${args.join(" ")}` : "";
	const source = fromPackage ? " from a package" : "";
	const excluded = exclude ? ` below a root config that excludes ${JSON.stringify(exclude)}` : "";
	const { title, loaded } = outcomes[outcome];
	test(`Angular ${layout.angular} under language service ${layout.languageService} with ${JSON.stringify(app)}${source}${flags}${excluded}: a template ${title} and answers inside a block`, { timeout: 120_000 }, async (t) => {
		assert.deepEqual(await firstTemplate(t, layout, { app, fromPackage, exclude }, { args }), loaded);
	});
}

// What ngserver answers in an application that is told to check strictly. `external` holds the diagnostics of
// a component and of its template, and hover and definition inside a block of the template. `inline` holds the same
// for a component with an inline template. The components are opened first, so the project of the application
// exists before the template does.
async function answersOfShop(t, env) {
	const { client, workspace, card, badge, loaded, insideBlock, insideInlineBlock } = openMonorepo(t, project, { root: {}, app: strictOff, exclude: ["node_modules"] }, { env });
	const diagnosticsOf = async (file, some) => {
		const published = await client.notification("textDocument/publishDiagnostics", (params) => params.uri === uri(file) && some(params.diagnostics), 60_000);
		return published.diagnostics.map(({ range, code, message }) => ({ range, code, message }));
	};
	const inWorkspace = ({ hover, definition }) => ({ hover, definition: definition.map((target) => target.slice(uri(workspace).length)) });

	await client.initialize(workspace);
	client.open(card("shop", "ts"), "typescript");
	const component = await diagnosticsOf(card("shop", "ts"), () => true);
	client.open(badge("shop"), "typescript");
	const inlineComponent = await diagnosticsOf(badge("shop"), () => true);
	client.open(card("shop", "html"), "html");
	const template = await diagnosticsOf(card("shop", "html"), (diagnostics) => diagnostics.length > 0);
	const external = { component, template, ...inWorkspace(await insideBlock("shop")) };
	const inline = { diagnostics: inlineComponent.map(({ message }) => message), ...inWorkspace(await insideInlineBlock("shop")) };
	const created = loaded();
	assert.equal((await client.shutdown()).code, 0);
	return { created, external, inline };
}

test("an application that is told to check strictly answers in an external template as without the setting, and checks an inline template strictly", { timeout: 120_000 }, async (t) => {
	const without = await answersOfShop(t, scopeOff);
	const withSetting = await answersOfShop(t, settings());

	assert.match(without.external.template[0].message, /'string' is not assignable to type 'number'/);
	assert.deepEqual(withSetting.external, without.external);
	assert.deepEqual(without.inline, { diagnostics: [], hover: "null", definition: [] });
	assert.deepEqual(withSetting.inline.diagnostics, ["Property 'missing' does not exist on type 'number'."]);
	assert.match(withSetting.inline.hover, /Badge\.count: InputSignal/);
	assert.deepEqual(withSetting.inline.definition, ["/apps/shop/src/badge.ts"]);
	assert.deepEqual(without.created, [...applicationOnly, "tsconfig.json"]);
	assert.deepEqual(withSetting.created, applicationOnly);
});

test("under an application that stays on the root config, a template creates the projects it creates without the setting", { timeout: 120_000 }, async (t) => {
	const without = await firstTemplate(t, angular22, { app: hostBindings }, { env: scopeOff });
	const withSetting = await firstTemplate(t, angular22, { app: hostBindings }, { env: settings() });

	assert.deepEqual(withSetting, without);
});

// ngserver publishes diagnostics only for open files, and publishes nothing when a file closes.
// With the scope the editor must see the same for a component, whether or not the relay keeps it open in ngserver.
for (const [mode, env] of [
	["without the scope", scopeOff],
	["with the scope", settings()],
]) {
	test(`${mode}, a component gets diagnostics only while the editor has it open`, { timeout: 120_000 }, async (t) => {
		const { client, workspace, card } = openMonorepo(t, project, { root: {}, app: {} }, { env });
		const html = { uri: uri(card("shop", "html")) };
		const component = uri(card("shop", "ts"));
		const forComponent = () => client.notifications.filter((n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === component).length;
		const templateError = (word) =>
			client.notification("textDocument/publishDiagnostics", (params) => params.uri === html.uri && params.diagnostics.some((d) => d.message.includes(`'${word}'`)), 60_000);
		let version = 1;
		const type = (word) => {
			const end = { line: 4, character: 0 };
			client.notify("textDocument/didChange", { textDocument: { ...html, version: ++version }, contentChanges: [{ range: { start: end, end }, text: `{{ ${word} }}\n` }] });
			return templateError(word);
		};

		await client.initialize(workspace);
		client.open(card("shop", "html"), "html");
		await type("beforeOpen");
		assert.equal(forComponent(), 0);

		// ngserver computes diagnostics 300 ms after the last change, so each wait below lets one round finish.
		client.open(card("shop", "ts"), "typescript");
		await client.notification("textDocument/publishDiagnostics", (params) => params.uri === component, 60_000);
		await delay(1_000);
		const whileOpen = forComponent();
		client.notify("textDocument/didClose", { textDocument: { uri: component } });
		await delay(1_000);
		await type("afterClose");
		await delay(1_000);

		assert.ok(whileOpen > 0);
		assert.equal(forComponent(), whileOpen);
		assert.equal((await client.shutdown()).code, 0);
	});
}

// Opens the template of one application, adds a line to it, and asks about that line.
// Returns the answer and the phases that the language service logged for its requests after the edit.
// `files` are more files of the workspace, by path.
async function editTemplate(t, dependencies, { reuse = true, scope = true, files = {} } = {}) {
	const workspace = buildMonorepo(dependencies, { root: { strictTemplates: true }, app: {} });
	for (const [path, text] of Object.entries(files)) writeFileSync(join(workspace, path), text);
	const log = join(workspace, "tsserver.log");
	const client = new Client(process.execPath, [launcher, workspace, workDir, "--logFile", log, "--logVerbosity", "verbose"], { cwd: workspace, env: settings({ reuse, scope }) });
	t.after(() => {
		client.kill();
		rmSync(workspace, { recursive: true, force: true });
	});
	const html = { uri: uri(join(workspace, "apps/shop/src/card.html")) };
	const reports = (text) => client.notification("textDocument/publishDiagnostics", (params) => params.uri === html.uri && params.diagnostics.some((d) => d.message.includes(text)), 60_000);

	await client.initialize(workspace);
	client.open(join(workspace, "apps/shop/src/card.html"), "html");
	await reports("'string' is not assignable to type 'number'");
	const logged = readFileSync(log, "utf8").length;
	const end = { line: 4, character: 0 };
	client.notify("textDocument/didChange", { textDocument: { ...html, version: 2 }, contentChanges: [{ range: { start: end, end }, text: "{{ label.missingMember }}\n" }] });
	await reports("'missingMember'");
	const hover = await client.request("textDocument/hover", { textDocument: html, position: { line: 4, character: 4 } }, 60_000);
	const { version } = JSON.parse(/^\[angular-zed\] launch plan: (.*)$/m.exec(client.stderr)[1]).languageService;
	assert.equal((await client.shutdown()).code, 0);
	const requests = [...readFileSync(log, "utf8").slice(logged).matchAll(/LanguageService#\w+: (\{.*\})$/gm)];
	return { hover: JSON.stringify(hover.contents), version, phases: requests.flatMap(([, perf]) => Object.keys(JSON.parse(perf).phases)) };
}

// The compiler marks the analysis of a file as failed for an import that resolves to nothing, and reports nothing.
const brokenImport = {
	"apps/admin/src/broken.module.ts":
		'import { NgModule } from "@angular/core";\nimport { MissingService } from "./missing.service";\n\n@NgModule({ providers: [MissingService] })\nexport class BrokenModule {}\n',
};
// It marks the file of a component whose template does not exist as well, and reports that template.
const missingTemplate = {
	"apps/admin/src/late.ts": 'import { Component } from "@angular/core";\n\n@Component({ selector: "x-late", templateUrl: "./late.html" })\nexport class Late {}\n',
};

// The language service logs the phase `Analysis` when the Angular compiler analyzes the program,
// and `ResourceUpdate` when the compiler reads a changed template again and keeps its analysis.
for (const [languageService, dependencies] of [
	["22.3.2", () => project],
	["21.2.6", () => angular21],
]) {
	for (const scope of [true, false]) {
		const state = scope ? "" : " with template_project_scope off";
		test(`under language service ${languageService}${state}, an edit of a template is checked without a new analysis of the program`, { timeout: 120_000 }, async (t) => {
			const { hover, version, phases } = await editTemplate(t, dependencies(), { scope });

			assert.equal(version, languageService);
			assert.match(hover, /Card\.label: string/);
			assert.ok(phases.includes("ResourceUpdate"));
			assert.ok(!phases.includes("Analysis"));
		});
	}

	// With template_project_scope on, the program of the edited template leaves out the other application.
	test(`under language service ${languageService} with template_project_scope off, an edit of a template is checked without a new analysis while another application imports a class from a file that does not exist`, { timeout: 120_000 }, async (t) => {
		const { hover, version, phases } = await editTemplate(t, dependencies(), { scope: false, files: brokenImport });

		assert.equal(version, languageService);
		assert.match(hover, /Card\.label: string/);
		assert.ok(phases.includes("ResourceUpdate"));
		assert.ok(!phases.includes("Analysis"));
	});

	test(`under language service ${languageService} with template_project_scope off, an edit of a template makes the compiler analyze the program again while a component of another application names a template that does not exist`, { timeout: 120_000 }, async (t) => {
		const { hover, version, phases } = await editTemplate(t, dependencies(), { scope: false, files: missingTemplate });

		assert.equal(version, languageService);
		assert.match(hover, /Card\.label: string/);
		assert.ok(phases.includes("Analysis"));
		assert.ok(!phases.includes("ResourceUpdate"));
	});

	test(`under language service ${languageService} with template_edit_reuse off, an edit of a template makes the compiler analyze the program again`, { timeout: 120_000 }, async (t) => {
		const { hover, version, phases } = await editTemplate(t, dependencies(), { reuse: false });

		assert.equal(version, languageService);
		assert.match(hover, /Card\.label: string/);
		assert.ok(phases.includes("Analysis"));
		assert.ok(!phases.includes("ResourceUpdate"));
	});
}

// Edits the buffers of `app.html` and `app.config.ts` of the live project, with the component open as well.
// A step is `{ template }` or `{ config }`, the text to put after the file's own. Returns for each step, once
// ngserver is idle, the diagnostics of the three files and the hover and the completion list at `probe` in the template.
async function editAppTemplate(t, reuse, start, steps, probe) {
	const client = new Client(process.execPath, [launcher, project, workDir], { cwd: project, env: settings({ reuse }) });
	t.after(() => client.kill());
	const files = { component: join(project, "src/app/app.ts"), config: join(project, "src/app/app.config.ts"), template: join(project, "src/app/app.html") };
	const source = { config: readFileSync(files.config, "utf8"), template: readFileSync(files.template, "utf8") };
	const published = (file) => client.notifications.findLast((message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === uri(file))?.params.diagnostics.map((diagnostic) => diagnostic.message) ?? [];
	// ngserver answers an unknown request in its turn, so a late answer means that it was busy.
	const idle = async () => {
		let seen = client.notifications.length;
		for (let since = performance.now(); performance.now() - since < 1500; await delay(100)) {
			const asked = performance.now();
			await client.request("test/ping", null, 60_000).catch(() => {});
			if (performance.now() - asked > 150 || client.notifications.length !== seen) [seen, since] = [client.notifications.length, performance.now()];
		}
	};
	const snapshot = async (text) => {
		await idle();
		const at = { textDocument: { uri: uri(files.template) }, position: position(text, probe, 1) };
		const hover = await client.request("textDocument/hover", at, 60_000);
		const items = await client.request("textDocument/completion", { ...at, context: { triggerKind: 1 } }, 60_000);
		return { component: published(files.component), config: published(files.config), template: published(files.template), hover: JSON.stringify(hover?.contents ?? null), items: (items?.items ?? items ?? []).length };
	};

	await client.initialize(project);
	client.open(files.component, "typescript");
	client.open(files.config, "typescript");
	let text = source.template + start;
	client.notify("textDocument/didOpen", { textDocument: { uri: uri(files.template), languageId: "html", version: 1, text } });
	const states = [await snapshot(text)];
	for (const [index, step] of steps.entries()) {
		const [name] = Object.keys(step);
		const next = source[name] + step[name];
		if (name === "template") text = next;
		client.notify("textDocument/didChange", { textDocument: { uri: uri(files[name]), version: index + 2 }, contentChanges: [{ text: next }] });
		states.push(await snapshot(text));
	}
	assert.equal((await client.shutdown()).code, 0);
	return states;
}

// The compiler reports a named `@defer` block of a component without `deferredImports` when it resolves the component,
// from the template. ngserver checks a component again after an edit of another TypeScript file.
const NAME_OF_DEFER_BLOCK = /'name' parameter can only be used/;
const NAMED_BLOCK = "\n@defer (name gateBlock) {\n\t<p>gate</p>\n}\n";
const PLAIN_BLOCK = "\n@defer {\n\t<p>gate</p>\n}\n";

test("a template that loses an error of its component is checked as without template_edit_reuse", { timeout: 240_000 }, async (t) => {
	const steps = [{ template: PLAIN_BLOCK }, { config: "\n// one\n" }, { config: "\n// two\n" }, { template: `${PLAIN_BLOCK}{{ gateMissing }}\n` }];

	const kept = await editAppTemplate(t, true, NAMED_BLOCK, steps, "<p>gate");
	const rebuilt = await editAppTemplate(t, false, NAMED_BLOCK, steps, "<p>gate");

	assert.deepEqual(kept, rebuilt);
	assert.match(kept[1].hover, /HTMLParagraphElement/);
	assert.ok(!kept[3].component.some((message) => NAME_OF_DEFER_BLOCK.test(message)));
	assert.ok(kept[4].template.some((message) => message.includes("gateMissing")));
	assert.ok(kept[4].items > 0);
});

test("a template that gains an error of its component is checked as without template_edit_reuse", { timeout: 240_000 }, async (t) => {
	const steps = [{ template: NAMED_BLOCK }, { config: "\n// one\n" }, { template: `${NAMED_BLOCK}{{ gateMissing }}\n` }, { config: "\n// two\n" }];

	const kept = await editAppTemplate(t, true, PLAIN_BLOCK, steps, "<p>gate");
	const rebuilt = await editAppTemplate(t, false, PLAIN_BLOCK, steps, "<p>gate");

	assert.deepEqual(kept, rebuilt);
	assert.ok(kept[2].component.some((message) => NAME_OF_DEFER_BLOCK.test(message)));
	assert.ok(kept[4].component.some((message) => NAME_OF_DEFER_BLOCK.test(message)));
});
