/**
 * What a parallel registration and a pool attach refuse.
 *
 * A worker sees bytes and nothing else: no sparse store, no relation, no
 * resource, no command buffer, no observer and no row-to-entity table. Every
 * declaration that reaches one of those is refused at registration, where the
 * fault names the config. A backing a worker cannot read is refused at attach.
 *
 * A kernel that throws is a fault the world survives. The pass leaves the rows
 * that worker owned alone, the frame reports the worker index and the export
 * name, and the next frame runs.
 */

import { afterEach, describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { resourceKey } from "../../../core/ecs/resource";
import { accessDomain } from "../../../core/ecs/access_domain";
import { SCHEDULE } from "../../../core/ecs/phase";
import { ECS_ERROR, ECSError } from "../../../core/ecs/utils/error";
import { DEFAULT_PARALLEL_MIN_ROWS, type ParallelPlan } from "../../workers/plan";
import type { WorkerPool } from "../../workers/pool";
import { workers } from "../../workers";
import type { ParallelColumn } from "../../../core/ecs/system";
import { KERNELS_URL, WORKER_URL, buildWorld } from "./parallel_fixture";

let pools: WorkerPool[] = [];

afterEach(async () => {
	const open = pools;
	pools = [];
	await Promise.all(open.map((pool) => pool.detach()));
});

/** The descriptor carries the plan as an opaque field, because the core
 * neither builds it nor reads inside it. The plugin that built it names the
 * shape, so a test that checks the shape names the plugin's type. */
function planOf(system: { readonly routePlan?: object }): ParallelPlan | undefined {
	return system.routePlan as ParallelPlan | undefined;
}

function category(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		return error instanceof ECSError ? error.category : `${(error as Error).name}`;
	}
	return "no throw";
}

describe("a parallel registration", () => {
	function fixture() {
		// The plugin owns every refusal below, so a world without it validates
		// nothing and registers whatever the caller wrote.
		const ecs = ECS.create({
			deterministic: true,
			memory: { backing: "shared", maxBytes: 8 * 1024 * 1024 },
			plugins: [workers()]
		});
		const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
		const Vel = ecs.registerComponent({ vx: "i32" }, { name: "Vel" });
		const Sparse = ecs.registerComponent({ s: "i32" }, { storage: "sparse" });
		const parallel = {
			kernel: { js: KERNELS_URL, export: "integrateI32" },
			columns: [
				[Pos, "x"],
				[Vel, "vx"]
			],
			minRows: 1
		};
		const base = {
			reads: [Vel],
			writes: [Pos],
			queries: [[Pos, Vel]],
			parallel,
			fn: () => {}
		};
		return { ecs, Pos, Vel, Sparse, base };
	}

	it("refuses a sparse term", () => {
		const { ecs, Sparse, base } = fixture();
		const reads = { ...base, reads: [...base.reads, Sparse] };
		const writes = { ...base, writes: [...base.writes, Sparse] };
		for (const config of [reads, writes])
			expect(() => ecs.registerSystem(config as never)).toThrow(/sparse component 0.*main-thread/);
	});

	it("refuses a resource", () => {
		const { ecs, base } = fixture();
		const key = resourceKey<number>("count");
		expect(category(() => ecs.registerSystem({ ...base, resourceReads: [key] } as never))).toBe(
			ECS_ERROR.PARALLEL_ACCESS
		);
	});

	it("refuses an access domain, read or written", () => {
		const { ecs, base } = fixture();
		const domain = accessDomain("store");
		for (const field of ["domainReads", "domainWrites"] as const) {
			let message = "";
			try {
				ecs.registerSystem({ ...base, name: "par", [field]: [domain] } as never);
			} catch (error) {
				expect(error).toBeInstanceOf(ECSError);
				expect((error as ECSError).category).toBe(ECS_ERROR.PARALLEL_ACCESS);
				message = (error as Error).message;
			}
			expect(message).toBe(
				`system 'par' declares '${field}' beside 'parallel', and a plugin's own state is a main-thread object. Drop the declaration, or run the system sequentially.`
			);
		}
	});

	it("refuses a spawn declaration", () => {
		const { ecs, Pos, base } = fixture();
		expect(category(() => ecs.registerSystem({ ...base, spawns: [[Pos]] } as never))).toBe(
			ECS_ERROR.PARALLEL_ACCESS
		);
	});

	it("refuses a removes or a despawns declaration, and accepts despawns: false", () => {
		const { ecs, Pos, base } = fixture();
		expect(category(() => ecs.registerSystem({ ...base, removes: [Pos] } as never))).toBe(
			ECS_ERROR.PARALLEL_ACCESS
		);
		expect(category(() => ecs.registerSystem({ ...base, despawns: true } as never))).toBe(
			ECS_ERROR.PARALLEL_ACCESS
		);
		expect(() => ecs.registerSystem({ ...base, despawns: false } as never)).not.toThrow();
	});

	it("refuses exclusive", () => {
		const { ecs, base } = fixture();
		expect(category(() => ecs.registerSystem({ ...base, exclusive: true } as never))).toBe(
			ECS_ERROR.PARALLEL_ACCESS
		);
	});

	it("refuses a query that carries a sparse term", () => {
		const { ecs, Pos, Vel, Sparse, base } = fixture();
		const query = ecs.query(Pos, Vel).and(Sparse);
		expect(
			category(() =>
				ecs.registerSystem({ ...base, parallel: { ...base.parallel, query } } as never)
			)
		).toBe(ECS_ERROR.PARALLEL_ACCESS);
	});

	it("refuses a query that includes disabled rows", () => {
		const { ecs, Pos, Vel, base } = fixture();
		const query = ecs.query(Pos, Vel).includeDisabled();
		expect(
			category(() =>
				ecs.registerSystem({ ...base, parallel: { ...base.parallel, query } } as never)
			)
		).toBe(ECS_ERROR.PARALLEL_ACCESS);
	});

	it("refuses a write the column list does not name", () => {
		const { ecs, Pos, Vel, base } = fixture();
		const parallel = { ...base.parallel, columns: [[Pos, "x"]] };
		expect(
			category(() => ecs.registerSystem({ ...base, writes: [Pos, Vel], parallel } as never))
		).toBe(ECS_ERROR.PARALLEL_ACCESS);
	});

	it("accepts the declaration the engine serves", () => {
		const { ecs, base } = fixture();
		expect(category(() => ecs.registerSystem(base as never))).toBe("no throw");
	});

	it("takes the config with no cast, and holds each field name to its schema", () => {
		const ecs = ECS.create({
			deterministic: true,
			memory: { backing: "shared", maxBytes: 8 * 1024 * 1024 },
			plugins: [workers()]
		});
		const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
		const Vel = ecs.registerComponent({ vx: "i32" }, { name: "Vel" });
		const query = ecs.query(Pos, Vel);
		const system = ecs.registerSystem({
			reads: [Vel],
			writes: [Pos],
			queries: [[Pos, Vel]],
			parallel: {
				kernel: { js: KERNELS_URL, export: "integrateI32" },
				columns: [
					[Pos, "x"],
					[Pos, "y"],
					[Vel, "vx"]
				],
				minRows: 1,
				query
			},
			fn: () => {}
		});
		expect(system.routePlan).toBeDefined();

		// A field the component does not declare fails to compile. The runtime
		// guard would catch it too, and this catches it a build earlier.
		const wrongField: ParallelColumn<typeof Pos> =
			// @ts-expect-error 'z' is not a field of Pos
			[Pos, "z"];
		expect(wrongField[0]).toBe(Pos);
	});
});

describe("the minRows default", () => {
	function world() {
		const built = buildWorld({ entities: 256, backing: "shared" });
		const query = built.ecs.query(built.Pos, built.Vel);
		const columns = [
			[built.Pos, "x"],
			[built.Vel, "vx"]
		];
		return { ...built, query, columns };
	}

	function register(minRows: number | undefined, kernelExport = "integrateI32") {
		const { ecs, Pos, Vel, query, columns } = world();
		const parallel: Record<string, unknown> = {
			kernel: { js: KERNELS_URL, export: kernelExport },
			columns,
			query
		};
		if (minRows !== undefined) parallel.minRows = minRows;
		const system = ecs.registerSystem({
			name: "sweep",
			reads: [Vel],
			writes: [Pos],
			parallel,
			fn: () => {}
		} as never);
		return { ecs, system };
	}

	it("is a row count a world can reach, and not a sentinel", () => {
		// The dispatch compares it against `query.entityCount`. A non-integer or a
		// negative value would make that compare answer something the registration
		// itself refuses from a caller.
		expect(Number.isInteger(DEFAULT_PARALLEL_MIN_ROWS)).toBe(true);
		expect(DEFAULT_PARALLEL_MIN_ROWS).toBeGreaterThan(0);
	});

	it("reaches the plan when the config names no minRows", () => {
		const { system } = register(undefined);
		expect(planOf(system)?.minRows).toBe(DEFAULT_PARALLEL_MIN_ROWS);
	});

	it("gives way to the caller's value", () => {
		const { system } = register(7);
		expect(planOf(system)?.minRows).toBe(7);
	});

	it("gives way to a caller's zero, which asks for every frame", () => {
		// Zero is falsy and it is a value the registration accepts. A fallback that
		// tested truth would swap it for the default and dispatch nothing below
		// that, which is the opposite of what the caller asked for.
		const { system } = register(0);
		expect(planOf(system)?.minRows).toBe(0);
	});

	it("keeps a small world on the sequential body, with the pool attached", async () => {
		// The behaviour the default exists for. The kernel throws, so a dispatch is
		// visible: the frame would fail with PARALLEL_KERNEL_FAILED. The world holds
		// far fewer rows than the default, so the pool declines and `fn` runs.
		const { ecs, system } = register(undefined, "throwing");
		let sequentialRuns = 0;
		const counted = ecs.registerSystem({
			name: "counter",
			reads: [],
			writes: [],
			fn: () => {
				sequentialRuns++;
			}
		} as never);
		ecs.addSystems(SCHEDULE.UPDATE, counted, system);
		pools.push(await ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));

		expect(planOf(system)?.query.entityCount).toBeLessThan(DEFAULT_PARALLEL_MIN_ROWS);
		expect(() => ecs.update(1)).not.toThrow();
		expect(sequentialRuns).toBe(1);
	});

	it("dispatches once the caller lowers minRows under the row count", async () => {
		// The other half. The same throwing kernel, the same world, and a threshold
		// the row count clears. The pool now takes the pass, so the fault appears.
		const { ecs, system } = register(1, "throwing");
		ecs.addSystems(SCHEDULE.UPDATE, system);
		pools.push(await ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));

		let caught = "no throw";
		try {
			ecs.update(1);
		} catch (error) {
			caught = (error as ECSError).category;
		}
		expect(caught).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
	});
});

describe("workers.attach", () => {
	it("refuses a heap world", async () => {
		const ecs = ECS.create({ memory: { maxBytes: 4 * 1024 * 1024 }, plugins: [workers()] });
		let caught = "no throw";
		try {
			pools.push(await ecs.workers.attach({ count: 1, workerUrl: WORKER_URL }));
		} catch (error) {
			caught = (error as ECSError).category;
		}
		expect(caught).toBe(ECS_ERROR.WORKERS_NEED_SHARED_BACKING);
	});

	// contract: WORKER-3
	it("refuses a host that can't block, before it starts a thread", async () => {
		const { ecs } = buildWorld({ entities: 16, backing: "shared" });
		const real = Atomics.wait;
		Atomics.wait = (() => {
			throw new TypeError("Atomics.wait cannot be called in this context");
		}) as typeof Atomics.wait;
		const attached = ecs.workers.attach({ count: 1, workerUrl: WORKER_URL });
		Atomics.wait = real;
		await expect(attached).rejects.toMatchObject({
			category: ECS_ERROR.WORKERS_HOST_CANNOT_PARK
		});
		expect(ecs.workers.pool).toBeNull();
	});

	it("refuses a second pool on one world", async () => {
		const world = buildWorld({ entities: 16, backing: "shared" });
		pools.push(await world.ecs.workers.attach({ count: 1, workerUrl: WORKER_URL }));
		let caught = "no throw";
		try {
			pools.push(await world.ecs.workers.attach({ count: 1, workerUrl: WORKER_URL }));
		} catch (error) {
			caught = (error as ECSError).category;
		}
		expect(caught).toBe(ECS_ERROR.WORKERS_ATTACHED);
	});

	it("refuses a worker count below one", async () => {
		const world = buildWorld({ entities: 16, backing: "shared" });
		let caught = "no throw";
		try {
			pools.push(await world.ecs.workers.attach({ count: 0, workerUrl: WORKER_URL }));
		} catch (error) {
			caught = (error as ECSError).category;
		}
		expect(caught).toBe(ECS_ERROR.WORKERS_COUNT_INVALID);
	});

	it("refuses a worker entry that is not there, instead of waiting for it", async () => {
		// A worker whose script does not load answers no `ready`. The attach used
		// to wait on that answer for the life of the process, which is what a
		// bundled app hits when it keeps the default URL. The fault names the URL
		// and the option that fixes it.
		const world = buildWorld({ entities: 16, backing: "shared" });
		const missing = new URL("./no_such_worker.ts", WORKER_URL);
		let caught = "no throw";
		let message = "";
		try {
			pools.push(await world.ecs.workers.attach({ count: 1, workerUrl: missing }));
		} catch (error) {
			caught = (error as ECSError).category;
			message = (error as ECSError).message;
		}
		expect(caught).toBe(ECS_ERROR.WORKERS_ENTRY_UNREACHABLE);
		expect(message).toContain("no_such_worker.ts");
		expect(message).toContain("workerUrl");
		// The world is free to try again with the right URL.
		pools.push(await world.ecs.workers.attach({ count: 1, workerUrl: WORKER_URL }));
	});
});

describe("a kernel that throws", () => {
	// contract: WORKER-25
	it("names the worker and the export, and the world runs the next frame", async () => {
		const world = buildWorld({ entities: 256, backing: "shared" });
		const { ecs, Pos, Vel } = world;
		const query = ecs.query(Pos, Vel);
		let sequentialRuns = 0;
		const failing = ecs.registerSystem({
			reads: [Vel],
			writes: [Pos],
			name: "failing",
			parallel: {
				kernel: { js: KERNELS_URL, export: "throwing" },
				columns: [
					[Pos, "x"],
					[Vel, "vx"]
				],
				minRows: 1,
				query
			},
			fn: () => {}
		} as never);
		const counter = ecs.registerSystem({
			reads: [],
			writes: [],
			name: "counter",
			fn: () => {
				sequentialRuns++;
			}
		} as never);
		ecs.addSystems(SCHEDULE.UPDATE, counter, failing);
		pools.push(await ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));

		let message = "";
		try {
			ecs.update(1);
		} catch (error) {
			message = (error as ECSError).message;
			expect((error as ECSError).category).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
		}
		expect(message).toContain("throwing");
		expect(message).toMatch(/worker [01]/);

		// The failure did not leave the pool parked or the barrier out of step.
		expect(() => ecs.update(1)).toThrow();
		expect(sequentialRuns).toBe(2);
	});

	it("refuses a kernel export that does not exist, at attach", async () => {
		const world = buildWorld({ entities: 16, backing: "shared" });
		const { ecs, Pos, Vel } = world;
		const query = ecs.query(Pos, Vel);
		ecs.registerSystem({
			reads: [Vel],
			writes: [Pos],
			name: "missing",
			parallel: {
				kernel: { js: KERNELS_URL, export: "notThere" },
				columns: [
					[Pos, "x"],
					[Vel, "vx"]
				],
				minRows: 1,
				query
			},
			fn: () => {}
		} as never);
		let caught = "no throw";
		try {
			pools.push(await ecs.workers.attach({ count: 1, workerUrl: WORKER_URL }));
		} catch (error) {
			caught = (error as ECSError).category;
		}
		expect(caught).toBe(ECS_ERROR.PARALLEL_KERNEL_FAILED);
	});
});
