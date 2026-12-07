import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { grammarLibrary, treeSitter, zedHighlights } from "../../scripts/grammar.mjs";
import expectedHighlights from "./expected-highlights.mjs";

const fixtures = join(import.meta.dirname, "fixtures");
const fixtureNames = readdirSync(fixtures).filter((name) => name.endsWith(".html"));
const queries = join(import.meta.dirname, "../../languages/angular");

// The capture table in docs/src/extensions/languages.md of Zed.
const zedCaptures = new Set([
	"attribute", "boolean", "comment", "comment.doc", "constant", "constant.builtin", "constructor",
	"embedded", "emphasis", "emphasis.strong", "enum", "function", "hint", "keyword", "label",
	"link_text", "link_uri", "number", "operator", "predictive", "preproc", "primary", "property",
	"punctuation", "punctuation.bracket", "punctuation.delimiter", "punctuation.list_marker",
	"punctuation.special", "string", "string.escape", "string.regex", "string.special",
	"string.special.symbol", "tag", "tag.doctype", "text.literal", "title", "type", "type.builtin",
	"variable", "variable.special", "variable.parameter", "variant",
]);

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
	assert.deepEqual(actual, JSON.parse(readFileSync(join(import.meta.dirname, "parse-errors.json"), "utf8")));
});

test("every query file compiles against the pinned grammar", () => {
	for (const name of readdirSync(queries).filter((name) => name.endsWith(".scm"))) {
		const { status, stderr } = treeSitter("query", join(queries, name), join(fixtures, "let.html"));
		assert.equal(status, 0, `${name}: ${stderr}`);
	}
});

test("highlights.scm uses only capture names that Zed themes style", () => {
	const query = readFileSync(join(queries, "highlights.scm"), "utf8")
		.replace(/"(?:[^"\\]|\\.)*"/g, "")
		.replace(/;.*$/gm, "");
	const names = new Set(Array.from(query.matchAll(/@([\w.]+)/g), ([, name]) => name));
	assert.deepEqual([...names].filter((name) => !name.startsWith("_") && !zedCaptures.has(name)), []);
});

test("injections.scm gives each style and event attribute value one injection", () => {
	const { stdout } = treeSitter("query", join(queries, "injections.scm"), join(fixtures, "attribute-injections.html"));
	const matches = stdout
		.split(/^\s*pattern: \d+$/m)
		.slice(1)
		.map((match) => Array.from(match.matchAll(/injection\.content, .*, text: `(.*)`$/gm), ([, text]) => text).join(""));
	assert.deepEqual(matches, [
		"doWork('a&amp;b')",
		"f(&apos;a&apos;)",
		"background: url(a.png?x=1&amp;y=2); color: red",
		"color:red&semi;margin:0",
	]);
});

const highlightsByFixture = new Map();
for (const { fixture, in: context, text, capture } of expectedHighlights) {
	const parts = [text].flat();
	const within = context ?? parts.join("");
	test(`${fixture}: ${parts.join(" ")}${context ? ` in ${context}` : ""} is ${capture ?? "plain"}`, () => {
		if (!highlightsByFixture.has(fixture)) highlightsByFixture.set(fixture, zedHighlights(join(fixtures, fixture)));
		const { source, highlights } = highlightsByFixture.get(fixture);
		let offset = source.indexOf(within);
		assert.notEqual(offset, -1, `${fixture} does not contain ${within}`);
		const end = offset + Buffer.byteLength(within);
		for (const part of parts) {
			offset = source.indexOf(part, offset);
			const length = Buffer.byteLength(part);
			assert.ok(offset !== -1 && offset + length <= end, `${within} does not contain ${part}`);
			const actual = [...new Set(highlights.slice(offset, offset + length))];
			assert.deepEqual(actual, [capture], `${part} is ${actual.join(" + ")}`);
			offset += length;
		}
	});
}
