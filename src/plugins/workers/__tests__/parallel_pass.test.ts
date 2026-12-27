/** What a worker gets for a pass, and what the world holds after it. */

import { afterEach, describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import { SCHEDULE } from "../../../core/ecs/phase";
import { ECS_ERROR, ECSError } from "../../../core/ecs/utils/error";
import { workers, type AttachWorkersOptions, type WorkerPool } from "../../workers";
import { CTL_DONE, CTL_DT, CTL_EPOCH, CTL_FAILED, CTL_MOVED, CTL_NEXT_ROW } from "../protocol";
import { WORKER_URL } from "./parallel_fixture";
import { entryWith, watchThreads, type WatchedThreads } from "./thread_fixture";

const KERNELS = new URL("./parallel_pass_kernels.mjs", import.meta.url).href;
const FIRST = 11;
const SECOND = 22;
const ROWS = 9;
const CAPACITY = 64;
const ANSWER_MS = 10_000;

let threads: WatchedThreads | null = null;

afterEach(async () => {
	await threads?.restore();
	threads = null;
});

function build() {
	const ecs = ECS.create({
		memory: { backing: "shared", maxBytes: 1 << 24, columnCapacity: CAPACITY },
		plugins: [workers()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32", dt: "f64" }, { name: "P" });
	const query = ecs.query(P);
	const ids: EntityID[] = [];
	for (let i = 0; i < ROWS; i++) ids.push(ecs.spawnBundle(P({ x: 0, y: 0, dt: 0 })));
	/** A parallel system, which runs in the frames where `on` is true. */
	const add = (name: string, more: object = {}) => {
		const made = { on: true, fell: 0 };
		const system = ecs.registerSystem({
			reads: [],
			writes: [P],
			parallel: {
				kernel: { js: KERNELS, export: name },
				columns: [[P, "x"]],
				minRows: 1,
				query,
				...more
			},
			fn: () => void made.fell++
		} as never);
		ecs.addSystems(SCHEDULE.UPDATE, { system, runIf: { name, evaluate: () => made.on } });
		return made;
	};
	const attach = (options: AttachWorkersOptions = {}) => {
		threads = watchThreads();
		return ecs.workers.attach({ count: 2, workerUrl: WORKER_URL, ...options });
	};
	const read = (field: "x" | "y" | "dt") => ids.map((id) => ecs.getField(id, P, field));
	return { ecs, P, query, ids, add, attach, read };
}

const all = (value: number): number[] => Array.from({ length: ROWS }, () => value);

const controlOf = (pool: WorkerPool): Int32Array => (pool as unknown as { _ctl: Int32Array })._ctl;

function errorOf(call: () => void): ECSError {
	try {
		call();
	} catch (error) {
		return error as ECSError;
	}
	throw new Error("the call did not throw");
}

/** The answer of `call`, or a word that says that none came. */
function answerOf(call: Promise<unknown>): Promise<string> {
	return Promise.race([
		call.then(
			() => "resolved",
			(error: ECSError) => `${error.category}: ${error.message}`
		),
		new Promise<string>((resolve) => setTimeout(() => resolve("no answer"), ANSWER_MS))
	]);
}

describe("the job of a pass", () => {
	// contract: WORKER-4
	it("is complete before the number of the pass moves, and a worker runs that job", async () => {
		const w = build();
		const jobs = [w.add("first"), w.add("second", { query: w.query.not(w.ecs.registerTag()) })];
		const control = controlOf(await w.attach({ joinTimeoutMs: ANSWER_MS }));
		const real = Atomics.store;
		let seen = new Int32Array(0);
		Atomics.store = ((array: Int32Array, index: number, value: number) => {
			if (index === CTL_EPOCH && array === control) seen = control.slice();
			return real(array, index, value);
		}) as typeof Atomics.store;
		const job = (words: Int32Array): number[] =>
			[...words].filter(
				(_, i) => ![CTL_EPOCH, CTL_DONE, CTL_FAILED, CTL_MOVED, CTL_NEXT_ROW].includes(i)
			);
		try {
			for (let frame = 0; frame < 6; frame++) {
				const now = frame % 2;
				jobs.forEach((each, i) => (each.on = i === now));
				w.ecs.update(1 / (frame + 3));
				expect(job(seen)).toEqual(job(control));
				expect(seen[CTL_NEXT_ROW]).toBe(0);
				expect(w.read("x")).toEqual(all([FIRST, SECOND][now]));
			}
		} finally {
			Atomics.store = real;
		}
		expect(jobs.map(({ fell }) => fell)).toEqual([0, 0]);
	});

	// contract: WORKER-5
	it("reaches a worker that does not wait yet", async () => {
		const w = build();
		const system = w.add("addOne");
		const workerUrl = entryWith("./late_start_worker.mjs", { entry: WORKER_URL.href });
		await w.attach({ joinTimeoutMs: 3000, workerUrl });
		w.ecs.update(1);
		expect(w.read("x")).toEqual(all(1));
		expect(system.fell).toBe(0);
	});

	// contract: WORKER-34
	it("holds the delta time with all of its bits", async () => {
		const w = build();
		w.add("writeDelta", { columns: [[w.P, "dt"]] });
		const pool = await w.attach();
		w.ecs.update(Math.PI);
		expect(w.read("dt")).toEqual(all(Math.PI));
		w.ecs.update(1 / 3);
		expect(w.read("dt")).toEqual(all(1 / 3));
		expect(CTL_DT * 2).toBeGreaterThan(CTL_NEXT_ROW);
		expect(controlOf(pool)[CTL_MOVED]).toBe(0);
	});
});

describe("the columns of a kernel", () => {
	// contract: WORKER-35
	it("have the type of the component", async () => {
		const w = build();
		const values = {
			u8: 0xff,
			i8: -1,
			u16: 0xffff,
			i16: -1,
			u32: 0xffffffff,
			i32: -1,
			f32: -1.5,
			f64: 1 / 3
		};
		const types = Object.keys(values) as (keyof typeof values)[];
		const Source = w.ecs.registerComponent(
			Object.fromEntries(types.map((type) => [type, type])) as { [K in keyof typeof values]: K },
			{ name: "Source" }
		);
		const Copy = w.ecs.registerComponent(
			Object.fromEntries(types.map((type) => [type, "f64"])) as Record<keyof typeof values, "f64">,
			{ name: "Copy" }
		);
		const none = Object.fromEntries(types.map((type) => [type, 0])) as typeof values;
		const e = w.ecs.spawnBundle(Source(values), Copy(none));
		const system = w.ecs.registerSystem({
			reads: [Source],
			writes: [Copy],
			parallel: {
				kernel: { js: KERNELS, export: "copyHalf" },
				columns: [Source, Copy].flatMap((def) => types.map((type) => [def, type])),
				minRows: 1,
				query: w.ecs.query(Source, Copy)
			},
			fn: () => {}
		} as never);
		w.ecs.addSystems(SCHEDULE.UPDATE, system);
		await w.attach();
		w.ecs.update(1);
		expect(types.map((type) => w.ecs.getField(e, Copy, type))).toEqual(Object.values(values));
	});

	// contract: STORE-12
	it("end with the room of the column", async () => {
		const w = build();
		w.add("writeLength");
		await w.attach();
		w.ecs.update(1);
		expect(w.read("x")).toEqual(all(CAPACITY));
	});

	// contract: WORKER-10
	it("fill each place of the list, also when it names a column twice", async () => {
		const w = build();
		const twice = [
			[w.P, "x"],
			[w.P, "x"]
		];
		const system = w.add("addToBoth", { columns: twice });
		await w.attach();
		w.ecs.update(1);
		expect(w.read("x")).toEqual(all(11));
		expect(system.fell).toBe(0);
	});
});

describe("the rows of a pass", () => {
	// contract: WORKER-8
	it("include one that came without a new layout", async () => {
		const w = build();
		w.add("addOne");
		await w.attach();
		w.ecs.update(1);
		const stamp = w.ecs.columnStore.header.viewStamp;
		for (let i = 0; i < 4; i++) w.ids.push(w.ecs.spawnBundle(w.P({ x: 1, y: 0, dt: 0 })));
		w.ecs.update(1);
		expect(w.ecs.columnStore.header.viewStamp).toBe(stamp);
		expect(new Set(w.read("x"))).toEqual(new Set([2]));
	});

	// contract: BACKEND-2
	it("include one that a run condition made in the same phase", async () => {
		const w = build();
		const { ecs, P, ids } = w;
		const one = ecs.template(P({ x: 0, y: 0, dt: 0 }));
		const system = w.add("addOne");
		await w.attach();
		Object.defineProperty(system, "on", { get: () => ids.push(...ecs.spawnMany(one, 1)) > 0 });
		ecs.update(1);
		expect(w.read("x")).toEqual([...all(1), 1]);
		expect(system.fell).toBe(0);
	});

	// contract: WORKER-8
	it("leave out a disabled entity", async () => {
		const w = build();
		w.add("addOne");
		await w.attach();
		w.ecs.disable(w.ids[2]);
		w.ecs.update(1);
		expect(w.read("x")).toEqual(w.ids.map((_, i) => (i === 2 ? 0 : 1)));
	});
});

describe("a pass that throws", () => {
	const isChanged = (w: ReturnType<typeof build>): boolean => {
		let some = false;
		w.query.changed(w.P).forEachArchetype(() => (some = true));
		return some;
	};

	// contract: WORKER-24, WORKER-25
	it("counts as a write, and keeps what a kernel wrote before it threw", async () => {
		const w = build();
		const system = w.add("writeAndThrow");
		await w.attach();
		system.on = false;
		w.ecs.update(1);
		w.ecs.update(1);
		expect(isChanged(w)).toBe(false);
		system.on = true;
		const error = errorOf(() => w.ecs.update(1));
		expect(error.category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect(error.message).toMatch(/^worker [01] threw inside the kernel export 'writeAndThrow'/);
		expect(w.read("x")).toEqual(all(FIRST));
		expect(isChanged(w)).toBe(true);
		expect(errorOf(() => w.ecs.update(1)).message).toMatch(/^worker [01] threw/);
		expect(system.fell).toBe(0);
	});

	// contract: WORKER-24
	it("counts as a write when a worker misses the join", async () => {
		const w = build();
		const system = w.add("spin");
		await w.attach({ joinTimeoutMs: 60 });
		system.on = false;
		w.ecs.update(1);
		w.ecs.update(1);
		expect(isChanged(w)).toBe(false);
		system.on = true;
		expect(errorOf(() => w.ecs.update(1)).message).toMatch(/within joinTimeoutMs of 60/);
		expect(isChanged(w)).toBe(true);
	});
});

describe("a worker that can't start", () => {
	// contract: WORKER-33
	it("refuses the attach with the error of its script", async () => {
		const w = build();
		const workerUrl = new URL("data:text/javascript,throw new Error('no entry here')");
		expect(await answerOf(w.attach({ workerUrl }))).toMatch(
			/^WORKERS_ENTRY_UNREACHABLE: .*no entry here/
		);
		expect(threads?.running()).toBe(0);
	});
});
