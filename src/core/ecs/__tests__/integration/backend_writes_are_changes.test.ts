/**
 * SAFE-81: the schedule reports a compute backend pass as it reports a worker
 * pass. Every row of each declared write counts as changed, at every grain.
 */
import { describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	type BackendSystemHandle,
	type ComponentDef,
	type EntityID
} from "../../index";
import { changeGrains, NOTHING } from "../fixtures/change_grains";

const HANDLE = 1 as unknown as BackendSystemHandle;

function backed(
	scan: boolean,
	writes: (w: ReturnType<typeof changeGrains>) => ComponentDef<any>[]
) {
	const w = changeGrains(scan);
	const { ecs, P, Q, S } = w;
	const both = ecs.spawnBundle(P({ x: 1 }), Q({ v: 1 }), S({ s: 1 }));
	const alone = ecs.spawnBundle(P({ x: 2 }));
	const other = ecs.spawnBundle(Q({ v: 3 }), S({ s: 3 }));
	const off = ecs.spawnBundle(P({ x: 4 }), S({ s: 4 }));
	ecs.disable(off);
	let on = false;
	let run = () => {};
	ecs.attachBackend({ setLayout: () => {}, run: () => run() });
	const system = ecs.registerSystem({
		reads: [],
		writes: writes(w),
		name: "backend",
		backendHandle: HANDLE
	});
	ecs.addSystems(SCHEDULE.UPDATE, {
		system,
		runIf: { name: "on", evaluate: () => on }
	});
	w.settle(both, alone, other, off);
	const pass = (body: () => void = () => {}) => {
		on = true;
		run = body;
		try {
			return w.frame();
		} finally {
			on = false;
		}
	};
	return { ...w, both, alone, other, off, pass };
}

for (const scan of [false, true]) {
	describe(`a backend pass is a change, ${scan ? "with" : "without"} a scan in the frame`, () => {
		// contract: BACKEND-3, CHANGE-10
		it("reports each enabled row of a dense write, one time", () => {
			const { both, alone, pass, frame } = backed(scan, (w) => [w.P]);
			const ids = [both, alone];
			const report = { ...NOTHING, changed: ids, archetypeSet: ids, rows: ids, entitySet: ids };
			expect(pass()).toEqual(report);
			expect(frame()).toEqual(NOTHING);
		});

		it("reports each enabled member of a sparse write", () => {
			const { both, other, pass, frame } = backed(scan, (w) => [w.S]);
			const ids = [both, other];
			expect(pass()).toEqual({ ...NOTHING, sparseRows: ids, sparseSet: ids });
			expect(frame()).toEqual(NOTHING);
		});

		it("reports every declared write, and nothing that is not declared", () => {
			const { both, other, pass } = backed(scan, (w) => [w.Q, w.S]);
			const ids = [both, other];
			expect(pass()).toEqual({ ...NOTHING, otherSet: ids, sparseRows: ids, sparseSet: ids });
			const none = backed(scan, () => []);
			expect(none.pass()).toEqual(NOTHING);
		});

		// contract: BACKEND-3
		it("reports what a pass wrote before it threw", () => {
			const { ecs, P, both, alone, other, take, pass, frame } = backed(scan, (w) => [w.P, w.S]);
			expect(() =>
				pass(() => {
					ecs.query(P).forEachArchetype((arch) => {
						(arch.getColumnRead(P, "x") as Int32Array)[0] = 50;
					});
					throw new Error("backend fault");
				})
			).toThrow("backend fault");
			take();
			const ids = [both, alone];
			expect([ecs.getField(both, P, "x"), ecs.getField(alone, P, "x")]).toEqual([50, 50]);
			expect(frame()).toEqual({
				...NOTHING,
				changed: ids,
				archetypeSet: ids,
				rows: ids,
				entitySet: ids,
				sparseRows: [both, other],
				sparseSet: [both, other]
			});
			expect(frame()).toEqual(NOTHING);
		});

		it("a disabled row waits for the enable", () => {
			const { ecs, off, pass, frame } = backed(scan, (w) => [w.P, w.S]);
			const seen = pass();
			expect([...seen.rows, ...seen.entitySet, ...seen.sparseSet]).not.toContain(off);
			ecs.enable(off);
			const after = frame();
			expect([after.rows, after.entitySet, after.sparseSet]).toEqual([[off], [off], [off]]);
		});
	});
}

describe("a backend pass on a component with no row ticks", () => {
	function run(withBackend: boolean) {
		const ecs = ECS.create();
		const P = ecs.registerComponent({ x: "i32" });
		const Tag = ecs.registerTag();
		const seen: EntityID[][] = [];
		const e = ecs.spawnBundle(P({ x: 1 }), Tag);
		const q = ecs.query(P);
		const move = () => {
			q.forEachColumns((cols, count) => {
				const { x } = withBackend ? (cols.read(P) as { x: Int32Array }) : cols.mut(P);
				for (let i = 0; i < count; i++) x[i]++;
			});
		};
		if (withBackend) ecs.attachBackend({ setLayout: () => {}, run: move });
		const mover = ecs.registerSystem({
			reads: [],
			writes: [P, Tag],
			fn: move,
			backendHandle: HANDLE
		});
		const reader = ecs.registerSystem({
			reads: [P],
			writes: [],
			fn: () => {
				const ids: EntityID[] = [];
				q.changed(P).forEachArchetype((arch) => void ids.push(arch.entityIds[0]));
				seen.push(ids);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, mover, reader);
		ecs.startup();
		for (let i = 0; i < 3; i++) ecs.update(0);
		return { seen, x: ecs.getField(e, P, "x"), e };
	}
	it("changed() gives the same frames with a backend as with fn", () => {
		const { seen, x, e } = run(false);
		expect([seen, x]).toEqual([[[e], [e], [e]], 4]);
		expect(run(true)).toEqual({ seen, x, e });
	});
});

describe("a backend pass that declares a tag among its writes", () => {
	// contract: CHANGE-7
	it("is no change of the tag, dense or sparse", () => {
		const ecs = new ECS();
		const T = ecs.registerTag();
		const U = ecs.registerTag({ storage: "sparse" });
		const P = ecs.registerComponent({ x: "i32" });
		const S = ecs.registerComponent({ s: "i32" }, { storage: "sparse" });
		const e = ecs.spawnBundle(P({ x: 1 }), S({ s: 1 }), T, U);
		ecs.trackRows(U);
		ecs.trackRows(S);
		ecs.attachBackend({ setLayout: () => {}, run: () => {} });
		const pass = ecs.registerSystem({
			reads: [],
			writes: [T, U, P, S],
			fn: () => {},
			backendHandle: HANDLE
		});
		const seen: boolean[][] = [];
		const queries = [T, P].map((def) => ecs.query(def).changed(def));
		const reader = ecs.registerSystem({
			reads: [T, U, P, S],
			writes: [],
			fn: (ctx) => {
				const dense = queries.map((q) => {
					let hit = false;
					q.forEachArchetype(() => void (hit = true));
					return hit;
				});
				seen.push([...dense, ctx.sparseChanged(U, e), ctx.sparseChanged(S, e)]);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, pass, reader);
		ecs.startup();
		for (let i = 0; i < 3; i++) ecs.update(1 / 60);
		expect(seen.slice(1)).toEqual([
			[false, true, false, true],
			[false, true, false, true]
		]);
	});
});
