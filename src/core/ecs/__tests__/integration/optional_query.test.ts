/**
 * Optional query terms, fetch-if-present (Bevy `Option<&T>`, flecs `?`).
 *
 * `q.optional(T)` fetches `T` when an entity has it but does not exclude
 * entities that lack it: the matched set stays at the required terms, spanning
 * archetypes with and without `T`. Per archetype span the column is resolved via
 * `arch.getOptionalColumnRead(T, field)`, the column when present,
 * `undefined` when absent. What this file locks:
 *  - iterate entities with and without the optional component (both branches)
 *  - the present or absent accessor returns a column vs `undefined`
 *  - read-only ⇒ a `stateHash` no-op
 *  - the optional read is access-declared (`reads:[T]`), and the check fires even
 *    on the absent span
 *  - composition with `and`, `not` and `or` is symmetric, the term survives a
 *    dense compose in either order (the silent-drop regression)
 *  - the term gates the fetch, `getOptionalColumnRead` throws in `__DEV__` if
 *    the component wasn't declared via `.optional(T)`
 *  - cache identity.
 */

import { describe, expect, it } from "vitest";
import type { ArchetypeView } from "../../archetype";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { SystemContext } from "../../system_context";
import type { SystemConfig } from "../../system";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;
const Health = ["hp"] as const;

/** Empty dense access declaration. Spread and override per test. */
function base(overrides: Partial<SystemConfig>): SystemConfig {
	return {
		reads: [],
		writes: [],
		spawns: [],
		transitions: [],
		resourceReads: [],
		resourceWrites: [],
		fn: (_ctx: SystemContext, _dt: number) => {},
		...overrides
	};
}

/** Register `sys` into UPDATE, start the world, return the run-one-tick thunk
 * (where the system's `fn`, and its access checks, fire). */
function runOnce(world: ECS, cfg: SystemConfig): () => void {
	const sys = world.registerSystem(cfg);
	world.addSystems(SCHEDULE.UPDATE, sys);
	world.startup();
	return () => world.update(0);
}

describe("ECS optional query terms", () => {
	//=========================================================
	// Both branches: iterate with and without the optional component
	//=========================================================

	it("iterates entities with and without the optional component", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		// e1 has Vel, e2 does not, two archetypes ({Pos,Vel} and {Pos}).
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 2 });
		world.addComponent(e1, Vel, { vx: 10, vy: 20 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 3, y: 4 });

		const q = world.query(Pos).optional(Vel);

		const visited: number[] = [];
		const withVel: number[] = [];
		const withoutVel: number[] = [];
		q.forEachArchetype((arch) => {
			const px = arch.getColumnRead(Pos, "x");
			const vx = arch.getOptionalColumnRead(Vel, "vx");
			for (let i = 0; i < arch.entityCount; i++) {
				const e = arch.entityIds[i];
				visited.push(e);
				if (vx !== undefined) {
					withVel.push(e);
					// Present-span accessor exposes the real column data.
					expect(vx[i]).toBe(10);
					expect(px[i]).toBe(1);
				} else {
					withoutVel.push(e);
				}
			}
		});

		// Matched set = required term (Pos) → both entities iterate.
		expect(visited.sort()).toEqual([e1, e2].sort());
		expect(withVel).toEqual([e1]);
		expect(withoutVel).toEqual([e2]);
	});

	it("absent accessor is undefined for an entity lacking the optional component", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 }); // {Pos} only

		const q = world.query(Pos).optional(Vel);

		let sawArchetype = false;
		q.forEachArchetype((arch) => {
			sawArchetype = true;
			expect(arch.getOptionalColumnRead(Vel, "vx")).toBeUndefined();
		});
		expect(sawArchetype).toBe(true);
	});

	it("reflects live add of the optional component (entity migrates archetype)", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 5, y: 5 });

		const q = world.query(Pos).optional(Vel);

		const presentBefore: boolean[] = [];
		q.forEachArchetype((arch) => {
			presentBefore.push(arch.getOptionalColumnRead(Vel, "vx") !== undefined);
		});
		expect(presentBefore).toEqual([false]);

		// Give it Vel, host-side immediate add, then the optional column resolves.
		world.addComponent(e, Vel, { vx: 7, vy: 8 });

		let presentAfter = false;
		let value = -1;
		q.forEachArchetype((arch) => {
			const vx = arch.getOptionalColumnRead(Vel, "vx");
			if (vx !== undefined) {
				presentAfter = true;
				value = vx[0];
			}
		});
		expect(presentAfter).toBe(true);
		expect(value).toBe(7);
	});

	//=========================================================
	// Determinism: read-only ⇒ stateHash no-op
	//=========================================================

	it("optional iteration is a stateHash no-op (read-only)", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 2 });
		world.addComponent(e1, Vel, { vx: 3, vy: 4 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 5, y: 6 });

		const q = world.query(Pos).optional(Vel);

		const before = world.snapshots.stateHash();
		let sum = 0;
		q.forEachArchetype((arch) => {
			const px = arch.getColumnRead(Pos, "x");
			const vx = arch.getOptionalColumnRead(Vel, "vx");
			for (let i = 0; i < arch.entityCount; i++) {
				sum += px[i] + (vx ? vx[i] : 0);
			}
		});
		const after = world.snapshots.stateHash();

		expect(after).toBe(before);
		expect(sum).toBe(1 + 5 + 3); // px(e1)+px(e2)+vx(e1); e2 has no Vel
	});

	//=========================================================
	// Access declaration: an optional read needs reads:[T]
	//=========================================================

	it("permits an optional read when the component is declared in reads", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, Vel, { vx: 1, vy: 1 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });

		const q = world.query(Pos).optional(Vel);
		const tick = runOnce(
			world,
			base({
				name: "optional_reader",
				reads: [Pos, Vel],
				fn() {
					q.forEachArchetype((arch) => {
						arch.getColumnRead(Pos, "x");
						arch.getOptionalColumnRead(Vel, "vx");
					});
				}
			})
		);

		expect(tick).not.toThrow();
	});

	it("throws when the optional component is read but not declared", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, Vel, { vx: 1, vy: 1 });

		const q = world.query(Pos).optional(Vel);
		const tick = runOnce(
			world,
			base({
				name: "undeclared_optional",
				reads: [Pos], // Vel omitted
				fn() {
					q.forEachArchetype((arch) => {
						arch.getOptionalColumnRead(Vel, "vx");
					});
				}
			})
		);

		expect(tick).toThrow(/system 'undeclared_optional'.*read.*did not declare/);
	});

	it("access check fires on the absent span, not only the present one", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		// Only a {Pos} entity exists, the optional Vel column is always absent,
		// so the check must run before the absent short-circuit to fire here.
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });

		const q = world.query(Pos).optional(Vel);
		const tick = runOnce(
			world,
			base({
				name: "absent_span_reader",
				reads: [Pos], // Vel omitted
				fn() {
					q.forEachArchetype((arch) => {
						arch.getOptionalColumnRead(Vel, "vx");
					});
				}
			})
		);

		expect(tick).toThrow(/system 'absent_span_reader'.*read.*did not declare/);
	});

	//=========================================================
	// Cache identity + composition
	//=========================================================

	it("optional() returns a stable cached reference, distinct from the plain query", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const plain = world.query(Pos);
		const first = plain.optional(Vel);
		const second = world.query(Pos).optional(Vel);

		expect(first).toBe(second); // same (parent_id, cid) → cached
		expect(first).not.toBe(plain); // distinct identity from the plain query
		// same matched archetype set as the plain query (optional doesn't narrow).
		expect(first.archetypes).toBe(plain.archetypes);
	});

	// contract: QUERY-3
	it("optional(A, B) folds to the same instance as optional(A).optional(B)", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");

		const chained = world.query(Pos).optional(Vel).optional(Hp);
		const multi = world.query(Pos).optional(Vel, Hp);

		expect(multi).toBe(chained);
	});

	it("composes with `and` and `not` while it keeps the optional fetch", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");

		// Require Pos and Hp, exclude nothing extra, fetch Vel if present.
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, Hp, { hp: 100 });
		world.addComponent(e1, Vel, { vx: 9, vy: 9 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });
		world.addComponent(e2, Hp, { hp: 50 }); // no Vel
		const e3 = world.spawn();
		world.addComponent(e3, Pos, { x: 3, y: 3 }); // no Hp → excluded by `and(Hp)`

		const q = world.query(Pos).and(Hp).optional(Vel);

		const visited: number[] = [];
		const withVel: number[] = [];
		q.forEachArchetype((arch) => {
			const vx = arch.getOptionalColumnRead(Vel, "vx");
			for (let i = 0; i < arch.entityCount; i++) {
				visited.push(arch.entityIds[i]);
				if (vx !== undefined) withVel.push(arch.entityIds[i]);
			}
		});

		expect(visited.sort()).toEqual([e1, e2].sort()); // e3 lacks Hp
		expect(withVel).toEqual([e1]);
	});

	//=========================================================
	// Composition is symmetric: the optional term survives a dense compose
	// in either order (the order-dependent silent-drop regression).
	//=========================================================

	// contract: QUERY-5
	it("keeps the optional term when .optional() precedes .and() (the dropped order)", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");

		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, Hp, { hp: 100 });
		world.addComponent(e1, Vel, { vx: 7, vy: 7 });
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });
		world.addComponent(e2, Hp, { hp: 50 }); // no Vel

		// optional first, then and, the order that used to drop the term and
		// alias the plain `.and(Hp)` query.
		const q = world.query(Pos).optional(Vel).and(Hp);

		// The plain compose (no optional) is a distinct object, proof the term
		// gave the composed query its own identity rather than collapsing onto it.
		const plain = world.query(Pos).and(Hp);
		expect(q).not.toBe(plain);

		const visited: number[] = [];
		const withVel: number[] = [];
		q.forEachArchetype((arch) => {
			const vx = arch.getOptionalColumnRead(Vel, "vx"); // declared ⇒ no throw
			for (let i = 0; i < arch.entityCount; i++) {
				visited.push(arch.entityIds[i]);
				if (vx !== undefined) withVel.push(arch.entityIds[i]);
			}
		});

		expect(visited.sort()).toEqual([e1, e2].sort());
		expect(withVel).toEqual([e1]);
	});

	it("optional survives compose through not() and or() too", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");

		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 1, y: 1 });
		world.addComponent(e1, Vel, { vx: 3, vy: 3 }); // {Pos,Vel}, no Hp
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2, y: 2 });
		world.addComponent(e2, Hp, { hp: 9 }); // {Pos,Hp} → excluded by not(Hp)

		// optional first, then not(Hp): the term must survive, and the fetch must
		// not throw the dev-gate.
		const q = world.query(Pos).optional(Vel).not(Hp);
		const seen: number[] = [];
		q.forEachArchetype((arch) => {
			const vx = arch.getOptionalColumnRead(Vel, "vx");
			for (let i = 0; i < arch.entityCount; i++) {
				seen.push(arch.entityIds[i]);
				if (arch.entityIds[i] === e1) expect(vx?.[i]).toBe(3);
			}
		});
		expect(seen).toEqual([e1]); // e2 excluded by not(Hp)

		// or preserves it as well (smoke: declared fetch doesn't throw).
		const q2 = world.query(Pos).optional(Vel).or(Vel, Hp);
		expect(() =>
			q2.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Vel, "vx");
			})
		).not.toThrow();
	});

	//=========================================================
	// The term gates the fetch: getOptionalColumnRead requires the
	// component to have been declared via .optional(T) on the iterating query.
	//=========================================================

	// contract: ACCESS-11
	it("throws when fetching an optional column the query never declared", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });
		world.addComponent(e, Vel, { vx: 1, vy: 1 });

		// Plain query, never called .optional(Vel).
		const q = world.query(Pos);
		expect(() =>
			q.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Vel, "vx");
			})
		).toThrow(/getOptionalColumnRead.*did not declare it/);
	});

	it("throws when fetching a different optional than the one declared", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });

		// Declared .optional(Hp), but fetches Vel. Vel is not in the scope.
		const q = world.query(Pos).optional(Hp);
		expect(() =>
			q.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Vel, "vx");
			})
		).toThrow(/getOptionalColumnRead.*did not declare it/);
	});

	// contract: ACCESS-11
	it("checks an optional fetch against the innermost loop, and against the outer one after it", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");
		world.spawnBundle(Pos({ x: 0, y: 0 }));
		const outer = world.query(Pos).optional(Vel);
		const inner = world.query(Pos).optional(Hp);
		let runs = 0;
		outer.forEachArchetype((a) => {
			inner.forEachArchetype((b) => {
				b.getOptionalColumnRead(Hp, "hp");
				expect(() => b.getOptionalColumnRead(Vel, "vx")).toThrow(/did not declare it/);
				runs++;
			});
			a.getOptionalColumnRead(Vel, "vx");
			expect(() => a.getOptionalColumnRead(Hp, "hp")).toThrow(/did not declare it/);
		});
		expect(runs).toBe(1);
	});

	it("a changed-query loop gates the optional fetch too", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32"); // the undeclared optional

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1, y: 1 });
		world.addComponent(e, Vel, { vx: 2, vy: 2 });

		// .optional(Vel) declared. Changed(Pos) wraps it. The changed-query
		// loop never entered an optional scope, so this fetch silently passed.
		const cq = world.query(Pos).optional(Vel).changed(Pos);

		expect(() =>
			cq.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Hp, "hp"); // undeclared → must throw now
			})
		).toThrow(/getOptionalColumnRead.*did not declare it/);

		// The declared optional does not throw in the same changed-query loop.
		expect(() =>
			cq.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Vel, "vx");
			})
		).not.toThrow();
	});

	//=========================================================
	// Multi-arg dense compose is cached and stable on a non-dense receiver:
	// folding through the single-arg cache stops _carry_nondense from
	// minting a fresh query-id per call.
	//=========================================================

	it("and(A, B) folds to and(A).and(B) on an optional-carrying query", () => {
		const world = new ECS({ deterministic: true });
		const Pos = world.registerComponent(Position, "i32");
		const Vel = world.registerComponent(Velocity, "i32");
		const Hp = world.registerComponent(Health, "i32");
		const Mana = world.registerComponent(["mana"] as const, "i32");

		const root = world.query(Pos).optional(Vel);

		// Multi-arg == chained == repeated: one stable cached instance, no id churn.
		const multi = root.and(Hp, Mana);
		expect(multi).toBe(root.and(Hp).and(Mana));
		expect(root.and(Hp, Mana)).toBe(multi); // second call: same instance

		// The not and or multi-arg folds behave the same way.
		expect(root.not(Hp, Mana)).toBe(root.not(Hp).not(Mana));
		expect(root.or(Hp, Mana)).toBe(root.or(Hp).or(Mana));

		// And the optional term still gates a fetch through the folded compose.
		expect(() =>
			multi.forEachArchetype((arch) => {
				arch.getOptionalColumnRead(Vel, "vx");
			})
		).not.toThrow();
	});

	// contract: ACCESS-11
	it.each([false, true])(
		"every walk allows its own optional terms, includeDisabled %s",
		(disabled) => {
			const world = new ECS();
			const Pos = world.registerComponent(Position, "i32");
			const Vel = world.registerComponent(Velocity, "i32");
			const Hp = world.registerComponent(Health, "i32");
			world.spawnBundle(Pos({ x: 0, y: 0 }), Vel({ vx: 3, vy: 0 }));
			const plain = world.query(Pos).optional(Vel);
			const q = disabled ? plain.includeDisabled() : plain;
			const read: unknown[] = [];
			const see = (arch: ArchetypeView) => {
				read.push(arch.getOptionalColumnRead(Vel, "vx")?.[0]);
				expect(() => arch.getOptionalColumnRead(Hp, "hp")).toThrow(/did not declare it/);
			};
			q.forEachArchetype(see);
			q.forEachColumns((cols) => see(cols.arch));
			q.some((arch) => (see(arch), false));
			q.changed(Pos).forEachArchetype(see);
			q.changed(Pos).forEachColumns((cols) => see(cols.arch));
			expect(read).toEqual([3, 3, 3, 3, 3]);
		}
	);
});
