/**
 * Component observers, onAdd, onRemove and onSet.
 *
 * Two properties carry the file:
 *   - determinism: one logical op-set in several input orderings → identical
 *     `stateHash`
 *   - glitch-freedom: a producer and consumer pair yields the glitch-free result
 *     under access-topological order
 *
 * The rest guard the no-observer fast path, radix ordering rather than
 * comparator ordering, access enforcement, dirty state out of the hash, cascade
 * convergence, the non-convergence guard, and yieldExisting.
 */
import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { SCHEDULE } from "../../../core/ecs/phase";
import { getEntityGeneration, getEntityIndex, type EntityID } from "../../../core/ecs/entity";
import { eventKey } from "../../../core/ecs/event";
import { ECS_ERROR } from "../../../core/ecs/utils/error";
import { openAccess } from "../../../core/ecs/__tests__/test_helpers";
import { events } from "../../events";
import { observers } from "../../observers";
import { solid } from "../../solid";

// ============================================================================
// Phase 1, structural observers (onAdd and onRemove)
// ============================================================================

describe("Observers, onAdd and onRemove basics", () => {
	it("onAdd fires at the flush boundary for a deferred add", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const fired: number[] = [];
		world.observe(Tag, {
			onAdd: (eid) => fired.push(eid as number),
			access: openAccess([Tag])
		});
		const e = world.spawn();
		const adder = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => ctx.commands.add(e, Tag)
		});
		world.addSystems(SCHEDULE.UPDATE, adder);
		world.startup();
		expect(fired).toEqual([]); // not fired until the deferred flush
		world.update(1 / 60);
		expect(fired).toEqual([e as number]);
	});

	it("onRemove fires for an effective remove, a no-op remove fires nothing", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const removed: number[] = [];
		world.observe(Tag, {
			onRemove: (eid) => removed.push(eid as number),
			access: openAccess([Tag])
		});
		const e = world.spawn();
		world.addComponent(e, Tag); // immediate setup add, does NOT fire onAdd
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				ctx.commands.remove(e, Tag); // effective
				ctx.commands.remove(e, Tag); // no-op (already lacks), must not fire
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(removed).toEqual([e as number]);
	});

	it("immediate (top-level) addComponent does not fire onAdd (fires only at the flush boundary)", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		let fires = 0;
		world.observe(Tag, { onAdd: () => fires++, access: openAccess([Tag]) });
		const e = world.spawn();
		world.addComponent(e, Tag); // immediate path, not an observed point
		expect(fires).toBe(0);
	});

	it("dispose() stops firing and restores the fast path", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		let fires = 0;
		const handle = world.observe(Tag, { onAdd: () => fires++, access: openAccess([Tag]) });
		const e1 = world.spawn();
		const e2 = world.spawn();
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				if (!ctx.hasComponent(e1, Tag)) ctx.commands.add(e1, Tag);
				else if (!ctx.hasComponent(e2, Tag)) ctx.commands.add(e2, Tag);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(fires).toBe(1);
		handle.dispose();
		world.update(1 / 60); // e2 gains Tag, but observer is gone
		expect(fires).toBe(1);
		expect(world.hasComponent(e2, Tag)).toBe(true);
	});
});

// ============================================================================
// A handle disposed mid-round must not fire later in the same flush.
//
// `dispatchStructural` captures the topo order once, then walks it. A sibling
// observer's callback can reach another observer's `dispose()` handle and flip
// its `disposed` flag, but the already-captured `order` snapshot still holds the
// now-disposed entry. The fire loop skips `obs.disposed`. Without that skip the
// disposed observer still fires for components later in the topo order this same
// round. The two observers are registered on different components A and B (A
// first ⇒ lower component id ⇒ fires first under the cid tie-break, with no
// read and write dependency between them), and a single deferred batch adds (and, in
// the second case, removes) both so one flush dispatches both in topo order.
// ============================================================================

describe("Observers, dispose mid-round", () => {
	it("an observer disposed from a sibling's onAdd does not fire later the same round", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerTag(); // registered first → lower cid → fires first
		const B = world.registerTag();
		let aFires = 0;
		let bFires = 0;
		// A fires first and disposes B's handle before the loop reaches B.
		world.observe(A, {
			onAdd: () => {
				aFires++;
				handleB.dispose();
			},
			access: openAccess([A])
		});
		const handleB = world.observe(B, {
			onAdd: () => bFires++,
			access: openAccess([B])
		});
		const e = world.spawn();
		// One deferred batch adds both A and B → a single flush dispatches both in
		// topo order (A before B).
		const sys = world.registerSystem({
			...openAccess([A, B]),
			fn: (ctx) => {
				ctx.commands.add(e, A);
				ctx.commands.add(e, B);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(aFires).toBe(1); // A fired
		expect(bFires).toBe(0); // B was disposed mid-round → must NOT fire
		expect(world.hasComponent(e, B)).toBe(true); // the add still committed
	});

	it("an observer disposed from a sibling's onRemove does not fire later the same round", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerTag(); // lower cid → fires first
		const B = world.registerTag();
		let aRemoves = 0;
		let bRemoves = 0;
		world.observe(A, {
			onRemove: () => {
				aRemoves++;
				handleB.dispose();
			},
			access: openAccess([A])
		});
		const handleB = world.observe(B, {
			onRemove: () => bRemoves++,
			access: openAccess([B])
		});
		const e = world.spawn();
		world.addComponent(e, A); // immediate setup, does not fire onRemove
		world.addComponent(e, B);
		// One deferred batch removes both A and B → one flush dispatches both
		// onRemove in topo order (A before B).
		const sys = world.registerSystem({
			...openAccess([A, B]),
			fn: (ctx) => {
				ctx.commands.remove(e, A);
				ctx.commands.remove(e, B);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(aRemoves).toBe(1); // A's onRemove fired
		expect(bRemoves).toBe(0); // B was disposed mid-round → must NOT fire
		expect(world.hasComponent(e, B)).toBe(false); // the remove still committed
	});
});

// ============================================================================
// onRemove fans out across a destroy. A destroy is a remove of the whole
// mask, so it must fire onRemove for every carried component, at the deferred
// flush boundary, in the same commit-then-observe and canonical-order discipline
// as an explicit remove. The entity is freed before the callback runs, so the
// onRemove identifies what was destroyed by its (now dead) eid.
// ============================================================================

describe("Observers, onRemove on destroy", () => {
	// contract: DEFER-17
	it("a deferred destroy fires onRemove for every component the entity carried", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const Tag = world.registerTag();
		const removedPos: number[] = [];
		const removedTag: number[] = [];
		world.observe(Pos, {
			onRemove: (eid) => removedPos.push(eid as number),
			access: openAccess([Pos])
		});
		world.observe(Tag, {
			onRemove: (eid) => removedTag.push(eid as number),
			access: openAccess([Tag])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1 });
		world.addComponent(e, Tag);
		const sys = world.registerSystem({
			...openAccess([Pos, Tag]),
			fn: (ctx) => ctx.commands.despawn(e)
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(removedPos).toEqual([e as number]);
		expect(removedTag).toEqual([e as number]);
	});

	it("destroying a component-less entity fires no onRemove", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const removed: number[] = [];
		world.observe(Tag, {
			onRemove: (eid) => removed.push(eid as number),
			access: openAccess([Tag])
		});
		const e = world.spawn(); // alive but unplaced, carries nothing
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => ctx.commands.despawn(e)
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(removed).toEqual([]);
		expect(world.isAlive(e)).toBe(false);
	});

	// contract: DEFER-17
	it("onRemove from a destroy sees the entity already freed (commit-then-observe)", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		let aliveInCallback: boolean | null = null;
		world.observe(Tag, {
			onRemove: (eid, ctx) => {
				aliveInCallback = ctx.isAlive(eid);
			},
			access: openAccess([Tag])
		});
		const e = world.spawn();
		world.addComponent(e, Tag);
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => ctx.commands.despawn(e)
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(aliveInCallback).toBe(false); // freed before the callback runs
	});

	// contract: DEFER-4, DEFER-12
	it("a remove and a destroy in the same tick: the remove's onRemove sees the entity live, the destroy's fires after with it freed", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerTag();
		const B = world.registerTag();
		let aliveWhenARemoved: boolean | null = null;
		let aliveWhenBRemoved: boolean | null = null;
		world.observe(A, {
			onRemove: (eid, ctx) => {
				aliveWhenARemoved = ctx.isAlive(eid);
			},
			access: openAccess([A])
		});
		world.observe(B, {
			onRemove: (eid, ctx) => {
				aliveWhenBRemoved = ctx.isAlive(eid);
			},
			access: openAccess([B])
		});
		const e = world.spawn();
		world.addComponent(e, A);
		world.addComponent(e, B);
		const sys = world.registerSystem({
			...openAccess([A, B]),
			fn: (ctx) => {
				ctx.commands.remove(e, A); // explicit remove, fires with e live
				ctx.commands.despawn(e); // destroy, fires onRemove(B) with e freed
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(aliveWhenARemoved).toBe(true); // the original remove semantics stay
		expect(aliveWhenBRemoved).toBe(false); // destroy is commit-then-observe
	});

	it("a destroy's onRemove may queue structural work, which settles to a fixed point", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Unit = world.registerTag();
		const Marker = world.registerTag();
		const survivor = world.spawn();
		world.observe(Unit, {
			onRemove: (_eid, ctx) => ctx.commands.add(survivor, Marker),
			access: openAccess([Unit, Marker])
		});
		const e = world.spawn();
		world.addComponent(e, Unit);
		const sys = world.registerSystem({
			...openAccess([Unit, Marker]),
			fn: (ctx) => ctx.commands.despawn(e)
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(world.isAlive(e)).toBe(false);
		expect(world.hasComponent(survivor, Marker)).toBe(true);
	});

	it("a destroy's onRemove that destroys another entity cascades to a fixed point", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Parent = world.registerTag();
		const Child = world.registerTag();
		const removedChildren: number[] = [];
		const child = world.spawn();
		world.addComponent(child, Child);
		world.observe(Parent, {
			onRemove: (_eid, ctx) => ctx.commands.despawn(child),
			access: openAccess([Parent, Child])
		});
		world.observe(Child, {
			onRemove: (eid) => removedChildren.push(eid as number),
			access: openAccess([Child])
		});
		const parent = world.spawn();
		world.addComponent(parent, Parent);
		const sys = world.registerSystem({
			...openAccess([Parent, Child]),
			fn: (ctx) => ctx.commands.despawn(parent)
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(world.isAlive(parent)).toBe(false);
		expect(world.isAlive(child)).toBe(false);
		expect(removedChildren).toEqual([child as number]); // cascade onRemove fired
	});

	it("destroy onRemove fires in canonical entity-index order, independent of destroy queue order", () => {
		const fireOrder = (reverse: boolean): number[] => {
			const world = ECS.create({
				deterministic: true,
				plugins: [events(), observers()]
			});
			const Tag = world.registerTag();
			const fired: number[] = [];
			world.observe(Tag, {
				onRemove: (eid) => fired.push(getEntityIndex(eid)),
				access: openAccess([Tag])
			});
			const es: EntityID[] = [];
			for (let i = 0; i < 5; i++) {
				const e = world.spawn();
				world.addComponent(e, Tag);
				es.push(e);
			}
			const sys = world.registerSystem({
				...openAccess([Tag]),
				fn: (ctx) => {
					const order = reverse ? [...es].reverse() : es;
					for (const e of order) ctx.commands.despawn(e);
				}
			});
			world.addSystems(SCHEDULE.UPDATE, sys);
			world.startup();
			world.update(1 / 60);
			return fired;
		};
		const forward = fireOrder(false);
		const reversed = fireOrder(true);
		// Canonical (ascending entity-index) regardless of the order queued.
		expect(forward).toEqual([...forward].sort((a, b) => a - b));
		expect(reversed).toEqual(forward);
	});
});

describe("Observers, canonical ordering", () => {
	// contract: OBSERVER-2
	it("fires entities in entity-id order regardless of queue order (radix, not queue)", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const fired: number[] = [];
		world.observe(Tag, {
			onAdd: (eid) => fired.push(getEntityIndex(eid)),
			access: openAccess([Tag])
		});
		const ids: EntityID[] = [];
		for (let i = 0; i < 8; i++) ids.push(world.spawn());
		// Queue the adds in a scrambled (reverse) order.
		const scrambled = ids.slice().reverse();
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				for (const e of scrambled) ctx.commands.add(e, Tag);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		const sorted = fired.slice().sort((a, b) => a - b);
		expect(fired).toEqual(sorted); // canonical entity-id order
		expect(fired.length).toBe(8);
	});

	// contract: PRIMITIVE-10
	it("orders by bare entity index across the high radix pass and recycled generations", () => {
		// Hardens the canonical-order guard against the two radix-internal
		// regressions the 8-entity case above can't see:
		//   1. a single-pass radix, caught by spanning > 1024 indices so the
		//      second 10-bit pass is load-bearing (8 entities all fit the low pass);
		//   2. a sort keyed on the full packed handle (index | generation) rather
		//      than the bare index, caught by recycling low-index slots so they
		//      carry a non-zero generation. With every generation 0 there is no
		//      recycling, so bare-index order and packed-handle order coincide.
		//      A sort that never reduced to the 20-bit index would have stayed
		//      green.
		// Dropping the radix's defensive `& INDEX_MASK` alone is a behavioural
		// no-op. The index is exactly 20 bits, and the two 10-bit passes never
		// read the generation bits above bit 19. So the catchable regression is
		// a sort that reads those bits, such as a comparator on raw ids.
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const fired: number[] = [];
		world.observe(Tag, {
			onAdd: (eid) => fired.push(getEntityIndex(eid)),
			access: openAccess([Tag])
		});

		// > 1024 entities ⇒ indices reach into the radix's second 10-bit pass. The
		// top slots (1024+) share low-10-bit buckets with the bottom slots, so a
		// low-pass-only sort would interleave them out of ascending order.
		const N = (1 << 10) + 64; // 1088
		const ids: EntityID[] = [];
		for (let i = 0; i < N; i++) ids.push(world.spawn()); // all generation 0

		// Recycle a handful of low-index slots: a deferred destroy + flush frees
		// the slot, then a fresh createEntity pops it back off the LIFO free stack
		// with generation + 1, small index, but large packed handle.
		const recycle = [0, 1, 2, 5, 9];
		for (const i of recycle) world.despawn(ids[i]);

		let scrambled: EntityID[] = [];
		const adder = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				for (const e of scrambled) ctx.commands.add(e, Tag);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, adder);
		world.startup();
		world.update(1 / 60); // warm-up: flushes the deferred destroys; scrambled empty ⇒ nothing fires
		expect(fired).toEqual([]);

		// Reclaim the freed slots, same low indices, now generation >= 1.
		for (let k = 0; k < recycle.length; k++) {
			const e = world.spawn();
			ids[getEntityIndex(e)] = e;
		}
		expect(recycle.every((i) => getEntityGeneration(ids[i]) > 0)).toBe(true);

		// Queue the adds reversed so the firing order can only come from the radix.
		scrambled = ids.slice().reverse();
		world.update(1 / 60);

		// Canonical firing order is ascending by bare index. A single-pass radix
		// interleaves the 1024+ slots. A packed-handle sort pushes the recycled
		// (high-generation) low indices to the end, both break strict ascent.
		const expected = ids.map((e) => getEntityIndex(e)).sort((a, b) => a - b);
		expect(fired).toEqual(expected);
		expect(fired.length).toBe(N);
	});
});

describe("Observers, determinism, on the real engine", () => {
	// Cross-component reads and cascades are the two things that make firing
	// order matter. A correct design (commit → observe canonical → fixed point)
	// produces the same derived per-entity state across input orderings.
	//
	// Two distinct digests:
	//   - `stateHash` hashes archetype rows in insertion order, so it is
	//     queue-order-sensitive even with no observers. That is how lockstep
	//     works: identical input order gives an identical hash, and a divergence
	//     shows. It is the replay guarantee, and not the order-invariance one.
	//   - `hashState` below folds the world in canonical entity-id order, so it
	//     isolates the observer-derived values from row layout. That is the
	//     order-invariance measure.
	function build(): {
		world: ECS;
		A: ReturnType<ECS["registerComponent"]>;
		B: ReturnType<ECS["registerComponent"]>;
		C: ReturnType<ECS["registerComponent"]>;
		ids: EntityID[];
	} {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerComponent(["v"] as const, "i32");
		const B = world.registerComponent(["v"] as const, "i32");
		const C = world.registerComponent(["v"] as const, "i32");
		const access = openAccess([A, B, C]);
		let seq = 0;

		world.observe(A, {
			onAdd: (eid, ctx) => {
				seq++;
				const hasB = ctx.hasComponent(eid, B);
				ctx.setField(eid, A, "v", ctx.getField(eid, A, "v") + (hasB ? 1000 : 0) + seq);
				if (getEntityIndex(eid) % 2 === 0) ctx.commands.add(eid, C, { v: getEntityIndex(eid) });
			},
			access
		});
		world.observe(B, {
			onAdd: (eid, ctx) => {
				seq++;
				const hasA = ctx.hasComponent(eid, A);
				ctx.setField(eid, B, "v", ctx.getField(eid, B, "v") + (hasA ? 2000 : 0) + seq);
			},
			access
		});
		world.observe(C, {
			onAdd: (eid, ctx) => {
				ctx.setField(eid, C, "v", ctx.getField(eid, C, "v") + 7);
				if (ctx.hasComponent(eid, B)) ctx.commands.remove(eid, B);
			},
			access
		});

		const N = 12;
		const ids: EntityID[] = [];
		for (let i = 0; i < N; i++) ids.push(world.spawn());
		return { world, A, B, C, ids };
	}

	// FNV-1a over the world in canonical entity-id order.
	function canonicalDigest(b: ReturnType<typeof build>): number {
		const { world, A, B, C, ids } = b;
		let h = 0x811c9dc5;
		const mix = (n: number) => {
			h ^= n & 0xffffffff;
			h = Math.imul(h, 0x01000193) >>> 0;
		};
		const sorted = ids.slice().sort((x, y) => getEntityIndex(x) - getEntityIndex(y));
		for (const id of sorted) {
			mix(getEntityIndex(id));
			for (const def of [A, B, C])
				mix(world.hasComponent(id, def) ? world.getField(id, def, "v") : -1);
		}
		return h >>> 0;
	}

	function run(perm: (ops: [EntityID, 0 | 1][]) => [EntityID, 0 | 1][]): {
		raw: number;
		canon: number;
	} {
		const b = build();
		const { world, A, B, ids } = b;
		const ops: [EntityID, 0 | 1][] = [];
		for (const id of ids) {
			ops.push([id, 0]);
			ops.push([id, 1]);
		}
		const ordered = perm(ops);
		const defs = [A, B] as const;
		const sys = world.registerSystem({
			...openAccess([A, B]),
			fn: (ctx) => {
				for (const [id, which] of ordered)
					ctx.commands.add(id, defs[which], { v: getEntityIndex(id) });
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		return { raw: world.snapshots.stateHash(), canon: canonicalDigest(b) };
	}

	const orderings: { name: string; perm: (o: [EntityID, 0 | 1][]) => [EntityID, 0 | 1][] }[] = [
		{ name: "forward", perm: (o) => o },
		{ name: "reverse", perm: (o) => o.slice().reverse() },
		{
			name: "by-component",
			perm: (o) => o.slice().sort((a, b) => a[1] - b[1] || (a[0] as number) - (b[0] as number))
		},
		{ name: "rotated", perm: (o) => o.slice(7).concat(o.slice(0, 7)) },
		{
			name: "swap-pairs",
			perm: (o) => {
				const x = o.slice();
				for (let i = 0; i + 1 < x.length; i += 2) [x[i], x[i + 1]] = [x[i + 1], x[i]];
				return x;
			}
		}
	];

	it("observer-derived state is invariant to the order ops were queued", () => {
		const digests = orderings.map((o) => run(o.perm).canon);
		expect(new Set(digests).size).toBe(1);
	});

	it("replay reproduces the same stateHash (identical op order → identical hash)", () => {
		expect(run((o) => o).raw).toBe(run((o) => o).raw);
	});
});

describe("Observers, glitch-free ordering, on the real engine", () => {
	// Producer P (onAdd C) writes D=50. Consumer Q (onAdd B) reads D → A = D+1.
	// Access-topological order fires P before Q ⇒ A = 51 (glitch-free).
	function run(perm: (ids: EntityID[]) => EntityID[]): number[] {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerComponent(["v"] as const, "i32");
		const B = world.registerTag();
		const C = world.registerTag();
		const D = world.registerComponent(["v"] as const, "i32");

		// Producer P: writes D. Consumer Q: reads D, writes A. The decls make Q
		// depend on P (writer-of-D before reader-of-D).
		world.observe(C, {
			onAdd: (eid, ctx) => ctx.setField(eid, D, "v", 50),
			access: { writes: [D] }
		});
		world.observe(B, {
			onAdd: (eid, ctx) => ctx.setField(eid, A, "v", ctx.getField(eid, D, "v") + 1),
			access: { reads: [D], writes: [A] }
		});

		const N = 6;
		const ids: EntityID[] = [];
		for (let i = 0; i < N; i++) {
			const e = world.spawn();
			world.addComponent(e, A, { v: 0 }); // entity must hold A + D to be written
			world.addComponent(e, D, { v: 0 });
			ids.push(e);
		}
		const order = perm(ids);
		const adder = world.registerSystem({
			...openAccess([A, B, C, D]),
			fn: (ctx) => {
				for (const e of order) {
					ctx.commands.add(e, B);
					ctx.commands.add(e, C);
				}
			}
		});
		world.addSystems(SCHEDULE.UPDATE, adder);
		world.startup();
		world.update(1 / 60);
		return ids.map((e) => world.getField(e, A, "v"));
	}

	// contract: OBSERVER-1
	it("consumer reads the producer's fresh value (A = 51), order-invariant", () => {
		const forward = run((o) => o);
		const reversed = run((o) => o.slice().reverse());
		expect(forward).toEqual(new Array(6).fill(51));
		expect(reversed).toEqual(new Array(6).fill(51));
	});
});

describe("Observers, the order across observers", () => {
	const build = () => {
		const world = ECS.create({ plugins: [observers()] });
		const A = world.registerComponent({ x: "i32" });
		const B = world.registerComponent({ x: "i32" });
		const C = world.registerComponent({ x: "i32" });
		const S = world.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
		const T = world.registerComponent({ x: "i32" }, { name: "T", storage: "sparse" });
		const e = world.spawnBundle(A({ x: 0 }), B({ x: 0 }), C({ x: 0 }));
		world.addComponent(e, S, { x: 0 });
		world.addComponent(e, T, { x: 0 });
		const log: string[] = [];
		const say = (name: string) => () => void log.push(name);
		const heard = () => {
			world.startup();
			world.update(0);
			log.length = 0;
			for (const def of [A, B, C, S, T]) world.setField(e, def, "x", 1);
			world.update(0);
			return log;
		};
		return { world, A, B, C, S, T, say, heard };
	};

	// contract: OBSERVER-1
	it("goes by component and then by registration, and puts the sparse ones last", () => {
		const { world, A, B, S, T, say, heard } = build();
		const entity = "entity" as const;
		world.observe(T, { granularity: entity, onSet: say("t") });
		world.observe(S, { granularity: entity, onSet: say("s") });
		world.observe(B, { onSet: say("b1") });
		world.observe(A, { granularity: entity, onSet: say("a1") });
		world.observe(B, { granularity: entity, onSet: say("b2") });
		world.observe(A, { onSet: say("a2") });
		expect(heard()).toEqual(["a1", "a2", "b1", "b2", "t", "s"]);
	});

	// contract: OBSERVER-1
	it("goes the same way for a ring of access, after the observers outside it", () => {
		const { world, A, B, C, say, heard } = build();
		world.observe(B, { access: { reads: [A], writes: [B] }, onSet: say("b") });
		world.observe(A, { access: { reads: [B], writes: [A] }, onSet: say("a") });
		world.observe(C, { onSet: say("c") });
		expect(heard()).toEqual(["c", "a", "b"]);
	});
});

describe("Observers, what one consumer leaves for the others", () => {
	// contract: DEFER-16
	it("the error of an observer comes out of the flush that ran it", () => {
		const world = ECS.create({ plugins: [observers()] });
		const Tag = world.registerTag();
		world.observe(Tag, {
			onAdd: () => {
				throw new Error("boom");
			}
		});
		let caught: unknown;
		const sys = world.registerSystem({
			reads: [],
			writes: [],
			spawns: [[Tag]],
			fn: (ctx) => {
				ctx.commands.spawn(Tag);
				try {
					ctx.flush();
				} catch (error) {
					caught = error;
				}
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(0);
		expect(caught).toEqual(new Error("boom"));
	});

	// contract: CHANGE-15
	it("an observer without onSet, on the same component, takes no write away", () => {
		const world = ECS.create({ plugins: [observers()] });
		const Pos = world.registerComponent({ x: "i32" });
		const e = world.spawnBundle(Pos({ x: 0 }));
		const fired: EntityID[] = [];
		world.observe(Pos, { granularity: "entity", onSet: (id) => void fired.push(id) });
		world.observe(Pos, { onAdd: () => {} }).dispose();
		world.observe(Pos, { onAdd: () => {} });
		world.startup();
		world.setField(e, Pos, "x", 1);
		world.update(0);
		expect(fired).toEqual([e]);
	});

	// contract: CHANGE-15
	it("an observer that leaves takes nothing from a Solid view", () => {
		const world = ECS.create({ plugins: [observers(), solid()] });
		const Pos = world.registerComponent({ x: "f64" });
		const e = world.spawnBundle(Pos({ x: 0 }));
		const cell = world.solid.component(Pos, (row) => row.field("x")).cell(e);
		const handle = world.observe(Pos, { granularity: "entity", onSet: () => {} });
		world.startup();
		world.update(0);
		handle.dispose();
		world.setField(e, Pos, "x", 5);
		world.update(0);
		expect(cell()).toBe(5);
	});
});

describe("Observers, no-observer fast path", () => {
	function scenario(world: ECS, Tag: ReturnType<ECS["registerTag"]>, ids: EntityID[]): void {
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				for (const e of ids) if (!ctx.hasComponent(e, Tag)) ctx.commands.add(e, Tag);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
	}

	it("a side-effect-free observer does not perturb stateHash vs no observer", () => {
		const w1 = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const T1 = w1.registerTag();
		const id1: EntityID[] = [w1.spawn(), w1.spawn()];
		scenario(w1, T1, id1);
		const hashNoObserver = w1.snapshots.stateHash();

		const w2 = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const T2 = w2.registerTag();
		w2.observe(T2, { onAdd: () => {}, onRemove: () => {}, access: openAccess([T2]) });
		const id2: EntityID[] = [w2.spawn(), w2.spawn()];
		scenario(w2, T2, id2);
		expect(w2.snapshots.stateHash()).toBe(hashNoObserver);
	});
});

describe("Observers, access enforcement", () => {
	it("an undeclared write inside an observer throws in __DEV__", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const Pos = world.registerComponent(["x"] as const, "i32");
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		// Observer declares nothing but writes Pos, accessCheck must catch it.
		world.observe(Tag, {
			onAdd: (eid, ctx) => ctx.setField(eid, Pos, "x", 1),
			access: { writes: [Tag] }
		});
		const adder = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => ctx.commands.add(e, Tag)
		});
		world.addSystems(SCHEDULE.UPDATE, adder);
		world.startup();
		expect(() => world.update(1 / 60)).toThrow();
	});

	it("a declared write inside an observer passes", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const Pos = world.registerComponent(["x"] as const, "i32");
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		world.observe(Tag, {
			onAdd: (eid, ctx) => ctx.setField(eid, Pos, "x", 42),
			access: { writes: [Tag, Pos] }
		});
		const adder = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => ctx.commands.add(e, Tag)
		});
		world.addSystems(SCHEDULE.UPDATE, adder);
		world.startup();
		expect(() => world.update(1 / 60)).not.toThrow();
		expect(world.getField(e, Pos, "x")).toBe(42);
	});
});

describe("Observers, cascades", () => {
	// contract: DEFER-12
	it("a cascading chain converges to a fixed point", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const A = world.registerTag();
		const B = world.registerTag();
		const C = world.registerTag();
		world.observe(A, {
			onAdd: (eid, ctx) => ctx.commands.add(eid, B),
			access: openAccess([A, B])
		});
		world.observe(B, {
			onAdd: (eid, ctx) => ctx.commands.add(eid, C),
			access: openAccess([B, C])
		});
		const e = world.spawn();
		const sys = world.registerSystem({
			...openAccess([A, B, C]),
			fn: (ctx) => {
				if (!ctx.hasComponent(e, A)) ctx.commands.add(e, A);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(world.hasComponent(e, A)).toBe(true);
		expect(world.hasComponent(e, B)).toBe(true);
		expect(world.hasComponent(e, C)).toBe(true);
	});

	// contract: DEFER-13
	it("a non-convergent cascade throws OBSERVER_NON_CONVERGENT", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Toggle = world.registerTag();
		world.observe(Toggle, {
			onAdd: (eid, ctx) => ctx.commands.remove(eid, Toggle),
			onRemove: (eid, ctx) => {
				if (ctx.isAlive(eid)) ctx.commands.add(eid, Toggle);
			},
			access: openAccess([Toggle])
		});
		const e = world.spawn();
		const sys = world.registerSystem({
			...openAccess([Toggle]),
			fn: (ctx) => {
				if (!ctx.hasComponent(e, Toggle)) ctx.commands.add(e, Toggle);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		expect(() => world.update(1 / 60)).toThrow(
			expect.objectContaining({ category: ECS_ERROR.OBSERVER_NON_CONVERGENT })
		);
	});
});

describe("Observers, yieldExisting", () => {
	// contract: OBSERVER-2, OBSERVER-14
	it("replays onAdd over current matches on registration, in entity-id order", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const ids: EntityID[] = [];
		for (let i = 0; i < 5; i++) {
			const e = world.spawn();
			world.addComponent(e, Tag); // immediate, no observer yet
			ids.push(e);
		}
		const fired: number[] = [];
		world.observe(Tag, {
			onAdd: (eid) => fired.push(getEntityIndex(eid)),
			yieldExisting: true,
			access: openAccess([Tag])
		});
		expect(fired).toEqual(ids.map((e) => getEntityIndex(e)).sort((a, b) => a - b));
	});

	// contract: ACCESS-3
	it.each(["a flush", "an update of another world"])(
		"a system keeps its own access check after %s that ran an observer",
		(run) => {
			const world = ECS.create({ plugins: [observers()] });
			const Tag = world.registerTag();
			const Pos = world.registerComponent({ x: "i32" });
			const target = world.spawnBundle(Pos({ x: 0 }));
			let fires = 0;
			world.observe(Tag, { onAdd: () => void fires++ });
			const other = ECS.create({ plugins: [observers()] });
			const Mark = other.registerComponent({ x: "i32" });
			other.spawnBundle(Mark({ x: 0 }));
			other.observe(Mark, { onSet: () => void fires++ });
			other.startup();
			const sys = world.registerSystem({
				reads: [],
				writes: [],
				spawns: [[Tag]],
				fn: (ctx) => {
					if (run === "a flush") {
						ctx.commands.spawn(Tag);
						ctx.flush();
					} else other.update(0);
					expect(fires).toBe(1);
					ctx.setField(target, Pos as never, "x" as never, 1);
				}
			});
			world.addSystems(SCHEDULE.UPDATE, sys);
			world.startup();
			expect(() => world.update(0)).toThrow(/did not declare/);
		}
	);

	// contract: ACCESS-3
	it("a yieldExisting registration mid-system does not disable accessCheck for the rest of the frame", () => {
		// The replay enters and leaves the observer's access frame. A bare leave
		// nulls the caller's frame (leave() doesn't pop), silently disabling
		// dev-mode enforcement for the remainder of the registering system. The
		// undeclared Pos write below must still throw under the restored frame.
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Tag = world.registerTag();
		const Pos = world.registerComponent(["x"] as const, "i32");
		// A pre-existing match so yieldExisting actually enters and leaves a frame.
		const existing = world.spawn();
		world.addComponent(existing, Tag);
		const target = world.spawn();
		world.addComponent(target, Pos, { x: 0 });
		// System declares Tag only. Not Pos. Mid-frame it lazily registers a
		// yieldExisting observer, then performs an undeclared write to Pos.
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				world.observe(Tag, {
					onAdd: () => {},
					yieldExisting: true,
					access: openAccess([Tag])
				});
				ctx.setField(target, Pos, "x", 1); // undeclared, must throw
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		expect(() => world.update(1 / 60)).toThrow();
	});
});

// ============================================================================
// Phase 2, data observers (onSet)
// ============================================================================

describe("Observers, onSet (per-entity, dirty list)", () => {
	it("fires once per changed entity, deduped within a tick", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const fired: number[] = [];
		world.observe(Pos, {
			onSet: (eid) => fired.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e1 = world.spawn();
		const e2 = world.spawn();
		world.addComponent(e1, Pos, { x: 0 });
		world.addComponent(e2, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				ctx.setField(e1, Pos, "x", 1);
				ctx.setField(e1, Pos, "x", 2); // same entity again, dedups
				ctx.setField(e2, Pos, "x", 3);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(fired.slice().sort((a, b) => a - b)).toEqual(
			[e1, e2].map((e) => getEntityIndex(e)).sort((a, b) => a - b)
		);
	});

	it("records a dirty row from a ctx.ref write via ctx.markChanged", () => {
		// A `ctx.ref` or `ctx.getColumnMut` write bypasses setField's auto-record. A
		// per-entity onSet consumer marks the row itself, which costs one raw write
		// and one int push.
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const fired: number[] = [];
		world.observe(Pos, {
			onSet: (eid) => fired.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				const r = ctx.ref(Pos, e);
				r.x = 9;
				ctx.markChanged(e, Pos);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(e)]);
		expect(world.getField(e, Pos, "x")).toBe(9);
	});

	it("does not fire for entities whose value did not change", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		let fires = 0;
		world.observe(Pos, {
			onSet: () => fires++,
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		const noop = world.registerSystem({ ...openAccess([Pos]), fn: () => {} });
		world.addSystems(SCHEDULE.UPDATE, noop);
		world.startup();
		world.update(1 / 60);
		expect(fires).toBe(0);
	});

	it("fans every changed entity out to all per-entity onSet observers on the same component", () => {
		// Two independent subsystems observe onSet for the same component. Each
		// must receive the full changed-entity set, the first observer's drain
		// must not starve the rest (the consume-once bug: a shared dirty list was
		// taken by the first observer, leaving later observers an empty list).
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const a: number[] = [];
		const b: number[] = [];
		world.observe(Pos, {
			onSet: (eid) => a.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		world.observe(Pos, {
			onSet: (eid) => b.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e1 = world.spawn();
		const e2 = world.spawn();
		world.addComponent(e1, Pos, { x: 0 });
		world.addComponent(e2, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				ctx.setField(e1, Pos, "x", 1);
				ctx.setField(e2, Pos, "x", 2);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		const expected = [e1, e2].map((e) => getEntityIndex(e)).sort((x, y) => x - y);
		expect(a.slice().sort((x, y) => x - y)).toEqual(expected);
		expect(b.slice().sort((x, y) => x - y)).toEqual(expected);
	});

	it("records a host-side ECS.setField write for the per-entity onSet observer", () => {
		// A mutation through the host facade (outside a system, between updates)
		// must still be seen by an entity-granular onSet observer, `ECS.setField`
		// records the dirty row exactly like `SystemContext.setField`.
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const fired: number[] = [];
		world.observe(Pos, {
			onSet: (eid) => fired.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		world.startup();
		world.setField(e, Pos, "x", 7); // host-side write between updates
		world.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(e)]);
		expect(world.getField(e, Pos, "x")).toBe(7);
	});
});

describe("Observers, onSet (archetype-granular, change tick)", () => {
	it("fires once per changed archetype-column with the archetype view, and not on an unchanged tick", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const counts: number[] = [];
		world.observe(Pos, {
			onSet: (arch) => counts.push(arch.entityCount),
			access: openAccess([Pos]) // default granularity: archetype
		});
		const e1 = world.spawn();
		const e2 = world.spawn();
		world.addComponent(e1, Pos, { x: 0 });
		world.addComponent(e2, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				if (ctx.ecsTick === 1) ctx.setField(e1, Pos, "x", 5);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60); // tick 0: setup writes already stamped tick 0, baseline replay
		const afterTick0 = counts.length;
		world.update(1 / 60); // tick 1: write → fires once
		world.update(1 / 60); // tick 2: no write → must not fire
		expect(counts[afterTick0]).toBe(2); // the tick-1 firing saw 2 entities
		expect(counts.length).toBe(afterTick0 + 1); // exactly one more firing across ticks 1+2
	});
});

describe("Observers, dirty state stays out of stateHash", () => {
	it("a populated dirty list does not change stateHash vs no tracking", () => {
		// Capture the hash mid-tick (after writes, before the post-update drain),
		// with and without an entity-onSet observer enabling dirty tracking.
		function hashAfterWrite(observe: boolean): number {
			const world = ECS.create({
				deterministic: true,
				plugins: [events(), observers()]
			});
			const Pos = world.registerComponent(["x"] as const, "i32");
			if (observe)
				world.observe(Pos, {
					onSet: () => {},
					granularity: "entity",
					access: openAccess([Pos])
				});
			const e = world.spawn();
			world.addComponent(e, Pos, { x: 0 });
			let captured = 0;
			const sys = world.registerSystem({
				...openAccess([Pos]),
				fn: (ctx) => {
					ctx.setField(e, Pos, "x", 5); // populates the dirty list when observed
					captured = world.snapshots.stateHash();
				}
			});
			world.addSystems(SCHEDULE.UPDATE, sys);
			world.startup();
			world.update(1 / 60);
			return captured;
		}
		expect(hashAfterWrite(true)).toBe(hashAfterWrite(false));
	});
});

describe("Observers, onSet and events", () => {
	it("onSet reads events emitted earlier in the same tick (it fires inside the update)", () => {
		// The update ends after `dispatchSet`, so onSet sees the settled component
		// snapshot and this tick's events.
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const Ev = eventKey<{ v: number }>("Ev");
		world.events.register(Ev, ["v"] as const);
		let seen = -1;
		world.observe(Pos, {
			onSet: (_eid, ctx) => {
				seen = ctx.readEvents(Ev).length;
			},
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				ctx.emit(Ev, { v: 1 });
				ctx.setField(e, Pos, "x", 1); // triggers onSet at the tick tail
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect(seen).toBe(1);
	});

	it("gives a system no event a second time after onSet read it", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const Ev = eventKey<{ v: number }>("Ev");
		world.events.register(Ev, ["v"] as const);
		world.observe(Pos, {
			onSet: (_eid, ctx) => {
				void ctx.readEvents(Ev).length;
			},
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		let tick = 0;
		const nextTickLen: number[] = [];
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				if (tick === 0) {
					ctx.emit(Ev, { v: 1 });
					ctx.setField(e, Pos, "x", 1);
				}
				nextTickLen.push(ctx.readEvents(Ev).length);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60); // tick 0: emits + reads its own event (1)
		tick = 1;
		world.update(1 / 60); // tick 1: it had its event
		expect(nextTickLen).toEqual([1, 0]);
	});

	it("an onSet observer can emit: the host gets it after that update, a system in the next", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = world.registerComponent(["x"] as const, "i32");
		const Ev = eventKey<{ v: number }>("Ev");
		world.events.register(Ev, ["v"] as const);
		world.observe(Pos, {
			onSet: (_eid, ctx) => ctx.emit(Ev, { v: 1 }),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		const sys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				got.push([...ctx.readEvents(Ev).v]);
				if (got.length === 1) ctx.setField(e, Pos, "x", 1);
			}
		});
		const got: number[][] = [];
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(1 / 60);
		expect([...world.events.read(Ev).v]).toEqual([1]);
		world.update(1 / 60);
		world.update(1 / 60);
		expect(got).toEqual([[], [1], []]);
	});
});

describe("Observers, onSet (per-entity) records ref and cursor writes", () => {
	// A ref and a cursor write raw columns through shared setters, which cannot
	// record. The record lands at creation and at each `at()`, conservatively,
	// as the archetype stamp does. Before this, both writes were invisible to
	// an entity-granular onSet while the docs said a ref write was seen.
	function world() {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = ecs.registerComponent(["x"] as const, "i32");
		const fired: number[] = [];
		ecs.observe(Pos, {
			onSet: (eid) => fired.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Pos])
		});
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: 0 });
		const other = ecs.spawn();
		ecs.addComponent(other, Pos, { x: 0 });
		return { ecs, Pos, e, other, fired };
	}

	it("records a ctx.ref write without markChanged", () => {
		const { ecs, Pos, e, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				ctx.ref(Pos, e).x = 9;
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(e)]);
		expect(ecs.getField(e, Pos, "x")).toBe(9);
	});

	it("records each entity a ctx.cursor repoints to", () => {
		const { ecs, Pos, e, other, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				const c = ctx.cursor(Pos);
				c.at(e).x = 1;
				c.at(other).x = 2;
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(fired.sort((a, b) => a - b)).toEqual(
			[e, other].map((id) => getEntityIndex(id)).sort((a, b) => a - b)
		);
	});

	it("records a host cursor repoint between frames", () => {
		const { ecs, Pos, e, fired } = world();
		const sys = ecs.registerSystem({ ...openAccess([Pos]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		ecs.cursor(Pos).at(e).x = 4;
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(e)]);
	});

	// contract: CHANGE-1
	it("does not record refRead or cursorRead", () => {
		const { ecs, Pos, e, other, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				void ctx.refRead(Pos, e).x;
				void ctx.cursorRead(Pos).at(other).x;
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		ecs.cursorRead(Pos).at(e);
		ecs.update(1 / 60);
		expect(fired).toEqual([]);
	});

	it("collapses a ref plus markChanged on one entity into one firing", () => {
		const { ecs, Pos, e, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				const r = ctx.ref(Pos, e);
				r.x = 9;
				ctx.markChanged(e, Pos);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(e)]);
	});
});

describe("Observers, onSet (archetype-granular) and the host window", () => {
	it("fires once on the next update for a host setField between frames", () => {
		// The dispatch keeps the change tick of its own run as the baseline. A
		// host write between frames stamps above it, so the next dispatch
		// reports it, and the one after does not. Before this the baseline was
		// the next frame tick, which a host write never reached.
		const ecs = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = ecs.registerComponent(["x"] as const, "i32");
		let fires = 0;
		ecs.observe(Pos, {
			onSet: () => fires++,
			granularity: "archetype",
			access: openAccess([Pos])
		});
		const sys = ecs.registerSystem({ ...openAccess([Pos]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: 0 });
		ecs.update(1 / 60);
		ecs.update(1 / 60);
		fires = 0;
		ecs.setField(e, Pos, "x", 7);
		ecs.update(1 / 60);
		expect(fires).toBe(1);
		ecs.update(1 / 60);
		expect(fires).toBe(1);
	});

	it("does not fire twice for a write a system made before the dispatch", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const Pos = ecs.registerComponent(["x"] as const, "i32");
		let fires = 0;
		ecs.observe(Pos, {
			onSet: () => fires++,
			granularity: "archetype",
			access: openAccess([Pos])
		});
		let write = false;
		const sys = ecs.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				if (write) ctx.setField(e, Pos, "x", 1);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: 0 });
		ecs.update(1 / 60);
		ecs.update(1 / 60);
		fires = 0;
		write = true;
		ecs.update(1 / 60);
		write = false;
		ecs.update(1 / 60);
		expect(fires).toBe(1);
	});
});

describe("observe() and a definition that is not a dense component", () => {
	it("accepts the entity-level onSet of a sparse component, and rejects a malformed handle", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [events(), observers()]
		});
		const S = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		expect(() =>
			ecs.observe(S, {
				granularity: "entity",
				access: { reads: [], writes: [] },
				onSet: () => {}
			})
		).not.toThrow();
		// A relation def is a number in its own id space, so the runtime cannot
		// tell it from a sparse def. The types do. A handle with no id is the
		// shape the runtime can name.
		expect(() =>
			ecs.observe({} as never, {
				granularity: "entity",
				access: { reads: [], writes: [] },
				onSet: () => {}
			})
		).toThrow(expect.objectContaining({ category: ECS_ERROR.OBSERVER_INVALID_CONFIG }));
	});
});
