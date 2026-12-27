/** A thread that nobody ends keeps Node alive, so each case runs in a process of its own and must
 * reach its end. */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV } from "../../../dev_flag";
import { WORKER_URL } from "./parallel_fixture";

const LIMIT_MS = 15_000;
const SRC = fileURLToPath(new URL("../../../", import.meta.url));
const KERNELS = new URL("./late_kernels.mjs", import.meta.url).href;

let dir = "";

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "oecs-exit-"));
	await build({
		configFile: false,
		logLevel: "error",
		define: { __DEV__: JSON.stringify(DEV) },
		build: {
			outDir: join(dir, "engine"),
			minify: false,
			target: "node22",
			lib: {
				entry: { index: join(SRC, "index.ts"), workers: join(SRC, "plugins/workers/index.ts") },
				formats: ["es"]
			}
		}
	});
	writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SETUP = `
import { ECS, SCHEDULE } from "./engine/index.js";
import { workers } from "./engine/workers.js";
const world = ECS.create({
	memory: { backing: "shared", entities: 100 },
	plugins: [workers()],
	onWarn: (text) => { if (!text.includes("attach() goes on waiting")) console.warn(text); }
});
const P = world.registerComponent({ x: "i32", y: "i32" });
const V = world.registerComponent({ vx: "i32" });
const query = world.query(P, V);
for (let i = 0; i < 16; i++) world.spawnBundle(P({ x: i, y: 0 }), V({ vx: 1 }));
const system = world.registerSystem({
	reads: [V], writes: [P],
	parallel: {
		kernel: { js: ${JSON.stringify(KERNELS)}, export: "late" },
		columns: [[P, "x"], [P, "y"], [V, "vx"]], minRows: 1, query
	},
	fn: () => {}
});
world.addSystems(SCHEDULE.UPDATE, system);
world.startup();
const attach = () => world.workers.attach({
	count: 2, joinTimeoutMs: 60, workerUrl: new URL(${JSON.stringify(WORKER_URL.href)})
});
const refused = (call) => call.then(() => console.log("attached"), (error) => console.log(error.category));
`;

/** The output of one case, or a line that says that it never ended. */
function run(name: string, body: string): Promise<string[]> {
	const file = join(dir, `${name.replace(/\W+/g, "-")}.js`);
	writeFileSync(file, `${SETUP}\n${body}\nconsole.log("last line");\n`);
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--no-warnings", file], { stdio: "pipe" });
		let out = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (out += chunk));
		const timer = setTimeout(() => {
			out += "never ended\n";
			child.kill("SIGKILL");
		}, LIMIT_MS);
		child.on("close", () => {
			clearTimeout(timer);
			resolve(out.trim().split("\n"));
		});
	});
}

const CASES: [string, string, string[]][] = [
	["control: detach after attach", "await attach(); await world.workers.detach();", []],
	["control: dispose after attach", "await attach(); world.dispose();", []],
	[
		"detach during attach",
		"const starting = refused(attach()); await world.workers.detach(); await starting;",
		["WORKERS_DETACHED"]
	],
	[
		"dispose during attach",
		"const starting = refused(attach()); world.dispose(); await starting;",
		["WORLD_DISPOSED"]
	],
	["attach after dispose", "world.dispose(); await refused(attach());", ["WORLD_DISPOSED"]],
	[
		"two attaches and one detach",
		"await Promise.all([refused(attach()), refused(attach())]); await world.workers.detach();",
		["WORKERS_ATTACHED", "attached"]
	],
	[
		"a missed join and no detach",
		"await attach(); try { world.update(1); } catch (error) { console.log(error.category); }",
		["PARALLEL_KERNEL_FAILED"]
	]
];

describe("the process ends", () => {
	for (const [name, body, says] of CASES) {
		it.concurrent(
			name,
			async () => {
				expect(await run(name, body)).toEqual([...says, "last line"]);
			},
			LIMIT_MS + 15_000
		);
	}
});
