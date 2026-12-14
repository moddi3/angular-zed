import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, uri } from "../lsp-client.mjs";

const launcher = join(import.meta.dirname, "../../launcher/launcher.mjs");
const fixtures = join(import.meta.dirname, "fixtures");
const project = join(fixtures, "ts6");
// The launcher writes into its work directory, so the tests run on a copy.
const scratch = mkdtempSync(join(tmpdir(), "angular-zed-relay-"));
const workDir = join(scratch, "work");
cpSync(join(fixtures, "work"), workDir, { recursive: true });
// The launcher dies by SIGKILL, so its ngserver can still write its compile cache here while the copy is removed.
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10 }));
const template = uri(join(project, "src/app/app.html"));
const component = uri(join(project, "src/app/app.ts"));
const EOL = /\r\n|\r|\n/;
const MEMBERS = ["isCarousel", "isOpen", "index", "items", "trueColor"];
const cancelled = { code: -32800, message: "Request cancelled" };
const options = { timeout: 10_000 };
let gates = 0;

// An editor on one document of the fake ngserver in fixtures/work. `|` in the text marks the cursor.
class Editor {
	constructor(client, gate, text, languageId) {
		const before = text.slice(0, text.indexOf("|")).split(EOL);
		Object.assign(this, { client, gate, languageId, version: 1, text: text.replace("|", "") });
		this.line = before.length - 1;
		this.character = before.at(-1).length;
		this.unanswered = new Set();
		this.answers = new Map();
		this.latest = {};
		const onMessage = client.onMessage.bind(client);
		client.onMessage = (message) => {
			if (message.method === undefined) this.answers.set(message.id, (this.answers.get(message.id) ?? 0) + 1);
			onMessage(message);
		};
	}

	get position() {
		return { line: this.line, character: this.character };
	}

	ask(method, params, id = this.client.nextId++) {
		this.unanswered.add(id);
		const answer = new Promise((resolve) => {
			this.client.pending.set(id, (message) => {
				this.unanswered.delete(id);
				resolve(message);
			});
		});
		this.client.send({ jsonrpc: "2.0", id, method, params });
		return { id, answer };
	}

	async result(method, params) {
		return (await this.ask(method, params).answer).result;
	}

	complete(id) {
		const params = { textDocument: { uri: template }, position: this.position, context: { triggerKind: 1 } };
		return this.ask("textDocument/completion", params, id);
	}

	cancel(id) {
		this.client.notify("$/cancelRequest", { id });
	}

	offset({ line, character }) {
		const lines = this.text.split(/(?<=\r\n|\r(?!\n)|\n)/);
		return lines.slice(0, line).join("").length + character;
	}

	change(range, text, version = ++this.version) {
		this.text = this.text.slice(0, this.offset(range.start)) + text + this.text.slice(this.offset(range.end));
		this.client.notify("textDocument/didChange", { textDocument: { uri: template, version }, contentChanges: [{ range, text }] });
	}

	type(text) {
		this.change({ start: this.position, end: this.position }, text);
		this.character += text.length;
	}

	backspace() {
		const end = this.position;
		this.character -= 1;
		this.change({ start: this.position, end }, "");
	}

	// One keystroke in the order Zed sends it.
	keystroke(character) {
		const replace = (kind, ask) => {
			if (this.unanswered.has(this.latest[kind]?.id)) this.cancel(this.latest[kind].id);
			this.latest[kind] = ask();
		};
		if (this.unanswered.has(this.latest.completion?.id)) this.cancel(this.latest.completion.id);
		this.type(character);
		this.latest.completion = this.complete();
		const here = { textDocument: { uri: template }, position: this.position };
		replace("linkedEditingRange", () => this.ask("textDocument/linkedEditingRange", here));
		replace("codeAction", () =>
			this.ask("textDocument/codeAction", { textDocument: here.textDocument, range: { start: this.position, end: this.position }, context: { diagnostics: [] } }),
		);
		return { ...this.latest };
	}

	// Types `word` and waits for the list that ngserver computes for it.
	async listFor(word) {
		this.type(word);
		const { id, answer } = this.complete();
		return { id, ...(await answer) };
	}

	// What ngserver answers at the cursor, asked after a notification that makes the relay forward the request.
	async fresh() {
		this.client.notify("workspace/didChangeConfiguration", { settings: {} });
		const { id, answer } = this.complete();
		return { id, ...(await answer) };
	}

	block() {
		writeFileSync(this.gate, "");
	}

	unblock() {
		rmSync(this.gate, { force: true });
	}

	computing(id) {
		return this.client.notification("fake/computing", (params) => params.id === id, 5_000);
	}

	// Resolves once the relay has passed on every message sent so far. It needs a completion request that waits
	// in the relay at the cursor. The relay answers the cancellation of such a request itself, in the order of its input.
	async relayed() {
		const { id, answer } = this.complete();
		this.cancel(id);
		assert.deepEqual((await answer).error, cancelled);
	}

	seen() {
		return this.result("fake/seen");
	}

	async computed() {
		return (await this.seen()).filter((message) => message.method === "textDocument/completion").map((message) => message.id);
	}

	assertEveryRequestAnsweredOnce() {
		assert.deepEqual([...this.unanswered], []);
		assert.deepEqual([...this.answers.values()].filter((count) => count !== 1), []);
	}
}

async function open(t, text, { languageId = "html" } = {}) {
	const gate = join(scratch, `busy-${gates++}`);
	const client = new Client(process.execPath, [launcher, project, workDir], { env: { ...process.env, FAKE_NGSERVER_GATE: gate } });
	const editor = new Editor(client, gate, text, languageId);
	t.after(() => {
		client.kill();
		editor.unblock();
	});
	assert.ok((await client.initialize(project)).capabilities.completionProvider);
	client.notify("textDocument/didOpen", { textDocument: { uri: template, languageId, version: 1, text: editor.text } });
	return editor;
}

async function exited(pid) {
	for (let waited = 0; waited < 5_000; waited += 20) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await delay(20);
	}
	return false;
}

const range = (line, from, to) => ({ start: { line, character: from }, end: { line, character: to } });
const labels = (answer) => answer.result.map((item) => item.label);

test("completions typed ahead of a busy server come from its first list and equal a fresh answer", options, async (t) => {
	const editor = await open(t, "<p>{{ | }}</p>\n");
	editor.block();
	const first = editor.keystroke("i");
	await editor.computing(first.completion.id);
	const superseded = [first];
	let last;
	for (const character of "sCarou") {
		if (last) superseded.push(last);
		last = editor.keystroke(character);
	}

	const typedAhead = superseded.slice(1).map((keystroke) => keystroke.completion.answer);
	for (const answer of await Promise.all(typedAhead)) assert.deepEqual(answer.error, cancelled);
	assert.ok(editor.unanswered.has(last.completion.id));

	editor.unblock();
	const answer = await last.completion.answer;
	assert.deepEqual(labels(answer), MEMBERS);
	for (const item of answer.result) {
		assert.deepEqual(item.textEdit.range, range(0, 6, 13));
		assert.deepEqual(item.data.position, { line: 0, character: 13 });
	}
	assert.deepEqual((await first.completion.answer).result[0].textEdit.range, range(0, 6, 7));

	for (const { linkedEditingRange, codeAction } of superseded) {
		assert.deepEqual((await linkedEditingRange.answer).error, cancelled);
		assert.deepEqual((await codeAction.answer).error, cancelled);
	}
	assert.equal((await last.linkedEditingRange.answer).result, null);
	assert.deepEqual((await last.codeAction.answer).result, [{ title: "fix version 8", kind: "quickfix" }]);

	const resolved = await editor.result("completionItem/resolve", answer.result[0]);
	assert.equal(resolved.detail, "resolved at 0:13");
	const definition = await editor.result("textDocument/definition", { textDocument: { uri: template }, position: editor.position });
	assert.deepEqual(definition, [{ uri: template, range: range(0, 6, 13) }]);
	const diagnostics = editor.client.notifications.filter((n) => n.method === "textDocument/publishDiagnostics").at(-1).params;
	assert.deepEqual([diagnostics.version, diagnostics.diagnostics[0].message], [8, "<p>{{ isCarou }}</p>\n"]);

	const fresh = await editor.fresh();
	assert.deepEqual(answer.result, fresh.result);
	assert.deepEqual(await editor.computed(), [first.completion.id, fresh.id]);
	editor.assertEveryRequestAnsweredOnce();
	assert.equal((await editor.client.shutdown()).code, 0);
});

test("the next characters of a word are answered while the server is busy with another request", options, async (t) => {
	const editor = await open(t, "{{ user.| }}\n");
	const list = await editor.listFor("n");
	assert.deepEqual(labels(list), ["name", "nickname"]);

	editor.block();
	const hover = editor.ask("textDocument/hover", { textDocument: { uri: template }, position: editor.position });
	await editor.computing(hover.id);
	const large = editor.ask("fake/echo", { text: "x".repeat(1_000_000) });
	editor.type("a");
	const typed = await editor.complete().answer;
	editor.backspace();
	editor.type("i");
	const retyped = await editor.complete().answer;
	assert.ok(editor.unanswered.has(hover.id));
	editor.unblock();
	assert.equal((await large.answer).result.text.length, 1_000_000);

	assert.deepEqual(typed.result[0].textEdit, { range: range(0, 8, 10), newText: "name" });
	assert.deepEqual(retyped.result, (await editor.fresh()).result);
	assert.equal((await hover.answer).result.contents, "n");
	assert.deepEqual((await editor.computed()).slice(0, 1), [list.id]);
	assert.equal((await editor.computed()).length, 2);
});

test("a request the server cancels before computing it gets a well-formed error, and the next one is computed", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	editor.block();
	const hover = editor.ask("textDocument/hover", { textDocument: { uri: template }, position: editor.position });
	await editor.computing(hover.id);
	const first = editor.keystroke("i");
	const second = editor.keystroke("s");
	await editor.relayed();
	editor.unblock();

	assert.deepEqual((await first.completion.answer).error, cancelled);
	assert.deepEqual((await first.codeAction.answer).error, cancelled);
	const answer = await second.completion.answer;
	assert.deepEqual(answer.result[0].textEdit.range, range(0, 3, 5));
	assert.deepEqual(await editor.computed(), [second.completion.id]);
	editor.assertEveryRequestAnsweredOnce();
});

test("a waiting request that the editor does not cancel reaches the server before the next change", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	editor.block();
	editor.type("i");
	const first = editor.complete();
	await editor.computing(first.id);
	editor.type("s");
	const second = editor.complete();
	editor.type("C");
	const third = editor.complete();
	editor.unblock();

	assert.deepEqual((await second.answer).result[0].textEdit.range, range(0, 3, 5));
	assert.deepEqual((await third.answer).result, (await editor.fresh()).result);
	const seen = (await editor.seen()).map((message) => message.id ?? message.version);
	const order = [first.id, 3, second.id, 4].map((entry) => seen.indexOf(entry));
	assert.deepEqual(order, order.toSorted((a, b) => a - b));
	assert.equal((await editor.computed()).includes(third.id), false);
});

const forwarded = {
	"a paste": (editor) => editor.type("sCar"),
	"a member access": (editor) => editor.type("."),
	"a keyword": (editor) => editor.type("n"),
	"a letter outside ASCII": (editor) => editor.type("é"),
	"an edit on another line": (editor) => editor.change(range(1, 0, 0), "x"),
	"two changes in one notification": (editor) => {
		const contentChanges = [{ range: range(0, 4, 4), text: "s" }, { range: range(1, 0, 0), text: "x" }];
		editor.client.notify("textDocument/didChange", { textDocument: { uri: template, version: ++editor.version }, contentChanges });
		editor.character += 1;
	},
	"a change that replaces the document": (editor) => {
		const contentChanges = [{ text: "{{ is }}\n" }];
		editor.client.notify("textDocument/didChange", { textDocument: { uri: template, version: ++editor.version }, contentChanges });
		editor.character += 1;
	},
	"a document version that goes backwards": (editor) => {
		editor.change({ start: editor.position, end: editor.position }, "s", 1);
		editor.character += 1;
	},
	"a change in another document": (editor) => {
		editor.client.notify("textDocument/didOpen", { textDocument: { uri: component, languageId: "typescript", version: 1, text: "" } });
	},
	"a saved file": (editor) => editor.client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: component, type: 2 }] }),
	"a cursor that moved": (editor) => {
		editor.character -= 1;
	},
	"a project reload": (editor) => editor.result("fake/reload"),
};

for (const [name, act] of Object.entries(forwarded)) {
	test(`after ${name} the server computes the completion`, options, async (t) => {
		const editor = await open(t, "{{ | }}\nsecond line\n");
		await editor.listFor("i");
		await act(editor);
		const { id, answer } = editor.complete();
		await answer;
		assert.ok((await editor.computed()).includes(id));
	});
}

test("a saved document is still tracked, so the next word is reused", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	await editor.listFor("i");
	editor.client.notify("textDocument/didSave", { textDocument: { uri: template } });
	const list = await editor.listFor("s");
	editor.type("C");
	const typed = await editor.complete().answer;
	assert.deepEqual(typed.result[0].textEdit.range, range(0, 3, 6));
	assert.deepEqual((await editor.computed()).at(-1), list.id);
});

test("a member access gets the members and a keyword gets nothing, and the word after the keyword is reused", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	const list = await editor.listFor("i");
	editor.type("n");
	const keyword = editor.complete();
	assert.equal((await keyword.answer).result, null);
	editor.type("d");
	const word = editor.complete();
	assert.deepEqual((await word.answer).result[0].textEdit.range, range(0, 3, 6));
	editor.type(".");
	const members = editor.complete();
	assert.deepEqual(labels(await members.answer), ["name", "nickname"]);
	assert.deepEqual(await editor.computed(), [list.id, keyword.id, members.id]);
});

const neverReused = {
	"a TypeScript document": ["{{ | }}\n", { languageId: "typescript" }],
	"a list that inserts at the cursor": ["{{ | }}\n", {}, ""],
	"a list for a word that continues after the cursor": ["{{ |sCar }}\n", {}],
	"a list of tag names": ["<|\n", {}, "d"],
	"a list of attribute names": ["<div |></div>\n", {}, "t"],
};

for (const [name, [text, settings, word = "i"]] of Object.entries(neverReused)) {
	test(`${name} is not reused`, options, async (t) => {
		const editor = await open(t, text, settings);
		const list = await editor.listFor(word);
		assert.ok(Array.isArray(list.result));
		editor.type("x");
		const { id, answer } = editor.complete();
		await answer;
		assert.deepEqual(await editor.computed(), [list.id, id]);
	});
}

test("positions count UTF-16 code units on a line after a CRLF", options, async (t) => {
	const editor = await open(t, "<p>first</p>\r\n{{ '😀𝒳' + | }}\r\n");
	assert.equal(editor.character, 12);
	editor.block();
	const first = editor.keystroke("i");
	await editor.computing(first.completion.id);
	const second = editor.keystroke("t");
	editor.unblock();
	const answer = await second.completion.answer;
	assert.deepEqual(answer.result[0].textEdit.range, range(1, 12, 14));
	assert.deepEqual(answer.result, (await editor.fresh()).result);
	assert.equal((await editor.computed()).includes(second.completion.id), false);
});

test("request ids of zero and strings keep their type next to the server's own request 0", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	editor.block();
	editor.type("i");
	const first = editor.complete("zero");
	await editor.computing("zero");
	editor.type("s");
	const waiting = editor.complete(0);
	editor.cancel(0);
	assert.deepEqual(await waiting.answer, { jsonrpc: "2.0", id: 0, error: cancelled });
	const last = editor.complete("0");
	editor.unblock();

	assert.equal((await last.answer).id, "0");
	assert.equal((await first.answer).id, "zero");
	const seen = await editor.seen();
	assert.deepEqual(seen.find((message) => "response" in message), { response: 0, result: [null] });
	editor.assertEveryRequestAnsweredOnce();
});

test("messages of any size survive being split and joined on the wire", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	const payload = { text: "é😀".repeat(200_000) };
	assert.deepEqual(await editor.result("fake/echo", payload), payload);

	const body = (message) => JSON.stringify({ jsonrpc: "2.0", ...message });
	const framed = (message) => Buffer.from(`Content-Length: ${Buffer.byteLength(body(message))}\r\n\r\n${body(message)}`);
	const hover = (id) => ({ id, method: "textDocument/hover", params: { textDocument: { uri: template }, position: { line: 0, character: 10 } } });
	const change = { method: "textDocument/didChange", params: { textDocument: { uri: template, version: 2 }, contentChanges: [{ range: range(0, 3, 3), text: "'é' + ab" }] } };
	const answers = ["a", "b"].map((id) => new Promise((resolve) => editor.client.pending.set(id, resolve)));
	for (const byte of framed(change)) editor.client.proc.stdin.write(Buffer.from([byte]));
	editor.client.proc.stdin.write(Buffer.concat([framed(hover("a")), framed(hover("b"))]));
	assert.deepEqual((await Promise.all(answers)).map((answer) => answer.result.contents), ["ab", "ab"]);
});

test("the server's compiled code is kept in the work directory", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	assert.equal((await editor.client.shutdown()).code, 0);
	assert.ok(readdirSync(join(workDir, "compile-cache")).length > 0);
});

test("the launcher exits with the server's code after delivering its last response", options, async (t) => {
	const editor = await open(t, "{{ | }}\n");
	const last = editor.ask("fake/exit", { code: 7 });
	assert.equal((await last.answer).result, null);
	assert.deepEqual(await editor.client.closed, { code: 7, signal: null });
});

test("exit without shutdown, a closed input and a server crash all end the launcher with a failure", options, async (t) => {
	const exited = await open(t, "{{ | }}\n");
	exited.client.notify("exit");
	assert.equal((await exited.client.closed).code, 1);

	const closed = await open(t, "{{ | }}\n");
	closed.block();
	closed.type("i");
	const first = closed.complete();
	await closed.computing(first.id);
	closed.type("s");
	closed.complete();
	closed.client.proc.stdin.end();
	closed.unblock();
	assert.equal((await closed.client.closed).code, 1);

	const crashed = await open(t, "{{ | }}\n");
	crashed.client.notify("fake/throw");
	assert.equal((await crashed.client.closed).code, 1);
	assert.match(crashed.client.stderr, /fake crash/);
});

test("the server does not outlive a launcher that is killed or terminated", options, async (t) => {
	const killed = await open(t, "{{ | }}\n");
	const idle = await killed.result("fake/pid");
	killed.client.proc.kill("SIGKILL");
	assert.ok(await exited(idle));

	const terminated = await open(t, "{{ | }}\n");
	const busy = await terminated.result("fake/pid");
	terminated.block();
	terminated.type("i");
	await terminated.computing(terminated.complete().id);
	terminated.client.proc.kill("SIGTERM");
	assert.ok(await exited(busy));
});
