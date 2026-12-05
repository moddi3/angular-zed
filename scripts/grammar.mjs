import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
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

export function treeSitter(command, ...args) {
	return spawnSync(cli, [command, "-l", grammarLibrary(), "--lang-name", "angular", ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
}
