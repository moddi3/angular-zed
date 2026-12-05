import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const cache = join(root, ".cache", "grammars");
const cli = join(root, "node_modules", ".bin", "tree-sitter");

export function pinnedGrammar() {
	const manifest = readFileSync(join(root, "extension.toml"), "utf8");
	const section = manifest.split("[grammars.angular]")[1].split("\n[")[0];
	const field = (name) => new RegExp(`^${name} = "(.+)"$`, "m").exec(section)[1];
	return { repository: field("repository"), rev: field("rev") };
}

function buildOnce(output, build) {
	if (existsSync(output)) return output;
	const partial = `${output}.partial`;
	rmSync(partial, { recursive: true, force: true });
	mkdirSync(dirname(output), { recursive: true });
	build(partial);
	renameSync(partial, output);
	return output;
}

export function grammarSource() {
	const { repository, rev } = pinnedGrammar();
	return buildOnce(join(cache, `angular-${rev}`), (dir) => {
		mkdirSync(dir);
		const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
		git("init", "--quiet");
		git("fetch", "--quiet", "--depth", "1", repository, rev);
		git("checkout", "--quiet", "FETCH_HEAD");
	});
}

export function grammarLibrary() {
	const source = grammarSource();
	return buildOnce(`${source}.so`, (lib) => execFileSync(cli, ["build", "-o", lib, source], { stdio: ["ignore", "ignore", "pipe"] }));
}

export function grammarWasm() {
	const source = grammarSource();
	return buildOnce(`${source}.wasm`, (wasm) => execFileSync(cli, ["build", "--wasm", "-o", wasm, source], { stdio: ["ignore", "ignore", "pipe"] }));
}

export function treeSitter(command, ...args) {
	const result = spawnSync(cli, [command, "-l", grammarLibrary(), "--lang-name", "angular", ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
	if (result.error) throw result.error;
	return result;
}

// Zed pushes captures in the order tree-sitter returns them, and each byte shows the last
// pushed capture that covers it (`BufferChunks::next` in crates/language/src/buffer.rs).
// Captures named `_…` match no theme key, so Zed never pushes them.
export function zedHighlights(file) {
	const query = join(root, "languages", "angular", "highlights.scm");
	const { status, stdout, stderr } = treeSitter("query", "--captures", query, file);
	if (status !== 0) throw new Error(stderr);
	const source = readFileSync(file);
	const lineStarts = [0];
	source.forEach((byte, index) => byte === 10 && lineStarts.push(index + 1));
	const highlights = new Array(source.length).fill(null);
	const captures = stdout.matchAll(/capture: \d+ - ([\w.]+), start: \((\d+), (\d+)\), end: \((\d+), (\d+)\)/g);
	for (const [, name, startRow, startColumn, endRow, endColumn] of captures) {
		if (name.startsWith("_")) continue;
		highlights.fill(name, lineStarts[startRow] + Number(startColumn), lineStarts[endRow] + Number(endColumn));
	}
	return { source, highlights };
}

if (import.meta.main) {
	const [output] = process.argv.slice(2);
	mkdirSync(dirname(output), { recursive: true });
	copyFileSync(grammarWasm(), output);
}
