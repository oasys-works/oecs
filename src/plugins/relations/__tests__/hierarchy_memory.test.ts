import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { getEntityIndex, type EntityID } from "../../../core/ecs/entity";
import { bytesAllocatedIn } from "../../../core/ecs/__tests__/memory_helpers";
import { relations } from "../../relations";

const make = () => {
	const world = ECS.create({ plugins: [relations()] });
	const Node = world.registerTag();
	const Parent = world.relations.register();
	return { world, Node, Parent, q: world.query(Node).hierarchy(Parent) };
};

describe("hierarchy order over many passes", () => {
	// contract: RELATION-16, RELATION-18
	it("matches a depth computed from targetOf while links, entities and the world change", () => {
		const { world, Node, Parent, q } = make();
		let seed = 1;
		const below = (n: number) => {
			seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
			return (seed >> 8) % n;
		};
		let live: EntityID[] = [];
		const add = () => {
			const e = world.spawn();
			world.addComponent(e, Node);
			live.push(e);
		};
		for (let i = 0; i < 50; i++) add();
		const depthOf = (e: EntityID): number => {
			let depth = 0;
			for (
				let p = world.relations.targetOf(e, Parent);
				p !== undefined && world.isAlive(p);
				depth++
			)
				p = world.relations.targetOf(p, Parent);
			return depth;
		};
		for (let pass = 0; pass < 60; pass++) {
			for (let k = 0; k < 40; k++) {
				const child = live[below(live.length)];
				const parent = live[below(live.length)];
				if (world.relations.ancestorsOf(parent, Parent).includes(child)) continue;
				world.relations.add(child, Parent, parent);
			}
			const dead = live[below(live.length)];
			world.despawn(dead);
			live = live.filter((e) => e !== dead);
			for (let k = 0; k < 12; k++) add();

			const expected = live
				.map((e) => ({ e, depth: depthOf(e), index: getEntityIndex(e) }))
				.sort((a, b) => a.depth - b.depth || a.index - b.index)
				.map(({ e }) => e);
			const got: EntityID[] = [];
			q.forEachEntity((e) => got.push(e));
			expect(got).toEqual(expected);
		}
	});

	// contract: RELATION-18
	it("still orders the tree after a pass that threw on a cycle", () => {
		const { world, Node, Parent, q } = make();
		const [a, b, c] = [world.spawn(), world.spawn(), world.spawn()];
		for (const e of [a, b, c]) world.addComponent(e, Node);
		world.relations.add(a, Parent, b).add(b, Parent, c).add(c, Parent, a);
		expect(() => q.forEachEntity(() => {})).toThrow();
		world.relations.remove(c, Parent);
		const got: EntityID[] = [];
		q.forEachEntity((e) => got.push(e));
		expect(got).toEqual([c, b, a]);
	});

	// contract: RELATION-17
	it("keeps the order of a walk while its callback walks again, links and despawns", () => {
		const { world, Node, Parent, q } = make();
		const [a, b, c, d] = [world.spawn(), world.spawn(), world.spawn(), world.spawn()];
		for (const e of [a, b, c, d]) world.addComponent(e, Node);
		world.relations.add(a, Parent, d).add(b, Parent, a);
		const outer: EntityID[] = [];
		const inner: EntityID[][] = [];
		q.forEachEntity((e) => {
			outer.push(e);
			if (e === c) {
				world.relations.add(d, Parent, c).remove(b, Parent);
				world.despawn(a);
			}
			const got: EntityID[] = [];
			q.forEachEntity((other) => got.push(other));
			inner.push(got);
		});
		expect(outer).toEqual([c, d, a, b]);
		expect(inner).toEqual([1, 2, 3, 4].map(() => [b, c, d]));
	});

	// contract: RELATION-18
	it("still orders the tree when the stored depths have used up 32 bits", () => {
		const { world, Node, Parent, q } = make();
		const [a, b, c] = [world.spawn(), world.spawn(), world.spawn()];
		for (const e of [a, b, c]) world.addComponent(e, Node);
		world.relations.add(a, Parent, b).add(b, Parent, c);
		const slots = 1 << 20;
		world.spawnMany(world.template(), slots - 3);
		const got: EntityID[] = [];
		const see = (e: EntityID) => void got.push(e);
		for (let walk = 0; walk < 2 ** 32 / slots + 2; walk++) {
			got.length = 0;
			q.forEachEntity(see);
			if (got[0] !== c || got[1] !== b || got[2] !== a) break;
		}
		expect(got).toEqual([c, b, a]);
	}, 30_000);

	it("does not allocate for each entity to find its depth", async () => {
		const { world, Node, Parent, q } = make();
		const ids = Array.from({ length: 1000 }, () => world.spawn());
		for (let i = 0; i < 1000; i++) {
			world.addComponent(ids[i], Node);
			if (i > 0) world.relations.add(ids[i], Parent, ids[(i - 1) >> 2]);
		}
		for (let i = 0; i < 200; i++) q.forEachEntity(() => {});
		const calls = 50;
		const bytes = await bytesAllocatedIn(
			["forEachHierarchyMatch", "_hierarchyDepthOf", "set"],
			() => {
				for (let i = 0; i < calls; i++) q.forEachEntity(() => {});
			}
		);
		expect(bytes / calls).toBeLessThan(60_000);
	});
});

describe("sourcesOf", () => {
	// contract: RELATION-5
	it("gives the sources in ascending order for a short and a long list", () => {
		const { world, Parent } = make();
		const ids = Array.from({ length: 401 }, () => world.spawn());
		const root = ids.pop()!;
		for (const n of [0, 1, 2, 24, 25, 400]) {
			for (const e of ids) world.relations.remove(e, Parent);
			for (let i = 0; i < n; i++) world.relations.add(ids[(i * 37 + 11) % 400], Parent, root);
			const got = world.relations.sourcesOf(root, Parent);
			expect(got).toHaveLength(n);
			expect(got).toEqual([...got].sort((x, y) => x - y));
		}
	});
});
