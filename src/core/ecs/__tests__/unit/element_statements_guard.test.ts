/**
 * Reads the source, because the rule is about speed: a statement that all column
 * types share gives the same values, and a timing test is not reliable.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { TYPE_TAG } from "../../../store/descriptor";

const ARRAYS = [
	"Float32Array",
	"Float64Array",
	"Int16Array",
	"Int32Array",
	"Int8Array",
	"Uint16Array",
	"Uint32Array",
	"Uint8Array"
];

function parse(file: string): ts.SourceFile {
	const path = fileURLToPath(new URL(`../../${file}`, import.meta.url));
	return ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.ESNext, true);
}

function find<T extends ts.Node>(root: ts.Node, is: (node: ts.Node) => node is T): T[] {
	const found: T[] = [];
	const visit = (node: ts.Node): void => {
		if (is(node)) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}

function arrayOf(element: ts.ElementAccessExpression): string {
	const target = ts.isParenthesizedExpression(element.expression)
		? element.expression.expression
		: element.expression;
	return ts.isAsExpression(target) ? target.type.getText() : "no single type";
}

function writtenArrays(root: ts.Node): string[] {
	return find(root, ts.isBinaryExpression)
		.filter((node) => node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
		.map((node) => node.left)
		.filter(ts.isElementAccessExpression)
		.map(arrayOf);
}

function readArrays(root: ts.Node): string[] {
	return find(root, ts.isReturnStatement)
		.map((node) => node.expression)
		.filter((node) => node !== undefined)
		.filter(ts.isElementAccessExpression)
		.map(arrayOf);
}

describe("each column type has its own statement for an element", () => {
	// contract: COMP-7
	it.each(["writeElemOf", "writeElem"])("%s writes each type in one statement", (name) => {
		const [body] = find(parse("row_kinds.ts"), ts.isFunctionDeclaration).filter(
			(node) => node.name?.text === name
		);
		expect(writtenArrays(body).sort()).toEqual(ARRAYS);
	});

	// contract: COMP-7
	it("a ref has its own getter and its own setter for each type", () => {
		const [table] = find(parse("ref.ts"), ts.isVariableDeclaration).filter(
			(node) => node.name.getText() === "ACCESSORS"
		);
		const factories = (table.initializer as ts.ObjectLiteralExpression).properties;
		expect(factories.map((node) => node.name?.getText()).sort()).toEqual(
			Object.keys(TYPE_TAG).sort()
		);
		expect(factories.flatMap(writtenArrays).sort()).toEqual(ARRAYS);
		expect(factories.flatMap(readArrays).sort()).toEqual(ARRAYS);
		for (const factory of factories) {
			expect(writtenArrays(factory)).toHaveLength(1);
			expect(readArrays(factory)).toEqual(writtenArrays(factory));
		}
	});
});
