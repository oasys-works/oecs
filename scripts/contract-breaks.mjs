/**
 * The breaks of a change. It reads the syntax of a source file and gives small edits that
 * each change what the code does: a statement goes away, a condition is always true, a bound
 * moves by one. `contract-probe.mjs` plants them.
 *
 * It also marks a file, so that a run of the tests writes down which test file reaches which
 * break. The mark appends to a file, because a worker thread has its own memory.
 */

import ts from "typescript";
import { nameOf } from "./contracts.mjs";

const K = ts.SyntaxKind;
const SWAPS = new Map([
	[K.LessThanToken, "<="],
	[K.LessThanEqualsToken, "<"],
	[K.GreaterThanToken, ">="],
	[K.GreaterThanEqualsToken, ">"],
	[K.PlusToken, "-"],
	[K.MinusToken, "+"],
	[K.AsteriskToken, "/"],
	[K.SlashToken, "*"],
	[K.PercentToken, "*"],
	[K.AmpersandToken, "|"],
	[K.BarToken, "&"],
	[K.LessThanLessThanToken, ">>"],
	[K.GreaterThanGreaterThanToken, "<<"],
	[K.GreaterThanGreaterThanGreaterThanToken, "<<"]
]);
const EQUALITY = new Map([
	[K.EqualsEqualsEqualsToken, "!=="],
	[K.ExclamationEqualsEqualsToken, "==="]
]);
const LOGIC = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);

const bare = (node) => (ts.isParenthesizedExpression(node) ? bare(node.expression) : node);
const isDev = (node) => ts.isIdentifier(bare(node)) && bare(node).text === "DEV";
const isText = (node) =>
	ts.isStringLiteralLike(node) ||
	ts.isTemplateExpression(node) ||
	(ts.isBinaryExpression(node) && (isText(node.left) || isText(node.right)));
const isGone = (node) =>
	node.kind === K.NullKeyword || (ts.isIdentifier(node) && node.text === "undefined");
const isCondition = (node) => {
	const { parent } = node;
	if (ts.isParenthesizedExpression(parent)) return isCondition(parent);
	return (
		(ts.isIfStatement(parent) && parent.expression === node) ||
		(ts.isConditionalExpression(parent) && parent.condition === node)
	);
};
const holdsFunction = (node) =>
	ts.isFunctionLike(node) || ts.forEachChild(node, holdsFunction) === true;

function editsOf(node) {
	if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isEnumDeclaration(node)) return [];
	if (ts.isExpressionStatement(node)) {
		const call = node.expression;
		if (ts.isCallExpression(call) && call.expression.kind === K.SuperKeyword) return [];
		return isWholeBranch(node) ? [] : [[node, ";"]];
	}
	if (ts.isThrowStatement(node) || ts.isContinueStatement(node))
		return isWholeBranch(node) ? [] : [[node, ";"]];
	if (ts.isReturnStatement(node)) {
		if (!node.expression) return isWholeBranch(node) ? [] : [[node, ";"]];
		const value = bare(node.expression);
		if (isGone(value) || value.kind === K.TrueKeyword || value.kind === K.FalseKeyword) return [];
		return [[node.expression, "undefined"]];
	}
	if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
		const condition = ts.isIfStatement(node) ? node.expression : node.condition;
		return isDev(condition)
			? [[condition, "false"]]
			: [
					[condition, "true"],
					[condition, "false"]
				];
	}
	if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword)
		return ts.isLiteralTypeNode(node.parent)
			? []
			: [[node, node.kind === K.TrueKeyword ? "false" : "true"]];
	if (ts.isNumericLiteral(node))
		return ts.isLiteralTypeNode(node.parent) || node.parent.name === node
			? []
			: [[node, `(${node.getText()} + 1)`]];
	if (!ts.isBinaryExpression(node)) return [];
	const { left, right, operatorToken } = node;
	if (LOGIC.has(operatorToken.kind))
		return [
			...(isDev(right) ? [] : [[node, left.getText()]]),
			...(isDev(left) ? [] : [[node, right.getText()]])
		].map(([at, text]) => [at, `(${text})`]);
	const swap =
		(isCondition(node) ? undefined : EQUALITY.get(operatorToken.kind)) ??
		SWAPS.get(operatorToken.kind);
	return swap === undefined || isText(left) || isText(right) ? [] : [[operatorToken, swap]];
}

// The condition of such an `if` already has a break that skips its only statement.
function isWholeBranch(node) {
	const block = ts.isBlock(node.parent) ? node.parent : node;
	return (
		ts.isIfStatement(block.parent) &&
		block.parent.elseStatement === undefined &&
		(block === node || block.statements.length === 1)
	);
}

function functionOf(node, source) {
	const names = [];
	for (let at = node; at && !ts.isSourceFile(at); at = at.parent)
		if (ts.isSourceFile(at.parent) || ts.isClassElement(at)) names.unshift(nameOf(at, source));
	return names.join(".");
}

function anchorOf(node) {
	for (let at = node; at.parent; at = at.parent) {
		const { parent } = at;
		if (parent.statements?.includes(at)) return [at, "before"];
		if (ts.isStatement(at) && !ts.isLabeledStatement(parent)) {
			if (ts.isIfStatement(parent) || ts.isIterationStatement(parent, false)) return [at, "around"];
		} else if (
			(ts.isArrowFunction(parent) && parent.body === at) ||
			((ts.isPropertyDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === at)
		)
			return [at, "value"];
	}
	return undefined;
}

export function breaksOf(file, text, isWanted) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
	const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
	const breaks = [];
	const seen = new Set();
	const visit = (node) => {
		for (const [target, to] of editsOf(node)) {
			const start = target.getStart(source);
			const first = lineOf(start);
			const last = ts.isStatement(target) && holdsFunction(target) ? first : lineOf(target.end);
			const place = functionOf(node, source);
			const key = `${start}:${target.end}:${to}`;
			const lines = Array.from({ length: last - first + 1 }, (_, i) => first + i);
			const anchor = anchorOf(target);
			if (seen.has(key) || !anchor || !lines.some((line) => isWanted(line, place))) continue;
			seen.add(key);
			const [at, how] = anchor;
			breaks.push({
				file,
				line: first,
				place,
				start,
				end: target.end,
				from: text.slice(start, target.end),
				to,
				anchor: { start: at.getStart(source), end: at.end, how }
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return breaks;
}

export function plant(text, breaks) {
	return [...breaks]
		.sort((a, b) => b.start - a.start)
		.reduce((out, { start, end, to }) => out.slice(0, start) + to + out.slice(end), text);
}

const MARK = `
function __reach(id) {
	const seen = (__reach.seen ??= new Set());
	if (seen.has(id)) return;
	seen.add(id);
	const process = globalThis.process;
	if (process?.env?.PROBE_OUT)
		process.getBuiltinModule("node:fs").appendFileSync(process.env.PROBE_OUT, id + "\\t" + (process.env.PROBE_TEST ?? "") + "\\n");
}
`;

export function mark(text, breaks) {
	const inserts = [];
	const seen = new Set();
	for (const { id, anchor } of breaks) {
		const { start, end, how } = anchor;
		const key = `${start}:${end}:${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const size = end - start;
		const [open, close] =
			how === "before"
				? [`__reach(${id});`, ""]
				: how === "around"
					? [`{__reach(${id});`, "}"]
					: [`(__reach(${id}), `, ")"];
		inserts.push({ at: start, side: 1, size: -size, text: open });
		if (close) inserts.push({ at: end, side: 0, size, text: close });
	}
	inserts.sort((a, b) => a.at - b.at || a.side - b.side || a.size - b.size);
	let out = "";
	let from = 0;
	for (const insert of inserts) {
		out += text.slice(from, insert.at) + insert.text;
		from = insert.at;
	}
	return out + text.slice(from) + MARK;
}
