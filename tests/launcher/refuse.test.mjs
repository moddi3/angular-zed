import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Client, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const fixtures = join(import.meta.dirname, "fixtures");

test("without node_modules the launcher shows one error over LSP and no stack trace", async (t) => {
	const project = join(fixtures, "no-node-modules");
	const client = new Client(process.execPath, [launcher, project, join(fixtures, "work")]);
	t.after(() => client.kill());

	assert.deepEqual(await client.initialize(project), { capabilities: {} });
	await assert.rejects(
		client.request("textDocument/hover", {
			textDocument: { uri: uri(join(project, "src/app/app.html")) },
			position: { line: 0, character: 0 },
		}),
		{ code: -32601 },
	);
	const { code } = await client.shutdown();

	const shown = client.notifications.filter((n) => n.method === "window/showMessage");
	assert.equal(shown.length, 1);
	assert.equal(shown[0].params.type, 1);
	assert.match(shown[0].params.message, /install the project's dependencies/i);
	assert.doesNotMatch(client.stderr, /^\s+at /m);
	assert.equal(code, 0);
});
