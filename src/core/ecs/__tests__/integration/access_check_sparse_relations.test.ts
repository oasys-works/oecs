// Sparse-component and relation access-declaration coverage.
//
// The dense `SystemContext` mutators have run an `accessCheck` guard under
// `__DEV__` since access declarations became mandatory. Sparse
// (`addSparse`, `removeSparse` and
// `setSparseField`) and relation (`addRelation` and `removeRelation`)
// mutators used to forward straight to the store with no check, because
// `SystemAccessDeclaration` had no vocabulary for the two new id spaces. These
// tests pin the closed hole: an undeclared sparse or relation access throws in
// `__DEV__`, mirroring the dense path, and the dense vs sparse vs relation id
// spaces never alias one another.

import { describe, expect, it } from "vitest";
import { resourceKey } from "../../resource";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { SystemContext } from "../../system_context";
import type { SystemConfig } from "../../system";
import { relations } from "../../../../plugins/relations";

/** Empty dense access declaration. Spread and override the sparse and relation
 * terms per test. */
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

/** Register `sys` into UPDATE, start the world, and return the thunk that runs
 * one update tick (where the system's `fn`, and its access checks, fire). */
function runOnce(world: ECS, cfg: SystemConfig): () => void {
	const sys = world.registerSystem(cfg);
	world.addSystems(SCHEDULE.UPDATE, sys);
	world.startup();
	return () => world.update(0);
}

describe("Sparse access validation", () => {
	it("throws when a system adds an undeclared sparse component", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();

		const tick = runOnce(
			world,
			base({
				name: "sparse_adder",
				fn(ctx) {
					ctx.addSparse(e, Cooldown, { ready_at: 5 });
				}
			})
		);

		expect(tick).toThrow(/system 'sparse_adder'.*sparse component.*did not declare/);
	});

	it("permits a sparse add, remove and set when declared in writes", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();

		const tick = runOnce(
			world,
			base({
				name: "sparse_writer",
				writes: [Cooldown],
				fn(ctx) {
					ctx.addSparse(e, Cooldown, { ready_at: 5 });
					ctx.setField(e, Cooldown, "ready_at", 9);
					ctx.removeSparse(e, Cooldown);
				}
			})
		);

		expect(tick).not.toThrow();
	});

	it("throws when a system removes an undeclared sparse component", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Cooldown, { ready_at: 1 }); // host-side: not checked

		const tick = runOnce(
			world,
			base({
				name: "sparse_remover",
				fn(ctx) {
					ctx.removeSparse(e, Cooldown);
				}
			})
		);

		expect(tick).toThrow(/system 'sparse_remover'.*sparse component.*did not declare/);
	});

	it("throws when a system writes an undeclared sparse field", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Cooldown, { ready_at: 1 });

		const tick = runOnce(
			world,
			base({
				name: "sparse_field_writer",
				fn(ctx) {
					ctx.setField(e, Cooldown, "ready_at", 9);
				}
			})
		);

		expect(tick).toThrow(/system 'sparse_field_writer'.*sparse component.*did not declare/);
	});

	it("throws when a system reads an undeclared sparse field", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Cooldown, { ready_at: 1 });

		const tick = runOnce(
			world,
			base({
				name: "sparse_reader",
				fn(ctx) {
					ctx.getField(e, Cooldown, "ready_at");
				}
			})
		);

		expect(tick).toThrow(/system 'sparse_reader'.*sparse component.*did not declare/);
	});

	it("a declared write implicitly authorises reads of the same component", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Cooldown, { ready_at: 7 });

		let observed = -1;
		const tick = runOnce(
			world,
			base({
				// Only declares the write, must still be allowed to read it.
				name: "sparse_write_implies_read",
				writes: [Cooldown],
				fn(ctx) {
					observed = ctx.getField(e, Cooldown, "ready_at");
				}
			})
		);

		expect(tick).not.toThrow();
		expect(observed).toBe(7);
	});

	it("a reads-only declaration permits reads but still blocks writes", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Cooldown, { ready_at: 7 });

		const tick = runOnce(
			world,
			base({
				name: "sparse_read_only",
				reads: [Cooldown],
				fn(ctx) {
					ctx.getField(e, Cooldown, "ready_at"); // ok
					ctx.setField(e, Cooldown, "ready_at", 9); // not declared as write
				}
			})
		);

		expect(tick).toThrow(/system 'sparse_read_only'.*write.*sparse component.*did not declare/);
	});

	// contract: ACCESS-9
	it("hasSparse is a membership probe and is not access-checked", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();

		let seen = true;
		const tick = runOnce(
			world,
			base({
				name: "sparse_prober",
				fn(ctx) {
					seen = ctx.hasSparse(e, Cooldown); // undeclared, must not throw
				}
			})
		);

		expect(tick).not.toThrow();
		expect(seen).toBe(false);
	});
});

describe("Relation access validation", () => {
	it("throws when a system adds an undeclared relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();

		const tick = runOnce(
			world,
			base({
				name: "relation_adder",
				fn(ctx) {
					ctx.addRelation(a, Targets, b);
				}
			})
		);

		expect(tick).toThrow(/system 'relation_adder'.*relation.*did not declare/);
	});

	it("permits relation add and remove when declared in relationWrites", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();

		const tick = runOnce(
			world,
			base({
				name: "relation_writer",
				relationWrites: [Targets],
				fn(ctx) {
					ctx.addRelation(a, Targets, b);
					ctx.removeRelation(a, Targets, b);
				}
			})
		);

		expect(tick).not.toThrow();
	});

	it("throws when a system reads an undeclared relation via targetOf", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();
		world.relations.add(a, Targets, b); // host-side: not checked

		const tick = runOnce(
			world,
			base({
				name: "relation_reader",
				fn(ctx) {
					ctx.targetOf(a, Targets);
				}
			})
		);

		expect(tick).toThrow(/system 'relation_reader'.*relation.*did not declare/);
	});

	// contract: ACCESS-1
	it("a declared relationWrites implicitly authorises reads of the same relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();
		world.relations.add(a, Targets, b);

		let observed: number | undefined = -1;
		const tick = runOnce(
			world,
			base({
				name: "relation_write_implies_read",
				relationWrites: [Targets],
				fn(ctx) {
					observed = ctx.targetOf(a, Targets) as number | undefined;
				}
			})
		);

		expect(tick).not.toThrow();
		expect(observed).toBe(b);
	});

	// contract: ACCESS-9
	it("hasRelation is a membership probe and is not access-checked", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();

		let seen = true;
		const tick = runOnce(
			world,
			base({
				name: "relation_prober",
				fn(ctx) {
					seen = ctx.hasRelation(a, Targets); // undeclared, must not throw
				}
			})
		);

		expect(tick).not.toThrow();
		expect(seen).toBe(false);
	});
});

describe("Access id spaces are disjoint", () => {
	it("a dense write declaration does not authorise a same-numbered sparse component", () => {
		const world = ECS.create({ plugins: [relations()] });
		// First dense component and first sparse component both erase to numeric
		// id 0 in their respective spaces. A single merged set would wrongly let
		// the declared dense write authorise the sparse add.
		const Pos = world.registerComponent(["x"] as const);
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1 });

		const tick = runOnce(
			world,
			base({
				name: "dense_writer_touching_sparse",
				writes: [Pos], // dense id 0 declared...
				fn(ctx) {
					ctx.addSparse(e, Cooldown, { ready_at: 1 }); // ...sparse id 0 must still throw
				}
			})
		);

		expect(tick).toThrow(/sparse component.*did not declare/);
	});

	it("a sparse write declaration does not authorise a same-numbered relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();

		const tick = runOnce(
			world,
			base({
				name: "sparse_writer_touching_relation",
				writes: [Cooldown], // sparse id 0 declared...
				fn(ctx) {
					ctx.addRelation(a, Targets, b); // ...relation id 0 must still throw
				}
			})
		);

		expect(tick).toThrow(/relation.*did not declare/);
	});
});

describe("Sparse and relation access outside any system", () => {
	it("host-side sparse + relation mutations are never access-checked", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();

		// No active system → accessCheck is a no-op for all of these.
		expect(() => {
			world.addComponent(a, Cooldown, { ready_at: 3 });
			world.setField(a, Cooldown, "ready_at", 4);
			world.getField(a, Cooldown, "ready_at");
			world.removeComponent(a, Cooldown);
			world.relations.add(a, Targets, b);
			world.relations.targetOf(a, Targets);
			world.relations.remove(a, Targets, b);
		}).not.toThrow();
	});
});

describe("a question to the world itself, inside a system", () => {
	// contract: ACCESS-9
	it("needs no declaration either", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Cooldown = world.registerComponent(["ready_at"] as const, { storage: "sparse" });
		const Pos = world.registerComponent(["x"] as const);
		const Score = resourceKey<number>("Score");
		world.resources.register(Score, 1);
		const e = world.spawnBundle(Pos, Cooldown);
		let seen: boolean[] = [];
		const tick = runOnce(
			world,
			base({
				name: "world_prober",
				fn() {
					seen = [
						world.hasComponent(e, Pos),
						world.hasSparse(e, Cooldown),
						world.resources.has(Score)
					];
				}
			})
		);
		expect(tick).not.toThrow();
		expect(seen).toEqual([true, true, true]);
	});
});

describe("the access check after a startup", () => {
	// contract: ACCESS-3
	it("is over for the host, also after an onAdded hook that throws", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const e = world.spawnBundle(Pos({ x: 4 }));
		let bad = true;
		const system = base({
			name: "hooked",
			fn() {},
			onAdded() {
				if (bad) throw new Error("bad");
			}
		});
		world.addSystems(SCHEDULE.UPDATE, world.registerSystem(system));
		expect(() => world.startup()).toThrow("bad");
		expect(world.getField(e, Pos, "x")).toBe(4);
		bad = false;
		world.startup();
		expect(world.getField(e, Pos, "x")).toBe(4);
	});
});
