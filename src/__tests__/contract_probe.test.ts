import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const OLD = `export function old(row: number): number {
	return row * 2;
}
`;
// The production suite takes each test file that holds this condition in a call.
const RELEASED = "!DEV";
const FILES: Record<string, string> = {
	"contracts.yaml": `ROW-1:
  rule: The last row fills a removed row.
  tests:
    - src/__tests__/row.test.ts: moves the last row
`,
	"src/table.ts": `${OLD}// contract: ROW-1
export function remove(row: number): number {
	return row + 1;
}
export function clamp(row: number, end: number): number {
	if (row > end) return end;
	return row;
}
// contract: ROW-1
export function late(row: number): number {
	return row + 1;
}
export function never(row: number): number {
	return row + 1;
}
export function released(row: number): number {
	if (DEV) throw new Error("no");
	return row + 1;
}
export function crash(row: number): number {
	if (row > 100) process.kill(process.pid, "SIGKILL");
	return row;
}
export function threaded(row: number): number {
	return row + 1;
}
declare const __DEV__: boolean;
const DEV = typeof __DEV__ !== "undefined" ? __DEV__ : false;
`,
	"src/__tests__/row.test.ts": `import { expect, it } from "vitest";
import { clamp, late, old, released, remove } from "../table";
const DEV = __DEV__;
// contract: ROW-1
it("moves the last row", () => {
	expect(remove(1)).toBe(2);
	expect(late(1)).not.toBeNull();
});
it("clamps", () => {
	expect(clamp(1, 5)).toBe(1);
	expect(old(1)).toBeDefined();
});
it.runIf(DEV)("throws", () => {
	expect(() => released(1)).toThrow();
});
it.runIf(${RELEASED})("counts", () => {
	expect(released(1)).toBe(2);
});
`,
	"src/__tests__/thread.test.ts": `import { expect, it } from "vitest";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
it("runs in a thread", async () => {
	const { outputText } = ts.transpileModule(readFileSync("src/table.ts", "utf8"), {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
	});
	const post = 'import { parentPort } from "node:worker_threads"; parentPort.postMessage(threaded(1));';
	writeFileSync("thread.mjs", outputText + post);
	const answer = await new Promise((resolve, reject) =>
		new Worker("./thread.mjs").once("message", resolve).once("error", reject)
	);
	expect(answer).toBe(2);
});
`,
	"src/__tests__/crash.test.ts": `import { expect, it } from "vitest";
import { crash } from "../table";
it("lives", () => {
	expect(crash(1)).toBe(1);
});
`,
	"src/__tests__/late.test.ts": `import { expect, it } from "vitest";
import { late } from "../table";
it("comes after the tests of the contract", () => {
	expect(late(1)).toBe(2);
});
`,
	"src/__tests__/red.test.ts": `import { expect, it } from "vitest";
import { clamp } from "../table";
it("fails always", () => {
	expect(clamp(9, 5)).toBe(-1);
});
`,
	"vitest.config.ts": `export default { define: { __DEV__: true } };\n`,
	"vitest.prod.config.ts": `export default { define: { __DEV__: false } };\n`,
	"tsconfig.json": `{ "compilerOptions": { "strict": true, "module": "ESNext" } }`,
	"jsr.json": `{ "exports": { ".": "./src/table.ts" } }`
};

const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);
let root = "";

function write(file: string, text: string): void {
	mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	writeFileSync(path.join(root, file), text);
}

function probe(...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"node",
			[path.join(ROOT, "scripts/contract-probe.mjs"), ...args, "--root", root],
			{ env },
			(error, stdout, stderr) => (error ? reject(new Error(stdout + stderr)) : resolve(stdout))
		);
	});
}

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "contract-probe-"));
	for (const [file, text] of Object.entries(FILES)) write(file, text);
	write("src/table.ts", OLD);
	symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
	const git = (...args: string[]): string =>
		execFileSync("git", args, {
			cwd: root,
			env: {
				...env,
				GIT_AUTHOR_NAME: "test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "test",
				GIT_COMMITTER_EMAIL: "test@example.com"
			},
			encoding: "utf8"
		}).trim();
	git("init", "-q");
	git("add", "src", "contracts.yaml");
	git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-m", "first"));
	write("src/table.ts", FILES["src/table.ts"]);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the contract probe", () => {
	it("names the breaks of a change that no test notices", async () => {
		const out = await probe("--quick", "0");
		expect(out).toContain("src/table.ts#clamp, which has no contract");
		expect(out).toContain("no test notices: row > end => false");
		expect(out).toContain("src/table.ts#never, which has no contract");
		expect(out).toContain("no test runs it: row + 1 => undefined");
		for (const noticed of ["#remove", "#late", "#released", "#threaded", "#old"])
			expect(out).not.toContain(noticed);
		expect(out).toContain("no test notices: row > 100 => false");
		expect(out).not.toContain("row > 100 => true");
		expect(out).toContain("proves nothing here: src/__tests__/red.test.ts");
	});

	it("breaks old code when its place is given", async () => {
		const out = await probe("src/table.ts#old");
		expect(out).toContain("src/table.ts#old, which has no contract");
		expect(out).not.toContain("#clamp");
	});
});

describe("the breaks of a line", () => {
	const breaks = async (code: string): Promise<string[]> => {
		const { breaksOf, plant } = await import(
			/* @vite-ignore */ path.join(ROOT, "scripts/contract-breaks.mjs")
		);
		const found = breaksOf("a.ts", code, () => true) as object[];
		return found.map((each) => plant(code, [each]));
	};

	it.each<[string, string[]]>([
		["go(a);", [";"]],
		["if (a < b) go();", ["if (true) go();", "if (false) go();", "if (a <= b) go();"]],
		["if (DEV) go();", ["if (false) go();"]],
		["x = a && b;", [";", "x = (a);", "x = (b);"]],
		["const x = DEV && b;", ["const x = (DEV);"]],
		["const x = a === b;", ["const x = a !== b;"]],
		["const x = a + b;", ["const x = a - b;"]],
		['const x = a + "b";', []],
		["const x = true;", ["const x = false;"]],
		["const x = 1;", ["const x = (1 + 1);"]],
		["function f() { return a; }", ["function f() { return undefined; }"]],
		["function f() { return undefined; }", []],
		["type A = 1 | true;", []]
	])("%s", async (code, expected) => {
		expect((await breaks(code)).sort()).toEqual([...expected].sort());
	});
});
