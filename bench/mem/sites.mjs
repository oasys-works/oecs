import fs from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";
import url from "node:url";
import ts from "typescript";
import { ROOT } from "./build.mjs";

const maps = new Map();
const sources = new Map();

function mapOf(file) {
	if (!maps.has(file)) {
		const at = `${file}.map`;
		maps.set(
			file,
			fs.existsSync(at) ? new SourceMap(JSON.parse(fs.readFileSync(at, "utf8"))) : null
		);
	}
	return maps.get(file);
}

/** `line` and `column` count from 0, as the V8 profiler gives them. */
export function toSource(scriptUrl, line, column) {
	if (!scriptUrl.startsWith("file:")) return null;
	const file = url.fileURLToPath(scriptUrl);
	const entry = mapOf(file)?.findEntry(line, column);
	if (entry?.originalSource === undefined) return { file, line, column };
	return {
		file: path.resolve(path.dirname(file), entry.originalSource),
		line: entry.originalLine,
		column: entry.originalColumn
	};
}

export const show = (at) => `${path.relative(ROOT, at.file)}:${at.line + 1}`;

function parse(file) {
	if (!sources.has(file)) {
		sources.set(
			file,
			ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true)
		);
	}
	return sources.get(file);
}

const ALLOCATING_CALLS = new Set([
	"slice",
	"map",
	"filter",
	"concat",
	"subarray",
	"bind",
	"from",
	"keys",
	"values",
	"entries",
	"assign",
	"create",
	"freeze",
	"split",
	"join"
]);
const GROWING_CALLS = new Set(["push", "set", "add"]);

function classify(node) {
	if (ts.isObjectLiteralExpression(node)) return "object {}";
	if (ts.isArrayLiteralExpression(node)) return "array []";
	if (ts.isNewExpression(node)) return `new ${node.expression.getText()}`;
	if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return "closure";
	if (ts.isTemplateExpression(node)) return "string";
	if (ts.isParameter(node) && node.dotDotDotToken) return `rest array ...${node.name.getText()}`;
	if (ts.isForOfStatement(node)) return "for-of iterator";
	if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
		const name = node.expression.name.text;
		if (ALLOCATING_CALLS.has(name)) return `.${name}()`;
		if (GROWING_CALLS.has(name)) return `.${name}() growth`;
	}
	return null;
}

const isDevGuard = (node) => ts.isIfStatement(node) && /\bDEV\b/.test(node.expression.getText());

/** The source name of the function that starts at `at`, and the expressions in it
 * that can allocate. The profiler gives a function and not a line. */
export function inspect(at) {
	const none = { name: null, lines: [] };
	if (at === null || !fs.existsSync(at.file)) return none;
	const sf = parse(at.file);
	const last = sf.getLineStarts().length - 1;
	if (at.line > last) return none;
	const pos = Math.min(sf.getLineStarts()[at.line] + at.column, sf.end - 1);
	let fn = null;
	const find = (node) => {
		if (pos < node.getStart(sf) || pos >= node.end) return;
		if (ts.isFunctionLike(node) && node.body) fn = node;
		ts.forEachChild(node, find);
	};
	find(sf);
	if (fn === null) return none;
	const out = [];
	const walk = (node) => {
		if (ts.isThrowStatement(node)) return;
		if (isDevGuard(node)) {
			if (node.elseStatement) walk(node.elseStatement);
			return;
		}
		const kind = classify(node);
		if (kind !== null) {
			const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
			out.push({ line, kind });
		}
		if (ts.isFunctionLike(node)) return;
		ts.forEachChild(node, walk);
	};
	ts.forEachChild(fn, walk);
	const literals = out.filter((c) => !c.kind.endsWith("growth"));
	return { name: fn.name?.getText(sf) ?? null, lines: literals.length > 0 ? literals : out };
}
