/**
 * Contract checker. A contract in `contracts.yaml` has code that keeps it and
 * tests that prove it. Both link to its ID. `contract-faults/` holds the faults
 * that its tests catch, and `contracts.lock` holds the last review of all three.
 *
 *   node scripts/contracts.mjs check                  everything
 *   node scripts/contracts.mjs check <file...>        the comments and links of these files
 *   node scripts/contracts.mjs show <ID...>           a contract, its places and its tests
 *   node scripts/contracts.mjs review <ID...>         run the faults of these contracts, and
 *                                                     record that you read them if all are caught
 *
 * `--with <yaml>` adds contracts from another file, and `--root <dir>` reads another checkout.
 * `--workers <n>` runs the faults of a review in n copies of the repo at once.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseDocument } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ID = /^[A-Z]+-[1-9]\d*$/;
const ID_IN_TEXT = /\b[A-Z]+-[1-9]\d*\b/g;
const LINK = /^\/\/ contract: ([A-Z]+-[1-9]\d*(?:, [A-Z]+-[1-9]\d*)*)$/;
const LOOKS_LIKE_LINK = /\bcontracts?:/i;
const TOOL = [/^\/\/\/ <reference /, /^\/\* @vite-ignore \*\/$/, /^\/\*\* @internal \*\/$/];
const MARKERS = {
	"src/core/ecs/store.ts": [/^\/\/ ={10,}$/, /^\/\/ --- .+ ---$/],
	"src/core/ecs/ecs.ts": [/^\/\/ === (BEGIN|END) STORE PASS-THROUGH BAND ===$/]
};
const FIELDS = new Set(["rule", "why", "tests"]);
const FAULTS = "scripts/contract-faults";
const PRIVATE = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function filesOf(root) {
	const all = fs
		.readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
		.map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
		.map((file) => file.split(path.sep).join("/"))
		.sort();
	return {
		sources: all.filter((file) => !file.includes("/__tests__/")),
		tests: all.filter((file) => file.includes("/__tests__/"))
	};
}

export function readContracts(root, files) {
	const contracts = new Map();
	const retired = new Set();
	const problems = [];
	for (const file of files) {
		const full = path.resolve(root, file);
		if (!fs.existsSync(full)) {
			problems.push(`${file}: the file is missing`);
			continue;
		}
		const doc = parseDocument(fs.readFileSync(full, "utf8"));
		for (const error of doc.errors) problems.push(`${file}: ${error.message}`);
		if (doc.errors.length > 0) continue;
		for (const [id, body] of Object.entries(doc.toJS() ?? {})) {
			if (id === "RETIRED") {
				for (const old of body ?? []) retired.add(old);
				continue;
			}
			if (!ID.test(id)) problems.push(`${file}: "${id}" is not an ID such as ROW-1`);
			if (contracts.has(id)) problems.push(`${id}: two files hold this ID`);
			contracts.set(id, body);
		}
	}
	const seen = new Map();
	for (const [id, body] of contracts) {
		if (retired.has(id)) problems.push(`${id}: this ID is retired, so use a new one`);
		if (typeof body?.rule !== "string") {
			problems.push(`${id}: it has no rule`);
			continue;
		}
		for (const field of Object.keys(body)) {
			if (!FIELDS.has(field)) problems.push(`${id}: "${field}" is not a field of a contract`);
		}
		const plain = body.rule.toLowerCase().replace(/\W+/g, " ").trim();
		if (seen.has(plain)) problems.push(`${id}: it has the same rule as ${seen.get(plain)}`);
		seen.set(plain, id);
		for (const other of `${body.rule} ${body.why ?? ""}`.match(ID_IN_TEXT) ?? []) {
			if (!contracts.has(other)) problems.push(`${id}: it names ${other}, which does not exist`);
		}
	}
	return { contracts, problems };
}

export function testsOf(body) {
	return (body?.tests ?? []).flatMap((entry) => Object.entries(entry));
}

export function readFaults(root, contracts) {
	const faults = [];
	const problems = [];
	const pins = [];
	const texts = new Map();
	const holds = ({ file, from }) => {
		if (!texts.has(file)) {
			const full = path.join(root, file);
			texts.set(file, fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "");
		}
		return texts.get(file).split(from).length === 2;
	};
	const dir = path.join(root, FAULTS);
	for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
		if (!name.endsWith(".yaml")) continue;
		const file = `${FAULTS}/${name}`;
		const text = fs.readFileSync(path.join(dir, name), "utf8");
		const doc = parseDocument(text);
		for (const error of doc.errors) problems.push({ text: `${file}: ${error.message}` });
		if (doc.errors.length > 0) continue;
		const lines = text.split("\n");
		for (const [id, list] of Object.entries(doc.toJS() ?? {})) {
			const line = lines.indexOf(`${id}:`) + 1;
			if (!contracts.has(id)) {
				problems.push({ id, text: `${file}:${line}: ${id} does not exist` });
				continue;
			}
			for (const fault of list ?? []) {
				const found = holds(fault);
				faults.push({ id, ...fault, to: fault.to ?? "", found });
				if (!found)
					problems.push({
						id,
						text: `${file}:${line}: a fault of ${id} needs a text that ${fault.file} holds once. Write it again for the code of today: ${String(fault.from).trim().replace(/\s+/g, " ").slice(0, 90)}`
					});
			}
			if (list?.length > 0)
				pins.push({ id, file, line, place: file, code: hash(JSON.stringify(list)) });
		}
	}
	const proven = new Set(pins.map((pin) => pin.id));
	for (const id of contracts.keys())
		if (!proven.has(id)) problems.push({ id, text: `${id}: no fault proves its tests` });
	return { faults, problems, pins };
}

const RUNS = /^(runIf\(!?DEV\)|skipIf\(!?DEV\))$/;
const buildOf = (condition) =>
	/^(runIf\(DEV\)|skipIf\(!DEV\))$/.test(condition)
		? "development"
		: RUNS.test(condition)
			? "production"
			: undefined;
const NEVER = new Set(["skip", "todo", "fails"]);

const lineAt = (source, pos) => source.getLineAndCharacterOfPosition(pos).line + 1;

const linksAbove = (source, node) =>
	(ts.getLeadingCommentRanges(source.text, node.getFullStart()) ?? []).flatMap((range) =>
		idsOf(source.text.slice(range.pos, range.end))
	);

function readTypeTests(source, root) {
	return source.statements.filter(ts.isFunctionDeclaration).map((node) => ({
		title: node.name.text,
		line: lineAt(source, node.getStart(source)),
		end: lineAt(source, node.getEnd()),
		types: true,
		skipped: false,
		maybe: false,
		hash: () => testHash(root, source, node),
		links: linksAbove(source, node)
	}));
}

export function readTests(source, root = ROOT) {
	if (!isTestFile(source.fileName)) return readTypeTests(source, root);
	const found = [];
	const visit = (node, outer, state) => {
		if (!ts.isCallExpression(node)) {
			ts.forEachChild(node, (child) => visit(child, outer, state));
			return;
		}
		const names = calleeNames(node.expression);
		const isGroup = names[0] === "describe";
		const isNamed = isGroup || names[0] === "it" || names[0] === "test";
		const [first] = node.arguments;
		const title =
			first && ts.isStringLiteralLike(first)
				? first.text
				: first && ts.isTemplateExpression(first)
					? first.getText(source).slice(1, -1)
					: undefined;
		const conditions = isNamed ? conditionsOf(node.expression, source) : [];
		const now = isNamed
			? {
					skipped: state.skipped || names.some((name) => NEVER.has(name)),
					maybe: state.maybe || conditions.some((c) => !RUNS.test(c)),
					build: conditions.map(buildOf).find(Boolean) ?? state.build
				}
			: state;
		if (title !== undefined && isGroup) {
			for (const child of node.arguments) visit(child, [...outer, title], now);
			return;
		}
		const isTest =
			isNamed || (ts.isExpressionStatement(node.parent) && node.arguments.some(ts.isFunctionLike));
		if (title === undefined || !isTest) {
			ts.forEachChild(node, (child) => visit(child, outer, state));
			return;
		}
		const statement = ts.isExpressionStatement(node.parent) ? node.parent : node;
		found.push({
			title: [...outer, title].join(" > "),
			line: lineAt(source, node.getStart(source)),
			runLine: lineAt(source, isPlainCall(node) ? node.getStart(source) : node.expression.getEnd()),
			...now,
			hash: () => testHash(root, source, node),
			links: linksAbove(source, statement)
		});
	};
	visit(source, [], { skipped: false, maybe: false });
	return found;
}

const isPlainCall = (call) =>
	!ts.isCallExpression(call.expression) && !ts.isTaggedTemplateExpression(call.expression);

function calleeNames(node) {
	if (ts.isIdentifier(node)) return [node.text];
	if (ts.isPropertyAccessExpression(node)) return [...calleeNames(node.expression), node.name.text];
	if (ts.isCallExpression(node)) return calleeNames(node.expression);
	if (ts.isTaggedTemplateExpression(node)) return calleeNames(node.tag);
	return [];
}

function conditionsOf(node, source) {
	if (ts.isPropertyAccessExpression(node)) return conditionsOf(node.expression, source);
	if (!ts.isCallExpression(node)) return [];
	const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
	const own =
		name === "runIf" || name === "skipIf" ? [`${name}(${node.arguments[0]?.getText(source)})`] : [];
	return [...own, ...conditionsOf(node.expression, source)];
}

const isTestCall = (node) =>
	ts.isCallExpression(node) && ["it", "test", "describe"].includes(calleeNames(node.expression)[0]);

const parsed = new Map();

function parseTestFile(root, file) {
	const full = path.join(root, file);
	if (!parsed.has(full))
		parsed.set(
			full,
			fs.existsSync(full)
				? ts.createSourceFile(file, fs.readFileSync(full, "utf8"), ts.ScriptTarget.ESNext, true)
				: undefined
		);
	return parsed.get(full);
}

function declarationsOf(source) {
	if (source.contractNames) return source.contractNames;
	const names = new Map();
	const add = (name, node) => names.set(name, [...(names.get(name) ?? []), node]);
	const bind = (name, node) => {
		if (ts.isIdentifier(name)) add(name.text, node);
		else for (const part of name.elements) if (part.name) bind(part.name, node);
	};
	const visit = (node) => {
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			const from = node.moduleSpecifier.text;
			if (clause?.name) add(clause.name.text, { from, name: "default" });
			const bindings = clause?.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) add(bindings.name.text, { from, name: "*" });
			else
				for (const part of bindings?.elements ?? [])
					add(part.name.text, { from, name: (part.propertyName ?? part.name).text });
		} else if (ts.isVariableDeclaration(node)) bind(node.name, node);
		else if (
			ts.isFunctionDeclaration(node) ||
			ts.isClassDeclaration(node) ||
			ts.isEnumDeclaration(node)
		) {
			if (node.name) add(node.name.text, node);
		} else if (!ts.isFunctionLike(node) || isTestCall(node.parent) || isWrapper(node))
			ts.forEachChild(node, visit);
	};
	visit(source);
	source.contractNames = names;
	return names;
}

const isWrapper = (node) => ts.isCallExpression(node.parent) && holdsTest(node);

function holdsTest(node) {
	return isTestCall(node) || ts.forEachChild(node, holdsTest) === true;
}

function testHash(root, source, call) {
	const parts = [];
	const seen = new Set();
	const queue = [];
	const take = (file, node) => {
		parts.push(codeTokens(file, node).join("\u0000"));
		const names = declarationsOf(file);
		const visit = (part) => {
			if (ts.isIdentifier(part)) {
				const isLabel =
					(ts.isPropertyAccessExpression(part.parent) || ts.isPropertyAssignment(part.parent)) &&
					part.parent.name === part;
				if (!isLabel) for (const target of names.get(part.text) ?? []) queue.push([file, target]);
			}
			ts.forEachChild(part, visit);
		};
		visit(node);
	};
	take(source, call);
	for (let node = call; ts.isCallExpression(call) && node.parent; node = node.parent) {
		const parent = node.parent;
		if (ts.isSourceFile(parent) || ts.isBlock(parent)) {
			for (const statement of parent.statements) {
				if (statement !== node && ts.isExpressionStatement(statement) && !holdsTest(statement))
					take(source, statement);
			}
		} else
			ts.forEachChild(parent, (child) => {
				if (child !== node && !ts.isBlock(child)) take(source, child);
			});
	}
	for (let next; (next = queue.shift());) {
		const [file, target] = next;
		if (target.from === undefined) {
			const key = `${file.fileName}:${target.pos}`;
			if (seen.has(key) || (target.pos <= call.pos && target.end >= call.end)) continue;
			seen.add(key);
			take(file, target);
			continue;
		}
		const key = `${file.fileName}:${target.from}:${target.name}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const base = path.posix.join(path.posix.dirname(file.fileName), target.from);
		const inTests = target.from.startsWith(".") && `${base}/`.includes("/__tests__/");
		const other = inTests
			? [`${base}.ts`, `${base}/index.ts`, base]
					.map((name) => parseTestFile(root, name))
					.find(Boolean)
			: undefined;
		if (!other) parts.push(`${target.name} ${target.from}`);
		else if (target.name === "*") take(other, other);
		else for (const node of declarationsOf(other).get(target.name) ?? []) queue.push([other, node]);
	}
	return hash(parts.join("\u0001"));
}

const idsOf = (comment) => LINK.exec(comment)?.[1].split(", ") ?? [];

function pinnedTests(root, contracts) {
	const alone = [];
	const wanted = new Set(
		[...contracts.values()].flatMap((body) => testsOf(body).map(([file]) => file))
	);
	for (const file of filesOf(root).tests) {
		const text = fs.readFileSync(path.join(root, file), "utf8");
		if (text.includes("// contract: ")) wanted.add(file);
		if (/\.only\b/.test(text)) alone.push(file);
	}
	const problems = [];
	for (const file of alone) {
		const visit = (node) => {
			if (isTestCall(node) && calleeNames(node.expression).includes("only"))
				problems.push(`${file}: a test with "only" stops every other test of the file`);
			ts.forEachChild(node, visit);
		};
		visit(parseTestFile(root, file));
	}
	const unpinned = [];
	const pins = [];
	const byFile = new Map();
	for (const file of [...wanted].sort()) {
		const full = path.join(root, file);
		if (!fs.existsSync(full)) continue;
		const text = fs.readFileSync(full, "utf8");
		const source = parseTestFile(root, file);
		const tests = readTests(source, root);
		byFile.set(file, tests);
		const links = text.includes("// contract: ")
			? commentsOf(source).filter((comment) => idsOf(comment.text).length > 0).length
			: 0;
		const above = tests.filter((test) => test.links.length > 0).length;
		if (links > above)
			problems.push(`${file}: a link in a test file stands directly above the test that proves it`);
	}
	const named = new Set();
	for (const [id, body] of contracts) {
		for (const [file, title] of testsOf(body)) {
			const matches = byFile
				.get(file)
				?.filter((test) => test.title === title || test.title.endsWith(` > ${title}`));
			if (!matches) problems.push(`${id}: the test file ${file} does not exist`);
			else if (matches.length === 0) problems.push(`${id}: ${file} has no test "${title}"`);
			else if (matches.length > 1)
				problems.push(
					`${id}: ${file} has more than one test "${title}", so add its describe title`
				);
			else {
				const [test] = matches;
				named.add(`${id} ${file} ${test.line}`);
				if (test.skipped) problems.push(`${id}: the test "${title}" in ${file} does not run`);
				else if (test.maybe) problems.push(`${id}: the test "${title}" in ${file} may not run`);
				if (!test.links.includes(id))
					unpinned.push(
						`${file}:${test.line}: this test proves ${id}, so put its link above the test`
					);
				pins.push({
					id,
					file,
					line: test.line,
					place: `${file}: ${test.title}`,
					code: test.hash()
				});
			}
		}
	}
	for (const [file, tests] of byFile) {
		for (const test of tests) {
			for (const id of test.links) {
				if (!contracts.has(id)) unpinned.push(`${file}:${test.line}: ${id} does not exist`);
				else if (!named.has(`${id} ${file} ${test.line}`))
					unpinned.push(
						`${file}:${test.line}: ${id} does not name this test, so add it to the contract`
					);
			}
		}
	}
	return { problems, unpinned, pins };
}

function helperTexts(root, files) {
	const entries = Object.values(
		JSON.parse(fs.readFileSync(path.join(root, "jsr.json"), "utf8")).exports
	)
		.map((file) => file.replace(/^\.\//, ""))
		.filter((file) => file !== "src/internal.ts");
	const options = ts.parseJsonConfigFileContent(
		ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config,
		ts.sys,
		root
	).options;
	const program = ts.createProgram(
		files.map((file) => path.join(root, file)),
		{ ...options, noLib: true, types: [] }
	);
	const checker = program.getTypeChecker();
	const helpers = new Set();
	const visited = new Set();
	const visit = (node) => {
		if (visited.has(node)) return;
		visited.add(node);
		if (ts.canHaveModifiers(node) && ts.getCombinedModifierFlags(node) & PRIVATE) return;
		if (node.name && ts.isPrivateIdentifier(node.name)) return;
		if (node.name && ts.isIdentifier(node.name) && node.name.text.startsWith("_")) return;
		if (ts.getJSDocTags(node).some((tag) => tag.tagName.text === "internal")) return;
		const holder = ts.isVariableDeclaration(node) ? node.parent.parent : node;
		const file = path.relative(root, holder.getSourceFile().fileName);
		for (const doc of holder.jsDoc ?? []) helpers.add(`${file}:${doc.pos}`);
		for (const member of node.members ?? []) visit(member);
		for (const parameter of node.parameters ?? []) visit(parameter);
		if (node.type) visitType(node.type);
		if (node.initializer) visitValue(node.initializer);
	};
	const visitType = (node) => {
		if (ts.isTypeLiteralNode(node)) node.members.forEach(visit);
		else ts.forEachChild(node, visitType);
	};
	const visitValue = (node) => {
		if (ts.isObjectLiteralExpression(node)) node.properties.forEach(visit);
		else if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) visitValue(node.expression);
		else if (ts.isCallExpression(node)) node.arguments.forEach(visitValue);
	};
	for (const entry of entries) {
		const source = program.getSourceFile(path.join(root, entry));
		const module = source && checker.getSymbolAtLocation(source);
		for (let symbol of module ? checker.getExportsOfModule(module) : []) {
			if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
			for (const declaration of symbol.declarations ?? []) visit(declaration);
		}
	}
	return { program, helpers };
}

function commentsOf(source) {
	const text = source.text;
	const found = new Map();
	const collect = (ranges, node) => {
		for (const range of ranges ?? []) {
			if (!found.has(range.pos))
				found.set(range.pos, { pos: range.pos, text: text.slice(range.pos, range.end), node });
		}
	};
	const visit = (node) => {
		if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
			return;
		if (node.kind !== ts.SyntaxKind.JsxText) {
			collect(ts.getLeadingCommentRanges(text, node.getFullStart()), node);
			collect(ts.getTrailingCommentRanges(text, node.getEnd()), node);
		}
		for (const child of node.getChildren(source)) visit(child);
	};
	visit(source);
	return [...found.values()].sort((a, b) => a.pos - b.pos);
}

const isContainer = (node) =>
	ts.isClassLike(node) || ts.isInterfaceDeclaration(node) || ts.isModuleDeclaration(node);

function placeOf(source, comment) {
	const at = comment.pos;
	const pick = (nodes) =>
		nodes.find((node) => at >= node.getFullStart() && at < node.getEnd()) ??
		nodes.find((node) => node.getFullStart() >= at) ??
		nodes.at(-1);
	let node = pick([...source.statements]);
	if (!node) return undefined;
	const names = [nameOf(node, source)];
	if (isContainer(node) && at > node.getStart(source)) {
		const inside = at > (node.members?.pos ?? node.body?.pos ?? 0);
		const member = inside && pick([...(node.members ?? node.body?.statements ?? [])]);
		if (member) {
			node = member;
			names.push(nameOf(node, source));
		}
	}
	return { name: names.join("."), node };
}

export function nameOf(node, source) {
	if (ts.isConstructorDeclaration(node)) return "constructor";
	if (node.name) return node.name.getText(source);
	if (ts.isVariableStatement(node))
		return node.declarationList.declarations.map((d) => d.name.getText(source)).join(",");
	return ts.SyntaxKind[node.kind];
}

export function codeTokens(source, node = source) {
	const tokens = [];
	const visit = (part) => {
		if (part.kind >= ts.SyntaxKind.FirstJSDocNode && part.kind <= ts.SyntaxKind.LastJSDocNode)
			return;
		const children = part.getChildren(source);
		if (children.length === 0) {
			const text = part.getText(source);
			if (text !== "") tokens.push(text);
		} else children.forEach(visit);
	};
	if (isContainer(node)) {
		for (const member of node.members ?? node.body?.statements ?? [])
			tokens.push(nameOf(member, source));
		tokens.push(nameOf(node, source));
		(node.heritageClauses ?? []).forEach(visit);
	} else visit(node);
	return tokens;
}

function linksOf(source, file, comment) {
	const ids = idsOf(comment.text);
	const place = ids.length > 0 && placeOf(source, comment);
	if (!place) return [];
	const code = hash(codeTokens(source, place.node).join("\u0000"));
	const line = lineAt(source, comment.pos);
	return ids.map((id) => ({ id, file, line, place: `${file}#${place.name}`, code }));
}

export function scan(root = ROOT) {
	const files = filesOf(root).sources;
	const { program, helpers } = helperTexts(root, files);
	const problems = [];
	const links = [];
	for (const file of files) {
		const source = program.getSourceFile(path.join(root, file));
		const first = source.statements[0]?.getStart(source) ?? source.text.length;
		commentsOf(source).forEach((comment, index) => {
			const line = lineAt(source, comment.pos);
			if (idsOf(comment.text).length > 0) {
				links.push(...linksOf(source, file, comment));
				return;
			}
			if (index === 0 && comment.pos < first && comment.text.startsWith("/**")) return;
			if (helpers.has(`${file}:${comment.pos}`)) return;
			if (TOOL.some((pattern) => pattern.test(comment.text))) return;
			const lines = source.text.split("\n");
			const markers = MARKERS[file] ?? [];
			if (markers.some((pattern) => pattern.test(comment.text))) return;
			if (
				markers.length > 0 &&
				/^\s*\/\/ ={10,}$/.test(lines[line - 2] ?? "") &&
				/^\s*\/\/ ={10,}$/.test(lines[line] ?? "")
			)
				return;
			const start = comment.text.replace(/\s+/g, " ").slice(0, 70);
			problems.push({
				file,
				pos: comment.pos,
				end: comment.pos + comment.text.length,
				text: LOOKS_LIKE_LINK.test(comment.text)
					? `${file}:${line}: write a link as "// contract: ROW-1", with nothing else: ${start}`
					: `${file}:${line}: a comment is a link to a contract, so move this into contracts.yaml or delete it: ${start}`
			});
		});
	}
	return { problems, links };
}

export function readLock(root) {
	const file = path.join(root, "contracts.lock");
	const lock = new Map();
	if (!fs.existsSync(file)) return lock;
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		const [id, rule, code, ...place] = line.split(" ");
		lock.set(`${id} ${place.join(" ")}`, { id, rule, code, place: place.join(" ") });
	}
	return lock;
}

const isTestFile = (file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);

const ruleHash = (body) => hash(`${body.rule}\u0000${body.why ?? ""}`);

function placesOf(links) {
	const places = new Map();
	for (const link of links) {
		const key = `${link.id} ${link.place}`;
		const known = places.get(key);
		if (!known) places.set(key, { ...link });
		else if (!known.code.includes(link.code)) known.code = hash(known.code + link.code);
	}
	return places;
}

export function touched(root, file) {
	const full = path.join(root, file);
	const text = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
	const places = placesOf(commentsOf(source).flatMap((comment) => linksOf(source, file, comment)));
	const lock = readLock(root);
	const found = [];
	for (const [key, place] of places)
		if (lock.get(key)?.code !== place.code)
			found.push({ id: place.id, where: `${file}:${place.line}`, place: place.place });
	for (const [key, last] of lock)
		if (last.place.startsWith(`${file}#`) && !places.has(key))
			found.push({
				id: last.id,
				where: `${last.place}, where its link is gone`,
				place: last.place
			});
	return found;
}

function reviewProblems(root, contracts, links) {
	const lock = readLock(root);
	const places = placesOf(links);
	const problems = [];
	for (const [key, place] of places) {
		const body = contracts.get(place.id);
		if (typeof body?.rule !== "string") continue;
		const last = lock.get(key);
		const where = `${place.file}:${place.line}`;
		const then = `Then run: node scripts/contracts.mjs review ${place.id}`;
		const isFaults = place.file.startsWith(`${FAULTS}/`);
		if (!last)
			problems.push(
				isFaults
					? `${where}: the faults of ${place.id} are new. ${then}`
					: `${where}: the link to ${place.id} is new. Read the rule. ${then}`
			);
		else if (last.rule !== ruleHash(body))
			problems.push(
				isFaults
					? `${where}: the rule of ${place.id} changed. Make these faults break the new rule. ${then}`
					: `${where}: the rule of ${place.id} changed. Make this code agree. ${then}`
			);
		else if (last.code !== place.code && isFaults)
			problems.push(
				`${where}: the faults of ${place.id} changed. Make sure that each one breaks the rule. ${then}`
			);
		else if (last.code !== place.code)
			problems.push(
				place.file.includes("/__tests__/")
					? `${where}: a test of ${place.id} changed. Make sure that it still fails when the rule is broken. ${then}`
					: `${where}: the code under ${place.id} changed. Correct the rule if it is no longer true. ${then}`
			);
	}
	for (const [key, last] of lock) {
		if (!places.has(key) && contracts.has(last.id))
			problems.push(
				last.place.startsWith(`${FAULTS}/`)
					? `${last.place}: the faults of ${last.id} are gone. Then run: node scripts/contracts.mjs review ${last.id}`
					: `${last.place}: its link to ${last.id} is gone. Correct the rule if it is no longer true. Then run: node scripts/contracts.mjs review ${last.id}`
			);
		else if (!contracts.has(last.id))
			problems.push(
				`${last.id}: the contract is gone. Add the ID to RETIRED. Then run: node scripts/contracts.mjs review ${last.id}`
			);
	}
	return problems;
}

export function check(root = ROOT, { files = [], extra = [] } = {}) {
	const { contracts, problems: found } = readContracts(root, ["contracts.yaml", ...extra]);
	const { problems: comments, links } = scan(root);
	const tests = pinnedTests(root, contracts);
	const wanted = (file) =>
		files.length === 0 || files.some((name) => file === name || file.startsWith(`${name}/`));
	const problems = [
		...found,
		...tests.problems,
		...comments.filter((problem) => wanted(problem.file)).map((problem) => problem.text)
	];
	const used = new Set();
	for (const link of links) {
		used.add(link.id);
		if (wanted(link.file) && !contracts.has(link.id))
			problems.push(`${link.file}:${link.line}: ${link.id} does not exist`);
	}
	if (files.length === 0) {
		for (const id of contracts.keys())
			if (!used.has(id)) problems.push(`${id}: no source file links to it`);
		for (const [id, body] of contracts)
			if (testsOf(body).length === 0) problems.push(`${id}: no test proves it`);
		const faults = readFaults(root, contracts);
		problems.push(
			...tests.unpinned,
			...faults.problems.map((problem) => problem.text),
			...reviewProblems(root, contracts, [...links, ...tests.pins, ...faults.pins])
		);
	}
	return { problems, contracts, links };
}

export function review(root, ids) {
	const { contracts } = readContracts(root, ["contracts.yaml"]);
	const known = new Set([...readLock(root).values()].map((entry) => entry.id));
	const missing = ids.filter((id) => !contracts.has(id) && !known.has(id));
	const alive = ids.filter((id) => contracts.has(id));
	const pins = [
		...scan(root).links,
		...pinnedTests(root, contracts).pins,
		...readFaults(root, contracts).pins
	];
	const entries = [...placesOf(pins)].filter(
		([, place]) => ids.includes(place.id) && typeof contracts.get(place.id)?.rule === "string"
	);
	const record = () => {
		const lock = readLock(root);
		for (const [key, entry] of lock) if (ids.includes(entry.id)) lock.delete(key);
		for (const [key, { id, code, place }] of entries)
			lock.set(key, { id, rule: ruleHash(contracts.get(id)), code, place });
		const byId = (a, b) =>
			a.id.localeCompare(b.id, "en", { numeric: true }) || (a.place < b.place ? -1 : 1);
		const lines = [...lock.values()]
			.sort(byId)
			.map((entry) => `${entry.id} ${entry.rule} ${entry.code} ${entry.place}`);
		fs.writeFileSync(path.join(root, "contracts.lock"), `${lines.join("\n")}\n`);
	};
	return { missing, alive, record };
}

function catchesFaults(root, ids, workers) {
	const script = path.join(ROOT, "scripts", "contract-faults.mjs");
	const more = workers === undefined ? [] : ["--workers", workers];
	const { status } = spawnSync("node", [script, ...ids, "--root", root, ...more], {
		stdio: "inherit"
	});
	return status === 0;
}

function main() {
	const [command, ...rest] = process.argv.slice(2);
	const extra = [];
	const names = [];
	let root = ROOT;
	let workers;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--with") extra.push(rest[++i]);
		else if (rest[i] === "--root") root = path.resolve(rest[++i]);
		else if (rest[i] === "--workers") workers = rest[++i];
		else names.push(rest[i]);
	}
	if (command === "check") {
		const { problems, contracts } = check(root, { files: names, extra });
		for (const problem of problems) console.log(problem);
		console.log(
			problems.length === 0
				? `The ${contracts.size} contracts agree with their code and their tests`
				: `${problems.length} problems`
		);
		process.exitCode = problems.length === 0 ? 0 : 1;
	} else if (command === "show" && names.length > 0) {
		const { contracts, links } = check(root, { extra });
		for (const id of names) {
			const body = contracts.get(id);
			if (!body) {
				console.log(`${id} does not exist`);
				process.exitCode = 1;
				continue;
			}
			console.log(`${id}\n  rule: ${body.rule}`);
			if (body.why) console.log(`  why: ${body.why}`);
			for (const link of links.filter((link) => link.id === id))
				console.log(`  place: ${link.file}:${link.line}`);
			for (const [file, title] of testsOf(body)) console.log(`  test: ${file}: ${title}`);
		}
	} else if (command === "review" && names.length > 0) {
		const { missing, alive, record } = review(root, names);
		if (missing.length > 0) {
			console.log(`Nothing is recorded: ${missing.join(", ")} is not in contracts.yaml`);
			process.exitCode = 1;
		} else if (alive.length > 0 && !catchesFaults(root, alive, workers)) {
			console.log("Nothing is recorded: first correct the tests or the faults above");
			process.exitCode = 1;
		} else {
			record();
			console.log(`Reviewed ${names.join(", ")}`);
		}
	} else {
		console.log(
			"Usage: node scripts/contracts.mjs check [file...] | show <ID...> | review <ID...>"
		);
		process.exitCode = 1;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
