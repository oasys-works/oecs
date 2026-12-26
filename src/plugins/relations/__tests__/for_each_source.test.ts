import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { getEntityIndex, type EntityID } from "../../../core/ecs/entity";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { SystemContext } from "../../../core/ecs/system_context";
import { ECSError } from "../../../core/ecs/utils/error";
import { bytesAllocatedIn } from "../../../core/ecs/__tests__/memory_helpers";
import { openAccess } from "../../../core/ecs/__tests__/test_helpers";
import { snapshots } from "../../snapshots";
import { relations } from "..";

function setup(multi: boolean) {
	const world = ECS.create({ deterministic: true, plugins: [relations(), snapshots()] });
	const R = multi ? world.relations.register({ multi: true }) : world.relations.register();
	const spawn = (n: number): EntityID[] => Array.from({ length: n }, () => world.spawn());
	const seen = (tgt: EntityID): EntityID[] => {
		const out: EntityID[] = [];
		world.relations.forEachSource(tgt, R, (src) => out.push(src));
		return out;
	};
	return { world, R, spawn, seen };
}

describe.each([
	["exclusive", false],
	["multi", true]
])("forEachSource, %s relation", (_, multi) => {
	// contract: RELATION-5
	it("visits the same sources as sourcesOf, in the order they were linked", () => {
		const { world, R, spawn, seen } = setup(multi);
		const [tgt, other, a, b, c] = spawn(5);
		for (const src of [c, a, b]) world.relations.add(src, R, tgt);
		expect(seen(tgt)).toEqual([c, a, b]);
		expect(world.relations.sourcesOf(tgt, R)).toEqual([a, b, c]);
		expect(seen(other)).toEqual([]);
	});

	// contract: ENTITY-10
	it("follows a link that is removed and a source that dies", () => {
		const { world, R, spawn, seen } = setup(multi);
		const [tgt, a, b, c] = spawn(4);
		for (const src of [a, b, c]) world.relations.add(src, R, tgt);
		world.relations.remove(a, R, tgt);
		world.despawn(b);
		expect(seen(tgt)).toEqual([c]);
	});

	// contract: RELATION-5
	it("keeps the visit order after a restore", () => {
		const { world, R, spawn, seen } = setup(multi);
		const [tgt, a, b, c] = spawn(4);
		for (const src of [c, a, b]) world.relations.add(src, R, tgt);
		world.snapshots.restore(world.snapshots.capture());
		expect(seen(tgt)).toEqual([c, a, b]);
	});

	// contract: RELATION-6
	it("visits each source once when the callback links it again", () => {
		const { world, R, spawn } = setup(multi);
		const [tgt, ...srcs] = spawn(4);
		for (const src of srcs) world.relations.add(src, R, tgt);
		const visited: EntityID[] = [];
		world.relations.forEachSource(tgt, R, (src) => {
			if (visited.length > 10) throw new Error("the walk does not end");
			visited.push(src);
			world.relations.remove(src, R, tgt).add(src, R, tgt);
		});
		expect(visited).toEqual(srcs);
	});

	// contract: RELATION-6
	it("ends when the callback adds a new source each time", () => {
		const { world, R, spawn } = setup(multi);
		const [tgt, ...srcs] = spawn(4);
		for (const src of srcs) world.relations.add(src, R, tgt);
		const visited: EntityID[] = [];
		world.relations.forEachSource(tgt, R, (src) => {
			if (visited.length > 10) throw new Error("the walk does not end");
			visited.push(src);
			world.relations.add(world.spawn(), R, tgt);
		});
		expect(visited).toEqual(srcs);
		expect(world.relations.sourcesOf(tgt, R)).toHaveLength(6);
	});

	it("lets the callback despawn the source it is given", () => {
		const { world, R, spawn, seen } = setup(multi);
		const [tgt, ...srcs] = spawn(4);
		for (const src of srcs) world.relations.add(src, R, tgt);
		world.relations.forEachSource(tgt, R, (src) => void world.despawn(src));
		expect(srcs.some((e) => world.isAlive(e))).toBe(false);
		expect(seen(tgt)).toEqual([]);
	});

	it("does not copy the sources: the cost does not grow with their number", async () => {
		const { world, R, spawn } = setup(multi);
		const [tgt, ...srcs] = spawn(1001);
		for (const src of srcs) world.relations.add(src, R, tgt);
		let sum = 0;
		const visit = (src: EntityID): void => {
			sum += getEntityIndex(src);
		};
		for (let i = 0; i < 500; i++) world.relations.forEachSource(tgt, R, visit);
		const calls = 500;
		const bytes = await bytesAllocatedIn(["forEachSource"], () => {
			for (let i = 0; i < calls; i++) world.relations.forEachSource(tgt, R, visit);
		});
		expect(sum).toBeGreaterThan(0);
		expect(bytes / calls).toBeLessThan(200);
	});
});

describe("ctx.forEachSource", () => {
	it("agrees with the host form, and refuses an undeclared relation", () => {
		const { world, R, spawn, seen } = setup(true);
		const Other = world.relations.register({ multi: true });
		const [tgt, a, b] = spawn(3);
		world.relations.add(b, R, tgt).add(a, R, tgt);
		const visited: EntityID[] = [];
		let undeclared: unknown;
		const fn = (ctx: SystemContext): void => {
			ctx.forEachSource(tgt, R as never, (src) => visited.push(src));
			try {
				ctx.forEachSource(tgt, Other as never, () => {});
			} catch (err) {
				undeclared = err;
			}
		};
		world.addSystems(
			SCHEDULE.UPDATE,
			world.registerSystem({ ...openAccess([], [], [R]), fn: fn as never })
		);
		world.startup();
		world.update(0);
		expect(visited).toEqual(seen(tgt));
		expect(visited).toEqual([b, a]);
		expect(undeclared).toBeInstanceOf(ECSError);
	});
});
