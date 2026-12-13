import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { Client, position, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const live = join(import.meta.dirname, "../../.cache/live");
const workDir = join(live, "server");
const project = join(live, "ng22");

function buildLiveProject() {
	if (existsSync(live)) return;
	const partial = `${live}.partial`;
	rmSync(partial, { recursive: true, force: true });
	mkdirSync(join(partial, "server"), { recursive: true });
	writeFileSync(join(partial, "server", "package.json"), '{"private":true}');
	const run = (command, args, cwd) =>
		execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "pipe"], timeout: 300_000, env: { ...process.env, NG_CLI_ANALYTICS: "false" } });
	run("npm", ["install", "--no-audit", "--no-fund", "@angular/language-server@22.3.2"], join(partial, "server"));
	run("npx", ["-y", "@angular/cli@22.3.0", "new", "ng22", "--defaults", "--skip-git", "--ssr=false", "--style=css", "--routing=false", "--package-manager=npm", "--interactive=false", "--ai-config=none"], partial);
	cpSync(join(import.meta.dirname, "fixtures", "bench"), join(partial, "ng22", "src", "app", "bench"), { recursive: true });
	renameSync(partial, live);
}

before(buildLiveProject);

test("ngserver's list for a word answers the characters typed while it was computing", { timeout: 120_000 }, async (t) => {
	const template = join(project, "src/app/bench/named-card.html");
	const document = { uri: uri(template) };
	const text = `${readFileSync(template, "utf8")}<p>{{  }}</p>\n`;
	const line = text.split("\n").length - 2;
	const client = new Client(process.execPath, [launcher, project, workDir], { cwd: project });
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

test("ngserver answers on a template opened before its component", { timeout: 120_000 }, async (t) => {
	const template = join(project, "src/app/bench/named-card.html");
	const component = join(project, "src/app/bench/named-card.ts");
	const text = readFileSync(template, "utf8");
	const client = new Client(process.execPath, [launcher, project, workDir, "--logToConsole"], { cwd: project });
	t.after(() => client.kill());

	await client.initialize(project);
	client.open(template, "html");
	await client.notification(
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
});
