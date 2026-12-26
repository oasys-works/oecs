/** ACC-2 without row ticks, SAFE-122 and SAFE-123. */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, installHostCommands } from "../../index";
import type { SystemContext } from "../../index";
import { observers } from "../../../../plugins/observers";

function world() {
	const ecs = ECS.create({ plugins: [observers()] });
	const P = ecs.registerComponent({ x: "i32" });
	const Tag = ecs.registerTag();
	return { ecs, P, Tag };
}

describe("ACC-2 markChanged on a component without row ticks", () => {
	it("is seen by changed() and the archetype onSet, one time, as setField is", () => {
		const { ecs, P } = world();
		const e = ecs.spawnBundle(P({ x: 1 }));
		let sets = 0;
		ecs.observe(P, { access: { reads: [P] }, onSet: () => void sets++ });
		const seen: number[][] = [];
		let act: (ctx: SystemContext) => void = () => {};
		const writer = ecs.registerSystem({ reads: [], writes: [P], fn: (ctx) => act(ctx) });
		const reader = ecs.registerSystem({
			reads: [P],
			writes: [],
			fn: () => {
				let n = 0;
				ecs
					.query(P)
					.changed(P)
					.forEachArchetype(() => void n++);
				seen.push([n, sets]);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, writer);
		ecs.addSystems(SCHEDULE.POST_UPDATE, reader);
		ecs.startup();
		ecs.update(0);
		const frame = (fn: typeof act = () => {}) => {
			act = fn;
			seen.length = 0;
			sets = 0;
			ecs.update(0);
			return [seen[0][0], sets];
		};
		frame();
		const set = frame((ctx) => ctx.setField(e, P, "x", 2));
		expect(set).toEqual([1, 1]);
		expect(frame((ctx) => ctx.markChanged(e, P))).toEqual(set);
		expect(frame()).toEqual([0, 0]);
	});

	// contract: CHANGE-7
	it("records nothing for a tag, a dead entity or one without the component", () => {
		const { ecs, P, Tag } = world();
		const e = ecs.spawnBundle(P({ x: 1 }), Tag);
		const bare = ecs.spawn();
		const dead = ecs.spawnBundle(P({ x: 1 }));
		ecs.despawn(dead);
		const seen: number[] = [];
		let mark = false;
		const system = ecs.registerSystem({
			reads: [],
			writes: [P, Tag],
			fn: (ctx) => {
				if (!mark) return;
				ctx.markChanged(e, Tag);
				ctx.markChanged(bare, P);
				ctx.markChanged(dead, P);
			}
		});
		const reader = ecs.registerSystem({
			reads: [P, Tag],
			writes: [],
			fn: () => {
				let n = 0;
				const count = () => void n++;
				ecs.query(P).changed(P).forEachArchetype(count);
				ecs.query(Tag).changed(Tag).forEachArchetype(count);
				seen.push(n);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, system);
		ecs.addSystems(SCHEDULE.POST_UPDATE, reader);
		ecs.startup();
		ecs.update(0);
		mark = true;
		ecs.update(0);
		expect(seen).toEqual([1, 0]);
	});
});

describe("SAFE-122 a column taken after a flush in the loop", () => {
	for (const changed of [false, true])
		for (const how of ["mut", "ticksMut"] as const)
			// contract: CHANGE-6
			it(`cols.${how} in ${changed ? "changed()" : "a plain walk"} reaches the observer of that flush`, () => {
				const { ecs, P, Tag } = world();
				if (how === "ticksMut") ecs.trackRows(P);
				const e = ecs.spawnBundle(P({ x: 0 }));
				const other = ecs.spawn();
				const seen: number[] = [];
				const all = ecs.query(P);
				const moved = all.changed(P);
				ecs.observe(Tag, {
					access: { reads: [P, Tag] },
					onAdd: () => {
						let n = 0;
						moved.forEachArchetype(() => void n++);
						seen.push(n);
					}
				});
				let step = 0;
				const system = ecs.registerSystem({
					exclusive: true,
					reads: [],
					writes: [P, Tag],
					fn: (ctx: SystemContext) => {
						if (step === 1) {
							ctx.setField(e, P, "x", 1);
							(changed ? moved : all).forEachColumns((cols) => {
								ctx.commands.add(other, Tag);
								ctx.flush();
								if (how === "mut") cols.mut(P).x[0] = 9;
								else cols.ticksMut(P)[0] = cols.tick;
							});
						}
						if (step === 2) ctx.commands.remove(other, Tag);
						if (step === 3) ctx.commands.add(other, Tag);
					}
				});
				ecs.addSystems(SCHEDULE.UPDATE, system);
				ecs.startup();
				for (; step < 4; step++) ecs.update(0);
				expect(seen).toEqual([1, 1]);
			});
});

describe("SAFE-123 an archetype whose last enabled entity is gone", () => {
	const visits = (left: "despawn" | "queued despawn" | "remove" | "add") => {
		const { ecs, P, Tag } = world();
		const Other = ecs.registerTag();
		const a = ecs.spawnBundle(P({ x: 1 }), Other);
		ecs.disable(ecs.spawnBundle(P({ x: 2 }), Other));
		const q = ecs.query(P, Other).not(Tag);
		const walk = () => {
			let [archetypes, columns, some, changed, changedColumns] = [0, 0, 0, 0, 0];
			q.forEachArchetype(() => void archetypes++);
			q.forEachColumns(() => void columns++);
			q.some(() => (some++, false));
			q.changed(P).forEachArchetype(() => void changed++);
			q.changed(P).forEachColumns(() => void changedColumns++);
			return [archetypes, columns, some, changed, changedColumns];
		};
		expect(walk()).toEqual([1, 1, 1, 1, 1]);
		if (left === "despawn") ecs.despawn(a);
		if (left === "queued despawn") {
			installHostCommands(ecs).despawn(a);
			ecs.startup();
			ecs.update(0);
		}
		if (left === "remove") ecs.removeComponent(a, Other);
		if (left === "add") ecs.addComponent(a, Tag);
		let all = 0;
		q.includeDisabled().forEachArchetype((arch) => void (all += arch.entityCount));
		expect(all).toBe(1);
		return walk();
	};
	for (const left of ["despawn", "queued despawn", "remove", "add"] as const)
		it(`is not visited after a ${left}`, () => {
			expect(visits(left)).toEqual([0, 0, 0, 0, 0]);
		});
});
