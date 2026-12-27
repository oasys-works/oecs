/** SAFE-83: once a call has thrown for a missed join, no worker changes the world. */

import { afterEach, describe, expect, it } from "vitest";
import { SCHEDULE } from "../../../core/ecs/phase";
import { ECS_ERROR } from "../../../core/ecs/utils/error";
import { STORE_HEADER_OFFSETS } from "../../../core/store/vendored_abi/abi";
import { WORKER_URL } from "./parallel_fixture";
import {
	LATE,
	MISSED,
	SETUPS,
	category,
	lateWorld,
	letLateWorkersWrite,
	passIsOver,
	type LateWorld,
	type Setup
} from "./late_fixture";
import { until, watchThreads, type Runtime, type WatchedThreads } from "./thread_fixture";

const JOIN_MS = 60;
const RUNTIMES: readonly Runtime[] = ["ends", "stuck", "blind"];
const setups = Object.keys(SETUPS) as Setup[];

let threads: WatchedThreads | null = null;

afterEach(async () => {
	await threads?.restore();
	threads = null;
});

async function start(w: LateWorld, runtime: Runtime, options = {}) {
	threads = watchThreads(runtime);
	const pool = await w.ecs.workers.attach({
		count: 2,
		workerUrl: WORKER_URL,
		joinTimeoutMs: JOIN_MS,
		...options
	});
	return { pool, threads };
}

/** Where the columns are, and how much of the backing the store uses. */
const layout = ({ ecs, query, Pos }: LateWorld) => {
	const { view } = ecs.columnStore;
	const at: number[] = [];
	query.forEachColumns((cols) => at.push((cols.read(Pos).x as unknown as Int32Array).byteOffset));
	return {
		at,
		capacity: view.getUint32(STORE_HEADER_OFFSETS.capacity, true),
		stamp: view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true)
	};
};

/** Where each part of the store starts that the header names. */
const regions = ({ ecs }: LateWorld) =>
	Object.entries(STORE_HEADER_OFFSETS)
		.filter(([name]) => name.endsWith("_off"))
		.map(([, off]) => ecs.columnStore.view.getUint32(off, true))
		.filter((off) => off > 0);

for (const setup of setups) {
	for (const runtime of RUNTIMES) {
		describe(`${setup}, terminate: ${runtime}`, () => {
			// contract: WORKER-27, WORKER-28
			it("keeps the entities spawned after the throw", async () => {
				const w = lateWorld({ setup });
				const { pool, threads } = await start(w, runtime);
				expect(category(() => w.ecs.update(1))).toBe(MISSED);

				for (const id of w.ids.splice(0)) w.ecs.despawn(id);
				for (let i = 0; i < 16; i++) {
					const parts = [w.Pos({ x: 1, y: 2 }), w.Vel({ vx: 3 })] as const;
					w.ids.push(i % 2 ? w.ecs.spawnBundle(...parts) : w.ecs.spawnBundle(...parts, w.Tag));
				}
				const before = w.values();
				await letLateWorkersWrite(w, pool, threads);
				expect(w.values()).toEqual(before);

				w.ecs.update(1);
				expect(w.runs.fn).toBe(1);
				expect(w.values()).toEqual(before);
			});

			for (const grows of [false, true]) {
				it(`keeps what a transact rolled back to${grows ? ", after a growth" : ""}`, async () => {
					const w = lateWorld({ setup });
					const { pool, threads } = await start(w, runtime);
					w.frame.before = (ctx) => {
						if (!grows) return;
						for (let i = 0; i < 100; i++) ctx.commands.spawn(w.Other({ n: i }));
					};
					const before = w.values();
					const hash = w.ecs.snapshots.stateHash();
					expect(category(() => w.ecs.transact(1))).toBe(MISSED);
					expect(w.values()).toEqual(before);
					await letLateWorkersWrite(w, pool, threads);
					expect(w.values()).toEqual(before);
					// Threads that ended leave the columns in place, and the signal above is in one of them.
					if (runtime !== "ends") expect(w.ecs.snapshots.stateHash()).toBe(hash);
					expect(w.ecs.query(w.Other).entityCount).toBe(1);

					w.ecs.transact(1);
					expect(w.runs.fn).toBe(1);
				});
			}
		});
	}
}

describe("after the throw, in a runtime that can't end the thread", () => {
	// contract: STORE-23
	it("a new layout of the whole store stays off the bytes of the late worker", async () => {
		const w = lateWorld({ setup: "js on shared" });
		const tags = Array.from({ length: 10 }, () => w.ecs.registerTag());
		const { pool, threads } = await start(w, "blind");
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		const room = () => (w.ecs.columnStore as unknown as { _regionBytes: number })._regionBytes;
		const first = room();
		for (let mask = 1; mask < 1024 && room() === first; mask++) {
			const own = tags.filter((_, bit) => mask & (1 << bit));
			w.ids.push(w.ecs.spawnBundle(w.Pos({ x: mask, y: 0 }), w.Vel({ vx: 0 }), ...own));
		}
		expect(room()).toBeGreaterThan(first);
		const ends = w.passBytes.map(({ vx }) => vx.byteOffset + vx.byteLength);
		expect(Math.min(...regions(w))).toBeGreaterThanOrEqual(Math.max(...ends));
		const before = w.values();
		const hash = w.ecs.snapshots.stateHash();
		await letLateWorkersWrite(w, pool, threads);
		expect(w.values()).toEqual(before);
		expect(w.ecs.snapshots.stateHash()).toBe(hash);
	});

	// contract: STORE-23
	it("a rollback that follows gives the memory of its frame back", async () => {
		const w = lateWorld({ setup: "js on shared" });
		const { pool, threads } = await start(w, "blind");
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		const before = w.values();
		w.frame.before = (ctx) => {
			for (let i = 0; i < 1000; i++) ctx.commands.spawn(w.Other({ n: i }));
			ctx.flush();
			throw new Error("the frame fails");
		};
		const used: number[] = [];
		for (let i = 0; i < 3; i++) {
			const { capacity } = layout(w);
			expect(() => w.ecs.transact(1)).toThrow("the frame fails");
			used.push(layout(w).capacity - capacity);
		}
		// A second copy of the moved columns would need this much: 2 archetypes, 3 columns, 16 rows.
		expect(used[0]).toBeLessThan(2 * 3 * 16 * 4);
		expect(used.slice(1)).toEqual([0, 0]);
		await letLateWorkersWrite(w, pool, threads);
		expect(w.values()).toEqual(before);
	});

	it("a new pool runs beside the late workers", async () => {
		const w = lateWorld({ setup: "wasm on wasm" });
		const { pool, threads } = await start(w, "blind");
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		const late = [...w.passBytes];
		await w.ecs.workers.detach();
		const next = await w.ecs.workers.attach({ count: 2, workerUrl: WORKER_URL });
		w.query.forEachColumns((cols, count) => {
			for (let i = 0; i < count; i++) cols.mut(w.Vel).vx[i] = 2;
		});
		w.ecs.update(1);
		expect(w.runs.fn).toBe(0);
		expect(new Set(w.values().map(([, x]) => x))).toEqual(new Set([LATE]));
		for (const id of w.ids) w.ecs.setField(id, w.Pos, "x", 1);
		w.passBytes.splice(0, Infinity, ...late);
		await letLateWorkersWrite(w, pool, threads);
		expect(new Set(w.values().map(([, x]) => x))).toEqual(new Set([1]));
		await next.detach();
	});
});

describe("a worker that starts its pass after the throw", () => {
	// The worker stops before the n-th read of the store, so each step of its bind can be late.
	for (const read of [1, 2, 3, 4, 6, 9, 14, 20, 26]) {
		// contract: WORKER-29
		it(`stopped before read ${read} of its first pass`, async () => {
			const w = lateWorld({ setup: "js on shared", export: "mark" });
			const flags = w.flags();
			const { threads } = await start(w, "blind", { count: 1, workerUrl: w.heldEntry() });
			await until(() => Atomics.load(flags, 0) === 1);
			Atomics.store(flags, 1, read);
			expect(category(() => w.ecs.update(1))).toBe(MISSED);
			await until(() => Atomics.load(flags, 2) === 1);
			for (const id of w.ids) w.ecs.setField(id, w.Pos, "x", 1);
			w.ecs.publishRowCounts();
			const before = w.values();
			Atomics.store(flags, 3, 1);
			Atomics.notify(flags, 3);
			await until(() => Atomics.load(flags, 0) === 2 || threads.running() === 0);
			expect(w.values()).toEqual(before);
		});
	}

	for (const setup of ["js on shared", "wasm on wasm"] as const) {
		// contract: WORKER-30
		it(`${setup}: a row count that grew since doesn't reach past the old columns`, async () => {
			const w = lateWorld({ setup, export: "mark" });
			const flags = w.flags();
			const { threads } = await start(w, "blind", {
				count: 1,
				workerUrl: w.heldEntry(),
				// The first pass has to end in time.
				joinTimeoutMs: 1000
			});
			await until(() => Atomics.load(flags, 0) === 1);
			w.ecs.update(1);
			expect(w.runs.fn).toBe(0);
			await until(() => Atomics.load(flags, 0) === 2);
			// The first read is the layout stamp, and the second is the row count.
			Atomics.store(flags, 1, 3);
			expect(category(() => w.ecs.update(1))).toBe(MISSED);
			await until(() => Atomics.load(flags, 2) === 1);
			w.frame.run = false;
			// Enough rows to reach the column of `Other`, two wasm pages up.
			for (let i = 0; i < 40_000; i++)
				w.ids.push(w.ecs.spawnBundle(w.Pos({ x: 0, y: 0 }), w.Vel({ vx: 1 })));
			for (const id of w.ids) w.ecs.setField(id, w.Pos, "x", 1);
			w.ecs.publishRowCounts();
			const before = w.values();
			const hash = w.ecs.snapshots.stateHash();
			Atomics.store(flags, 3, 1);
			Atomics.notify(flags, 3);
			await until(() => Atomics.load(flags, 0) === 3 || threads.running() === 0);
			expect(w.values()).toEqual(before);
			expect(w.ecs.snapshots.stateHash()).toBe(hash);
		});
	}
});

describe("a world at its memory limit", () => {
	/** A limit with no room for a second copy of the columns. */
	function fullWorld() {
		const memory = { columnCapacity: 4096, entities: 1000 };
		const used = layout(lateWorld({ setup: "js on shared", memory })).capacity;
		return lateWorld({
			setup: "js on shared",
			memory: { ...memory, maxBytes: used + 1024 }
		});
	}

	it("is safe when the host can see that the threads have ended", async () => {
		const w = fullWorld();
		const { pool, threads } = await start(w, "seen");
		expect(category(() => w.ecs.transact(1))).toBe(MISSED);
		for (const id of w.ids) w.ecs.setField(id, w.Pos, "x", 1);
		const before = w.values();
		await letLateWorkersWrite(w, pool, threads);
		expect(w.values()).toEqual(before);
	});

	// contract: WORKER-31
	it("waits longer for a thread that ends late", async () => {
		const w = fullWorld();
		const { threads } = await start(w, "slow", { joinTimeoutMs: 1000 });
		let message = "";
		try {
			w.ecs.update(1);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toMatch(/'late' within joinTimeoutMs/);
		expect(message).not.toMatch(/may still write/);
		await until(() => threads.running() === 0);
	});

	// contract: WORKER-31
	it("says so when a worker may still write", async () => {
		const w = fullWorld();
		await start(w, "blind");
		expect(() => w.ecs.update(1)).toThrow(/may still write/);
		expect(category(() => w.ecs.update(1))).toBe("no error");
	});
});

describe("a pass that throws for a missed join", () => {
	for (const runtime of RUNTIMES) {
		it(`leaves the way back that is documented, terminate: ${runtime}`, async () => {
			const w = lateWorld({ setup: "js on shared" });
			await start(w, runtime);
			expect(() => w.ecs.update(1)).toThrow(/'late' within joinTimeoutMs of 60/);
			w.ecs.update(1);
			w.ecs.update(1);
			expect(w.runs.fn).toBe(2);
			await expect(w.ecs.workers.attach({ workerUrl: WORKER_URL })).rejects.toMatchObject({
				category: ECS_ERROR.WORKERS_ATTACHED
			});
			await w.ecs.workers.detach();
			expect(w.ecs.workers.pool).toBeNull();
		});
	}

	it("ends the threads without a detach", async () => {
		const w = lateWorld({ setup: "js on shared" });
		const { threads } = await start(w, "ends");
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		await until(() => threads.running() === 0);
	});

	// contract: WORKER-27, WORKER-28
	it("moves nothing when the host can see that the threads have ended", async () => {
		const w = lateWorld({ setup: "js on shared" });
		await start(w, "seen");
		const before = layout(w);
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		expect(layout(w)).toEqual(before);
	});

	it("tells the layout listeners about the move", async () => {
		const w = lateWorld({ setup: "js on shared" });
		await start(w, "blind");
		const seen: number[][] = [];
		w.ecs.subscribeLayout({ setLayout: () => void seen.push(layout(w).at) });
		expect(category(() => w.ecs.update(1))).toBe(MISSED);
		expect(seen.length).toBe(2);
		expect(seen[1]).toEqual(layout(w).at);
		expect(seen[1]).not.toEqual(seen[0]);
	});
});

describe("control: a pass that ends in time", () => {
	for (const setup of setups) {
		it(`${setup}: moves nothing, and keeps its threads`, async () => {
			const w = lateWorld({ setup, export: "mark" });
			const { pool, threads } = await start(w, "ends", { joinTimeoutMs: 30_000 });
			w.ecs.update(1);
			const before = layout(w);
			for (let i = 0; i < 3; i++) w.ecs.update(1);
			expect(layout(w)).toEqual(before);
			expect(new Set(w.values().map(([, x]) => x))).toEqual(new Set([LATE]));
			expect(w.runs.fn).toBe(0);
			expect(threads.running()).toBe(2);
			await passIsOver(pool, threads);
			expect(w.passBytes.length).toBe(2);
		});
	}

	it("a kernel that throws keeps the pool", async () => {
		const w = lateWorld({ setup: "js on shared", export: "throwing" });
		const { threads } = await start(w, "ends", { joinTimeoutMs: 30_000 });
		const before = layout(w);
		for (let i = 0; i < 2; i++) expect(category(() => w.ecs.update(1))).toBe(MISSED);
		expect(w.runs.fn).toBe(0);
		expect(layout(w)).toEqual(before);
		expect(threads.running()).toBe(2);
	});

	it("runs in the phase of its system", async () => {
		const w = lateWorld({ setup: "js on shared", export: "addOne" });
		await start(w, "ends", { joinTimeoutMs: 30_000 });
		const seen: unknown[] = [];
		w.ecs.addSystems(
			SCHEDULE.POST_UPDATE,
			w.ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: () => seen.push(w.values()[0][1])
			})
		);
		w.ecs.update(1);
		w.ecs.update(1);
		expect(seen).toEqual([2, 3]);
	});
});
