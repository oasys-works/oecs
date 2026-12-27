/**
 * `Query.forEachArchetype` re-entrancy must not corrupt the non-empty buffer.
 *
 * `forEachArchetype`, `count` and `ChangedQuery.forEachArchetype` bind the array returned by
 * `Query.nonEmptyArchs()` once and walk it. Before the fix, `nonEmptyArchs()`
 * rebuilt that array *in place* (`dst.length = 0; …push`) whenever the query
 * dirty epoch advanced, so a nested `forEachArchetype` and `count` on the *same* Query,
 * after an immediate-mode mutation that crosses a 0↔non-zero entity boundary
 * (which bumps the epoch), truncated the array the outer loop was mid-walking.
 * Result: a still-non-empty archetype gets skipped, or an archetype that was
 * empty at iteration start gets spuriously visited.
 *
 * The fix makes the rebuild allocate a fresh array and swap it in, so the
 * outer iterator keeps walking the snapshot it started with. In-system
 * iteration was never affected, deferred mutations settle the epoch during
 * `flushStructural`, between systems, never mid-loop. The trigger is host code
 * in immediate mode that iterates and mutates on the same Query.
 *
 * NOTE (STRUCTURAL_DURING_ITERATION): mutating the archetype the walk is
 * currently visiting is a dev error since the host-iteration guard landed,
 * the row swap-remove skips and repeats entities under the per-row walk. These
 * tests therefore cross the 0↔non-zero boundary on archetypes the outer
 * callback is not standing in. The fresh-array machinery still protects
 * prod (where the dev guard is compiled out) and every not-currently-visited
 * case.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { or } from "../../query_terms";
import { Store } from "../../store";
import type { EntityID } from "../../entity";
import type { ArchetypeView } from "../../archetype";

const Position = ["x", "y"] as const;
const Tag = ["v"] as const;

function getStore(world: ECS): Store {
	return (world as unknown as { _store: Store })._store;
}

describe("Query.forEachArchetype re-entrancy", () => {
	// contract: QUERY-9
	it("nested count() after a 1→0 crossing does not skip a still-non-empty archetype", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const A = world.registerComponent(Tag);
		const B = world.registerComponent(Tag);
		const store = getStore(world);

		// Three distinct archetypes, all matching query(Pos), each with exactly
		// one entity → three non-empty matching archetypes. One entity per arch
		// means any immediate destroy crosses the 1→0 boundary and bumps the
		// query dirty epoch.
		const e0 = world.spawn();
		world.addComponent(e0, Pos, { x: 0, y: 0 }); // arch [Pos]
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, A, { v: 0 }); // arch [Pos, A]
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });
		world.addComponent(e2, B, { v: 0 }); // arch [Pos, B]

		const q = world.query(Pos);
		const startNonEmpty = q.archetypes.filter((a) => a.entityCount > 0);
		expect(startNonEmpty.length).toBe(3);

		const visited = new Set<ArchetypeView>();
		const order: ArchetypeView[] = [];
		let mutated = false;

		q.forEachArchetype((arch) => {
			visited.add(arch);
			order.push(arch);
			if (!mutated) {
				mutated = true;
				// Immediate-mode mutation: empty one matching archetype (1→0,
				// bumps the epoch), then re-enter `nonEmptyArchs()` via a nested
				// count() on the same query. Pre-fix this rebuilt the shared
				// array in place under the outer loop.
				store.destroyEntity(e1);
				q.entityCount;
			}
		});

		// Snapshot semantics: every archetype that was non-empty when iteration
		// began is visited exactly once, even the one emptied mid-loop. Pre-fix,
		// the in-place rebuild shrank the array under the cursor → only two
		// callbacks fired and a still-non-empty archetype was skipped.
		expect(order.length).toBe(3);
		expect(visited.size).toBe(3);
		for (const a of startNonEmpty) expect(visited.has(a)).toBe(true);
	});

	// contract: QUERY-9
	it("nested forEachArchetype after a 0→non-zero crossing does not spuriously visit a freshly-filled archetype", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const A = world.registerComponent(Tag);
		const B = world.registerComponent(Tag);
		const store = getStore(world);

		// Two non-empty matching archetypes plus one matching archetype that
		// exists but is empty (created, then emptied) so a later add crosses
		// 0→non-zero.
		const e0 = world.spawn();
		world.addComponent(e0, Pos, { x: 0, y: 0 }); // arch [Pos]
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, A, { v: 0 }); // arch [Pos, A]

		// Materialise an empty matching archetype [Pos, B]: fill then empty it.
		const filler = world.spawn();
		world.addComponent(filler, Pos, { x: 9, y: 9 });
		world.addComponent(filler, B, { v: 0 });
		store.destroyEntity(filler); // [Pos, B] now exists but is empty

		const q = world.query(Pos);
		const startNonEmpty = q.archetypes.filter((a) => a.entityCount > 0);
		expect(startNonEmpty.length).toBe(2);

		const visited = new Set<ArchetypeView>();
		const order: ArchetypeView[] = [];
		let mutated = false;

		q.forEachArchetype((arch) => {
			visited.add(arch);
			order.push(arch);
			if (!mutated) {
				mutated = true;
				// Fill the empty matching archetype (0→non-zero, bumps the
				// epoch), then re-enter via a nested forEachArchetype on the same query.
				// Single transition (empty arch → [Pos, B]) so no row leaves the
				// archetype this callback is standing in (see header NOTE).
				const e2 = world.spawn();
				world.addComponents(e2, Pos({ x: 2, y: 2 }), B({ v: 0 }));
				q.forEachArchetype(() => {});
			}
		});

		// The freshly-filled [Pos, B] was empty at iteration start, so the outer
		// walk must not visit it. Pre-fix, the in-place rebuild grew the array
		// under the cursor and the outer loop ran off the end into the new entry.
		expect(order.length).toBe(2);
		expect(visited.size).toBe(2);
		for (const a of startNonEmpty) expect(visited.has(a)).toBe(true);
	});

	it("non-crossing mutations (no epoch bump) keep iteration stable", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const A = world.registerComponent(Tag);
		const store = getStore(world);

		// One entity in [Pos], two in [Pos, A]. A 2→1 destroy in [Pos, A] is a
		// same-side move (no 0-crossing, no epoch bump, no rebuild). The destroy
		// runs from [Pos]'s callback so the mutated archetype is not the one the
		// walk is standing in (see header NOTE).
		const e0 = world.spawn();
		world.addComponent(e0, Pos, { x: 0, y: 0 });
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, A, { v: 0 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });
		world.addComponent(e2, A, { v: 0 });

		const q = world.query(Pos);
		let visits = 0;
		let destroyed = false;
		q.forEachArchetype((arch) => {
			visits++;
			if (!destroyed && arch.entityIds[0] === (e0 as number)) {
				destroyed = true;
				store.destroyEntity(e1 as EntityID); // [Pos, A] 2→1, same side
				q.entityCount;
			}
		});

		expect(visits).toBe(2); // both archetypes, visited once each
		expect(destroyed).toBe(true);
		expect(q.entityCount).toBe(2);
	});

	// contract: QUERY-9
	it("a walk with a where() term keeps its archetypes through a nested walk", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const A = world.registerComponent(Tag);
		const B = world.registerComponent(Tag);
		const pos = () => Pos({ x: 0, y: 0 });
		world.spawnBundle(pos());
		const leaves = world.spawnBundle(pos(), A({ v: 0 }));
		world.spawnBundle(pos(), B({ v: 0 }));

		const q = world.query(Pos).where(or(Pos));
		const visited: ArchetypeView[] = [];
		q.forEachArchetype((arch) => {
			visited.push(arch);
			if (visited.length > 1) return;
			world.despawn(leaves);
			q.forEachArchetype(() => {});
		});
		expect(visited.length).toBe(3);
		expect(new Set(visited).size).toBe(3);
	});
});
