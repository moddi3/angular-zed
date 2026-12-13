import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Language, Parser, Query } from "web-tree-sitter";
import { grammarSource, grammarWasm } from "../../scripts/grammar.mjs";

const rows = (dir) =>
	readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));

// The templates that the grammar and this extension both test, from test/fixtures of the pinned
// grammar checkout, each with the root error flag of the grammar's own tree.
export function sharedTemplates() {
	const fixtures = join(grammarSource(), "test/fixtures");
	const errors = new Map(rows(join(fixtures, "trees")).map(({ id, error }) => [id, error]));
	return rows(join(fixtures, "templates")).map((row) => ({ ...row, error: errors.get(row.id) }));
}

// Parses every template with the WASM build of the pinned grammar, the build Zed loads, and calls
// visit(template, tree, captures). The captures of the query are [name, start, end] rows in the
// order tree-sitter returns them, with indexes into the template string. The CLI would compile the
// query again for each file, which takes a minute for the whole set.
export async function eachSharedTree(templates, queryText, visit) {
	await Parser.init();
	const language = await Language.load(grammarWasm());
	const parser = new Parser();
	parser.setLanguage(language);
	const query = new Query(language, queryText);
	for (const template of templates) {
		const tree = parser.parse(template.template);
		visit(template, tree, query.captures(tree.rootNode).map(({ name, node }) => [name, node.startIndex, node.endIndex]));
		tree.delete();
	}
}
