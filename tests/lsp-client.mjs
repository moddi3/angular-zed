import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const uri = (path) => pathToFileURL(path).href;

export class Client {
	constructor(command, args, { cwd, env } = {}) {
		this.proc = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		this.nextId = 1;
		this.pending = new Map();
		this.notifications = [];
		this.waiters = [];
		this.stderr = "";
		this.buffer = Buffer.alloc(0);
		this.closed = new Promise((resolve) => this.proc.on("close", (code, signal) => resolve({ code, signal })));
		this.proc.stderr.on("data", (chunk) => {
			this.stderr += chunk;
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk));
	}

	onData(chunk) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString())[1]);
			const bodyEnd = headerEnd + 4 + length;
			if (this.buffer.length < bodyEnd) return;
			const message = JSON.parse(this.buffer.subarray(headerEnd + 4, bodyEnd).toString());
			this.buffer = this.buffer.subarray(bodyEnd);
			this.onMessage(message);
		}
	}

	onMessage(message) {
		if (message.method === undefined) {
			this.pending.get(message.id)?.(message);
			this.pending.delete(message.id);
			return;
		}
		if (message.id !== undefined) {
			const result = message.method === "workspace/configuration" ? message.params.items.map(() => null) : null;
			this.send({ jsonrpc: "2.0", id: message.id, result });
			return;
		}
		this.notifications.push(message);
		this.waiters = this.waiters.filter((waiter) => !waiter(message));
	}

	send(message) {
		const body = JSON.stringify(message);
		this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}

	request(method, params, timeoutMs = 30_000) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			this.pending.set(id, ({ result, error }) => {
				clearTimeout(timer);
				if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
				else resolve(result);
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method, params) {
		this.send({ jsonrpc: "2.0", method, params });
	}

	notification(method, predicate, timeoutMs = 30_000) {
		const matches = (message) => message.method === method && predicate(message.params);
		const seen = this.notifications.find(matches);
		if (seen) return Promise.resolve(seen.params);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no matching ${method} after ${timeoutMs} ms`)), timeoutMs);
			this.waiters.push((message) => {
				if (!matches(message)) return false;
				clearTimeout(timer);
				resolve(message.params);
				return true;
			});
		});
	}

	async initialize(rootDir) {
		const folders = [{ uri: uri(rootDir), name: "root" }];
		const result = await this.request("initialize", {
			processId: process.pid,
			rootUri: uri(rootDir),
			workspaceFolders: folders,
			initializationOptions: {},
			capabilities: {
				workspace: { configuration: true, workspaceFolders: true, didChangeConfiguration: { dynamicRegistration: true } },
				textDocument: {
					synchronization: { didSave: true },
					publishDiagnostics: { relatedInformation: true, versionSupport: true },
					completion: { completionItem: { snippetSupport: true, resolveSupport: { properties: ["documentation", "detail"] } } },
					hover: { contentFormat: ["markdown", "plaintext"] },
					definition: { linkSupport: true },
				},
				window: { workDoneProgress: true },
			},
		});
		this.notify("initialized", {});
		return result;
	}

	open(file, languageId) {
		this.notify("textDocument/didOpen", {
			textDocument: { uri: uri(file), languageId, version: 1, text: readFileSync(file, "utf8") },
		});
	}

	async shutdown() {
		await this.request("shutdown", null, 5_000);
		this.notify("exit");
		return this.closed;
	}

	kill() {
		if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGKILL");
	}
}

export function position(text, needle, delta = 0) {
	const index = text.indexOf(needle);
	if (index < 0) throw new Error(`not found: ${needle}`);
	const before = text.slice(0, index + delta);
	const line = before.split("\n").length - 1;
	return { line, character: before.length - before.lastIndexOf("\n") - 1 };
}
