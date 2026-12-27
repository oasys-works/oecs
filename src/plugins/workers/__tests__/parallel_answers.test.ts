/** SAFE-84, SAFE-85 and GOOD-6: a thread, a kernel or a start that goes wrong says so, and stops
 * only what depends on it. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, ECSError, SCHEDULE, type SystemDescriptor } from "../../../index";
import { DEV } from "../../../dev_flag";
import { workers } from "../../workers";
import { KERNELS_URL, WORKER_URL } from "./parallel_fixture";
import { gate, until, watchThreads, type WatchedThreads } from "./thread_fixture";

let threads: WatchedThreads;
const gates: ReturnType<typeof gate>[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => void unhandled.push(error);

beforeEach(() => {
	threads = watchThreads();
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
	await threads.restore();
	for (const each of gates.splice(0)) each.close();
	await sleep(0);
	process.off("unhandledRejection", onUnhandled);
	expect(unhandled).toEqual([]);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const JOIN = 5000;
const SHORT = 40;

function newGate() {
	const made = gate();
	gates.push(made);
	return made;
}

/** A module with this text. */
const script = (text: string) => `data:text/javascript,${encodeURIComponent(text)}`;
const kernels = script(`
	const mark = (x, begin, end) => { for (let i = begin; i < end; i++) x[i] = 7; };
	export function good(x, y, begin, end, dt) { mark(x, begin, end); }
	export function noDt(x, y, begin, end) { mark(x, begin, end); }
	export function defaults(x, y, begin = 0, end = 0, dt = 0) { mark(x, begin, end); }
	export function rest(x, ...others) { mark(x, others[1], others[2]); }
	export const arrow = (x, y, begin, end) => mark(x, begin, end);
	export function reads() { mark(arguments[0], arguments[2], arguments[3]); }
	export function noted(x /* the column (x), = */, y, begin, end) { mark(x, begin, end); }
	export function short(x, begin, end) {}
	export const one = x => {};
	export function long(x, y, z, w, begin, end, dt) {}
	export function longWithDefault(x, y, z, begin, end, dt, more = 1) {}
	export async function later(x, y, begin, end) { mark(x, begin, end); }
	export async function rejects() { throw new Error("late"); }
	export function thenable(x, y, begin, end) { return { then() {} }; }
	export function returns(x, y, begin, end) { mark(x, begin, end); return 5; }
	export function throws(x, y, begin, end) { throw new Error("no"); }
`);
const from = (name: string) => ({ js: kernels, export: name });
const BAD = { js: KERNELS_URL, export: "no such export" };

type Kernel = { js: unknown; export: string };

function world() {
	const warnings: string[] = [];
	const ecs = ECS.create({
		memory: { backing: "shared", maxBytes: 4 << 20 },
		onWarn: (message) => void warnings.push(message),
		plugins: [workers()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const ids = Array.from({ length: 8 }, () => ecs.spawnBundle(P({ x: 1, y: 1 })));
	const query = ecs.query(P);
	const add = (kernel: Kernel, name = `system ${kernel.export}`) => {
		const runs = { fn: 0 };
		const system: SystemDescriptor = ecs.registerSystem({
			name,
			reads: [],
			writes: [P],
			parallel: {
				kernel,
				columns: [
					[P, "x"],
					[P, "y"]
				],
				minRows: 1,
				query
			},
			fn: () => void runs.fn++
		} as never);
		ecs.addSystems(SCHEDULE.UPDATE, system);
		return { runs, remove: () => void ecs.removeSystem(system) };
	};
	const attach = (workerUrl: string | URL | undefined = WORKER_URL, joinTimeoutMs = JOIN) =>
		ecs.workers.attach({ count: 2, workerUrl, joinTimeoutMs });
	const xs = () => new Set(ids.map((e) => ecs.getField(e, P, "x")));
	return { ecs, P, add, attach, warnings, xs };
}
type World = ReturnType<typeof world>;

async function fault(call: Promise<unknown>): Promise<ECSError> {
	try {
		await call;
	} catch (error) {
		expect(error).toBeInstanceOf(ECSError);
		return error as ECSError;
	}
	throw new Error("the call resolved");
}
const state = (call: Promise<unknown>) =>
	Promise.race([
		call.then(
			() => "resolved",
			() => "rejected"
		),
		sleep(3 * SHORT).then(() => "waits")
	]);

/** The next attach of this world works. */
async function expectFree(w: World): Promise<void> {
	expect(threads.running()).toBe(0);
	await w.attach();
	await w.ecs.workers.detach();
}

describe("P2, a thread that does not answer", () => {
	const ENDS = {
		"a script that is not the worker entry": script("export const wrapper = 1;"),
		"a script that ends its thread": script("process.exit(3);"),
		"a script of which one thread ends": script(`
			import { workerData } from "node:worker_threads";
			if (workerData.index === 0) await import(${JSON.stringify(WORKER_URL.href)});
		`)
	};

	// contract: WORKER-33
	it.each(Object.keys(ENDS) as (keyof typeof ENDS)[])("%s: attach() rejects", async (name) => {
		const w = world();
		const error = await fault(w.attach(new URL(ENDS[name])));
		expect(error.category).toBe(ECS_ERROR.WORKERS_ENTRY_UNREACHABLE);
		expect(error.message).toContain(ENDS[name]);
		expect(w.warnings).toEqual([]);
		await expectFree(w);
	});

	// contract: WORKER-33
	it("a kernel module that ends its thread: attach() rejects", async () => {
		const w = world();
		w.add({ js: script("process.exit(0);"), export: "good" });
		const error = await fault(w.attach());
		expect(error.category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect(threads.running()).toBe(0);
	});

	// contract: WORKER-33
	it("a script that runs on: dev warns once, and attach() waits", async () => {
		const w = world();
		const url = script("setInterval(() => {}, 1000);");
		const starting = w.attach(new URL(url), SHORT);
		expect(await state(starting)).toBe("waits");
		expect(w.warnings.length).toBe(DEV ? 1 : 0);
		for (const warning of w.warnings) expect(warning).toContain(url);
		await w.ecs.workers.detach();
		expect((await fault(starting)).category).toBe(ECS_ERROR.WORKERS_DETACHED);
		await expectFree(w);
	});

	// contract: WORKER-33
	it("a thread that is slow: attach() resolves after the warning", async () => {
		const w = world();
		const start = newGate();
		const starting = w.attach(start.entry(WORKER_URL), SHORT);
		await start.reached(2);
		expect(await state(starting)).toBe("waits");
		start.open();
		const pool = await starting;
		expect(pool.count).toBe(2);
		expect(w.warnings.length).toBe(DEV ? 1 : 0);
	});

	it("a string that the runtime refuses: attach() rejects with the reason", async () => {
		const w = world();
		const error = await fault(w.attach(ENDS["a script that ends its thread"]));
		expect(error.category).toBe(ECS_ERROR.WORKERS_ENTRY_UNREACHABLE);
		expect(error.message).toMatch(/URL/);
	});

	it("control: threads that answer give no warning", async () => {
		const w = world();
		await w.attach();
		await w.ecs.workers.detach();
		expect(w.warnings).toEqual([]);
	});

	it("control: a file that does not exist", async () => {
		const w = world();
		const url = new URL("./no_such_file.mjs", import.meta.url);
		const error = await fault(w.attach(url));
		expect(error.category).toBe(ECS_ERROR.WORKERS_ENTRY_UNREACHABLE);
		expect(error.message).toContain(url.href);
	});
});

describe("P3, a kernel that does not load", () => {
	// contract: WORKER-37
	it("stops only its own system", async () => {
		const w = world();
		const before = w.add(from("good"));
		const pool = await w.attach();
		const bad = w.add(BAD);
		const after = w.add(from("noDt"));
		const error = await fault(pool.settled());
		expect(error.category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect(error.message).toContain(BAD.export);
		const later = w.add(from("arrow"));
		await fault(pool.settled());
		w.ecs.update(0);
		expect([before, bad, after, later].map(({ runs }) => runs.fn)).toEqual([0, 1, 0, 0]);
		expect(w.ecs.workers.pool).toBe(pool);
	});

	// contract: WORKER-37
	it("settled() waits for every kernel, and then rejects with the first that failed", async () => {
		const w = world();
		const pool = await w.attach();
		const first = w.add(BAD);
		const late = newGate();
		w.add({ js: late.kernel.js, export: late.kernel.export });
		const second = w.add({ ...BAD, export: "nor this one" });
		const settled = pool.settled();
		await late.reached(2);
		expect(await state(settled)).toBe("waits");
		late.open();
		expect((await fault(settled)).message).toContain(BAD.export);
		first.remove();
		expect((await fault(pool.settled())).message).toContain("nor this one");
		second.remove();
		await pool.settled();
	});

	// contract: WORKER-19
	it("dev warns, and a rejection that nobody waits for does not end the process", async () => {
		const w = world();
		const pool = await w.attach();
		w.add(BAD);
		void pool.settled();
		await until(() => threads.started.every(({ loads }) => loads.length === 1));
		await sleep(20);
		expect(unhandled).toEqual([]);
		expect(w.warnings.length).toBe(DEV ? 1 : 0);
		for (const warning of w.warnings) expect(warning).toContain(BAD.export);
	});

	// contract: WORKER-37
	it("a kernel that no message can carry", async () => {
		const w = world();
		const good = w.add(from("good"));
		const pool = await w.attach();
		const bad = w.add({ js: () => {}, export: "good" });
		expect((await fault(pool.settled())).category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		w.ecs.update(0);
		expect([good.runs.fn, bad.runs.fn]).toEqual([0, 1]);
	});

	// contract: WORKER-37
	it("control: attach() rejects, and does not wait for the kernels after it", async () => {
		const w = world();
		w.add(from("good"));
		w.add(BAD);
		const never = newGate();
		w.add({ js: never.kernel.js, export: never.kernel.export });
		const error = await fault(w.attach());
		expect(error.category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect(error.message).toContain(BAD.export);
		expect(w.warnings).toEqual([]);
		expect(threads.running()).toBe(0);
	});

	it("control: kernels that load", async () => {
		const w = world();
		const pool = await w.attach();
		const systems = [w.add(from("good")), w.add(from("noDt"))];
		await pool.settled();
		w.ecs.update(0);
		expect(systems.map(({ runs }) => runs.fn)).toEqual([0, 0]);
		expect(w.xs()).toEqual(new Set([7]));
		expect(w.warnings).toEqual([]);
	});
});

describe("P4, a kernel that answers with a promise", () => {
	// contract: WORKER-38
	it.each(["later", "rejects", "thenable"])("%s: the pass throws and says why", async (name) => {
		const w = world();
		w.add(from(name));
		await w.attach();
		let error: unknown;
		try {
			w.ecs.update(0);
		} catch (thrown) {
			error = thrown;
		}
		expect((error as ECSError)?.category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect((error as ECSError).message).toMatch(/must not be async/);
		expect((error as ECSError).message).toContain(`'${name}'`);
		await w.ecs.workers.detach();
	});

	it("control: a kernel that throws says so, and one that returns a number is fine", async () => {
		const w = world();
		const bad = w.add(from("throws"));
		w.add(from("returns"));
		await w.attach();
		expect(() => w.ecs.update(0)).toThrow(
			/threw inside the kernel export 'throws'\. The rows that it wrote before that stay written/
		);
		bad.remove();
		w.ecs.update(0);
		expect(w.xs()).toEqual(new Set([7]));
	});
});

describe("P4, the parameters of a js kernel", () => {
	// contract: WORKER-36
	it.each(["short", "one", "long", "longWithDefault"])("dev warns for %s", async (name) => {
		const w = world();
		w.add(from(name));
		await w.attach();
		expect(w.warnings.length).toBe(DEV ? 1 : 0);
		for (const warning of w.warnings) expect(warning).toContain(`'${name}'`);
	});

	// contract: WORKER-36
	it.each(["good", "noDt", "defaults", "rest", "arrow", "reads", "noted"])(
		"control: %s runs and stays silent",
		async (name) => {
			const w = world();
			w.add(from(name));
			await w.attach();
			w.ecs.update(0);
			expect(w.xs()).toEqual(new Set([7]));
			expect(w.warnings).toEqual([]);
		}
	);
});

describe("P5, attach() from the source, and its reasons", () => {
	it("finds the worker entry", async () => {
		const w = world();
		const { runs } = w.add(from("good"));
		await w.ecs.workers.attach({ count: 1, joinTimeoutMs: JOIN });
		w.ecs.update(0);
		expect(runs.fn).toBe(0);
	});

	// contract: WORKER-18
	it("a pool that workers.dispose() ended is not a world that is disposed", async () => {
		const w = world();
		const { runs } = w.add(from("good"));
		await w.attach();
		w.ecs.workers.dispose();
		await w.ecs.workers.detach();
		w.ecs.update(0);
		expect(runs.fn).toBe(1);
		await w.attach();
		w.ecs.update(0);
		expect(runs.fn).toBe(1);
	});

	// contract: WORKER-18
	it("workers.dispose() during the start is no dispose of the world", async () => {
		const w = world();
		const starting = w.attach();
		w.ecs.workers.dispose();
		expect((await fault(starting)).category).toBe(ECS_ERROR.WORKERS_DETACHED);
	});

	it("control: a world that is disposed says so", async () => {
		const w = world();
		await w.attach();
		w.ecs.dispose();
		await w.ecs.workers.detach();
		expect((await fault(w.attach())).category).toBe(ECS_ERROR.WORLD_DISPOSED);
	});
});
