/**
 * Relations, traversal over an exclusive relation's tree.
 *
 * What this file covers:
 *  - `ancestorsOf` and `rootOf`: walk an exclusive relation from a source up to
 *    its chain root, over a multi-level parent chain
 *  - `cascadeOf`: breadth-first subtree walk that visits parents before
 *    children, deterministically, with children ascending by id
 *  - the cycle guard: a cycle in a traversable relation throws `RELATION_CYCLE`
 *    in `__DEV__` rather than hanging
 *  - traversal is exclusive-only: a multi relation throws `RELATION_MODE_MISMATCH`.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { RelationDef } from "../../../core/ecs/relation";
import { getEntityIndex, type EntityID, type StoredEntity } from "../../../core/ecs/entity";
import { DEV } from "../../../dev_flag";
import { relations } from "../../relations";

const ids = (es: StoredEntity[]): number[] => es.map((e) => e as number);
const getIndex = (e: EntityID): number => getEntityIndex(e);

describe("ECS relation traversal, up chain", () => {
	it("walks a multi-level chain from a source to its root", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register(); // exclusive
		const root = world.spawn();
		const mid = world.spawn();
		const leaf = world.spawn();

		// leaf -> mid -> root
		world.relations.add(leaf, ChildOf, mid);
		world.relations.add(mid, ChildOf, root);

		expect(ids(world.relations.ancestorsOf(leaf, ChildOf))).toEqual(ids([leaf, mid, root]));
		expect(ids(world.relations.ancestorsOf(mid, ChildOf))).toEqual(ids([mid, root]));
		expect(world.relations.rootOf(leaf, ChildOf)).toBe(root);
		expect(world.relations.rootOf(mid, ChildOf)).toBe(root);
	});

	it("returns a lone source as its own chain and root", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const solo = world.spawn();

		expect(ids(world.relations.ancestorsOf(solo, ChildOf))).toEqual(ids([solo]));
		expect(world.relations.rootOf(solo, ChildOf)).toBe(solo);
	});

	it("re-targeting moves the chain root", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();
		const c = world.spawn();

		world.relations.add(a, ChildOf, b);
		expect(world.relations.rootOf(a, ChildOf)).toBe(b);

		// Exclusive: re-targeting a's parent to c replaces b.
		world.relations.add(a, ChildOf, c);
		expect(ids(world.relations.ancestorsOf(a, ChildOf))).toEqual(ids([a, c]));
		expect(world.relations.rootOf(a, ChildOf)).toBe(c);
	});

	// contract: RELATION-14
	it("up-walk stops at a dangling dead handle, not the recycled slot's occupant", () => {
		// Regression: the up-walk advanced by entity index
		// via the index-keyed sparse store, so a dangling target handle (keep
		// policy) whose slot was recycled would splice the chain onto the
		// unrelated new occupant. It must terminate at the dead handle instead.
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register({ onDeleteTarget: "keep" }); // exclusive
		const root = world.spawn(); // index 0
		const mid = world.spawn(); // index 1
		const leaf = world.spawn(); // index 2
		world.relations.add(leaf, ChildOf, mid);
		world.relations.add(mid, ChildOf, root);

		// Destroy mid. Orphan policy leaves leaf pointing at the dead handle.
		world.despawn(mid);
		world.flush();
		expect(world.isAlive(mid)).toBe(false);

		// Recycle mid's slot (index 1, fresh generation) into an unrelated entity
		// that has its own parent, the trigger for the old splice bug.
		const recycled = world.spawn();
		const other = world.spawn();
		world.relations.add(recycled, ChildOf, other);
		expect(getIndex(recycled)).toBe(getIndex(mid)); // same slot, recycled

		// The chain ends at the dangling dead handle (== mid), never reaching the
		// recycled occupant or its parent.
		const chain = world.relations.ancestorsOf(leaf, ChildOf);
		expect(chain[0]).toBe(leaf);
		expect(chain).toHaveLength(2);
		expect(chain[1]).toBe(mid);
		expect(world.isAlive(chain[1])).toBe(false);
		expect(ids(chain)).not.toContain(recycled as number);
		expect(ids(chain)).not.toContain(other as number);
		// rootOf returns the dangling handle (caller detects via isAlive),
		// not the unrelated recycled entity.
		expect(world.relations.rootOf(leaf, ChildOf)).toBe(mid);
		expect(world.isAlive(world.relations.rootOf(leaf, ChildOf))).toBe(false);
	});
});

describe("ECS relation traversal, cascade", () => {
	it("visits parents before children, breadth-first", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		// Tree:        root
		//             /    \
		//           c0      c1
		//          /  \
		//        g0    g1
		const root = world.spawn();
		const c0 = world.spawn();
		const c1 = world.spawn();
		const g0 = world.spawn();
		const g1 = world.spawn();

		world.relations.add(c0, ChildOf, root);
		world.relations.add(c1, ChildOf, root);
		world.relations.add(g0, ChildOf, c0);
		world.relations.add(g1, ChildOf, c0);

		const order = world.relations.cascadeOf(root, ChildOf);
		// root first, then its children (ascending id), then grandchildren.
		expect(ids(order)).toEqual(ids([root, c0, c1, g0, g1]));

		// Every node appears after its parent.
		const pos = new Map(ids(order).map((id, i) => [id, i]));
		for (const child of [c0, c1, g0, g1]) {
			const parent = world.relations.targetOf(child, ChildOf)!;
			expect(pos.get(child as number)!).toBeGreaterThan(pos.get(parent as number)!);
		}
	});

	it("a leaf cascades to itself only", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const leaf = world.spawn();
		expect(ids(world.relations.cascadeOf(leaf, ChildOf))).toEqual(ids([leaf]));
	});
});

describe("ECS relation traversal, cycle guard", () => {
	// contract: RELATION-15
	it.runIf(DEV)("throws RELATION_CYCLE on an up-walk through a cycle (no hang)", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();
		const c = world.spawn();

		// a -> b -> c -> a  (a malformed, cyclic chain)
		world.relations.add(a, ChildOf, b);
		world.relations.add(b, ChildOf, c);
		world.relations.add(c, ChildOf, a);

		expect(() => world.relations.ancestorsOf(a, ChildOf)).toThrow(/cycle/i);
		expect(() => world.relations.rootOf(b, ChildOf)).toThrow(/cycle/i);
	});

	// contract: RELATION-15
	it.runIf(DEV)("throws RELATION_CYCLE on a cascade through a cycle (no hang)", () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();

		// a <-> b (each is the other's parent)
		world.relations.add(a, ChildOf, b);
		world.relations.add(b, ChildOf, a);

		expect(() => world.relations.cascadeOf(a, ChildOf)).toThrow(/cycle/i);
	});
});

describe("ECS relation traversal, a ring in production", () => {
	// contract: RELATION-15
	it.runIf(!DEV)("ends, and gives each entity of the ring once", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Node = world.registerTag();
		const ChildOf = world.relations.register();
		const [a, b, c, outside] = [world.spawn(), world.spawn(), world.spawn(), world.spawn()];
		for (const e of [a, b, c, outside]) world.addComponent(e, Node);
		world.relations.add(a, ChildOf, b).add(b, ChildOf, c).add(c, ChildOf, a);
		world.relations.add(outside, ChildOf, c);

		expect(ids(world.relations.ancestorsOf(outside, ChildOf))).toEqual(ids([outside, c, a, b]));
		expect(world.relations.rootOf(outside, ChildOf)).toBe(b);
		expect(ids(world.relations.cascadeOf(a, ChildOf))).toEqual(ids([a, c, b, outside]));
		const walked: EntityID[] = [];
		world
			.query(Node)
			.hierarchy(ChildOf)
			.forEachEntity((e) => walked.push(e));
		expect(ids(walked)).toEqual(ids([c, b, outside, a]));
	});
});

describe("ECS relation reads of a dead entity whose slot has a new one", () => {
	const reused = () => {
		const world = ECS.create({ plugins: [relations()] });
		const ChildOf = world.relations.register();
		const Likes = world.relations.register({ multi: true });
		const [root, parent, old] = [world.spawn(), world.spawn(), world.spawn()];
		world.relations.add(parent, ChildOf, root);
		world.despawn(old);
		const heir = world.spawn();
		world.relations.add(heir, ChildOf, parent).add(heir, Likes, root);
		expect(getIndex(heir)).toBe(getIndex(old));
		expect(heir).not.toBe(old);
		const reads = (id: EntityID) => [
			() => world.relations.targetOf(id, ChildOf),
			() => world.relations.targetsOf(id, ChildOf),
			() => world.relations.targetsOf(id, Likes),
			() => world.relations.ancestorsOf(id, ChildOf),
			() => world.relations.rootOf(id, ChildOf)
		];
		return { root, parent, old, heir, reads };
	};

	// contract: ENTITY-12
	it.runIf(!DEV)("give nothing of the new entity", () => {
		const { old, reads } = reused();
		expect(reads(old).map((read) => read())).toEqual([undefined, [], [], [old], old]);
	});

	// contract: ENTITY-12
	it.runIf(DEV)("throw in a dev build", () => {
		const { old, reads } = reused();
		for (const read of reads(old)) expect(read).toThrow(/not alive/);
	});

	it("control: give the links of the new entity for its own id", () => {
		const { root, parent, heir, reads } = reused();
		expect(reads(heir).map((read) => read())).toEqual([
			parent,
			[parent],
			[root],
			[heir, parent, root],
			root
		]);
	});
});

describe("ECS relation traversal, exclusive only", () => {
	it.runIf(DEV)("throws on a multi relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Likes = world.relations.register({ multi: true });
		const src = world.spawn();
		const tgt = world.spawn();
		world.relations.add(src, Likes, tgt);

		// cast: deliberately defeat the cardinality brand to assert the
		// runtime RELATION_MODE_MISMATCH backstop
		const LikesAsExclusive = Likes as unknown as RelationDef<"exclusive">;
		expect(() => world.relations.ancestorsOf(src, LikesAsExclusive)).toThrow();
		expect(() => world.relations.rootOf(src, LikesAsExclusive)).toThrow();
		expect(() => world.relations.cascadeOf(tgt, LikesAsExclusive)).toThrow();
	});
});
