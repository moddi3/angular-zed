import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { planLaunch } from "../../launcher/launcher.mjs";
import { Client } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const fixtures = join(import.meta.dirname, "fixtures");
// The launcher writes into its work directory, and a test installs a language service in its project, so both are copies.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "angular-zed-reuse-")));
const workDir = join(scratch, "work");
cpSync(join(fixtures, "work"), workDir, { recursive: true });
after(() => rmSync(scratch, { recursive: true, force: true }));
const options = { timeout: 20_000 };
const standIn = readFileSync(join(workDir, "node_modules/@angular/language-service/bundles/language-service.js"), "utf8");
const TEST = "if (this.compiler !== null && program === this.compiler.getCurrentProgram()) {";
let projects = 0;

// An editor on a copy of the `scoped` fixture, served by the fake ngserver and the stand-in for the language service.
// `reuse` and `scope` are the `template_edit_reuse` and `template_project_scope` settings.
// `bundle` installs a language service with that text as its bundle in the project, as release `version`.
// `setup` describes the project that the stand-in compiles, as the fake ngserver documents it.
async function start(t, { reuse = true, scope = true, bundle, version = "22.3.2", setup } = {}) {
	const project = join(scratch, `project-${projects++}`);
	cpSync(join(fixtures, "scoped"), project, { recursive: true });
	if (bundle !== undefined) {
		const installed = join(project, "node_modules/@angular/language-service");
		mkdirSync(join(installed, "bundles"), { recursive: true });
		writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "@angular/language-service", version, main: "./index.js" }));
		writeFileSync(join(installed, "index.js"), "");
		writeFileSync(join(installed, "bundles/language-service.js"), bundle);
	}
	const { ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE: inheritedScope, ANGULAR_ZED_TEMPLATE_EDIT_REUSE: inheritedReuse, ...env } = process.env;
	if (!reuse) env.ANGULAR_ZED_TEMPLATE_EDIT_REUSE = "0";
	if (!scope) env.ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE = "0";
	const client = new Client(process.execPath, [launcher, project, workDir], { env });
	t.after(() => client.kill());
	await client.initialize(project);
	const after = (...changes) => client.request("fake/compilers", { setup, changes });
	return {
		project,
		process: () => client.request("fake/process"),
		// What the compiler holds for the component after each change, as the fake ngserver documents it.
		after,
		// The number of compilers that the language service had built after each change.
		built: async (...changes) => (await after(...changes)).map((step) => step.built),
		bundleAsOnDisk: () => client.request("fake/bundleAsOnDisk"),
	};
}

test("an edit of a template keeps the compiler, which then holds what a new compiler would hold", options, async (t) => {
	const kept = await (await start(t)).after("template <p>one</p>", "template <p>two</p>");
	const rebuilt = await (await start(t, { reuse: false })).after("template <p>one</p>", "template <p>two</p>");

	assert.deepEqual(kept.map((step) => step.built), [1, 1]);
	assert.deepEqual(rebuilt.map((step) => step.built), [2, 3]);
	for (const [index, step] of kept.entries()) {
		const { analyzed, bound, uses, diagnostics } = rebuilt[index];
		assert.deepEqual({ analyzed: step.analyzed, bound: step.bound, uses: step.uses, diagnostics: step.diagnostics }, { analyzed, bound, uses, diagnostics });
	}
	assert.deepEqual(kept[1], { built: 1, analyzed: "<p>two</p>", bound: "<p>two</p>", uses: "<p>two</p>", diagnostics: [], invalidated: ["Card"] });
});

for (const [change, title] of [
	["component", "an edit of a component"],
	["options", "new compiler options"],
	["added", "a program with one more template"],
	["replaced", "a program with another template in the place of one"],
	["structure", "a program that TypeScript built without reusing its structure"],
]) {
	test(`${title} builds a new compiler, also after an edit of a template`, options, async (t) => {
		const editor = await start(t);

		assert.deepEqual(await editor.built(change), [2]);
		assert.deepEqual(await editor.built("template <p>one</p>", change, "template <p>two</p>"), [1, 2, 2]);
	});
}

for (const [phase, mark] of [
	["analysis", "analysis!"],
	["resolve", "resolve!"],
]) {
	test(`a template that fails the ${phase} builds a new compiler, and so does the edit that repairs it`, options, async (t) => {
		const editor = await start(t);

		const [broken, repaired, later] = await editor.after(`template <p>${mark}</p>`, "template <p>one</p>", "template <p>two</p>");

		assert.deepEqual([broken.built, repaired.built, later.built], [2, 3, 3]);
		assert.equal(broken.diagnostics.length, 1);
		assert.deepEqual(repaired.diagnostics, []);
		assert.equal(later.bound, "<p>two</p>");
	});
}

test("a template that changes what its component tells other classes builds a new compiler", options, async (t) => {
	const editor = await start(t);

	assert.deepEqual(await editor.built("template <slot><p>one</p>", "template <slot><p>two</p>", "template <p>three</p>"), [2, 2, 3]);
});

for (const [title, failed, invalidated] of [
	["a component of another file whose decorator names an import that resolves to nothing", "import", ["Card", "List"]],
	["a class without a decorator that extends a class from such an import", "base", ["Card"]],
]) {
	test(`with ${title}, an edit of a template keeps the compiler, which drops the type check of each class that a new compiler would analyze again`, options, async (t) => {
		const editor = await start(t, { setup: { failed } });

		const steps = await editor.after("template <p>one</p>", "template <p>two</p>");

		assert.deepEqual(steps.map((step) => step.built), [1, 1]);
		assert.equal(steps[1].bound, "<p>two</p>");
		assert.deepEqual(steps[1].invalidated, invalidated);
	});
}

for (const [title, setup] of [
	["a project that does not compile in full mode", { mode: "partial" }],
	["a component with deferred imports", { deferred: true }],
	["a file that holds a class which is not resolved", { hidden: true }],
	["a component of another file whose template does not exist", { failed: "template" }],
	["a TypeScript whose programs do not tell how they include their files", { reasons: false }],
]) {
	test(`${title} gets a new compiler for each edit of a template`, options, async (t) => {
		const editor = await start(t, { setup });

		assert.deepEqual(await editor.built("template <p>one</p>", "template <p>two</p>"), [2, 3]);
	});
}

test("a program that did not change keeps the compiler", options, async (t) => {
	const editor = await start(t);

	assert.deepEqual(await editor.built("template <p>one</p>", "template <p>one</p>"), [1, 1]);
	assert.equal(await editor.bundleAsOnDisk(), false);
});

test("with both settings off, ngserver starts as it does without the launcher and builds a compiler for each edit of a template", options, async (t) => {
	const editor = await start(t, { reuse: false, scope: false });

	assert.deepEqual(await editor.process(), {
		execArgv: [],
		argv: planLaunch(editor.project, workDir).plan.ngserverArgs,
		ipc: false,
		env: ["ANGULAR_ZED_TEMPLATE_EDIT_REUSE", "ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE"],
	});
	assert.equal(await editor.bundleAsOnDisk(), true);
	assert.deepEqual(await editor.built("template <p>one</p>", "template <p>two</p>"), [2, 3]);
});

test("with template_project_scope off, the launcher loads itself into ngserver, opens no channel to it, and keeps the compiler for an edit of a template", options, async (t) => {
	const editor = await start(t, { scope: false });

	assert.deepEqual(await editor.process(), {
		execArgv: ["--import", pathToFileURL(launcher).href],
		argv: planLaunch(editor.project, workDir).plan.ngserverArgs,
		ipc: false,
		env: ["ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE"],
	});
	assert.deepEqual(await editor.built("template <p>one</p>", "component", "template <p>two</p>"), [1, 2, 2]);
});

test("the language service of the project gets the same change", options, async (t) => {
	const editor = await start(t, { bundle: standIn });

	assert.deepEqual(await editor.built("template <p>one</p>", "component"), [1, 2]);
});

test("the language service of the oldest release whose answers were compared gets the same change", options, async (t) => {
	const editor = await start(t, { bundle: standIn, version: "17.0.0" });

	assert.deepEqual(await editor.built("template <p>one</p>", "component"), [1, 2]);
});

for (const [title, bundle, version] of [
	["spells its test of the program in another way", standIn.replace(TEST, "if (this.compiler !== null && this.compiler.getCurrentProgram() === program) {")],
	["holds its test of the program twice", `${standIn}\nfunction other() {\n\t${TEST}\n\t}\n}\n`],
	["names the state of a resolved trait in another way", standIn.replace("trait.state !== TraitState.Resolved", "trait.state !== 2")],
	["does not invalidate the type check of a class", standIn.replace("this.compilation.templateTypeChecker.invalidateClass(clazz);", "this.compilation.templateTypeChecker.invalidate(clazz);")],
	["reports deferred imports and names them in another way", `${standIn}\nfunction other(tracker) {\n\treturn tracker.getNonRemovableDeferredImports();\n}\n`],
	["marks a failed analysis in more places than the releases", `${standIn}\nfunction other(graph, file) {\n\tgraph.recordDependencyAnalysisFailure(file);\n\tgraph.recordDependencyAnalysisFailure(file);\n}\n`],
	["is of a release before 17", standIn, "16.2.12"],
	["is of a release after 22", standIn, "23.0.0"],
]) {
	test(`a language service that ${title} runs with the text of its file`, options, async (t) => {
		const editor = await start(t, { bundle, version });

		assert.equal(await editor.bundleAsOnDisk(), true);
		assert.deepEqual(await editor.built("template <p>one</p>", "template <p>two</p>"), [2, 3]);
	});
}
