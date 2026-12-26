import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, SCHEDULE } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";

const FIELDS = Object.fromEntries(
	Array.from({ length: 12000 }, (_, i) => [`f${i}`, "i32"] as const)
);

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1, columnCapacity: 4, maxBytes: 400_000 },
		plugins: [snapshots()]
	});
	const Small = ecs.registerComponent({ x: "i32" }, { name: "Small" });
	const Tag = ecs.registerComponent({}, { name: "Tag" });
	const Huge = ecs.registerComponent(FIELDS, { name: "Huge" });
	return { ecs, Small, Tag, Huge };
}
type World = ReturnType<typeof build>;

const refused = expect.objectContaining({ category: ECS_ERROR.STORE_CAP_EXCEEDED });

function expectWorking({ ecs, Small, Tag, Huge }: World) {
	const e = ecs.spawn();
	ecs.addComponent(e, Small, { x: 7 });
	ecs.addComponent(e, Tag);
	expect(ecs.getField(e, Small, "x")).toBe(7);
	expect(ecs.hasComponent(e, Tag)).toBe(true);
	expect(ecs.hasComponent(e, Huge)).toBe(false);
	expect(ecs.query(Small, Tag).entityCount).toBe(1);
}

describe("an archetype that maxBytes refuses", () => {
	// contract: ARCH-5
	it("leaves the world able to make other archetypes", () => {
		const world = build();
		const { ecs, Small, Huge } = world;
		const e = ecs.spawn();
		ecs.addComponent(e, Small, { x: 1 });
		for (let i = 0; i < 3; i++) expect(() => ecs.addComponent(e, Huge, {})).toThrow(refused);
		expect(ecs.isAlive(e)).toBe(true);
		expect(ecs.getField(e, Small, "x")).toBe(1);
		expectWorking(world);
	});

	it("gives the same state as a world that never asked for it", () => {
		const worlds = [build(), build()];
		worlds.forEach((world, i) => {
			const e = world.ecs.spawn();
			if (i === 0) expect(() => world.ecs.addComponent(e, world.Huge, {})).toThrow(refused);
			expectWorking(world);
		});
		expect(worlds[0].ecs.snapshots.stateHash()).toBe(worlds[1].ecs.snapshots.stateHash());
		expect(worlds[0].ecs.snapshots.capture()).toEqual(worlds[1].ecs.snapshots.capture());
	});

	// contract: ARCH-5
	it("leaves the world working when startup asks for several at once", () => {
		const world = build();
		const { ecs, Small, Tag, Huge } = world;
		const system = ecs.registerSystem({
			name: "spawner",
			reads: [],
			writes: [],
			spawns: [[Small], [Small, Huge], [Tag, Huge]],
			fn() {}
		});
		ecs.addSystems(SCHEDULE.UPDATE, system);
		expect(() => ecs.startup()).toThrow(refused);
		expectWorking(world);
	});
});
