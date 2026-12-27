/**
 * The bits of the slots that a walk by slot reads: when a sparse component has them, and
 * that they name its members after every kind of change.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SparseComponentDef } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { SparseComponentStore } from "../../sparse_store";
import type { Query } from "../../query";
import type { Store } from "../../store";

const slotOf = (e: EntityID): number => (e as number) & 0xfffff;

const storeOf = (ecs: ECS<any>): Store => (ecs as unknown as { _store: Store })._store;

const storesOf = (ecs: ECS<any>): readonly SparseComponentStore[] =>
	(storeOf(ecs) as unknown as { _sparseStores: SparseComponentStore[] })._sparseStores;

const bitsOf = (store: SparseComponentStore): Int32Array =>
	(store as unknown as { _bits: Int32Array })._bits;

function walk(q: Query<any>): EntityID[] {
	const out: EntityID[] = [];
	q.forEachEntity((e) => void out.push(e));
	return out;
}

function walkIds(q: Query<any>): EntityID[] {
	const out: EntityID[] = [];
	q.forEachIds((ids, count) => {
		for (let i = 0; i < count; i++) out.push(ids[i] as EntityID);
	});
	return out;
}

function rng(seed: number): (n: number) => number {
	let s = seed | 0;
	return (n) => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
}

function world() {
	const ecs = ECS.create({ plugins: [snapshots()], deterministic: true });
	const [A, B, C] = [0, 1, 2].map(() => ecs.registerTag({ storage: "sparse" }));
	return { ecs, A, B, C };
}

afterEach(() => void vi.restoreAllMocks());

describe("the bits of the slots", () => {
	// contract: SPARSE-9
	it("has no bits until a walk by slot needs them", () => {
		const { ecs, A, B, C } = world();
		const ids = Array.from({ length: 100 }, () => ecs.spawn());
		for (const e of ids) for (const def of [A, B, C]) ecs.addComponent(e, def);
		walk(ecs.query().and(A));
		walk(ecs.query().not(B));
		expect(storesOf(ecs).map((store) => bitsOf(store).length)).toEqual([0, 0, 0]);
		expect(walk(ecs.query().and(A, B))).toEqual(ids);
		expect(storesOf(ecs).map((store) => bitsOf(store).length)).toEqual([4, 4, 0]);
	});

	// contract: SPARSE-9
	it("are made once, and again after a restore", () => {
		const { ecs, A, B } = world();
		const ids = Array.from({ length: 100 }, () => ecs.spawn());
		for (const e of ids) for (const def of [A, B]) ecs.addComponent(e, def);
		const made = vi.spyOn(
			SparseComponentStore.prototype as unknown as { _makeBits: () => void },
			"_makeBits"
		);
		const q = ecs.query().and(A, B);
		for (let i = 0; i < 10; i++) {
			ecs.removeComponent(ids[i], i % 2 ? A : B);
			expect(walk(q)).toEqual(ids.slice(i + 1));
		}
		expect(made).toHaveBeenCalledTimes(2);
		ecs.snapshots.restore(ecs.snapshots.capture());
		expect(made).toHaveBeenCalledTimes(2);
		expect(walk(q)).toEqual(ids.slice(10));
		expect(walk(q)).toEqual(ids.slice(10));
		expect(made).toHaveBeenCalledTimes(4);
	});

	// contract: SPARSE-9
	it("gives nothing that a restore inside the walk took away", () => {
		const { ecs, A, B } = world();
		const empty = ecs.snapshots.capture();
		const ids = Array.from({ length: 100 }, () => ecs.spawn());
		for (const e of ids) for (const def of [A, B]) ecs.addComponent(e, def);
		const seen: EntityID[] = [];
		ecs
			.query()
			.and(A, B)
			.forEachEntity((e) => {
				seen.push(e);
				ecs.snapshots.restore(empty);
			});
		expect(seen).toEqual(ids.slice(0, 1));
	});

	// contract: SPARSE-9
	it("finds the same entities as a model, through adds, removes, growth, restores and rollbacks", () => {
		for (let seed = 1; seed <= 5; seed++) {
			const pick = rng(seed);
			const { ecs, A, B, C } = world();
			const defs = [A, B, C];
			// The world refuses direct calls from a system, and its store does not.
			const store = storeOf(ecs);
			let live: EntityID[] = [];
			let has = new Map<EntityID, Set<SparseComponentDef>>();
			const change = (): void => {
				const roll = pick(20);
				if (roll < 6 || live.length === 0) {
					const e = store.createEntity();
					live.push(e);
					has.set(e, new Set());
					for (const def of defs)
						if (pick(4) > 0) {
							store.addSparse(e, def);
							has.get(e)!.add(def);
						}
				} else if (roll < 8) {
					const [e] = live.splice(pick(live.length), 1);
					has.delete(e);
					store.destroyEntity(e);
				} else {
					const e = live[pick(live.length)];
					const def = defs[pick(3)];
					if (has.get(e)!.delete(def)) store.removeSparse(e, def);
					else {
						has.get(e)!.add(def);
						store.addSparse(e, def);
					}
				}
			};
			const keep = () => {
				const [ids, kept] = [
					live.slice(),
					new Map([...has].map(([e, set]) => [e, new Set(set)] as const))
				];
				return () => {
					live = ids;
					has = kept;
				};
			};
			ecs.addSystems(
				SCHEDULE.UPDATE,
				ecs.registerSystem({
					exclusive: true,
					reads: [],
					writes: [],
					fn: () => {
						for (let i = 0; i < 20; i++) change();
						check(`seed ${seed}, before the rollback`);
						throw new Error("undo");
					}
				})
			);
			ecs.startup();
			const check = (where: string): void => {
				const want = (inc: SparseComponentDef[], exc: SparseComponentDef[]): EntityID[] =>
					live
						.filter((e) => {
							const set = has.get(e)!;
							return inc.every((def) => set.has(def)) && !exc.some((def) => set.has(def));
						})
						.sort((x, y) => slotOf(x) - slotOf(y));
				for (const [q, inc, exc] of [
					[ecs.query().and(A, B), [A, B], []],
					[ecs.query().and(C, B, A), [A, B, C], []],
					[ecs.query().and(A).not(C), [A], [C]],
					[ecs.query().and(B, A).not(C), [A, B], [C]]
				] as const) {
					expect(walk(q), where).toEqual(want([...inc], [...exc]));
					expect(walkIds(q), where).toEqual(want([...inc], [...exc]));
				}
			};
			// Enough members that every walk goes by slot.
			for (let i = 0; i < 200; i++) change();
			for (let round = 0; round < 12; round++) {
				for (let i = 0; i < 30; i++) change();
				check(`seed ${seed}, round ${round}`);
				const undo = keep();
				if (round % 2 === 0) {
					expect(() => ecs.transact(1)).toThrow("undo");
					undo();
				} else {
					const saved = ecs.snapshots.capture();
					for (let i = 0; i < 40; i++) change();
					check(`seed ${seed}, round ${round}, before the restore`);
					ecs.snapshots.restore(saved);
					undo();
				}
				check(`seed ${seed}, round ${round}, after`);
			}
		}
	});
});
