import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { buildOnce, grammarLibrary, grammarSource, treeSitter, zedHighlights } from "../../scripts/grammar.mjs";
import expectedHighlights from "./expected-highlights.mjs";
import { eachSharedTree, sharedTemplates } from "./shared-fixtures.mjs";

const ownFixtures = join(import.meta.dirname, "fixtures");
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

let shared;
before(() => {
	grammarLibrary();
	shared = sharedTemplates();
}, { timeout: 600_000 });

// The fixtures of this extension that the shared set holds, by file name. The shared set records
// each one under the path it had here.
const sharedOrigin = "tests/queries/fixtures/";
function movedFixtures() {
	const moved = new Map();
	for (const template of shared) {
		for (const origin of [template.origin, ...(template.also ?? [])]) {
			if (origin.startsWith(sharedOrigin)) moved.set(origin.slice(sharedOrigin.length), template.template);
		}
	}
	return moved;
}

// A fixture that the shared set holds is read from there, as a file because the tree-sitter CLI
// reads files. Any other fixture is a file in ./fixtures.
function fixturePath(name) {
	if (existsSync(join(ownFixtures, name))) return join(ownFixtures, name);
	const files = buildOnce(`${grammarSource()}.fixtures`, (dir) => {
		mkdirSync(dir);
		for (const [moved, template] of movedFixtures()) writeFileSync(join(dir, moved), template);
	});
	assert.ok(existsSync(join(files, name)), `no fixture ${name} in ./fixtures or in the shared set`);
	return join(files, name);
}

function fixtureNames() {
	const own = existsSync(ownFixtures) ? readdirSync(ownFixtures).filter((name) => name.endsWith(".html")) : [];
	const moved = [...movedFixtures().keys()];
	assert.deepEqual(own.filter((name) => moved.includes(name)), [], "fixtures that sit both in ./fixtures and in the shared set");
	return [...own, ...moved];
}

test("every fixture parses with the error count in parse-errors.json", () => {
	const actual = {};
	for (const name of fixtureNames()) {
		const { stdout } = treeSitter("parse", fixturePath(name));
		const count = (node) => stdout.split(`(${node}`).length - 1;
		const error = count("ERROR");
		const missing = count("MISSING") + count("UNEXPECTED");
		if (error || missing) actual[name] = { error, missing };
	}
	assert.deepEqual(actual, JSON.parse(readFileSync(join(import.meta.dirname, "parse-errors.json"), "utf8")));
});

test("every query file compiles against the pinned grammar", () => {
	for (const name of readdirSync(queries).filter((name) => name.endsWith(".scm"))) {
		const { status, stderr } = treeSitter("query", join(queries, name), fixturePath("let.html"));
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
	const { stdout } = treeSitter("query", join(queries, "injections.scm"), fixturePath("attribute-injections.html"));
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
		if (!highlightsByFixture.has(fixture)) highlightsByFixture.set(fixture, zedHighlights(fixturePath(fixture)));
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

// What must hold in every shared template, whether it parses with an error or not. Each pattern
// picks nodes, and every position of a picked node must show one of the listed captures under Zed's
// overlap rule: the last capture that covers a position wins. `null` stands for no capture.
const anyCapture = [...zedCaptures];
const invariants = [
	["a block keyword is a keyword", "[(control_keyword) (special_keyword) (prefetch_keyword) (hydrate_keyword)] @node", ["keyword"]],
	["a binary operator token is an operator", (operators) => `(binary_expression operator: [${operators}] @node)`, ["operator"]],
	["in, instanceof, typeof and void are keywords", '[(binary_expression operator: ["in" "instanceof"] @node) (unary_operator ["typeof" "void"] @node)]', ["keyword"]],
	["a ternary, logical, nullish or pipe operator is an operator", "[(ternary_operator) (conditional_operator) (coalescing_operator) (pipe_operator)] @node", ["operator"]],
	["a unary operator is an operator or a keyword", "(unary_operator) @node", ["operator", "keyword"]],
	["an update operator is an operator", "(update_expression operator: _ @node)", ["operator"]],
	["text and raw text get no capture", "[(text) (raw_text)] @node", [null]],
	["a tag name is a tag", "(tag_name) @node", ["tag"]],
	["the name in a misplaced end tag is a tag", "(erroneous_end_tag_name) @node", ["tag"]],
	["an attribute name is an attribute", "(attribute_name) @node", ["attribute"]],
	["a number is a number", "(number) @node", ["number"]],
	["a string is a string, with its escapes", "(string) @node", ["string", "string.escape"]],
	["interpolation braces are special punctuation", '["{{" "}}"] @node', ["punctuation.special"]],
	["a pipe name is a function", "(pipe_call name: (identifier) @node)", ["function"]],
	["a comment is a comment", "(comment) @node", ["comment"]],
	["a character reference is a special string", "(entity) @node", ["string.special"]],
	["an ICU category is a constant", "(icu_category) @node", ["constant"]],
	["an identifier always gets a capture", "(identifier) @node", anyCapture],
];

// One pass over the shared templates: the ids whose error flag differs from the grammar's own tree,
// the capture names in use, and per invariant the nodes it picks and the ones that break it.
let checked;
async function checkShared() {
	const nodeTypes = JSON.parse(readFileSync(join(grammarSource(), "src/node-types.json"), "utf8"));
	const operators = nodeTypes
		.find(({ type }) => type === "binary_expression")
		.fields.operator.types.filter(({ type }) => !["in", "instanceof"].includes(type))
		.map(({ type }) => JSON.stringify(type))
		.join(" ");
	const picks = invariants.map(([, pattern], index) => (typeof pattern === "function" ? pattern(operators) : pattern).replaceAll("@node", `@invariant${index}`));
	const result = { wrongErrorFlag: [], names: new Set(), picked: invariants.map(() => 0), broken: invariants.map(() => []) };
	await eachSharedTree(shared, [readFileSync(join(queries, "highlights.scm"), "utf8"), ...picks].join("\n"), ({ id, template, error }, tree, captures) => {
		if (tree.rootNode.hasError !== error) result.wrongErrorFlag.push(id);
		const shown = new Array(template.length).fill(null);
		for (const [name, start, end] of captures) {
			if (name.startsWith("invariant")) continue;
			result.names.add(name);
			if (!name.startsWith("_")) shown.fill(name, start, end);
		}
		for (const [name, start, end] of captures) {
			if (!name.startsWith("invariant")) continue;
			const index = name.slice("invariant".length);
			const found = [...new Set(shown.slice(start, end))];
			result.picked[index]++;
			if (found.some((capture) => !invariants[index][2].includes(capture))) result.broken[index].push(`${id} at ${start}: ${found.join(" + ")}`);
		}
	});
	return result;
}

test("every shared template parses with an error exactly when the grammar's own tree has one", { timeout: 600_000 }, async () => {
	const { wrongErrorFlag } = await (checked ??= checkShared());
	assert.deepEqual(wrongErrorFlag, []);
});

test("shared templates: no capture is outside the names that Zed themes style", { timeout: 600_000 }, async () => {
	const { names } = await (checked ??= checkShared());
	assert.deepEqual([...names].filter((name) => !name.startsWith("_") && !zedCaptures.has(name)), []);
});

for (const [index, [title]] of invariants.entries()) {
	test(`shared templates: ${title}`, { timeout: 600_000 }, async () => {
		const { picked, broken } = await (checked ??= checkShared());
		assert.notEqual(picked[index], 0, "the pattern picks no node");
		assert.deepEqual(broken[index].slice(0, 20), [], `${broken[index].length} of ${picked[index]} nodes`);
	});
}
