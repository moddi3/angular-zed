import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Client, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const project = join(import.meta.dirname, "fixtures", "no-node-modules");

test("in idle mode the launcher answers LSP silently with no capabilities", async (t) => {
	const client = new Client(process.execPath, [launcher, "--idle"]);
	t.after(() => client.kill());

	assert.deepEqual(await client.initialize(project), { capabilities: {} });
	await assert.rejects(
		client.request("textDocument/hover", {
			textDocument: { uri: uri(join(project, "index.html")) },
			position: { line: 0, character: 0 },
		}),
		{ code: -32601 },
	);
	const { code } = await client.shutdown();

	assert.deepEqual(client.notifications.filter((n) => n.method === "window/showMessage"), []);
	assert.equal(client.stderr, "");
	assert.equal(code, 0);
});
