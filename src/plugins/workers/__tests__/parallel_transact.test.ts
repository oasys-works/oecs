import { afterEach, describe, expect, it } from "vitest";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { RunCondition } from "../../../core/ecs/run_condition";
import type { SnapshotsPlugin } from "../../snapshots";
import type { WorkerPool } from "../../workers/pool";
import { KERNELS_URL, WORKER_URL, buildWorld, readColumns } from "./parallel_fixture";

let pools: WorkerPool[] = [];

afterEach(async () => {
	const open = pools;
	pools = [];
	await Promise.all(open.map((pool) => pool.detach()));
});

async function movingWorld(grow: boolean, kernelFails: boolean) {
	const world = buildWorld({ entities: 512, backing: "shared", columnCapacity: 64 });
	const { Pos, Vel } = world;
	const ecs = world.ecs as typeof world.ecs & SnapshotsPlugin;
	const query = ecs.query(Pos, Vel);
	const state = { bad: false, sequential: 0 };
	const parallel = (name: string, phase: SCHEDULE, runIf?: RunCondition) => {
		const system = ecs.registerSystem({
			reads: [Vel],
			writes: [Pos],
			parallel: {
				kernel: { js: KERNELS_URL, export: name },
				columns: [
					[Pos, "x"],
					[Pos, "y"],
					[Vel, "vx"],
					[Vel, "vy"]
				],
				minRows: 1,
				query
			},
			fn: () => void state.sequential++
		} as never);
		ecs.addSystems(phase, runIf ? { system, runIf } : system);
	};
	parallel("integrateI32", SCHEDULE.PRE_UPDATE);
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				if (!grow) return;
				for (let i = 0; i < 300; i++)
					ctx.commands.spawn(Pos({ x: i, y: i }), Vel({ vx: 1, vy: 2 }));
			}
		})
	);
	parallel("integrateI32", SCHEDULE.POST_UPDATE);
	if (kernelFails)
		parallel("throwing", SCHEDULE.POST_UPDATE, { name: "bad", evaluate: () => state.bad });
	else {
		ecs.addSystems(
			SCHEDULE.POST_UPDATE,
			ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: () => {
					if (state.bad) throw new Error("late");
				}
			})
		);
	}
	pools.push(await ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));
	return { ecs, state, read: () => readColumns(ecs, Pos, Vel) };
}

describe("transact with a worker pool", () => {
	for (const grow of [false, true]) {
		for (const kernelFails of [false, true]) {
			it(`takes back worker writes, grow ${grow}, the ${kernelFails ? "kernel" : "system"} throws`, async () => {
				const clean = await movingWorld(grow, kernelFails);
				const faulty = await movingWorld(grow, kernelFails);
				for (let frame = 0; frame < 4; frame++) {
					const before = faulty.read();
					faulty.state.bad = true;
					expect(() => faulty.ecs.transact(1)).toThrow();
					expect(faulty.read()).toEqual(before);
					faulty.state.bad = false;
					faulty.ecs.transact(1);
					clean.ecs.update(1);
					expect(faulty.read()).toEqual(clean.read());
					expect(faulty.read()).not.toEqual(before);
				}
				expect(faulty.ecs.snapshots.stateHash()).toBe(clean.ecs.snapshots.stateHash());
				expect(faulty.state.sequential).toBe(0);
			});
		}
	}
});
