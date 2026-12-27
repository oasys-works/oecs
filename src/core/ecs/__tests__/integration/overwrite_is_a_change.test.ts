/**
 * SAFE-33: a call that adds a component the entity already holds replaces its
 * value, so every grain reports it as it reports `setField`. A component that
 * is new on the entity stays with `onAdd`.
 */
import { describe, expect, it } from "vitest";
import type { EntityID } from "../../index";
import { changeGrains, NOTHING, type Seen } from "../fixtures/change_grains";

type World = ReturnType<typeof changeGrains>;
type Write = (w: World, id: EntityID) => Seen;

const DENSE: [string, Write][] = [
	["control: setField", ({ ecs, P, frame }, id) => (ecs.setField(id, P, "x", 9), frame())],
	["addComponent", ({ ecs, P, frame }, id) => (ecs.addComponent(id, P({ x: 9 })), frame())],
	[
		"addComponent with values",
		({ ecs, P, frame }, id) => (ecs.addComponent(id, P, { x: 9, y: 0 }), frame())
	],
	["addComponents", ({ ecs, P, frame }, id) => (ecs.addComponents(id, P({ x: 9 })), frame())],
	["commands.add", ({ P, frame }, id) => frame((ctx) => ctx.commands.add(id, P({ x: 9 })))],
	["the host queue", ({ P, queue, frame }, id) => (queue.add(id, P, { x: 9, y: 0 }), frame())]
];

const DENSE_WITH_A_MOVE: [string, Write][] = [
	[
		"addComponents",
		({ ecs, P, Q, frame }, id) => (ecs.addComponents(id, Q({ v: 1 }), P({ x: 9 })), frame())
	],
	[
		"commands.add, the new one first",
		({ P, Q, frame }, id) =>
			frame((ctx) => {
				ctx.commands.add(id, Q({ v: 1 }));
				ctx.commands.add(id, P({ x: 9 }));
			})
	],
	[
		"commands.add, the new one last",
		({ P, Q, frame }, id) =>
			frame((ctx) => {
				ctx.commands.add(id, P({ x: 9 }));
				ctx.commands.add(id, Q({ v: 1 }));
			})
	]
];

const SPARSE: [string, Write][] = [
	["control: setField", ({ ecs, S, frame }, id) => (ecs.setField(id, S, "s", 9), frame())],
	["addComponent", ({ ecs, S, frame }, id) => (ecs.addComponent(id, S({ s: 9 })), frame())],
	["addComponents", ({ ecs, S, frame }, id) => (ecs.addComponents(id, S({ s: 9 })), frame())],
	["ctx.addSparse", ({ S, frame }, id) => frame((ctx) => ctx.addSparse(id, S, { s: 9, t: 0 }))],
	["commands.add", ({ S, frame }, id) => frame((ctx) => ctx.commands.add(id, S({ s: 9 })))],
	["the host queue", ({ S, queue, frame }, id) => (queue.add(id, S, { s: 9, t: 0 }), frame())]
];

for (const scan of [false, true]) {
	describe(`an overwrite is a change, drained from the ${scan ? "scan" : "list"}`, () => {
		function pair() {
			const w = changeGrains(scan);
			const e = w.ecs.spawnBundle(w.P({ x: 1 }), w.S({ s: 1 }));
			const other = w.ecs.spawnBundle(w.P({ x: 2 }), w.S({ s: 2 }));
			w.settle(e, other);
			return { ...w, e, other };
		}

		for (const [name, write] of DENSE) {
			// contract: CHANGE-11
			it(`${name} over a dense component`, () => {
				const w = pair();
				const { ecs, P, e, other, frame } = w;
				expect(write(w, e)).toEqual({
					...NOTHING,
					changed: [e, other],
					archetypeSet: [e, other],
					rows: [e],
					entitySet: [e]
				});
				expect(ecs.getField(e, P, "x")).toBe(9);
				expect(frame()).toEqual(NOTHING);
			});
		}

		for (const [name, write] of DENSE_WITH_A_MOVE) {
			// contract: CHANGE-11
			it(`${name}: one component replaced and one new`, () => {
				const w = pair();
				const { ecs, P, e, frame } = w;
				expect(write(w, e)).toEqual({
					...NOTHING,
					changed: [e],
					archetypeSet: [e],
					rows: [e],
					entitySet: [e]
				});
				expect(ecs.getField(e, P, "x")).toBe(9);
				expect(frame()).toEqual(NOTHING);
			});
		}

		for (const [name, write] of SPARSE) {
			// contract: CHANGE-11
			it(`${name} over a sparse component`, () => {
				const w = pair();
				const { ecs, S, e, frame } = w;
				expect(write(w, e)).toEqual({ ...NOTHING, sparseRows: [e], sparseSet: [e] });
				expect(ecs.getField(e, S, "s")).toBe(9);
				expect(frame()).toEqual(NOTHING);
			});
		}

		// contract: CHANGE-11
		it("addComponents over a dense and a sparse component, with a new one", () => {
			const { ecs, P, Q, S, e, frame } = pair();
			ecs.addComponents(e, P({ x: 9 }), S({ s: 9 }), Q({ v: 1 }));
			expect(frame()).toEqual({
				...NOTHING,
				changed: [e],
				archetypeSet: [e],
				rows: [e],
				entitySet: [e],
				sparseRows: [e],
				sparseSet: [e]
			});
		});

		// contract: CHANGE-11
		it("a new component goes to onAdd and not to the row grain", () => {
			const w = changeGrains(scan);
			const { ecs, P, Q, S, frame } = w;
			const ids = Array.from({ length: 4 }, () => ecs.spawnBundle(Q({ v: 0 })));
			w.settle(...ids);
			ecs.addComponent(ids[0], P({ x: 1 })).addComponent(ids[0], S({ s: 1 }));
			ecs.addComponents(ids[1], P({ x: 1 }), P({ x: 2 }), S({ s: 1 }), S({ s: 2 }));
			w.queue.add(ids[2], P, { x: 1, y: 1 }).add(ids[2], S, { s: 1, t: 1 });
			const seen = frame((ctx) => {
				ctx.commands.add(ids[3], P({ x: 1 }));
				ctx.commands.add(ids[3], S({ s: 1 }));
			});
			expect(seen).toEqual({
				...NOTHING,
				changed: ids,
				archetypeSet: ids,
				added: [ids[2], ids[3]]
			});
			expect(frame()).toEqual(NOTHING);
		});

		// contract: DEFER-7
		it("a remove and an add in one flush make a new component", () => {
			const { P, S, e, other, frame } = pair();
			const seen = frame((ctx) => {
				ctx.commands
					.add(e, P({ x: 7 }))
					.remove(e, P)
					.add(e, P({ x: 8 }));
				ctx.commands
					.add(e, S({ s: 7 }))
					.remove(e, S)
					.add(e, S({ s: 8 }));
			});
			expect(seen).toEqual({
				...NOTHING,
				changed: [e, other],
				archetypeSet: [e, other],
				added: [e]
			});
		});

		// contract: DEFER-7
		it("a remove and one add of a single component make a new component", () => {
			const { P, S, e, other, frame } = pair();
			const dense = frame((ctx) => ctx.commands.remove(e, P).add(e, P({ x: 8 })));
			expect(dense).toEqual({
				...NOTHING,
				changed: [e, other],
				archetypeSet: [e, other],
				added: [e]
			});
			expect(frame((ctx) => ctx.commands.remove(e, S).add(e, S({ s: 8 })))).toEqual(NOTHING);
		});

		// contract: DEFER-7
		it("a second add after that remove replaces the new value", () => {
			const { ecs, P, S, e, other, frame } = pair();
			const seen = frame((ctx) => {
				ctx.commands
					.remove(e, P)
					.add(e, P({ x: 7 }))
					.add(e, P({ x: 8 }));
				ctx.commands
					.remove(e, S)
					.add(e, S({ s: 7 }))
					.add(e, S({ s: 8 }));
				ctx.commands.add(other, P({ x: 9 }));
			});
			expect([seen.rows, seen.entitySet]).toEqual([
				[e, other],
				[e, other]
			]);
			expect([seen.sparseRows, seen.sparseSet, seen.added]).toEqual([[e], [e], [e]]);
			expect([ecs.getField(e, P, "x"), ecs.getField(e, S, "s")]).toEqual([8, 8]);
		});

		// contract: DEFER-7
		it("a flush without a remove forgets the one before it", () => {
			const { P, e, frame } = pair();
			frame((ctx) => {
				ctx.commands.remove(e, P).add(e, P({ x: 7 }));
				ctx.flush();
				ctx.commands.add(e, P({ x: 8 }));
			});
			const seen = frame((ctx) => ctx.commands.add(e, P({ x: 9 })));
			expect([seen.rows, seen.entitySet]).toEqual([[e], [e]]);
		});

		it("an overwrite of a disabled entity waits for the enable", () => {
			const { ecs, P, S, e, frame } = pair();
			ecs.disable(e);
			frame();
			ecs.addComponents(e, P({ x: 9 }), S({ s: 9 }));
			const hidden = frame();
			expect([hidden.rows, hidden.entitySet, hidden.sparseSet]).toEqual([[], [], []]);
			ecs.enable(e);
			const seen = frame();
			expect([seen.rows, seen.entitySet, seen.sparseRows, seen.sparseSet]).toEqual([
				[e],
				[e],
				[e],
				[e]
			]);
		});

		it("values that throw report nothing", () => {
			const { ecs, P, S, e, frame } = pair();
			const bad = {
				get x(): number {
					throw new Error("no value");
				},
				y: 0
			};
			expect(() => ecs.addComponent(e, P, bad)).toThrow("no value");
			const badSparse = {
				s: 1,
				get t(): number {
					throw new Error("no value");
				}
			};
			expect(() => ecs.addComponent(e, S, badSparse)).toThrow("no value");
			expect(frame()).toEqual(NOTHING);
		});

		it("a transaction that throws takes the report back", () => {
			const { ecs, P, S, e, frame, undone } = pair();
			const hash = ecs.snapshots.stateHash();
			undone((ctx) => ctx.commands.add(e, P({ x: 9 })).add(e, S({ s: 9 })));
			expect(ecs.snapshots.stateHash()).toBe(hash);
			expect(frame()).toEqual(NOTHING);
		});
	});
}
