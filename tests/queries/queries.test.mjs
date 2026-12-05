import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { grammarLibrary, treeSitter } from "../../scripts/grammar.mjs";

const fixtures = join(import.meta.dirname, "fixtures");
const fixtureNames = readdirSync(fixtures).filter((name) => name.endsWith(".html"));
const readJson = (name) => JSON.parse(readFileSync(join(import.meta.dirname, name), "utf8"));

before(grammarLibrary, { timeout: 600_000 });

test("every fixture parses with the error count in parse-errors.json", () => {
	const actual = {};
	for (const name of fixtureNames) {
		const { stdout } = treeSitter("parse", join(fixtures, name));
		const count = (node) => stdout.split(`(${node}`).length - 1;
		const error = count("ERROR");
		const missing = count("MISSING") + count("UNEXPECTED");
		if (error || missing) actual[name] = { error, missing };
	}
	assert.equal(fixtureNames.length, 48);
	assert.deepEqual(actual, readJson("parse-errors.json"));
});
