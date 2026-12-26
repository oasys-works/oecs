import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const SCRIPT = path.join(ROOT, "scripts/contracts.mjs");

type Files = Record<string, string>;
type Result = { ok: boolean; out: string };

function run(root: string, ...args: string[]): Promise<Result> {
	return new Promise((resolve) => {
		execFile("node", [SCRIPT, ...args, "--root", root], (error, stdout, stderr) =>
			resolve({ ok: error === null, out: stdout + stderr })
		);
	});
}

const FILES: Files = {
	"contracts.yaml": `RETIRED: [ROW-9]
ROW-1:
  rule: The last row fills a removed row.
  tests:
    - src/__tests__/row.test.ts: moves the last row
ROW-2:
  rule: A row index is not an id.
  tests:
    - src/__tests__/row.test.ts: ids > stay
    - src/__tests__/row.test.ts: ids > keep %s
    - src/__tests__/row.test.ts: moves the last row
`,
	"src/table.ts": `/** Rows. The table of one archetype. */

/** Helper text for the users of the package. */
export class Table {
	/** Removes a row. */
	// contract: ROW-1, ROW-2
	remove(row: number): number {
		return row + 1;
	}

	keep(row: number): number {
		return row;
	}
}
`,
	"src/index.ts": `export { Table } from "./table";\n`,
	"src/__tests__/row.test.ts": `import { same } from "./helper";
import { other } from "./other";
const CASES = [[1, 1]];
const UNUSED = 1;
function expectRow(row: number): void {
	expect(row).toBe(1);
}
// A comment of a test is free.
// contract: ROW-1, ROW-2
it("moves the last row", () => {
	expectRow(1);
});
describe("ids", () => {
	beforeEach(() => reset(1));
	// contract: ROW-2
	it("stay", () => {});
	it("move", () => {});
	// contract: ROW-2
	it.each(CASES)("keep %s", (a, b) => same(a, b));
});
describe("rows", () => {
	it("stay", () => {});
});
`,
	"src/__tests__/helper.ts": `export const same = (a: number, b: number): void => equal(a, b);
const equal = (a: number, b: number): void => expect(a).toBe(b);
export const unused = 1;
`,
	"src/__tests__/other.ts": `export const other = 1;\n`,
	"jsr.json": `{ "exports": { ".": "./src/index.ts" } }`
};

const roots: string[] = [];

function write(files: Files): string {
	const root = mkdtempSync(path.join(tmpdir(), "contracts-"));
	roots.push(root);
	cpSync(path.join(ROOT, "tsconfig.json"), path.join(root, "tsconfig.json"));
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), text);
	}
	return root;
}

let lock = "";

beforeAll(async () => {
	const root = write(FILES);
	await run(root, "review", "ROW-1", "ROW-2");
	lock = readFileSync(path.join(root, "contracts.lock"), "utf8");
});

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function checked(change: Files = {}): Promise<Result> {
	return run(write({ ...FILES, "contracts.lock": lock, ...change }), "check");
}

function swap(file: string, from: string, to: string): Files {
	if (!FILES[file].includes(from)) throw new Error(`${file} does not hold ${from}`);
	return { [file]: FILES[file].replace(from, to) };
}

const TABLE = "src/table.ts";
const YAML = "contracts.yaml";
const TESTS = "src/__tests__/row.test.ts";

describe("contracts", () => {
	it("src holds links and no prose, and every contract agrees with its code and its tests", async () => {
		expect(await run(ROOT, "check")).toMatchObject({ ok: true });
	});
});

describe.concurrent("a review", () => {
	it("refuses an ID that is not in contracts.yaml, and records nothing", async () => {
		const root = write({ ...FILES, "contracts.lock": lock });
		const { ok, out } = await run(root, "review", "ROW-1", "ROW-7");
		expect(out).toContain("ROW-7 is not in contracts.yaml");
		expect(ok).toBe(false);
		expect(readFileSync(path.join(root, "contracts.lock"), "utf8")).toBe(lock);
	});
});

describe.concurrent("the contract checker accepts", () => {
	it.each<[string, Files]>([
		["a source that agrees with its contracts", {}],
		["a new layout of linked code", swap(TABLE, "return row + 1;", "return row\n\t\t\t+ 1;")],
		["a change of code that has no link", swap(TABLE, "return row;", "return row - 1;")],
		[
			"a change of a test that proves nothing",
			swap(TESTS, `it("move", () => {})`, `it("go", () => {})`)
		],
		["a change of a value that no contract test uses", swap(TESTS, "UNUSED = 1", "UNUSED = 2")],
		[
			"a change of a helper that no contract test uses",
			swap("src/__tests__/helper.ts", "unused = 1", "unused = 2")
		]
	])("%s", async (_name, change) => {
		const { ok, out } = await checked(change);
		expect(out).toContain("agree with their code and their tests");
		expect(ok).toBe(true);
	});
});

describe.concurrent("a function of a type test file is a proof", () => {
	const file = "src/__tests__/types.ts";
	const source = `// contract: ROW-1
function rowTypes(): void {
	const row: number = 1;
	void row;
}
function otherTypes(): void {}
void rowTypes;
void otherTypes;
`;
	const yaml = FILES[YAML].replace(
		"moves the last row\nROW-2",
		`moves the last row\n    - ${file}: rowTypes\nROW-2`
	);

	it("is pinned, and a change of it asks for a review", async () => {
		const root = write({ ...FILES, [YAML]: yaml, [file]: source });
		expect((await run(root, "review", "ROW-1", "ROW-2")).ok).toBe(true);
		expect(await run(root, "check")).toMatchObject({ ok: true });
		writeFileSync(
			path.join(root, file),
			source.replace("otherTypes(): void {}", "otherTypes(): void { void 0; }")
		);
		expect(await run(root, "check")).toMatchObject({ ok: true });
		writeFileSync(path.join(root, file), source.replace("number = 1", "unknown = 1"));
		const { ok, out } = await run(root, "check");
		expect(out).toContain("a test of ROW-1 changed");
		expect(ok).toBe(false);
	});
});

describe.concurrent("a test that one build runs is a proof", () => {
	it.each(["it.runIf(DEV)", "it.runIf(!DEV)", "it.skipIf(!DEV)"])("%s", async (call) => {
		const { out } = await checked(swap(TESTS, 'it("moves', `${call}("moves`));
		expect(out).toContain("a test of ROW-1 changed");
		expect(out).not.toContain("may not run");
	});
});

describe.concurrent("the contract checker refuses", () => {
	const keep = "\t\treturn row;";
	it.each<[string, Files, string]>([
		[
			"prose in a line comment",
			swap(TABLE, keep, `\t\t// keeps it\n${keep}`),
			"a comment is a link"
		],
		["prose after code", swap(TABLE, keep, `${keep} // keeps it`), "a comment is a link"],
		["prose in a link", swap(TABLE, "ROW-1, ROW-2", "ROW-1, the last row"), "write a link as"],
		[
			"a doc comment on a name that the package does not export",
			{ [TABLE]: `${FILES[TABLE]}\n/** Not public. */\nexport const secret = 1;\n` },
			"Not public."
		],
		[
			"a link to nothing",
			swap(TABLE, "ROW-1, ROW-2", "ROW-1, ROW-2, ROW-3"),
			"ROW-3 does not exist"
		],
		[
			"a contract with no code",
			swap(TABLE, "ROW-1, ROW-2", "ROW-1"),
			"ROW-2: no source file links to it"
		],
		[
			"a new link until it is reviewed",
			swap(TABLE, "\tkeep(", "\t// contract: ROW-1\n\tkeep("),
			"the link to ROW-1 is new"
		],
		[
			"changed code",
			swap(TABLE, "return row + 1;", "return row + 2;"),
			"the code under ROW-1 changed"
		],
		["a changed rule", swap(YAML, "is not an id", "is never an id"), "the rule of ROW-2 changed"],
		[
			"a contract that went away",
			{ [YAML]: FILES[YAML].slice(0, FILES[YAML].indexOf("ROW-2")) },
			"ROW-2: the contract is gone"
		],
		[
			"two contracts with one rule",
			swap(YAML, "A row index is not an id.", "the last row fills a removed row"),
			"the same rule as ROW-1"
		],
		["one ID twice", swap(YAML, "ROW-2:", "ROW-1:"), "Map keys must be unique"],
		["a retired ID", swap(YAML, "[ROW-9]", "[ROW-2]"), "ROW-2: this ID is retired"],
		[
			"a rule that names nothing",
			swap(YAML, "is not an id.", "is not an id, see ROW-7."),
			"names ROW-7"
		],
		[
			"a contract with no test",
			swap(
				YAML,
				"\n  tests:\n    - src/__tests__/row.test.ts: moves the last row\nROW-2",
				"\nROW-2"
			),
			"ROW-1: no test proves it"
		],
		[
			"a renamed test",
			swap(TESTS, "moves the last row", "moves a row"),
			'has no test "moves the last row"'
		],
		[
			"a changed helper of a test",
			swap(TESTS, "expect(row).toBe(1);", "void row;"),
			"a test of ROW-1 changed"
		],
		[
			"a changed helper from another test file",
			swap("src/__tests__/helper.ts", "expect(a).toBe(b)", "void 0"),
			"a test of ROW-2 changed"
		],
		["a changed table of cases", swap(TESTS, "[[1, 1]]", "[]"), "a test of ROW-2 changed"],
		["a changed hook", swap(TESTS, "reset(1)", "reset(2)"), "a test of ROW-2 changed"],
		[
			"a group that may not run",
			swap(TESTS, 'describe("ids"', 'describe.runIf(false)("ids"'),
			"may not run"
		],
		["a test that may not run", swap(TESTS, 'it("moves', 'it.skipIf(slow)("moves'), "may not run"],
		[
			"a test that runs alone",
			swap(TESTS, 'describe("rows", () => {\n\tit(', 'describe("rows", () => {\n\tit.only('),
			"only"
		],
		["a changed test", swap(TESTS, "expectRow(1);", ""), "a test of ROW-1 changed"],
		["a skipped test", swap(TESTS, 'it("moves', 'it.skip("moves'), "does not run"],
		[
			"a skipped group of tests",
			swap(TESTS, 'describe("ids"', 'describe.skip("ids"'),
			"does not run"
		],
		["a test without its link", swap(TESTS, "ROW-1, ROW-2", "ROW-1"), "this test proves ROW-2"],
		[
			"a link of a test that the contract does not name",
			swap(TESTS, '\tit("move"', '\t// contract: ROW-1\n\tit("move"'),
			"ROW-1 does not name this test"
		],
		[
			"a test link to nothing",
			swap(TESTS, "ROW-1, ROW-2", "ROW-1, ROW-2, ROW-4"),
			"ROW-4 does not exist"
		],
		[
			"a link inside a test",
			swap(TESTS, "\texpectRow(1)", "\t// contract: ROW-1\n\texpectRow(1)"),
			"stands directly above the test"
		],
		["a title that two tests share", swap(YAML, "ids > stay", "stay"), "more than one test"]
	])("%s", async (_name, change, message) => {
		const { ok, out } = await checked(change);
		expect(out).toContain(message);
		expect(ok).toBe(false);
	});
});
