/**
 * SAFE-32: enabling an entity is a change of each component it holds, at every
 * grain. A reader skipped the entity while it was disabled, so the enable is
 * the first time that it can see an edit made in between.
 */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID } from "../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";
import { changeGrains, NOTHING } from "../fixtures/change_grains";

type World = ReturnType<typeof changeGrains>;

const WAYS: [string, (w: World, id: EntityID) => ReturnType<World["frame"]>][] = [
	["ecs.enable", ({ ecs, frame }, id) => (ecs.enable(id), frame())],
	["commands.enable", ({ frame }, id) => frame((ctx) => void ctx.commands.enable(id))],
	["the host queue", ({ queue, frame }, id) => (queue.enable(id), frame())],
	[
		"commands.enable with an early flush",
		({ frame }, id) =>
			frame((ctx) => {
				ctx.commands.enable(id);
				ctx.flush();
			})
	]
];

function holder(scan: boolean) {
	const w = changeGrains(scan);
	const spawn = (x: number) =>
		w.ecs.spawnBundle(w.P({ x, y: 0 }), w.Q({ v: 0 }), w.S({ s: 0, t: 0 }));
	const [a, e, b] = [spawn(1), spawn(2), spawn(3)];
	w.settle(a, e, b);
	const reported = {
		...NOTHING,
		changed: [a, e, b],
		archetypeSet: [a, e, b],
		rows: [e],
		entitySet: [e],
		otherSet: [e],
		sparseRows: [e],
		sparseSet: [e]
	};
	return { ...w, a, e, b, reported };
}

for (const scan of [false, true]) {
	describe(`enable is a change, drained from the ${scan ? "scan" : "list"}`, () => {
		it("control: setField is reported at every grain, one time", () => {
			const { ecs, P, Q, S, e, frame, reported } = holder(scan);
			ecs.setField(e, P, "x", 9);
			ecs.setField(e, Q, "v", 9);
			ecs.setField(e, S, "s", 9);
			expect(frame()).toEqual(reported);
			expect(frame()).toEqual(NOTHING);
		});

		for (const [name, enable] of WAYS) {
			// contract: CHANGE-12
			it(`${name} reports an edit made while the entity was disabled`, () => {
				const w = holder(scan);
				const { ecs, P, Q, S, e, frame, reported } = w;
				ecs.disable(e);
				frame();
				ecs.setField(e, P, "x", 9);
				ecs.setField(e, Q, "v", 9);
				ecs.setField(e, S, "s", 9);
				const hidden = frame();
				expect([hidden.rows, hidden.entitySet, hidden.sparseRows, hidden.sparseSet]).toEqual([
					[],
					[],
					[],
					[]
				]);
				frame();
				expect(enable(w, e)).toEqual(reported);
				expect(frame()).toEqual(NOTHING);
			});

			it(`${name} reports an entity that nobody edited`, () => {
				const w = holder(scan);
				w.ecs.disable(w.e);
				w.frame();
				w.frame();
				expect(enable(w, w.e)).toEqual(w.reported);
				expect(w.frame()).toEqual(NOTHING);
			});

			it(`${name} of an enabled entity reports nothing`, () => {
				const w = holder(scan);
				expect(enable(w, w.e)).toEqual(NOTHING);
			});

			// contract: CHANGE-12
			it(`${name} reports the sparse components of an entity with no dense one`, () => {
				const w = changeGrains(scan);
				const { ecs, P, S, frame } = w;
				const e = ecs.spawn();
				ecs.addComponent(e, S({ s: 1 }));
				w.settle(e);
				ecs.disable(e);
				frame();
				ecs.setField(e, S, "s", 9);
				expect(frame()).toEqual(NOTHING);
				expect(enable(w, e)).toEqual({ ...NOTHING, sparseRows: [e], sparseSet: [e] });
				expect(enable(w, e)).toEqual(NOTHING);
				const added = frame((ctx) => ctx.commands.add(e, P({ x: 1 })));
				expect(added).toEqual({ ...NOTHING, changed: [e], archetypeSet: [e], added: [e] });
			});
		}

		it("an edit and the enable in one frame are one report", () => {
			const { ecs, P, Q, S, e, frame, reported } = holder(scan);
			ecs.disable(e);
			frame();
			ecs.setField(e, P, "x", 9);
			ecs.setField(e, Q, "v", 9);
			ecs.setField(e, S, "s", 9);
			ecs.enable(e);
			expect(frame()).toEqual(reported);
			expect(frame()).toEqual(NOTHING);
		});

		it("an entity enabled and disabled again is not reported", () => {
			const { ecs, e, frame } = holder(scan);
			ecs.disable(e);
			frame();
			ecs.enable(e).disable(e);
			const seen = frame();
			expect([seen.rows, seen.entitySet, seen.sparseRows, seen.sparseSet]).toEqual([
				[],
				[],
				[],
				[]
			]);
		});

		it("a component added while the entity was disabled is reported on enable", () => {
			const w = changeGrains(scan);
			const { ecs, P, frame } = w;
			const e = ecs.spawn();
			w.settle(e);
			ecs.disable(e);
			ecs.addComponent(e, P({ x: 5 }));
			frame();
			frame();
			ecs.enable(e);
			expect(frame()).toEqual({
				...NOTHING,
				changed: [e],
				archetypeSet: [e],
				rows: [e],
				entitySet: [e]
			});
		});

		// contract: ROW-1
		it("many entities enabled in one frame are each reported one time", () => {
			const w = changeGrains(scan);
			const { ecs, P, frame } = w;
			const ids = Array.from({ length: 300 }, (_, i) => ecs.spawnBundle(P({ x: i })));
			w.settle(...ids);
			for (const id of ids) ecs.disable(id);
			frame();
			const enabled = ids.filter((_, i) => i % 3 !== 0);
			for (const id of enabled) ecs.enable(id);
			const seen = frame();
			expect(seen.entitySet).toEqual(enabled);
			expect(seen.rows).toEqual(enabled);
			expect(frame()).toEqual(NOTHING);
		});

		it("a transaction that throws takes the report back", () => {
			const { ecs, e, frame, undone, reported } = holder(scan);
			ecs.disable(e);
			frame();
			const hash = ecs.snapshots.stateHash();
			undone((ctx) => void ctx.commands.enable(e));
			expect([ecs.isDisabled(e), ecs.snapshots.stateHash()]).toEqual([true, hash]);
			expect(frame()).toEqual(NOTHING);
			ecs.enable(e);
			expect(frame()).toEqual(reported);
		});
	});
}

describe("enable with no row ticks in the world", () => {
	// contract: CHANGE-14
	it("changed() reports it, and the state hash does not change with a stamp", () => {
		const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
		const P = ecs.registerComponent({ x: "i32" });
		const Tag = ecs.registerTag();
		const e = ecs.spawnBundle(P({ x: 1 }));
		const tagged = ecs.spawnBundle(Tag);
		const q = ecs.query(P).changed(P);
		let seen = 0;
		const reader = ecs.registerSystem({
			reads: [P],
			writes: [],
			fn: () => q.forEachArchetype(() => void seen++)
		});
		ecs.addSystems(SCHEDULE.UPDATE, reader);
		ecs.startup();
		const frame = () => {
			seen = 0;
			ecs.update(0);
			return seen;
		};
		expect([frame(), frame()]).toEqual([1, 0]);
		ecs.disable(e).disable(tagged);
		expect([frame(), frame()]).toEqual([0, 0]);
		const disabled = ecs.snapshots.stateHash();
		ecs.enable(e).enable(tagged);
		const enabled = ecs.snapshots.stateHash();
		expect([frame(), frame()]).toEqual([1, 0]);
		ecs.disable(e).disable(tagged).enable(e).enable(tagged);
		const again = ecs.snapshots.stateHash();
		ecs.disable(e).disable(tagged);
		expect([again === enabled, ecs.snapshots.stateHash() === disabled]).toEqual([true, true]);
	});
});

for (const storage of ["dense", "sparse"] as const) {
	// contract: CHANGE-7
	it(`enable of an entity with a ${storage} tag fires no onSet for the tag`, () => {
		const ecs = ECS.create({ plugins: [observers()] });
		const Tag = storage === "sparse" ? ecs.registerTag({ storage }) : ecs.registerTag();
		const P = ecs.registerComponent({ x: "i32" });
		const fired: string[] = [];
		const access = { reads: [Tag, P] };
		ecs.observe(Tag, { granularity: "entity", access, onSet: () => void fired.push("tag") });
		ecs.observe(P, { granularity: "entity", access, onSet: () => void fired.push("control") });
		const e = ecs.spawnBundle(P({ x: 1 }));
		ecs.addComponent(e, Tag);
		ecs.startup();
		ecs.update(1 / 60);
		ecs.disable(e);
		ecs.update(1 / 60);
		fired.length = 0;
		ecs.enable(e);
		ecs.update(1 / 60);
		expect(fired).toEqual(["control"]);
	});
}
