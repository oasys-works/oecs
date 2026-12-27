import { afterEach, describe, expect, it, vi } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { DEV } from "../../../dev_flag";
import { SCHEDULE } from "../../../core/ecs/phase";
import { SparseComponentStore } from "../../../core/ecs/sparse_store";
import { snapshots } from "../../snapshots";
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
			for (let walk = 0; walk < 3; walk++) {
				const got: EntityID[] = [];
				q.forEachEntity((e) => got.push(e));
				expect(got).toEqual(expected);
				world.update(0);
			}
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
			// A new link, because a walk after no change stores no depths.
			world.relations.remove(a, Parent).add(a, Parent, b);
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
			["forEachHierarchyMatch", "run", "_collect", "_order", "_depthOf", "roomFor", "set"],
			() => {
				for (let i = 0; i < calls; i++) {
					world.relations.remove(ids[999], Parent).add(ids[999], Parent, ids[i]);
					q.forEachEntity(() => {});
				}
			}
		);
		expect(bytes / calls).toBeLessThan(1_000);
	});
});

describe("the order that a hierarchy query keeps", () => {
	afterEach(() => void vi.restoreAllMocks());

	const order = (q: { forEachEntity(cb: (e: EntityID) => void): void }) => {
		const got: EntityID[] = [];
		q.forEachEntity((e) => got.push(e));
		return got;
	};
	const linksReadIn = (walk: () => void) => {
		const read = vi.spyOn(SparseComponentStore.prototype, "getField");
		walk();
		const { length } = read.mock.calls;
		read.mockRestore();
		return length;
	};
	const nodes = ({ world, Node }: Pick<ReturnType<typeof make>, "world" | "Node">, n: number) =>
		Array.from({ length: n }, () => {
			const id = world.spawn();
			world.addComponent(id, Node);
			return id;
		});

	// contract: RELATION-23
	it("reads no link again while no link and no match changed", () => {
		const w = make();
		const { world, Parent, q } = w;
		const [a, b, c, d] = nodes(w, 4);
		world.relations.add(a, Parent, c).add(b, Parent, a);
		world.update(0);
		expect(order(q)).toEqual([c, d, a, b]);
		expect(linksReadIn(() => expect(order(q)).toEqual([c, d, a, b]))).toBe(0);
		world.update(0);
		expect(linksReadIn(() => expect(order(q)).toEqual([c, d, a, b]))).toBe(0);
		world.relations.add(d, Parent, b);
		world.update(0);
		expect(order(q)).toEqual([c, a, b, d]);
		world.disable(b);
		expect(order(q)).toEqual([c, a, d]);
		world.enable(b);
		expect(order(q)).toEqual([c, a, b, d]);
		world.despawn(b);
		const [e] = nodes(w, 1);
		expect(order(q)).toEqual([e, c, d, a]);
	});

	// contract: RELATION-23
	it("sees another entity in the place of one, and one that is gone at the end", () => {
		const w = make();
		const { world, Node, q } = w;
		const [a, b, c] = nodes(w, 3);
		const d = world.spawn();
		world.update(0);
		expect(order(q)).toEqual([a, b, c]);
		world.removeComponent(c, Node).addComponent(d, Node);
		expect(order(q)).toEqual([a, b, d]);
		world.removeComponent(d, Node);
		expect(order(q)).toEqual([a, b]);
		world.removeComponent(a, Node).removeComponent(b, Node);
		expect(order(q)).toEqual([]);
		world.addComponent(a, Node);
		expect(order(q)).toEqual([a]);
		world.removeComponent(a, Node).addComponent(b, Node);
		expect(order(q)).toEqual([b]);
	});

	// contract: RELATION-23, RELATION-15
	it.runIf(DEV)("is not kept from a walk that threw on a ring, in a frame that went back", () => {
		const world = ECS.create({ plugins: [relations(), snapshots()] });
		const Node = world.registerTag();
		const Parent = world.relations.register();
		const q = world.query(Node).hierarchy(Parent);
		const [a, b] = nodes({ world, Node } as never, 2);
		const late = world.spawn();
		world.relations.add(a, Parent, b);
		world.addSystems(
			SCHEDULE.UPDATE,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					ctx.commands.add(late, Node);
					ctx.flush();
					ctx.addRelation(b, Parent, a);
					order(q);
				}
			})
		);
		world.startup();
		expect(order(q)).toEqual([b, a]);
		expect(() => world.transact(0)).toThrow("cycle");
		world.addComponent(late, Node);
		expect(order(q)).toEqual([b, late, a]);
	});

	// contract: RELATION-23
	it("sees a second link in the tick of a walk", () => {
		const w = make();
		const { world, Parent, q } = w;
		const [a, b, c] = nodes(w, 3);
		world.relations.add(a, Parent, b);
		expect(order(q)).toEqual([b, c, a]);
		world.relations.add(b, Parent, c);
		expect(order(q)).toEqual([c, b, a]);
		world.relations.remove(a, Parent);
		expect(order(q)).toEqual([a, c, b]);
	});

	// contract: RELATION-23, RELATION-14
	it("sees a parent that dies, and one that a rollback brings back", () => {
		for (const onDeleteTarget of ["keep", "clear"] as const) {
			const world = ECS.create({ plugins: [relations(), snapshots()] });
			const Node = world.registerTag();
			const Parent = world.relations.register({ onDeleteTarget });
			const q = world.query(Node).hierarchy(Parent);
			const [a, b, c] = nodes({ world, Node } as never, 3);
			const top = world.spawn();
			world.relations.add(a, Parent, top).add(b, Parent, a);
			let fails = true;
			const inside: EntityID[][] = [];
			world.addSystems(
				SCHEDULE.UPDATE,
				world.registerSystem({
					exclusive: true,
					reads: [],
					writes: [],
					fn: (ctx) => {
						if (world.isAlive(top)) ctx.commands.despawn(top);
						ctx.flush();
						inside.push(order(q));
						if (fails) throw new Error("fails");
					}
				})
			);
			world.startup();
			world.relations.remove(c, Parent);
			const before = order(q);
			expect(before).toEqual([c, a, b]);
			expect(() => world.transact(0)).toThrow("fails");
			expect(order(q)).toEqual(before);
			fails = false;
			world.transact(0);
			expect(inside).toEqual([
				[a, c, b],
				[a, c, b]
			]);
			expect(order(q)).toEqual([a, c, b]);
		}
	});

	// contract: RELATION-23
	it("belongs to one query, with its own depth", () => {
		const w = make();
		const { world, Node, Parent, q } = w;
		const [a, b, c] = nodes(w, 3);
		world.relations.add(a, Parent, b).add(b, Parent, c);
		world.update(0);
		const near = world.query(Node).hierarchy(Parent, 1);
		for (let i = 0; i < 3; i++) {
			expect(order(q)).toEqual([c, b, a]);
			expect(order(near)).toEqual([c, b]);
		}
	});

	// contract: RELATION-17, RELATION-23
	it("stays as it was for a walk whose callback links and walks again", () => {
		const w = make();
		const { world, Parent, q } = w;
		const ids = nodes(w, 40);
		world.update(0);
		const outer: EntityID[] = [];
		q.forEachEntity((e) => {
			outer.push(e);
			if (e < ids[39]) world.relations.add(e, Parent, ids[39]);
			order(q);
		});
		expect(outer).toEqual(ids);
		expect(order(q)).toEqual([ids[39], ...ids.slice(0, 39)]);
	});

	// contract: MEMORY-16
	it("gives back the room of a very large walk", () => {
		const w = make();
		const { world, q } = w;
		const many = world.spawnMany(world.template(w.Node), 200_000);
		order(q);
		for (const id of many) world.despawn(id);
		nodes(w, 3);
		order(q);
		const walk = (world as never as { _store: Record<string, any> })._store.relations._hierarchy;
		const kept = walk._orders.get((q as never as { _filter: object })._filter);
		for (const list of [kept.matched, kept.order, walk._found, walk._sorted, walk._depths])
			expect(list.length).toBeLessThan(20_000);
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
