/** ACC-2: on a component with row ticks, `changed()` sees `ctx.markChanged` too. */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE } from "../../index";
import { changeGrains, NOTHING } from "../fixtures/change_grains";

for (const scan of [false, true]) {
	describe(`markChanged, drained from the ${scan ? "scan" : "list"}`, () => {
		// contract: CHANGE-14
		it("is seen at every grain, one time, as setField is", () => {
			const w = changeGrains(scan);
			const { ecs, P, Q, frame } = w;
			const e = ecs.spawnBundle(P({ x: 1 }));
			const near = ecs.spawnBundle(P({ x: 2 }));
			const apart = ecs.spawnBundle(P({ x: 3 }), Q({ v: 3 }));
			w.settle(e, near, apart);
			const report = {
				...NOTHING,
				changed: [e, near],
				archetypeSet: [e, near],
				rows: [e],
				entitySet: [e]
			};
			expect(frame((ctx) => ctx.setField(e, P, "x", 5))).toEqual(report);
			expect(frame((ctx) => ctx.markChanged(e, P))).toEqual(report);
			expect(frame()).toEqual(NOTHING);
		});

		it("fires one time for each of many entities, and beside setField", () => {
			const w = changeGrains(scan);
			const { ecs, P, frame } = w;
			const ids = Array.from({ length: 300 }, (_, i) => ecs.spawnBundle(P({ x: i })));
			w.settle(...ids);
			const seen = frame((ctx) => {
				for (const id of ids) ctx.markChanged(id, P);
				for (const id of ids) ctx.setField(id, P, "x", 1);
				for (const id of ids) ctx.markChanged(id, P);
			});
			expect(seen.entitySet).toEqual(ids);
			expect(seen.rows).toEqual(ids);
			expect(frame()).toEqual(NOTHING);
		});

		it("records nothing for an entity that lacks the component, or is disabled", () => {
			const w = changeGrains(scan);
			const { ecs, P, Q, frame } = w;
			const without = ecs.spawnBundle(Q({ v: 1 }));
			const off = ecs.spawnBundle(P({ x: 1 }));
			ecs.disable(off);
			w.settle(without, off);
			const seen = frame((ctx) => {
				ctx.markChanged(without, P);
				ctx.markChanged(off, P);
			});
			expect(seen).toEqual(NOTHING);
		});

		it("survives a move after the mark", () => {
			const w = changeGrains(scan);
			const { ecs, P, Q, frame } = w;
			const e = ecs.spawnBundle(P({ x: 1 }));
			w.settle(e);
			const seen = frame((ctx) => {
				ctx.markChanged(e, P);
				ctx.commands.add(e, Q({ v: 1 }));
			});
			expect([seen.changed, seen.rows, seen.entitySet]).toEqual([[e], [e], [e]]);
		});
	});
}

describe("markChanged on a sparse component", () => {
	it("is seen by sparseChanged and the entity onSet, one time, as setField is", () => {
		const w = changeGrains();
		const { ecs, S, frame } = w;
		const e = ecs.spawnBundle(S({ s: 1 }));
		const other = ecs.spawnBundle(S({ s: 2 }));
		w.settle(e, other);
		const report = { ...NOTHING, sparseRows: [e], sparseSet: [e] };
		expect(frame((ctx) => ctx.setField(e, S, "s", 5))).toEqual(report);
		expect(frame((ctx) => ctx.markChanged(e, S))).toEqual(report);
		expect(frame()).toEqual(NOTHING);
		expect(
			frame((ctx) => {
				ctx.markChanged(e, S);
				ctx.setField(e, S, "s", 6);
				ctx.markChanged(e, S);
			})
		).toEqual(report);
		expect(ecs.getField(e, S, "s")).toBe(6);
	});

	it("records nothing for an entity that is dead, disabled or no member", () => {
		const w = changeGrains();
		const { ecs, P, S, frame } = w;
		const without = ecs.spawnBundle(P({ x: 1 }));
		const off = ecs.spawnBundle(S({ s: 1 }));
		const dead = ecs.spawnBundle(S({ s: 1 }));
		ecs.disable(off).despawn(dead);
		const reused = ecs.spawnBundle(S({ s: 1 }));
		expect((reused as number) & 0xfffff).toBe((dead as number) & 0xfffff);
		w.settle(without, off, reused);
		const seen = frame((ctx) => {
			ctx.markChanged(without, S);
			ctx.markChanged(off, S);
			ctx.markChanged(dead, S);
		});
		expect(seen).toEqual(NOTHING);
	});

	// contract: CHANGE-7
	it("needs no dense component with row ticks, and does nothing without row ticks", () => {
		const ecs = ECS.create();
		const S = ecs.registerComponent({ s: "i32" }, { storage: "sparse" });
		const Plain = ecs.registerComponent({ s: "i32" }, { storage: "sparse" });
		const Tag = ecs.registerTag({ storage: "sparse" });
		ecs.trackRows(S);
		ecs.trackRows(Tag);
		const e = ecs.spawnBundle(S({ s: 1 }), Plain({ s: 1 }), Tag);
		const seen: boolean[][] = [];
		let mark = false;
		const marker = ecs.registerSystem({
			reads: [],
			writes: [S, Plain, Tag],
			fn: (ctx) => {
				if (!mark) return;
				ctx.markChanged(e, S);
				ctx.markChanged(e, Plain);
				ctx.markChanged(e, Tag);
			}
		});
		const reader = ecs.registerSystem({
			reads: [S, Tag],
			writes: [],
			fn: (ctx) => void seen.push([ctx.sparseChanged(S, e), ctx.sparseChanged(Tag, e)])
		});
		ecs.addSystems(SCHEDULE.UPDATE, marker);
		ecs.addSystems(SCHEDULE.POST_UPDATE, reader);
		ecs.startup();
		ecs.update(0);
		seen.length = 0;
		mark = true;
		ecs.update(0);
		mark = false;
		ecs.update(0);
		expect(seen).toEqual([
			[true, false],
			[false, false]
		]);
	});
});
