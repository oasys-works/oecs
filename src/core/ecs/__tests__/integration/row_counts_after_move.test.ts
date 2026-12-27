/**
 * The row counts that a compiled module reads. A new archetype can move the
 * whole store, and the new layout starts with a count of 0 for each archetype.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { BackendSystemHandle } from "../../compute_backend";
import { readLayoutDescriptorRegion } from "../../../store/descriptor";
import { readStoreHeader } from "../../../store/header";

function world(backing: "heap" | "shared") {
	const ecs = new ECS({ memory: { columnCapacity: 8, backing } });
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const parts = Array.from({ length: 11 }, (_, i) =>
		ecs.registerComponent({ v: "i32" }, { name: `Part${i}` })
	);
	const ids = [1, 2, 3, 4, 5].map((x) => ecs.spawnBundle(P({ x, y: x })));
	ecs.disable(ids[4]);
	const descriptor = () => {
		const { view } = ecs.columnStore;
		const header = readStoreHeader(view);
		return readLayoutDescriptorRegion(view, header.layoutDescriptorOff, header.archetypeCount).find(
			(d) => d.columns.length === 2 && d.columns.every((c) => c.componentId === P.id)
		)!;
	};
	const counts = () => [descriptor().rowCount, descriptor().enabledCount];
	const place = () => descriptor().columns[0].byteOff;
	return { ecs, P, parts, counts, place };
}

/** Make archetypes without rows until one of them moves the store. */
function moveStore({ ecs, parts, place }: ReturnType<typeof world>): void {
	const before = place();
	for (let k = 1; k < 2048; k++) {
		ecs.template(...parts.filter((_, i) => (k >> i) & 1).map((d) => d({ v: k })));
		if (place() !== before) return;
	}
	expect.unreachable("the store never moved");
}

describe.each(["heap", "shared"] as const)("the row counts on a %s backing", (backing) => {
	// contract: BACKEND-2
	it("are right after an archetype without rows moved the store", () => {
		const w = world(backing);
		const { ecs, counts } = w;
		ecs.publishRowCounts();
		expect(counts()).toEqual([5, 4]);
		moveStore(w);
		ecs.publishRowCounts();
		expect(counts()).toEqual([5, 4]);
	});

	// contract: BACKEND-2
	it("are right in the next run of a backend", () => {
		const w = world(backing);
		const { ecs, counts } = w;
		const seen: number[][] = [];
		ecs.attachBackend({ setLayout() {}, run: () => void seen.push(counts()) });
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				reads: [],
				writes: [],
				backendHandle: 1 as unknown as BackendSystemHandle
			})
		);
		ecs.startup();
		ecs.update(1);
		moveStore(w);
		ecs.update(1);
		expect(seen).toEqual([
			[5, 4],
			[5, 4]
		]);
	});
});
