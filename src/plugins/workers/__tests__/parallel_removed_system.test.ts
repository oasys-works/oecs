/** SAFE-85, in part: a system that is gone leaves no plan behind, and no kernel for a later attach. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { SystemDescriptor } from "../../../core/ecs/system";
import { ECS_ERROR, ECSError } from "../../../core/ecs/utils/error";
import { KERNEL_MARK } from "./parallel_kernels.mjs";
import { KERNELS_URL, WORKER_URL, buildWorld } from "./parallel_fixture";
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
	await new Promise((resolve) => setTimeout(resolve, 0));
	process.off("unhandledRejection", onUnhandled);
	expect(unhandled).toEqual([]);
});

function newGate() {
	const made = gate();
	gates.push(made);
	return made;
}

type Kernel = { js: string; export: string };
const BAD: Kernel = { js: KERNELS_URL, export: "no such export" };
const GOOD: Kernel = { js: KERNELS_URL, export: "markKernel" };
const THROWS: Kernel = { js: KERNELS_URL, export: "throwing" };

function world() {
	const built = buildWorld({ entities: 64, backing: "shared" });
	const { ecs, Pos, Vel } = built;
	const query = ecs.query(Pos, Vel);
	const columns = [
		[Pos, "x"],
		[Pos, "y"],
		[Vel, "vx"],
		[Vel, "vy"]
	];
	/** A parallel system that no phase holds, and how many times its `fn` ran. */
	const register = (kernel: Kernel, more: object = {}) => {
		const runs = { fn: 0 };
		const system: SystemDescriptor = ecs.registerSystem({
			reads: [Vel],
			writes: [Pos],
			parallel: { kernel, columns, minRows: 1, query },
			fn: () => void runs.fn++,
			...more
		} as never);
		return { system, runs, remove: () => void ecs.removeSystem(system) };
	};
	const add = (kernel: Kernel, more: object = {}) => {
		const made = register(kernel, more);
		ecs.addSystems(SCHEDULE.UPDATE, made.system);
		return made;
	};
	/** Dev refuses a system that is gone, and production runs it. */
	const scheduleUnchecked = (system: SystemDescriptor) =>
		ecs["_schedule"].addSystems(SCHEDULE.UPDATE, system);
	const attach = (workerUrl: URL = WORKER_URL) => ecs.workers.attach({ count: 2, workerUrl });
	return { ...built, register, add, attach, scheduleUnchecked };
}

async function outcome(call: Promise<unknown>): Promise<string> {
	try {
		await call;
		return "resolved";
	} catch (error) {
		return error instanceof ECSError ? error.category : `not an engine error: ${String(error)}`;
	}
}

/** The slots of the kernels that the threads of the last attach loaded, and both threads agree. */
function loads(): readonly number[] {
	const [one, two] = threads.started.slice(-2);
	expect(two.loads).toEqual(one.loads);
	return one.loads;
}

describe("control: systems that stay", () => {
	it("a kernel that can't load refuses the attach", async () => {
		const w = world();
		w.add(BAD);
		expect(await outcome(w.attach())).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
	});

	it("each kernel loads once, and runs", async () => {
		const w = world();
		const systems = [w.add(GOOD), w.add(GOOD)];
		await w.attach();
		expect(loads()).toEqual([0, 1]);
		w.ecs.update(1);
		expect(systems.map(({ runs }) => runs.fn)).toEqual([0, 0]);
	});
});

describe("a system removed with no pool", () => {
	it("before the attach", async () => {
		const w = world();
		const bad = w.add(BAD);
		const gone = w.add(GOOD);
		const stays = w.add(GOOD);
		bad.remove();
		gone.remove();
		expect(await outcome(w.attach())).toBe("resolved");
		expect(loads()).toEqual([0]);
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	it("after an attach that its kernel refused", async () => {
		const w = world();
		const stays = w.add(GOOD);
		const bad = w.add(BAD);
		expect(await outcome(w.attach())).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		bad.remove();
		expect(await outcome(w.attach())).toBe("resolved");
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	it("inside a frame", async () => {
		const w = world();
		const bad = w.add(BAD);
		const stays = w.add(GOOD);
		w.ecs.addSystems(
			SCHEDULE.PRE_UPDATE,
			w.ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: () => {
					if (w.ecs.systemCount === 3) bad.remove();
				}
			})
		);
		w.ecs.update(1);
		expect(await outcome(w.attach())).toBe("resolved");
		expect(loads()).toEqual([0]);
		w.ecs.update(1);
		expect([bad.runs.fn, stays.runs.fn]).toEqual([0, 1]);
	});

	it("whose onRemoved hook throws", async () => {
		const w = world();
		const bad = w.add(BAD, {
			onRemoved: () => {
				throw new Error("the hook fails");
			}
		});
		expect(bad.remove).toThrow("the hook fails");
		expect(await outcome(w.attach())).toBe("resolved");
	});
});

describe("a system removed during attach", () => {
	// contract: WORKER-21
	it("before the threads are ready", async () => {
		const w = world();
		const start = newGate();
		const bad = w.add(BAD);
		const stays = w.add(GOOD);
		const starting = outcome(w.attach(start.entry(WORKER_URL)));
		await start.reached(2);
		bad.remove();
		start.open();
		expect(await starting).toBe("resolved");
		expect(loads()).toEqual([0]);
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	// contract: WORKER-21
	it("while the kernel of another system loads", async () => {
		const w = world();
		const slow = newGate();
		w.add(slow.kernel);
		const bad = w.add(BAD);
		const starting = outcome(w.attach());
		await slow.reached(2);
		bad.remove();
		slow.open();
		expect(await starting).toBe("resolved");
		expect(loads()).toEqual([0]);
	});

	// contract: WORKER-21
	it("while its kernel loads, and the load fails", async () => {
		const w = world();
		const slow = newGate();
		const bad = w.add({ ...slow.kernel, export: "no such export" });
		const stays = w.add(GOOD);
		const starting = outcome(w.attach());
		await slow.reached(2);
		bad.remove();
		slow.open();
		expect(await starting).toBe("resolved");
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	// contract: WORKER-21
	it("while its kernel loads, and the load never ends", async () => {
		const w = world();
		const never = newGate();
		const hangs = w.add(never.kernel);
		const stays = w.add(GOOD);
		const starting = outcome(w.attach());
		await never.reached(2);
		hangs.remove();
		expect(await starting).toBe("resolved");
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});
});

describe("a system removed from a running pool", () => {
	it("doesn't load again in the next pool", async () => {
		const w = world();
		const gone = w.add(GOOD);
		const stays = w.add(GOOD);
		await w.attach();
		gone.remove();
		w.ecs.update(1);
		expect([gone.runs.fn, stays.runs.fn]).toEqual([0, 0]);
		await w.ecs.workers.detach();
		await w.attach();
		expect(loads()).toEqual([0]);
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	// contract: WORKER-23
	it("during the next attach leaves the slots of the other kernels alone", async () => {
		const w = world();
		const gone = w.add(GOOD);
		const stays = w.add(GOOD);
		await w.attach();
		await w.ecs.workers.detach();
		const start = newGate();
		const starting = w.attach(start.entry(WORKER_URL));
		await start.reached(2);
		gone.remove();
		start.open();
		const pool = await starting;
		w.register(THROWS);
		await pool.settled();
		expect(loads()).toEqual([0, 1]);
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	it("doesn't refuse the next attach when its late kernel was bad", async () => {
		const w = world();
		const stays = w.add(GOOD);
		const pool = await w.attach();
		const bad = w.add(BAD);
		expect(await outcome(pool.settled())).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		bad.remove();
		await w.ecs.workers.detach();
		expect(await outcome(w.attach())).toBe("resolved");
		w.ecs.update(1);
		expect(stays.runs.fn).toBe(0);
	});

	for (const ends of ["fails", "never ends"]) {
		it(`gives the pool back when its late load ${ends}`, async () => {
			const w = world();
			const stays = w.add(GOOD);
			const pool = await w.attach();
			const slow = newGate();
			const late = w.add({ ...slow.kernel, export: "no such export" });
			await slow.reached(2);
			late.remove();
			if (ends === "fails") slow.open();
			expect(await outcome(pool.settled())).toBe("resolved");
			w.ecs.update(1);
			expect(stays.runs.fn).toBe(0);
			const next = w.add(GOOD);
			await pool.settled();
			w.ecs.update(1);
			expect([stays.runs.fn, next.runs.fn]).toEqual([0, 0]);
			w.scheduleUnchecked(late.system);
			w.ecs.update(1);
			expect([stays.runs.fn, next.runs.fn, late.runs.fn]).toEqual([0, 0, 1]);
		});
	}

	// contract: WORKER-22
	it("whose load ends late leaves the later kernels alone", async () => {
		const w = world();
		const pool = await w.attach();
		const slow = newGate();
		const late = w.add(slow.kernel);
		await slow.reached(2);
		late.remove();
		const next = w.add(GOOD);
		await pool.settled();
		// The threads take the late answer while they load one more kernel.
		const last = newGate();
		w.register(last.kernel);
		await last.reached(2);
		slow.open();
		await until(() => threads.started.every((thread) => thread.loads.length === 2));
		last.open();
		await pool.settled();
		w.ecs.update(1);
		expect(next.runs.fn).toBe(0);
		expect(w.ecs.getField(w.ids[0], w.Pos, "x")).toBe(KERNEL_MARK);
	});

	// contract: WORKER-23
	it("runs its fn when it is scheduled again, and not the kernel in its old slot", async () => {
		const w = world();
		const gone = w.add(GOOD);
		const pool = await w.attach();
		gone.remove();
		w.register(THROWS);
		await pool.settled();
		w.scheduleUnchecked(gone.system);
		w.ecs.update(1);
		expect(gone.runs.fn).toBe(1);
	});

	it("inside a frame, before its turn", async () => {
		const w = world();
		const first = { remove: () => {} };
		w.ecs.addSystems(
			SCHEDULE.UPDATE,
			w.ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: () => first.remove() })
		);
		const gone = w.add(GOOD);
		const stays = w.add(GOOD);
		await w.attach();
		first.remove = () => {
			first.remove = () => {};
			gone.remove();
		};
		for (let i = 0; i < 3; i++) w.ecs.update(1);
		expect([gone.runs.fn, stays.runs.fn]).toEqual([0, 0]);
		await w.ecs.workers.detach();
		await w.attach();
		expect(loads()).toEqual([0]);
	});

	// contract: WORKER-22
	it("leaves its slot to the next kernel, so the workers don't collect kernels", async () => {
		const w = world();
		const stays = w.add(GOOD);
		const pool = await w.attach();
		for (let i = 0; i < 10; i++) {
			const one = w.add(GOOD);
			await pool.settled();
			w.ecs.update(1);
			expect([stays.runs.fn, one.runs.fn]).toEqual([0, 0]);
			one.remove();
		}
		expect(new Set(loads())).toEqual(new Set([0, 1]));
		w.add(GOOD);
		w.add(GOOD);
		await pool.settled();
		expect(loads().slice(-2)).toEqual([1, 2]);
	});
});

describe("a world that is disposed", () => {
	it("leaves no plan that another world would run", async () => {
		const old = world();
		const gone = old.add(GOOD);
		await old.attach();
		old.ecs.dispose();
		await old.ecs.workers.detach();

		const w = world();
		w.register(THROWS);
		await w.attach();
		w.scheduleUnchecked(gone.system);
		w.ecs.update(1);
		expect(gone.runs.fn).toBe(1);
	});

	it("ends an attach that waits for a kernel", async () => {
		const w = world();
		const never = newGate();
		w.add(never.kernel);
		const starting = outcome(w.attach());
		await never.reached(2);
		w.ecs.dispose();
		expect(await starting).toBe(ECS_ERROR.WORLD_DISPOSED);
		expect(threads.running()).toBe(0);
	});
});
