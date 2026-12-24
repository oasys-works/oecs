import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";
import { bytesAllocatedIn } from "../memory_helpers";

describe("spawnMany memory", () => {
	it("allocates the array it returns and no second list of ids", async () => {
		const world = new ECS({ memory: { entities: 4096, columnCapacity: 4096 } });
		const Pos = world.registerComponent({ x: "f64" });
		const body = world.template(Pos({ x: 1 }));
		const BATCH = 8;
		const cycle = (): void => {
			const ids = world.spawnMany(body, BATCH);
			for (let i = 0; i < ids.length; i++) world.despawn(ids[i]);
		};
		for (let i = 0; i < 1000; i++) cycle();
		const calls = 2000;
		const bytes = await bytesAllocatedIn(["spawnMany", "stageValues", "commitRows"], () => {
			for (let i = 0; i < calls; i++) cycle();
		});
		const returned = 48 + BATCH * 8;
		expect(bytes / calls).toBeGreaterThan(returned / 2);
		expect(bytes / calls).toBeLessThan(returned * 1.25);
	});

	it("returns the ids that the rows hold, after rows that are already there", () => {
		const world = new ECS();
		const Pos = world.registerComponent({ x: "f64" });
		const body = world.template(Pos({ x: 3 }));
		const first = world.spawnMany(body, 3);
		world.despawn(first[1]);
		const second = world.spawnMany(body, 5);
		const rows: EntityID[] = [];
		world.query(Pos).forEachEntity((e) => rows.push(e));
		expect(rows).toEqual([first[0], first[2], ...second]);
		for (const e of second) expect(world.getField(e, Pos, "x")).toBe(3);
	});
});
