import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { planLaunch } from "../../launcher/launcher.mjs";

const fixtures = join(import.meta.dirname, "fixtures");
const work = join(fixtures, "work");

function startPlan(project, extraArgs) {
	const outcome = planLaunch(join(fixtures, project), work, extraArgs);
	assert.equal(outcome.kind, "start");
	return outcome.plan;
}

test("a project with TypeScript 6 and the language service supplies both", () => {
	const project = join(fixtures, "ts6");
	const outcome = planLaunch(project, work);
	assert.equal(outcome.kind, "start");
	assert.equal(outcome.entry, join(work, "node_modules/@angular/language-server/index.js"));
	const { ngserverArgs, ...versions } = outcome.plan;
	assert.deepEqual(versions, {
		angularCore: { version: "22.3.2", path: join(project, "node_modules/@angular/core") },
		typescript: { version: "6.0.3", from: "project" },
		languageService: { version: "22.0.0", from: "project" },
	});
});

test("a project on TypeScript 5.9 supplies TypeScript, and the language service is bundled", () => {
	const plan = startPlan("ts5.9");
	assert.deepEqual(plan.typescript, { version: "5.9.3", from: "project" });
	assert.deepEqual(plan.languageService, { version: "22.3.2", from: "bundled" });
});

test("a project on TypeScript 7 without tsserverlibrary gets the bundled TypeScript", () => {
	assert.deepEqual(startPlan("ts7").typescript, { version: "6.0.3", from: "bundled" });
});

test("a project on TypeScript 4.9 gets the bundled TypeScript", () => {
	assert.deepEqual(startPlan("ts4.9").typescript, { version: "6.0.3", from: "bundled" });
});

test("ngserver probes the project before the work dir, and extra args come last", () => {
	const project = join(fixtures, "ts6");
	assert.deepEqual(startPlan("ts6", ["--logVerbosity", "verbose"]).ngserverArgs, [
		"--stdio",
		"--tsProbeLocations",
		`${project},${work}`,
		"--ngProbeLocations",
		`${project},${work}`,
		"--angularCoreVersion",
		"22.3.2",
		"--includeCompletionsWithSnippetText",
		"--includeAutomaticOptionalChainCompletions",
		"--logVerbosity",
		"verbose",
	]);
});

test("a project without node_modules is refused until its dependencies are installed", () => {
	const project = join(fixtures, "no-node-modules");
	const outcome = planLaunch(project, work);
	assert.equal(outcome.kind, "refuse");
	assert.equal(outcome.problem, "missing-dependencies");
	assert.match(outcome.message, /install the project's dependencies/i);
	assert.ok(outcome.message.includes(project));
});

test("a work dir without the server is refused until the extension is reinstalled", () => {
	const emptyWork = join(fixtures, "no-node-modules");
	const outcome = planLaunch(join(fixtures, "ts6"), emptyWork);
	assert.equal(outcome.kind, "refuse");
	assert.equal(outcome.problem, "missing-server");
	assert.match(outcome.message, /reinstall the angular extension/i);
	assert.ok(outcome.message.includes(emptyWork));
});
