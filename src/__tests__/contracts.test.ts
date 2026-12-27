import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from "node:fs";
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

// Writes the lock of a repo whose tests cannot run. The command line has no such way.
async function record(root: string, ...ids: string[]): Promise<void> {
	const { review } = await import(/* @vite-ignore */ SCRIPT);
	review(root, ids).record();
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
	"scripts/contract-faults/ROW.yaml": `ROW-1:
  - file: src/table.ts
    from: remove(
    to: drop(
ROW-2:
  - file: src/table.ts
    from: class Table
    to: class Rows
`,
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
	await record(root, "ROW-1", "ROW-2");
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
const FAULTS = "scripts/contract-faults/ROW.yaml";

const RUNNABLE: Files = {
	[YAML]: `ROW-1:
  rule: The last row fills a removed row.
  tests:
    - ${TESTS}: moves the last row
`,
	[TABLE]: `// contract: ROW-1
export const remove = (row: number): number => row + 1;
`,
	"src/index.ts": `export { remove } from "./table";\n`,
	[TESTS]: `import { expect, it } from "vitest";
import { remove } from "../table";
// contract: ROW-1
it("moves the last row", () => {
	expect(remove(1)).toBe(2);
});
`,
	[FAULTS]: `ROW-1:
  - file: ${TABLE}
    from: row + 1
    to: row
`,
	"tsconfig.json": `{ "compilerOptions": { "strict": true, "module": "ESNext" } }`,
	"vitest.config.ts": `export default { define: { __DEV__: true } };\n`,
	"jsr.json": FILES["jsr.json"]
};

function writeRunnable(change: Files = {}): string {
	const root = write({ ...RUNNABLE, ...change });
	symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
	return root;
}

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

	it("records a contract whose tests catch every fault", async () => {
		const root = writeRunnable();
		const { ok, out } = await run(root, "review", "ROW-1");
		expect(out).toContain("Reviewed ROW-1");
		expect(ok).toBe(true);
		expect(await run(root, "check")).toMatchObject({ ok: true });
	});

	it("records nothing when a fault gets past the tests", async () => {
		const weak = RUNNABLE[TESTS].replace("toBe(2)", "toBeDefined()");
		const root = writeRunnable({ [TESTS]: weak });
		const { ok, out } = await run(root, "review", "ROW-1");
		expect(out).toContain("is caught by no test of the contract");
		expect(out).toContain("Nothing is recorded");
		expect(ok).toBe(false);
		expect(existsSync(path.join(root, "contracts.lock"))).toBe(false);
	});

	it("takes a retired contract out of the lock", async () => {
		const at = FILES[YAML].indexOf("ROW-2");
		const root = write({
			...FILES,
			"contracts.lock": lock,
			[YAML]: FILES[YAML].slice(0, at).replace("[ROW-9]", "[ROW-2, ROW-9]")
		});
		expect(await run(root, "review", "ROW-2")).toMatchObject({ ok: true });
		const after = readFileSync(path.join(root, "contracts.lock"), "utf8");
		expect(after).toContain("ROW-1 ");
		expect(after).not.toContain("ROW-2 ");
	});
});

describe.concurrent("the hook of an agent", () => {
	const HOOK = path.join(ROOT, "scripts/contract-hook.mjs");

	function hook(root: string, event: string, input: object = {}): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = execFile(
				"node",
				[HOOK],
				{ cwd: root, env: { ...process.env, TMPDIR: root } },
				(error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout))
			);
			child.stdin?.end(
				JSON.stringify({ session_id: "s", cwd: root, hook_event_name: event, ...input })
			);
		});
	}

	const edited = (root: string, file: string, more: object = {}): Promise<string> =>
		hook(root, "PostToolUse", { tool_input: { file_path: path.join(root, file) }, ...more });
	const ran = (root: string, command: string): Promise<string> =>
		hook(root, "PostToolUse", { tool_input: { command } });
	const locked = (change: Files = {}): string =>
		write({ ...FILES, "contracts.lock": lock, ...change });
	const broken = swap(TABLE, "return row + 1;", "return row + 2;");

	it("shows the rules of the code that an edit changed", async () => {
		const out = JSON.parse(await edited(locked(broken), TABLE)).hookSpecificOutput;
		expect(out.hookEventName).toBe("PostToolUse");
		expect(out.additionalContext).toContain("ROW-1");
		expect(out.additionalContext).toContain("The last row fills a removed row.");
		expect(out.additionalContext).toContain("A row index is not an id.");
	});

	it("shows the rule of a link that an edit removed", async () => {
		const root = locked(swap(TABLE, "ROW-1, ROW-2", "ROW-1"));
		const out = await edited(root, TABLE);
		expect(out).toContain("A row index is not an id.");
		expect(out).not.toContain("The last row fills a removed row.");
	});

	it.each<[string, Files, string]>([
		["code without a link", swap(TABLE, "return row;", "return row - 1;"), TABLE],
		["a test", swap(TESTS, "expectRow(1);", ""), TESTS],
		["a file outside src", { "notes.ts": "" }, "notes.ts"]
	])("says nothing after an edit of %s", async (_name, change, file) => {
		expect(await edited(locked(change), file)).toBe("");
	});

	it("shows a rule one time for each prompt and each agent", async () => {
		const root = locked(broken);
		expect(await edited(root, TABLE)).toContain("ROW-1");
		expect(await edited(root, TABLE)).toBe("");
		expect(await edited(root, TABLE, { agent_id: "a" })).toContain("ROW-1");
		expect(await hook(root, "UserPromptSubmit")).toBe("");
		expect(await edited(root, TABLE)).toContain("ROW-1");
	});

	it("keeps the agent at work while the check fails, until the same problems remain", async () => {
		const root = locked(broken);
		await edited(root, TABLE);
		const first = JSON.parse(await hook(root, "Stop"));
		expect(first.decision).toBe("block");
		expect(first.reason).toContain("the code under ROW-1 changed");
		const second = JSON.parse(await hook(root, "Stop", { stop_hook_active: true }));
		expect(second.decision).toBeUndefined();
		expect(second.systemMessage).toContain("contract problems remain");
	});

	it("sends the agent back again after it solved some of the problems", async () => {
		const root = locked({ ...broken, ...swap(YAML, "is not an id", "is never an id") });
		await edited(root, TABLE);
		expect(await hook(root, "Stop")).toContain("the rule of ROW-2 changed");
		writeFileSync(path.join(root, YAML), FILES[YAML]);
		const out = JSON.parse(await hook(root, "Stop", { stop_hook_active: true }));
		expect(out.decision).toBe("block");
		expect(out.reason).not.toContain("the rule of ROW-2 changed");
	});

	it("lets the agent stop when the check passes", async () => {
		const root = locked();
		await edited(root, TABLE);
		expect(await hook(root, "Stop")).toBe("");
	});

	it("counts a file that a command of the agent names", async () => {
		const root = locked(broken);
		expect(await ran(root, `sed -i '' s/1/2/ ${TABLE}`)).toBe("");
		expect(await hook(root, "Stop")).toContain("block");
	});

	it("counts a script that a fault can break", async () => {
		const root = locked({ ...broken, "scripts/build.ts": "void 1;\n" });
		await ran(root, "node edit.mjs scripts/build.ts");
		expect(await hook(root, "Stop")).toContain("block");
	});

	it("lets the agent stop when somebody else changed the code", async () => {
		const root = locked(broken);
		await ran(root, "ls");
		expect(await hook(root, "Stop")).toBe("");
	});

	it("lets the agent stop when nothing changed since the prompt", async () => {
		const root = locked(broken);
		await edited(root, TABLE);
		await hook(root, "UserPromptSubmit");
		expect(await hook(root, "Stop")).toBe("");
		writeFileSync(path.join(root, TABLE), broken[TABLE]);
		await edited(root, TABLE);
		expect(await hook(root, "Stop")).toContain("block");
	});

	it("lets the agent stop while another agent still works", async () => {
		const tasks = { background_tasks: [{ id: "1", type: "subagent", status: "running" }] };
		const root = locked(broken);
		await edited(root, TABLE);
		expect(await hook(root, "Stop", tasks)).toBe("");
	});
});

describe.concurrent("the pre-commit hook", () => {
	const HOOK = path.join(ROOT, "scripts/pre-commit.mjs");
	const who = { NAME: "test", EMAIL: "test@example.com" };
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
		GIT_AUTHOR_NAME: who.NAME,
		GIT_AUTHOR_EMAIL: who.EMAIL,
		GIT_COMMITTER_NAME: who.NAME,
		GIT_COMMITTER_EMAIL: who.EMAIL
	};
	const git = (root: string, ...args: string[]): string =>
		execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
	const broken = swap(TABLE, "return row + 1;", "return row + 2;");

	function staged(files: Files): string {
		const root = write(files);
		git(root, "init", "-q");
		git(root, "add", "-A");
		return root;
	}

	const commit = (root: string): Promise<Result> =>
		new Promise((resolve) => {
			execFile("node", [HOOK], { cwd: root, env }, (error, stdout, stderr) =>
				resolve({ ok: error === null, out: stdout + stderr })
			);
		});

	it("reads what the commit holds, and not the working tree", async () => {
		const good = staged({ ...FILES, "contracts.lock": lock });
		writeFileSync(path.join(good, TABLE), broken[TABLE]);
		expect(await commit(good)).toMatchObject({ ok: true });
		const bad = staged({ ...FILES, "contracts.lock": lock, ...broken });
		writeFileSync(path.join(bad, TABLE), FILES[TABLE]);
		const { ok, out } = await commit(bad);
		expect(out).toContain("the code under ROW-1 changed");
		expect(ok).toBe(false);
	});

	it("holds the files outside src that a fault breaks", async () => {
		const faults = `${FILES[FAULTS]}  - file: scripts/build.ts\n    from: "1"\n    to: "2"\n`;
		const root = write({ ...FILES, [FAULTS]: faults, "scripts/build.ts": "void 1;\n" });
		await record(root, "ROW-1", "ROW-2");
		git(root, "init", "-q");
		git(root, "add", "-A");
		expect(await commit(root)).toEqual({ ok: true, out: "" });
		writeFileSync(path.join(root, "scripts/build.ts"), "void 3;\n");
		git(root, "add", "-A");
		expect((await commit(root)).out).toContain("a fault of ROW-2 needs a text");
	});

	it("lets a commit of docs pass, also when the code before it has problems", async () => {
		const root = staged({ ...FILES, "contracts.lock": lock, ...broken });
		const tree = git(root, "write-tree");
		git(root, "update-ref", "HEAD", git(root, "commit-tree", tree, "-m", "first"));
		writeFileSync(path.join(root, "notes.md"), "notes\n");
		git(root, "add", "-A");
		expect(await commit(root)).toEqual({ ok: true, out: "" });
		writeFileSync(path.join(root, "src/index.ts"), "");
		git(root, "add", "-A");
		expect(await commit(root)).toMatchObject({ ok: false });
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
		await record(root, "ROW-1", "ROW-2");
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
		["a title that two tests share", swap(YAML, "ids > stay", "stay"), "more than one test"],
		[
			"a contract with no fault",
			{ [FAULTS]: FILES[FAULTS].slice(0, FILES[FAULTS].indexOf("ROW-2")) },
			"ROW-2: no fault proves its tests"
		],
		["a fault of no contract", swap(FAULTS, "ROW-2:", "ROW-3:"), "ROW-3 does not exist"],
		[
			"a fault whose text is not in the code",
			swap(FAULTS, "from: remove(", "from: removed("),
			"a fault of ROW-1 needs a text that src/table.ts holds once"
		],
		[
			"a fault whose text is in the code twice",
			swap(FAULTS, "from: remove(", "from: return row"),
			"a fault of ROW-1 needs a text that src/table.ts holds once"
		],
		[
			"a fault of a file that does not exist",
			swap(FAULTS, "src/table.ts", "src/rows.ts"),
			"a fault of ROW-1 needs a text that src/rows.ts holds once"
		],
		["a changed fault", swap(FAULTS, "to: drop(", "to: remove("), "the faults of ROW-1 changed"]
	])("%s", async (_name, change, message) => {
		const { ok, out } = await checked(change);
		expect(out).toContain(message);
		expect(ok).toBe(false);
	});
});
