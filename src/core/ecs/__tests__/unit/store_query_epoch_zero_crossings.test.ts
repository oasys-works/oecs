/**
 * A query makes its list of archetypes again only when an archetype gets its first
 * row or its first enabled row, or loses the last one.
 *
 * A list is a new array each time, so the same array means that it was not made again.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { Store } from "../../store";
import type { EntityID } from "../../entity";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;

function getStore(world: ECS): Store {
	return (world as unknown as { _store: Store })._store;
}

describe("the first and the last row of an archetype", () => {
	it("a row more or a row less keeps the list", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const store = getStore(world);

		const ids: EntityID[] = [];
		for (let i = 0; i < 5; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
			ids.push(e);
		}

		const q = world.query(Pos);
		const list = q.nonEmptyArchs();

		// Add a 6th entity to the same archetype, 5→6, not a 0-crossing.
		const e6 = world.spawn();
		world.addComponent(e6, Pos, { x: 99, y: 99 });
		expect(q.nonEmptyArchs()).toBe(list);

		// Remove one entity, 6→5, not a 0-crossing.
		store.destroyEntity(ids[0]);
		expect(q.nonEmptyArchs()).toBe(list);

		let total = 0;
		q.forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(5);
	});

	it("the first row of a new archetype gives a new list", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);

		// Establish [Pos] archetype with one entity. The query caches.
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const q = world.query(Pos);
		expect(q.archetypeCount).toBe(1);
		q.forEachArchetype(() => {});

		const list = q.nonEmptyArchs();

		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });

		expect(q.nonEmptyArchs()).not.toBe(list);
		expect(q.archetypeCount).toBe(2);
	});

	it("a cached query sees a component-less entity move into a freshly-installed archetype", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);

		// Establish + cache the [Pos] archetype so a query is already live
		// before the move below. (The empty and `UNASSIGNED` archetype is created
		// lazily at the first createEntity.)
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.query(Pos).forEachArchetype(() => {});

		// Cache a query over the [Vel] shape that does not exist yet. No [Vel]
		// archetype has been installed, so it currently matches nothing.
		const qVel = world.query(Vel);
		expect(qVel.archetypeCount).toBe(0);
		qVel.forEachArchetype(() => {});

		// A component-less (`UNASSIGNED`) entity gains Vel. This installs the
		// brand-new [Vel] archetype and crosses its entity count 0→1. The
		// observable contract is that the cached query now reports exactly this
		// entity.
		const b = world.spawn();
		world.addComponent(b, Vel, { vx: 0, vy: 0 });

		expect(qVel.archetypeCount).toBe(1);
		let total = 0;
		let foundB = false;
		qVel.forEachArchetype((arch) => {
			total += arch.entityCount;
			for (let i = 0; i < arch.entityCount; i++) {
				if (arch.entityIds[i] === b) foundB = true;
			}
		});
		expect(total).toBe(1);
		expect(foundB).toBe(true);
	});

	it("destroying the last entity in an archetype invalidates query caches", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const store = getStore(world);

		// One entity in [Pos]. Query caches the non-empty list as 1 arch.
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });
		const q = world.query(Pos);
		let count = 0;
		q.forEachArchetype((a) => {
			count += a.entityCount;
		});
		expect(count).toBe(1);

		store.destroyEntity(e);

		count = 0;
		q.forEachArchetype((a) => {
			count += a.entityCount;
		});
		expect(count).toBe(0);
	});

	// contract: QUERY-10
	it("a queued despawn of every entity gives a new list", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const store = getStore(world);

		// 3 entities in [Pos]. Query caches the non-empty list.
		const ids: EntityID[] = [];
		for (let i = 0; i < 3; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
			ids.push(e);
		}
		const q = world.query(Pos);
		const list = q.nonEmptyArchs();

		for (const e of ids) store.destroyEntityDeferred(e);
		store.flushDestroys();
		expect(q.nonEmptyArchs()).not.toBe(list);

		// And the cached query rebuilds: the emptied archetype is gone.
		let total = 0;
		q.forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(0);
	});

	it("a queued despawn of some entities keeps the list", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const store = getStore(world);

		const ids: EntityID[] = [];
		for (let i = 0; i < 5; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
			ids.push(e);
		}
		const list = world.query(Pos).nonEmptyArchs();

		store.destroyEntityDeferred(ids[0]);
		store.destroyEntityDeferred(ids[1]);
		store.flushDestroys();
		expect(world.query(Pos).nonEmptyArchs()).toBe(list);

		let total = 0;
		world.query(Pos).forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(3);
	});

	it("a batch that empties one archetype and fills up another keeps the list of the other", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const store = getStore(world);

		// 3 entities in [Pos], 1 entity in [Pos, Vel], establishes both
		// archetypes with non-zero counts.
		const posOnly: EntityID[] = [];
		for (let i = 0; i < 3; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
			posOnly.push(e);
		}
		const seedPv = world.spawn();
		world.addComponent(seedPv, Pos, { x: 99, y: 99 });
		world.addComponent(seedPv, Vel, { vx: 1, vy: 1 });

		const posArch = store.getEntityArchetype(posOnly[0]);
		expect(posArch.length).toBe(3);

		const [emptied, filled] = [world.query(Pos).not(Vel), world.query(Pos, Vel)];
		const lists = [emptied.nonEmptyArchs(), filled.nonEmptyArchs()];
		store.batchAddComponent(posArch.id, Vel, { vx: 0, vy: 0 });
		expect(emptied.nonEmptyArchs()).toEqual([]);
		expect(filled.nonEmptyArchs()).toBe(lists[1]);
	});

	it("preserves correctness over a stress sequence of mixed mutations", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const store = getStore(world);

		const qPos = world.query(Pos);

		// Random-ish sequence: adds, in-place writes (no bump), removes, destroys.
		const ids: EntityID[] = [];
		for (let i = 0; i < 100; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
			ids.push(e);
		}
		// Add Vel to half. Many will share the [Pos, Vel] arch, only the first
		// is a 0-crossing on the tgt side, but each src→tgt move also moves the
		// src count (the [Pos]-only arch shrinks). Only the 100→99 transition
		// is a "no-cross", fine.
		for (let i = 0; i < 50; i++) {
			world.addComponent(ids[i], Vel, { vx: 0, vy: 0 });
		}
		// Remove Vel from a few. Those go back to [Pos]-only.
		for (let i = 0; i < 10; i++) {
			store.removeComponent(ids[i], Vel);
		}
		// Destroy a few.
		for (let i = 90; i < 100; i++) {
			store.destroyEntity(ids[i]);
		}

		let total = 0;
		qPos.forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(90); // 100 created - 10 destroyed
	});
});

/**
 * An enabled row added to an archetype that has only disabled rows changes the count
 * of enabled rows from 0 to 1, and not the count of rows from 0.
 */
describe("enabledCount 0-crossings on row add", () => {
	const Tag = ["v"] as const;

	it("cached query sees an enabled row added to an all-disabled archetype (the issue repro)", () => {
		const world = new ECS();
		const T = world.registerComponent(Tag);
		world.startup();

		const a = world.spawn();
		world.addComponent(a, T, { v: 1 });

		// Prime the cached query's nonEmptyArchs list with the [Tag] archetype.
		const q = world.query(T);
		expect(q.entityCount).toBe(1);

		// All of [Tag] goes disabled, enabledCount 1→0, epoch bumps, cache drops it.
		world.disable(a);
		expect(q.entityCount).toBe(0);

		// A fresh enabled entity joins the same archetype: length 1→2 (no cross),
		// enabledCount 0→1 (the missed cross). The new row must be visible.
		const b = world.spawn();
		world.addComponent(b, T, { v: 2 });

		// Ground truth from the issue.
		expect(world.isAlive(b)).toBe(true);
		expect(world.isDisabled(b)).toBe(false);
		expect(world.hasComponent(b, T)).toBe(true);

		expect(q.entityCount).toBe(1);
		// And via the entity-walking path, on a freshly-resolved (same cached) query.
		const seen: number[] = [];
		world.query(T).forEachEntity((e) => seen.push(Number(e)));
		expect(seen).toEqual([Number(b)]);
	});

	// contract: QUERY-10
	it("the first enabled row gives a new list", () => {
		const world = new ECS();
		const T = world.registerComponent(Tag);

		const a = world.spawn();
		world.addComponent(a, T, { v: 1 });
		const q = world.query(T);
		world.disable(a);

		const list = q.nonEmptyArchs();
		const b = world.spawn();
		world.addComponent(b, T, { v: 2 }); // enabledCount 0→1, length 1→2
		expect(q.nonEmptyArchs()).not.toBe(list);
	});

	it("cached query sees an entity transitioned into an all-disabled target archetype", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		world.startup();

		// A persistent [Pos]-only entity keeps the source archetype non-empty
		// across the transition below, so the source side never crosses `length`
		// 0, isolating the bug to the target side's enabledCount crossing (else
		// the incidental source-side bump would rebuild the cache and mask it).
		const keep = world.spawn();
		world.addComponent(keep, Pos, { x: 7, y: 7 });

		// Establish [Pos, Vel] with a single entity, then disable it so the
		// archetype is all-disabled (length 1, enabledCount 0).
		const x = world.spawn();
		world.addComponent(x, Pos, { x: 0, y: 0 });
		world.addComponent(x, Vel, { vx: 0, vy: 0 });

		const q = world.query(Vel);
		expect(q.entityCount).toBe(1);
		world.disable(x);
		expect(q.entityCount).toBe(0);

		// y transitions [Pos] → [Pos, Vel] via addComponent. Source [Pos] goes
		// 2→1, keep remains and no length crosses. Target [Pos, Vel] is all-disabled,
		// so the enabled append crosses enabledCount 0→1 only.
		const y = world.spawn();
		world.addComponent(y, Pos, { x: 1, y: 1 });
		world.addComponent(y, Vel, { vx: 9, vy: 9 });

		expect(q.entityCount).toBe(1);
		const seen: number[] = [];
		q.forEachEntity((e) => seen.push(Number(e)));
		expect(seen).toEqual([Number(y)]);
	});

	// contract: QUERY-10
	it("deferred add + flushStructural sees an enabled row into an all-disabled archetype", () => {
		const world = new ECS();
		const T = world.registerComponent(Tag);
		const store = getStore(world);
		world.startup();

		const a = world.spawn();
		world.addComponent(a, T, { v: 1 });
		const q = world.query(T);
		expect(q.entityCount).toBe(1);
		store.disableEntity(a);
		expect(q.entityCount).toBe(0);

		// Deferred add into the all-disabled [Tag] archetype, settled by
		// flushStructural via `_flushAdds` → `_settleFlushDirty`.
		const b = world.spawn();
		const list = q.nonEmptyArchs();
		store.addComponentDeferred(b, T, { v: 2 });
		store.flushStructural();

		expect(q.nonEmptyArchs()).not.toBe(list);
		expect(q.entityCount).toBe(1);
		const seen: number[] = [];
		q.forEachEntity((e) => seen.push(Number(e)));
		expect(seen).toEqual([Number(b)]);
	});

	it("spawn into an all-disabled archetype is visible to a cached query", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const store = getStore(world);
		world.startup();

		// Seed [Pos] with one entity, cache the query, then disable it.
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const q = world.query(Pos);
		expect(q.entityCount).toBe(1);
		store.disableEntity(a);
		expect(q.entityCount).toBe(0);

		// createEntity(template) appends a fresh enabled row into the same
		// (all-disabled) archetype.
		const arch = store.getEntityArchetype(a);
		const tmpl = world.template(Pos({ x: 5, y: 5 }));
		world.spawn(tmpl);
		expect(arch.enabledCount).toBe(1);
		expect(q.entityCount).toBe(1);
	});

	// contract: QUERY-10
	it("a walk visits an archetype after its first enabled row, and not after the last one left", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		world.despawn(world.spawnBundle(Pos({ x: 0 })));
		const q = world.query(Pos);
		const all = q.includeDisabled();
		const visits = () => {
			const counts = [0, 0];
			q.forEachArchetype(() => void counts[0]++);
			all.forEachArchetype(() => void counts[1]++);
			return counts;
		};
		expect(visits()).toEqual([0, 0]);
		const e = world.spawnBundle(Pos({ x: 1 }));
		expect(visits()).toEqual([1, 1]);
		world.disable(e);
		expect(visits()).toEqual([0, 1]);
		world.enable(e);
		expect(visits()).toEqual([1, 1]);
		world.despawn(e);
		expect(visits()).toEqual([0, 0]);
	});
});

describe("a walk after a flush or a disabled row", () => {
	const visited = (q: { forEachArchetype(cb: (a: { entityCount: number }) => void): void }) => {
		let n = 0;
		q.forEachArchetype(() => void n++);
		return n;
	};

	// contract: QUERY-10
	it.each(["add", "remove"] as const)(
		"does not visit an archetype that a queued %s emptied",
		(command) => {
			const world = new ECS();
			const Pos = world.registerComponent(Position);
			const Vel = world.registerComponent(Velocity);
			const spawn = (both: boolean) => {
				const e = world.spawn();
				world.addComponent(e, Pos, { x: 0, y: 0 });
				if (both) world.addComponent(e, Vel, { vx: 0, vy: 0 });
				return e;
			};
			const [plain, both] = [spawn(false), spawn(true)];
			const q = command === "add" ? world.query(Pos).not(Vel) : world.query(Pos, Vel);
			expect(visited(q)).toBe(1);
			const store = getStore(world);
			if (command === "add") store.addComponentDeferred(plain, Vel, { vx: 0, vy: 0 });
			else store.removeComponentDeferred(both, Vel);
			store.flushStructural();
			expect(visited(q)).toBe(0);
		}
	);

	// contract: QUERY-10
	it.each(
		["adds", "removes"].flatMap((kind) =>
			["loses its last row", "gets its first row"].flatMap((change) =>
				["enabled", "disabled"].map((state) => [change, kind, state] as const)
			)
		)
	)(
		"follows an archetype that %s in a run of queued %s, for %s entities",
		(change, kind, state) => {
			const world = new ECS();
			const Pos = world.registerComponent(Position);
			const [Vel, Tag] = [world.registerComponent(Velocity), world.registerTag()];
			const store = getStore(world);
			// Single commands leave their own lengths in the archetypes, which a run must not trust.
			const spawn = (large: boolean) => {
				const e = world.spawn();
				store.addComponentDeferred(e, Pos, { x: 0, y: 0 });
				store.flushStructural();
				if (large) {
					store.addComponentDeferred(e, Vel, { vx: 0, vy: 0 });
					store.flushStructural();
					store.addComponentDeferred(e, Tag, {});
					store.flushStructural();
				}
				if (state === "disabled") world.disable(e);
				return e;
			};
			const [source, target] = kind === "adds" ? [false, true] : [true, false];
			const gone = [spawn(source), spawn(target)];
			if (change === "loses its last row") for (let i = 0; i < 2; i++) spawn(target);
			const e = spawn(source);
			if (change === "gets its first row") spawn(source);
			for (const each of gone) world.despawn(each);
			const queries = [world.query(Pos).not(Vel), world.query(Pos, Vel)].map((q) =>
				q.includeDisabled()
			);
			if (kind === "removes") queries.reverse();
			const seen = () => queries.map(visited);
			expect(seen()).toEqual(change === "gets its first row" ? [1, 0] : [1, 1]);
			if (kind === "adds") {
				store.addComponentDeferred(e, Vel, { vx: 0, vy: 0 });
				store.addComponentDeferred(e, Tag, {});
			} else {
				store.removeComponentDeferred(e, Vel);
				store.removeComponentDeferred(e, Tag);
			}
			store.flushStructural();
			expect(seen()).toEqual(change === "gets its first row" ? [1, 1] : [0, 1]);
		}
	);

	// contract: QUERY-10
	it("finds an entity that a queued removal moved before the next removal threw", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });
		world.addComponent(e, Vel, { vx: 0, vy: 0 });
		const next = world.spawn();
		const q = world.query(Pos).not(Vel);
		expect(visited(q)).toBe(0);
		const store = getStore(world);
		store.removeComponentDeferred(e, Vel);
		store.removeComponentDeferred(next, new Store().registerSparseComponent({ v: "f64" }));
		expect(() => store.flushStructural()).toThrow();
		expect(world.hasComponent(e, Vel)).toBe(false);
		expect(visited(q)).toBe(1);
	});

	// contract: QUERY-10
	it("visits an archetype whose first row is disabled, when the query includes disabled rows", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const first = world.spawn();
		world.addComponent(first, Pos, { x: 0, y: 0 });
		const q = world.query(Pos).includeDisabled();
		expect(visited(q)).toBe(1);
		world.despawn(first);
		expect(visited(q)).toBe(0);
		const e = world.spawn();
		world.disable(e);
		world.addComponent(e, Pos, { x: 0, y: 0 });
		expect(visited(q)).toBe(1);
	});
});
