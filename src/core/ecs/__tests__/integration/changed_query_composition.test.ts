// ChangedQuery is composable.
//
// `q.changed(...)` used to return a terminal `ChangedQuery` exposing only
// `forEachArchetype`, so refining after it (`q.changed(Pos).not(Dead)`) was
// impossible. You had to remember to refine before
// (`q.not(Dead).changed(Pos)`). ChangedQuery now mirrors the dense query
// verbs `and`, `not`, `or` and `optional`. Each refines the underlying
// query and re-wraps, so the order no longer matters and the result set is
// identical either way.
//
// Each test puts its entities in distinct archetypes and counts archetype visits,
// so a visit count directly reflects which archetypes the composed filter kept.
// A `Pos`-writer runs first (ordered before the detector) and bumps `Pos`'s
// changed-tick on every Pos archetype, so `changed(Pos)` sees them all.

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import { openAccess } from "../test_helpers";
import type { ComponentDef } from "../../component";
import type { ArchetypeView } from "../../archetype";
import type { SystemDescriptor } from "../../system";

/** Register a system that bumps `Pos`'s changed-tick on every archetype with Pos. */
function posWriter(world: ECS, Pos: ComponentDef): SystemDescriptor {
	const wq = world.query(Pos);
	return world.registerSystem({
		...openAccess([Pos]),
		fn() {
			for (const arch of wq.nonEmptyArchs()) arch.getColumnMut(Pos, "x", world.getChangeTick());
		}
	});
}

describe("ChangedQuery composition", () => {
	it(".not() after .changed() excludes the matching archetype", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);
		const Dead = world.registerComponent(["d"] as const);

		const live = world.spawn();
		world.addComponent(live, Pos, { x: 0 });
		world.addComponent(live, Vel, { vx: 0 });
		const dead = world.spawn();
		world.addComponent(dead, Pos, { x: 0 });
		world.addComponent(dead, Vel, { vx: 0 });
		world.addComponent(dead, Dead, { d: 0 });

		let base = 0;
		let filtered = 0;
		const dq = world.query(Pos, Vel);
		const writer = posWriter(world, Pos);
		const detector = world.registerSystem({
			...openAccess([Pos, Vel, Dead]),
			fn() {
				dq.changed(Pos).forEachArchetype(() => base++);
				dq.changed(Pos)
					.not(Dead)
					.forEachArchetype(() => filtered++);
			}
		});

		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);

		expect(base).toBe(2); // {Pos,Vel} and {Pos,Vel,Dead} both changed Pos
		expect(filtered).toBe(1); // .not(Dead) drops the {Pos,Vel,Dead} archetype
	});

	// contract: QUERY-5
	it("composing after changed() equals refining before it (order-independent)", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);
		const Dead = world.registerComponent(["d"] as const);

		const live = world.spawn();
		world.addComponent(live, Pos, { x: 0 });
		world.addComponent(live, Vel, { vx: 0 });
		const dead = world.spawn();
		world.addComponent(dead, Pos, { x: 0 });
		world.addComponent(dead, Vel, { vx: 0 });
		world.addComponent(dead, Dead, { d: 0 });

		let after = 0;
		let before = 0;
		const dq = world.query(Pos, Vel);
		const writer = posWriter(world, Pos);
		const detector = world.registerSystem({
			...openAccess([Pos, Vel, Dead]),
			fn() {
				dq.changed(Pos)
					.not(Dead)
					.forEachArchetype(() => after++); // refine AFTER changed()
				dq.not(Dead)
					.changed(Pos)
					.forEachArchetype(() => before++); // refine BEFORE changed()
			}
		});

		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);

		expect(after).toBe(before);
		expect(after).toBe(1);
	});

	// contract: QUERY-5
	it("a verb after changed() does not change which components are watched", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);
		const Dead = world.registerTag();
		world.spawnBundle(Pos({ x: 0 }), Vel({ vx: 0 }));
		const q = world.query(Pos);
		const all = world.query(Vel);
		const writer = world.registerSystem({
			...openAccess([Vel]),
			fn() {
				for (const arch of all.nonEmptyArchs()) arch.getColumnMut(Vel, "vx", world.getChangeTick());
			}
		});
		let hits: string[] = [];
		const detector = world.registerSystem({
			...openAccess([Pos, Vel, Dead]),
			fn() {
				hits = [];
				const changed = q.changed(Pos);
				changed.and(Vel).forEachArchetype(() => void hits.push("and"));
				changed.not(Dead).forEachArchetype(() => void hits.push("not"));
				changed.or(Vel).forEachArchetype(() => void hits.push("or"));
				changed.optional(Vel).forEachArchetype(() => void hits.push("optional"));
				all.changed(Vel).forEachArchetype(() => void hits.push("control"));
			}
		});
		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);
		expect(hits.length).toBe(5);
		world.update(1 / 60);
		expect(hits).toEqual(["control"]);
	});

	it(".and() after .changed() narrows the matched set", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);

		const bare = world.spawn();
		world.addComponent(bare, Pos, { x: 0 }); // {Pos}
		const moving = world.spawn();
		world.addComponent(moving, Pos, { x: 0 });
		world.addComponent(moving, Vel, { vx: 0 }); // {Pos,Vel}

		let base = 0;
		let narrowed = 0;
		const dq = world.query(Pos);
		const writer = posWriter(world, Pos);
		const detector = world.registerSystem({
			...openAccess([Pos, Vel]),
			fn() {
				dq.changed(Pos).forEachArchetype(() => base++);
				dq.changed(Pos)
					.and(Vel)
					.forEachArchetype(() => narrowed++);
			}
		});

		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);

		expect(base).toBe(2); // {Pos} and {Pos,Vel}
		expect(narrowed).toBe(1); // .and(Vel) keeps only {Pos,Vel}
	});

	it(".or() after .changed() keeps archetypes with at least one term", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);
		const Tag = world.registerComponent(["t"] as const);

		const bare = world.spawn();
		world.addComponent(bare, Pos, { x: 0 }); // {Pos}, neither Vel nor Tag
		const moving = world.spawn();
		world.addComponent(moving, Pos, { x: 0 });
		world.addComponent(moving, Vel, { vx: 0 }); // {Pos,Vel}
		const tagged = world.spawn();
		world.addComponent(tagged, Pos, { x: 0 });
		world.addComponent(tagged, Tag, { t: 0 }); // {Pos,Tag}

		let base = 0;
		let any = 0;
		const dq = world.query(Pos);
		const writer = posWriter(world, Pos);
		const detector = world.registerSystem({
			...openAccess([Pos, Vel, Tag]),
			fn() {
				dq.changed(Pos).forEachArchetype(() => base++);
				dq.changed(Pos)
					.or(Vel, Tag)
					.forEachArchetype(() => any++);
			}
		});

		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);

		expect(base).toBe(3); // {Pos}, {Pos,Vel}, {Pos,Tag}
		expect(any).toBe(2); // .or(Vel, Tag) keeps {Pos,Vel} and {Pos,Tag}, drops {Pos}
	});

	it(".optional() carries the optional scope into the changed loop", () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const Vel = world.registerComponent(["vx"] as const);

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0 });
		world.addComponent(e, Vel, { vx: 7 });

		let sawVel = 0;
		const dq = world.query(Pos);
		const writer = posWriter(world, Pos);
		const detector = world.registerSystem({
			...openAccess([Pos, Vel]),
			fn() {
				// `getOptionalColumnRead` throws in __DEV__ unless `.optional(Vel)`
				// declared it, so reaching it without throwing proves the optional
				// scope carried through the composed ChangedQuery's forEachArchetype.
				dq.changed(Pos)
					.optional(Vel)
					.forEachArchetype((arch: ArchetypeView) => {
						const vx = arch.getOptionalColumnRead(Vel, "vx");
						if (vx !== undefined) sawVel += vx[0];
					});
			}
		});

		world.addSystems(SCHEDULE.UPDATE, writer, { system: detector, ordering: { after: [writer] } });
		world.startup();
		world.update(1 / 60);

		expect(sawVel).toBe(7);
	});
});
