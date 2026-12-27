/** SAFE-142: a worker pass reports the writes that were declared when the system was registered. */

import { describe, expect, it } from "vitest";
import { SCHEDULE } from "../../../core/ecs/phase";
import { KERNELS_URL, WORKER_URL, buildWorld } from "./parallel_fixture";

describe("SAFE-142 the writes of a parallel system", () => {
	// contract: SYSTEM-11
	it.each([false, true])(
		"are its own when the caller changes the list later (%s)",
		async (later) => {
			const { ecs, Pos, Vel } = buildWorld({ entities: 64, backing: "shared" });
			const query = ecs.query(Pos, Vel);
			const writes = [Pos];
			let fell = 0;
			const system = ecs.registerSystem({
				reads: [Vel],
				writes,
				parallel: {
					kernel: { js: KERNELS_URL, export: "markKernel" },
					columns: [
						[Pos, "x"],
						[Pos, "y"],
						[Vel, "vx"],
						[Vel, "vy"]
					],
					minRows: 1,
					query
				},
				fn: () => void fell++
			} as never);
			if (later) writes[0] = Vel as never;
			ecs.addSystems(SCHEDULE.UPDATE, system);
			await ecs.workers.attach({ count: 2, workerUrl: WORKER_URL });
			ecs.update(1);
			ecs.update(1);
			const changed = (def: typeof Pos | typeof Vel) => {
				let some = false;
				ecs
					.query(def as typeof Pos)
					.changed(def as typeof Pos)
					.forEachArchetype(() => (some = true));
				return some;
			};
			const seen = [changed(Pos), changed(Vel), fell];
			await ecs.workers.detach();
			expect(seen).toEqual([true, false, 0]);
		}
	);
});
