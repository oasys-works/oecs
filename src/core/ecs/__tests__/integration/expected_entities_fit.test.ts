/** GOOD-26: a world that says how many entities it expects holds them when their data fits. */

import { describe, expect, it } from "vitest";
import {
	ECS,
	ECS_ERROR,
	ECSError,
	type ECSMemoryOptions,
	type InPlaceBufferAllocator
} from "../../../../index";
import { growableSabAllocator } from "../../../../shared";

const MIB = 1 << 20;
const FIELDS = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`f${i}`, "f64"] as const));
const ZEROS = Object.fromEntries(Object.keys(FIELDS).map((field) => [field, 0]));
const ROW_BYTES = 16 * 8;

type Fill = (world: ReturnType<typeof make>, count: number) => void;

function make(memory: ECSMemoryOptions) {
	const ecs = ECS.create({ memory });
	const C = ecs.registerComponent(FIELDS, { name: "C" });
	const Tag = ecs.registerTag({ name: "Tag" });
	ecs.startup();
	return { ecs, C, Tag, template: ecs.template(C(ZEROS)), all: ecs.query(C) };
}

const FILLS: Record<string, Fill> = {
	"one spawn at a time": ({ ecs, template }, count) => {
		for (let i = 0; i < count; i++) ecs.spawn(template);
	},
	"batches of spawnMany": ({ ecs, template }, count) => {
		const step = 7919;
		for (let left = count; left > 0; left -= step) ecs.spawnMany(template, Math.min(step, left));
	}
};

/** How many entities the world takes before it refuses one. */
function reach(memory: ECSMemoryOptions, fill: Fill, wanted: number): number {
	const world = make(memory);
	try {
		fill(world, wanted);
	} catch (error) {
		expect((error as ECSError).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
	}
	return world.all.entityCount;
}

describe.each(Object.entries(FILLS))("%s", (_, fill) => {
	it.each([100_000, 250_000, 300_000, 400_000])("holds the %i entities that it expects", (n) => {
		const memory = { maxBytes: 64 * MIB, entities: n, archetypes: 1 };
		expect(n * ROW_BYTES).toBeLessThan(64 * MIB);
		expect(reach(memory, fill, n)).toBe(n);
	});

	// contract: MEMORY-9
	it.each([
		[8, 100_000, 1],
		[16, 200_000, 1],
		[32, 400_000, 1],
		[32, 1_000_000, 4],
		[24, 150_000, 2]
	])(
		"a share that %i MiB can't hold costs no entity (%i expected in %i archetypes)",
		(mib, entities, archetypes) => {
			// Both worlds get the same entity slots, so only the columns differ.
			const maxBytes = mib * MIB;
			const without = make({ maxBytes });
			const plan = make({ maxBytes, entities, archetypes }).ecs.memoryPlan;
			const spare = Math.max(
				0,
				plan.entityIndexCapacity - without.ecs.memoryPlan.entityIndexCapacity
			);
			const least = reach({ maxBytes: maxBytes - spare * 12 }, fill, 400_000);
			expect(least).toBeGreaterThan(1024);
			expect(reach({ maxBytes, entities, archetypes }, fill, 400_000)).toBeGreaterThanOrEqual(
				least
			);
		}
	);
});

describe("the share of memory.entities", () => {
	it.each([
		[400_000, 1, 400_000],
		[10_000, 8, 1250],
		[50_000, 4, 12_500],
		[1 << 20, 1, 1 << 20]
	])("%i entities in %i archetypes reserve %i rows", (entities, archetypes, rows) => {
		const { columnShare } = make({ entities, archetypes }).ecs.memoryPlan;
		expect(columnShare).toEqual({ rows, archetypes });
	});

	it.each([
		["a batch of more than half of it", [5000, 1592]],
		["a batch of all of it", [6592]],
		["an archetype that doubled up to it", [1025, 1024, 2048, 2495]]
	])("is what an archetype gets: %s", (_name, batches) => {
		const world = make({ entities: 13_184, archetypes: 2 });
		for (const count of batches) world.ecs.spawnMany(world.template, count);
		const [{ rowCapacity }] = [...world.ecs.columnStore.archetypes.values()].filter(
			({ rowCapacity }) => rowCapacity > 1024
		);
		expect([world.all.entityCount, rowCapacity]).toEqual([6592, 6592]);
	});

	it("control: one more than expected still fits", () => {
		const world = make({ entities: 20_000, archetypes: 1 });
		for (let i = 0; i < 20_001; i++) world.ecs.spawn(world.template);
		expect(world.all.entityCount).toBe(20_001);
	});

	// contract: MEMORY-9
	it("an allocator of the caller can refuse the share with its own error", () => {
		const inner = growableSabAllocator(64 * MIB);
		const refuse = (bytes: number) => {
			if (bytes > 24 * MIB) throw new RangeError("mine");
			return inner(bytes);
		};
		const allocator: InPlaceBufferAllocator = Object.assign(refuse, { isInPlace: true as const });
		const world = make({ backing: { allocator }, entities: 300_000, archetypes: 1 });
		for (let i = 0; i < 5000; i++) world.ecs.spawn(world.template);
		expect(world.all.entityCount).toBe(5000);
		expect(() => {
			for (let i = 0; i < 300_000; i++) world.ecs.spawn(world.template);
		}).toThrow("mine");
	});

	// contract: MEMORY-9
	it("a move into a full archetype falls back too", () => {
		const world = make({ maxBytes: 24 * MIB, entities: 400_000, archetypes: 1 });
		const ids = Array.from({ length: 3000 }, () => world.ecs.spawn(world.template));
		for (const id of ids) world.ecs.addComponent(id, world.Tag);
		expect(world.ecs.query(world.C, world.Tag).entityCount).toBe(3000);
	});
});
