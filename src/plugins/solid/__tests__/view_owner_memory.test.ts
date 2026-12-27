import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { ECS } from "../../../index";
import { heapAfterGc } from "../../../core/ecs/__tests__/memory_helpers";
import { solid } from "../index";

vi.mock("solid-js", () => import("solid-js/dist/solid.js" as string));

function worldWithView(within: (make: () => void) => void): WeakRef<object> {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [solid()] });
	const Health = ecs.registerComponent({ hp: "i32" }, { name: "Health" });
	ecs.spawnBundle(Health({ hp: 1 }));
	within(() => {
		ecs.solid.component(Health, (row) => row.field("hp"));
	});
	return new WeakRef(ecs);
}

describe("SAFE-107 the owner of a view", () => {
	// contract: SOLID-6
	it("doesn't keep the world, also in a root that nobody can end", async () => {
		const world = worldWithView((make) => createRoot(() => make()));
		await heapAfterGc();
		expect(world.deref() === undefined).toBe(true);
	});

	it("control: a view with no owner doesn't keep the world", async () => {
		const world = worldWithView((make) => make());
		await heapAfterGc();
		expect(world.deref() === undefined).toBe(true);
	});
});
