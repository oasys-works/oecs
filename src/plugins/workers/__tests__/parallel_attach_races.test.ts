/** SAFE-82: a world has one pool from the moment `attach()` is called, and a stop during the start
 * leaves no thread behind. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEDULE } from "../../../core/ecs/phase";
import { ECS_ERROR, ECSError } from "../../../core/ecs/utils/error";
import { KERNELS_URL, WORKER_URL, buildWorld } from "./parallel_fixture";
import { gate, until, watchThreads, type WatchedThreads } from "./thread_fixture";

let threads: WatchedThreads;
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => void unhandled.push(error);

beforeEach(() => {
	threads = watchThreads();
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
	await threads.restore();
	process.off("unhandledRejection", onUnhandled);
});

type Kernel = { js: string; export: string };
const MARK: Kernel = { js: KERNELS_URL, export: "markKernel" };

function world() {
	const built = buildWorld({ entities: 64, backing: "shared" });
	const { ecs, Pos, Vel } = built;
	const query = ecs.query(Pos, Vel);
	/** Register a parallel system, and count the frames that ran its `fn`. */
	const system = (kernel: Kernel, columns: unknown[] = [[Pos, "x"]]) => {
		const runs = { fn: 0 };
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				reads: [Vel],
				writes: [Pos],
				parallel: { kernel, columns, minRows: 1, query },
				fn: () => void runs.fn++
			} as never)
		);
		return runs;
	};
	const columns = [
		[Pos, "x"],
		[Pos, "y"],
		[Vel, "vx"],
		[Vel, "vy"]
	];
	const attach = (workerUrl: URL = WORKER_URL, count = 2) =>
		ecs.workers.attach({ count, workerUrl });
	return { ...built, system, mark: () => system(MARK, columns), attach };
}

type World = ReturnType<typeof world>;

async function outcome(call: Promise<unknown>): Promise<string> {
	try {
		await call;
		return "resolved";
	} catch (error) {
		return error instanceof ECSError ? error.category : `not an engine error: ${String(error)}`;
	}
}

/** The kernel runs on a pool that is attached now. */
async function expectWorkingPool(w: World): Promise<void> {
	const runs = w.mark();
	const pool = await w.attach();
	expect(w.ecs.workers.pool).toBe(pool);
	w.ecs.update(1);
	expect(runs.fn).toBe(0);
	await w.ecs.workers.detach();
	expect(threads.running()).toBe(0);
	w.ecs.update(1);
	expect(runs.fn).toBe(1);
}

/** The awaits of `attach`, each one as a place where a stop can arrive. */
const STAGES = {
	"before the threads start": async (w: World) => ({ starting: w.attach() }),
	"before the threads are ready": async (w: World) => {
		const start = gate();
		const starting = w.attach(start.entry(WORKER_URL));
		starting.catch(() => {});
		await start.reached(2);
		start.close();
		return { starting };
	},
	"while a kernel loads": async (w: World) => {
		const late = gate();
		w.system(late.kernel);
		const starting = w.attach();
		starting.catch(() => {});
		await late.reached(2);
		late.close();
		return { starting };
	}
};

describe("control: a pool that starts and stops in order", () => {
	// contract: PACKAGE-6, WORKER-7
	it("attaches, detaches and attaches again", async () => {
		const w = world();
		await expectWorkingPool(w);
		expect(threads.started.length).toBe(2);
	});

	// contract: WORKER-17
	it("refuses a second attach once the first has ended", async () => {
		const w = world();
		const pool = await w.attach();
		expect(await outcome(w.attach())).toBe(ECS_ERROR.WORKERS_ATTACHED);
		expect(w.ecs.workers.pool).toBe(pool);
		expect(threads.started.length).toBe(2);
	});

	it("ends its threads with the world", async () => {
		const w = world();
		await w.attach();
		w.ecs.dispose();
		await w.ecs.workers.detach();
		expect(threads.running()).toBe(0);
	});
});

describe("a dispose with no detach", () => {
	// contract: WORKER-16
	it("ends the threads of the pool", async () => {
		const w = world();
		await w.attach();
		w.ecs.dispose();
		const limit = performance.now() + 5000;
		await until(() => threads.running() === 0 || performance.now() > limit);
		expect(threads.running()).toBe(0);
	});
});

describe("two attaches at once", () => {
	for (const stage of Object.keys(STAGES) as (keyof typeof STAGES)[]) {
		// contract: WORKER-17
		it(`refuses the second ${stage}`, async () => {
			const w = world();
			const { starting } = await STAGES[stage](w);
			const second = outcome(w.attach());
			const another = until(() => threads.started.length > 2).then(() => "a second pool");
			expect(await Promise.race([second, another])).toBe(ECS_ERROR.WORKERS_ATTACHED);
			expect(threads.started.length).toBeLessThanOrEqual(2);
			const first = outcome(starting);
			await w.ecs.workers.detach();
			await first;
			expect(threads.running()).toBe(0);
			await expectWorkingPool(world());
		});
	}

	it("keeps the first pool", async () => {
		const w = world();
		const runs = w.mark();
		const [first, second] = await Promise.allSettled([w.attach(), w.attach()]);
		expect([first.status, second.status]).toEqual(["fulfilled", "rejected"]);
		expect(w.ecs.workers.pool).toBe((first as PromiseFulfilledResult<unknown>).value);
		w.ecs.update(1);
		expect(runs.fn).toBe(0);
	});
});

describe("a stop during attach", () => {
	for (const stage of Object.keys(STAGES) as (keyof typeof STAGES)[]) {
		// contract: WORKER-18
		it(`detach ${stage}`, async () => {
			const w = world();
			const { starting } = await STAGES[stage](w);
			const result = outcome(starting);
			await w.ecs.workers.detach();
			expect(threads.running()).toBe(0);
			expect(await result).toBe("WORKERS_DETACHED");
			expect(w.ecs.workers.pool).toBeNull();
			expect(threads.running()).toBe(0);
			w.ecs.update(1);
			if (stage !== "while a kernel loads") await expectWorkingPool(w);
		});

		// contract: WORKER-18
		it(`dispose ${stage}`, async () => {
			const w = world();
			const { starting } = await STAGES[stage](w);
			const result = outcome(starting);
			w.ecs.dispose();
			await w.ecs.workers.detach();
			expect(threads.running()).toBe(0);
			expect(await result).toBe(ECS_ERROR.WORLD_DISPOSED);
			expect(w.ecs.workers.pool).toBeNull();
			expect(threads.running()).toBe(0);
		});
	}

	it("lets the caller await the detach before the attach", async () => {
		const w = world();
		const starting = w.attach();
		await w.ecs.workers.detach();
		await expect(starting).rejects.toThrow(/detach\(\) was called/);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(unhandled).toEqual([]);
	});

	it("names the call that stopped the start", async () => {
		const w = world();
		const starting = w.attach();
		void w.ecs.workers.detach();
		await expect(starting).rejects.toThrow(/detach\(\) was called before the workers had started/);
	});

	for (const reply of ["ready", "kernel"]) {
		// contract: WORKER-18
		it(`at every step after the last "${reply}" reply`, async () => {
			for (let turns = 0; turns < 24; turns++) {
				const w = world();
				w.mark();
				const result = w.attach(WORKER_URL, 1).then(
					() => "resolved",
					(error: Error) => error.message
				);
				await until(() => threads.started.length === turns + 1);
				const installed = await new Promise<boolean>((resolve) => {
					threads.started[turns].worker.on("message", async ({ type }: { type: string }) => {
						if (type !== reply) return;
						for (let i = 0; i < turns; i++) await Promise.resolve();
						resolve(w.ecs.workers.pool !== null);
						await w.ecs.workers.detach();
					});
				});
				expect(await result, `after ${turns} turns`).toMatch(
					installed ? /^resolved$/ : /detach\(\) was called/
				);
				await w.ecs.workers.detach();
				expect(w.ecs.workers.pool, `after ${turns} turns`).toBeNull();
				expect(threads.running(), `after ${turns} turns`).toBe(0);
			}
			expect(unhandled).toEqual([]);
		}, 30_000);
	}
});

describe("attach on a disposed world", () => {
	it("is refused, and starts no thread", async () => {
		const w = world();
		w.ecs.dispose();
		expect(await outcome(w.attach())).toBe(ECS_ERROR.WORLD_DISPOSED);
		expect(threads.started.length).toBe(0);
		expect(w.ecs.workers.pool).toBeNull();
	});
});

describe("two detaches at once", () => {
	const callers: [string, (w: World) => Promise<void>, (w: World) => Promise<void>][] = [
		["workers and workers", (w) => w.ecs.workers.detach(), (w) => w.ecs.workers.detach()],
		["workers and pool", (w) => w.ecs.workers.detach(), (w) => w.ecs.workers.pool!.detach()],
		["pool and workers", (w) => w.ecs.workers.pool!.detach(), (w) => w.ecs.workers.detach()],
		["pool and pool", (w) => w.ecs.workers.pool!.detach(), (w) => w.ecs.workers.pool!.detach()]
	];
	for (const [name, first, second] of callers) {
		// contract: WORKER-17
		it(`${name}: the second also waits for the threads`, async () => {
			const w = world();
			await w.attach();
			const one = first(w);
			await Promise.resolve();
			await Promise.resolve();
			const two = second(w);
			await two;
			expect(threads.running()).toBe(0);
			await expectWorkingPool(w);
			await one;
		});
	}

	// contract: WORKER-18
	it("during an attach", async () => {
		const w = world();
		const result = outcome(w.attach());
		const one = w.ecs.workers.detach();
		await w.ecs.workers.detach();
		expect(threads.running()).toBe(0);
		await expectWorkingPool(w);
		await one;
		expect(await result).toBe("WORKERS_DETACHED");
	});
});

describe("a system registered while attach runs", () => {
	// contract: WORKER-20
	it("gets its kernel", async () => {
		const w = world();
		const late = gate();
		const first = w.system(late.kernel);
		const starting = w.attach();
		await late.reached(2);
		const second = w.mark();
		late.open();
		await starting;
		w.ecs.update(1);
		expect([first.fn, second.fn]).toEqual([0, 0]);
		late.close();
	});

	// contract: WORKER-20
	it("loads its kernel once when the threads aren't ready yet", async () => {
		const w = world();
		const start = gate();
		const starting = w.attach(start.entry(WORKER_URL));
		await start.reached(2);
		const loads: number[] = [];
		for (const { worker } of threads.started)
			worker.on("message", ({ type, slot }) => void (type === "kernel" && loads.push(slot)));
		const system = w.mark();
		start.open();
		await starting;
		w.ecs.update(1);
		expect(system.fn).toBe(0);
		expect(loads).toEqual([0, 0]);
		start.close();
	});

	it("control: gets its kernel when attach has ended", async () => {
		const w = world();
		const first = w.mark();
		const pool = await w.attach();
		const second = w.mark();
		await pool.settled();
		w.ecs.update(1);
		expect([first.fn, second.fn]).toEqual([0, 0]);
	});

	// contract: WORKER-18, WORKER-19
	it("doesn't crash the process when attach fails", async () => {
		const w = world();
		const late = gate();
		w.system({ ...late.kernel, export: "no such export" });
		const result = outcome(w.attach());
		await late.reached(2);
		w.mark();
		late.open();
		expect(await result).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		expect(threads.running()).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(unhandled).toEqual([]);
		late.close();
	});
});

describe("a detach while a late kernel loads", () => {
	it("ends the threads and doesn't wait for the kernel", async () => {
		const w = world();
		w.mark();
		const pool = await w.attach();
		const late = gate();
		w.system(late.kernel);
		await late.reached(2);
		await w.ecs.workers.detach();
		expect(threads.running()).toBe(0);
		await pool.settled();
		expect(unhandled).toEqual([]);
		late.close();
	});
});
