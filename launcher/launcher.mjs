import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

function serveWithoutNgserver(message) {
	const send = (payload) => {
		const body = JSON.stringify({ jsonrpc: "2.0", ...payload });
		process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	};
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
	let buffer = Buffer.alloc(0);
	process.stdin.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const length = Number(/content-length: *(\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
			const bodyEnd = headerEnd + 4 + length;
			if (buffer.length < bodyEnd) return;
			const body = buffer.subarray(headerEnd + 4, bodyEnd).toString();
			buffer = buffer.subarray(bodyEnd);
			handle(JSON.parse(body));
		}
	});
	process.stdin.on("end", () => process.exit(0));
}

async function main([projectRoot, workDir, ...extraArgs]) {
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
	process.argv = [process.execPath, outcome.entry, ...outcome.plan.ngserverArgs];
	await import(pathToFileURL(outcome.entry).href);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
	await main(process.argv.slice(2));
}
