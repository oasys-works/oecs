import { describe, expect, it } from "vitest";
import { ECS, type ECSOptions } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import { installHostCommands } from "../../../core/ecs/host_commands";
import { SCHEDULE } from "../../../core/ecs/phase";
import { STORE_HEADER_OFFSETS } from "../../../core/store";
import { SparseRestoreError } from "../../../core/restore_errors";
import { observers } from "../../observers";
import { relations } from "../../relations";
import { snapshots } from "../index";
import { ECSRestoreError } from "../resume";

function build(options: ECSOptions = {}) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 5000 },
		...options,
		plugins: [relations(), observers(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ q: "i32", r: "i16" }, { name: "Q" });
	const T = ecs.registerComponent({}, { name: "T" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const One = ecs.relations.register();
	const Many = ecs.relations.register({ multi: true });
	return { ecs, P, Q, T, S, One, Many };
}
type World = ReturnType<typeof build>;

const hashOf = (w: World) => w.ecs.snapshots.stateHash();

describe("SAFE-37 a good save loads after the world grew", () => {
	it("control: a save loads into a world that did not grow", () => {
		const w = build();
		const hero = w.ecs.spawnBundle(w.P({ x: 1 }));
		const save = w.ecs.snapshots.capture();
		w.ecs.setField(hero, w.P, "x", 50);
		w.ecs.snapshots.restore(save);
		expect(w.ecs.getField(hero, w.P, "x")).toBe(1);
	});

	// contract: RESTORE-3
	it("rewinds past a growth, and grows again", () => {
		const w = build();
		const hero = w.ecs.spawnBundle(w.P({ x: 1 }));
		const save = w.ecs.snapshots.capture();
		const hash = hashOf(w);
		for (let round = 0; round < 2; round++) {
			w.ecs.setField(hero, w.P, "x", 50);
			for (let i = 0; i < 3000; i++) w.ecs.spawnBundle(w.P({ x: i }));
			w.ecs.snapshots.restore(save);
			expect(w.ecs.getField(hero, w.P, "x")).toBe(1);
			expect(w.ecs.query(w.P).entityCount).toBe(1);
			expect(hashOf(w)).toBe(hash);
		}
	});

	it("loads a large save into a small world", () => {
		const a = build();
		const ids: EntityID[] = [];
		for (let i = 0; i < 3000; i++) ids.push(a.ecs.spawnBundle(a.P({ x: i })));
		a.ecs.disable(ids[7]);
		const b = build();
		b.ecs.spawnBundle(b.P({ x: 0 }));
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		expect(hashOf(b)).toBe(hashOf(a));
		expect(b.ecs.getField(ids[2999], b.P, "x")).toBe(2999);
		expect(b.ecs.isDisabled(ids[7])).toBe(true);
	});

	// contract: RESTORE-10
	it("a save at an odd byte of a buffer loads twice, and its bytes stay", () => {
		const w = build();
		const hero = w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.addComponent(w.ecs.spawnBundle(w.Q({ q: 2, r: 3 })), w.S({ s: 4 }));
		w.ecs.despawn(w.ecs.spawn());
		const save = w.ecs.snapshots.capture();
		const hash = hashOf(w);
		const odd = new Uint8Array(save.length + 1).subarray(1);
		odd.set(save);
		const to = build();
		to.ecs.spawnBundle(to.Q({ q: 9, r: 9 }));
		for (let round = 0; round < 2; round++) {
			to.ecs.snapshots.restore(odd);
			expect(hashOf(to)).toBe(hash);
			to.ecs.setField(hero, to.P, "x", 50);
		}
		expect(Buffer.compare(odd, save)).toBe(0);
	});

	// contract: RESTORE-12
	it("two captures have the same bytes, also when the row counts were old before the first", () => {
		const w = build();
		w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.publishRowCounts();
		w.ecs.spawnBundle(w.P({ x: 2 }));
		const first = w.ecs.snapshots.capture();
		w.ecs.publishRowCounts();
		expect(Buffer.compare(w.ecs.snapshots.capture(), first)).toBe(0);
	});

	// contract: RESTORE-7, RESTORE-13
	it.each<[string, (w: World) => World]>([
		[
			"a restore",
			(w) => {
				const to = build();
				to.ecs.snapshots.restore(w.ecs.snapshots.capture());
				return to;
			}
		],
		[
			"a transact that throws",
			(w) => {
				w.ecs.addSystems(
					SCHEDULE.UPDATE,
					w.ecs.registerSystem({
						exclusive: true,
						reads: [],
						writes: [],
						fn: (ctx) => {
							for (let i = 0; i < 5; i++) ctx.commands.spawn(w.P({ x: i }));
							ctx.flush();
							throw new Error("boom");
						}
					})
				);
				expect(() => w.ecs.transact(0)).toThrow("boom");
				return w;
			}
		]
	])("the next entities get the ids of the free slots in the same order after %s", (_, pass) => {
		const world = () => {
			const w = build();
			const es = [0, 1, 2, 3, 4].map(() => w.ecs.spawn());
			for (const i of [3, 0, 2]) w.ecs.despawn(es[i]);
			w.ecs.startup();
			return w;
		};
		const ids = (w: World) => [0, 1, 2, 3].map(() => w.ecs.spawn());
		expect(ids(pass(world()))).toEqual(ids(world()));
	});

	// contract: ENTITY-7
	it("an entity with no components loads, enabled and disabled", () => {
		const w = build();
		const [on, off] = [w.ecs.spawn(), w.ecs.spawn()];
		w.ecs.disable(off);
		const save = w.ecs.snapshots.capture();
		const to = build();
		to.ecs.snapshots.restore(save);
		expect([on, off].map((e) => [to.ecs.isAlive(e), to.ecs.isDisabled(e)])).toEqual([
			[true, false],
			[true, true]
		]);
		expect(hashOf(to)).toBe(hashOf(w));
	});

	// contract: RESTORE-3
	it("the bytes of a memory region load", () => {
		const region = { id: 7, name: "mine", bytes: 16, init: () => {} };
		const bytesOf = (w: World) => {
			const { buffer, offset, bytes } = w.ecs.regionHandles(7)[0];
			return new Uint8Array(buffer, offset, bytes);
		};
		const from = build({ regions: [region] });
		for (let i = 0; i < 4000; i++) from.ecs.spawnBundle(from.P({ x: i }), from.Q({ q: i, r: 1 }));
		bytesOf(from).fill(9);
		const to = build({ regions: [region] });
		to.ecs.snapshots.restore(from.ecs.snapshots.capture());
		expect([...bytesOf(to)]).toEqual(new Array(16).fill(9));
	});

	// contract: RESTORE-1
	it("a save that needs more memory than the world may use changes nothing", () => {
		const a = build();
		for (let i = 0; i < 4000; i++) a.ecs.spawnBundle(a.P({ x: i }), a.Q({ q: i, r: 1 }));
		const save = a.ecs.snapshots.capture();
		const b = build({ memory: { entities: 5000, maxBytes: 290_000, columnCapacity: 16 } });
		const e = b.ecs.spawnBundle(b.P({ x: 9 }));
		const hash = hashOf(b);
		expect(() => b.ecs.snapshots.restore(save)).toThrow();
		expect(hashOf(b)).toBe(hash);
		expect(b.ecs.getField(e, b.P, "x")).toBe(9);
	});
});

describe("SAFE-38 a save loads whatever component combinations exist", () => {
	// contract: ARCH-2
	it("into the same world, after a new combination appeared", () => {
		const w = build();
		const e = w.ecs.spawnBundle(w.P({ x: 3 }));
		const save = w.ecs.snapshots.capture();
		const hash = hashOf(w);
		w.ecs.addComponent(e, w.Q({ q: 1, r: 2 }));
		w.ecs.snapshots.restore(save);
		expect(w.ecs.hasComponent(e, w.Q)).toBe(false);
		expect(w.ecs.getField(e, w.P, "x")).toBe(3);
		expect(hashOf(w)).toBe(hash);
		w.ecs.addComponent(e, w.Q({ q: 4, r: 5 }));
		expect(w.ecs.getField(e, w.Q, "r")).toBe(5);
	});

	// contract: RESTORE-3
	it("into a new world that has none of the combinations", () => {
		const a = build();
		const e = a.ecs.spawnBundle(a.P({ x: 3 }), a.Q({ q: 4, r: -5 }));
		a.ecs.addComponent(e, a.T);
		a.ecs.addComponent(e, a.S({ s: 6 }));
		const b = build();
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		expect(b.ecs.getField(e, b.Q, "r")).toBe(-5);
		expect(b.ecs.hasComponent(e, b.T)).toBe(true);
		expect(b.ecs.getField(e, b.S, "s")).toBe(6);
		expect(hashOf(b)).toBe(hashOf(a));
	});

	// contract: RESTORE-3
	it("into a world where the combinations appeared in another order", () => {
		const a = build();
		const p = a.ecs.spawnBundle(a.P({ x: 1 }));
		const q = a.ecs.spawnBundle(a.Q({ q: 2, r: 3 }));
		const t = a.ecs.spawn();
		a.ecs.addComponent(t, a.T);
		const b = build();
		b.ecs.addComponent(b.ecs.spawn(), b.T);
		b.ecs.spawnBundle(b.Q({ q: 0, r: 0 }));
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		expect(b.ecs.getField(p, b.P, "x")).toBe(1);
		expect(b.ecs.getField(q, b.Q, "r")).toBe(3);
		expect(b.ecs.hasComponent(t, b.T)).toBe(true);
		expect([b.P, b.Q, b.T].map((c) => b.ecs.query(c).entityCount)).toEqual([1, 1, 1]);
	});

	// contract: RESTORE-4
	it.each<[string, object, object]>([
		["another type of the same size", { x: "i32" }, { x: "u32" }],
		["one field more in the save", { x: "i32", y: "i32" }, { x: "i32" }],
		["one field less in the save", { x: "i32" }, { x: "i32", y: "i32" }]
	])("refuses a save whose component has other fields: %s", (_, saved, own) => {
		const world = (fields: object) => {
			const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
			const def = ecs.registerComponent(fields as { x: "i32" }, { name: "P" });
			ecs.spawnBundle(def({ x: 1 }));
			return ecs;
		};
		const to = world(own);
		const before = to.snapshots.capture();
		expect(() => to.snapshots.restore(world(saved).snapshots.capture())).toThrow(ECSRestoreError);
		expect(Buffer.compare(to.snapshots.capture(), before)).toBe(0);
	});

	// contract: RESTORE-4
	it("refuses a save whose components this world did not register", () => {
		const a = build();
		const Extra = a.ecs.registerComponent({ e: "i32" }, { name: "Extra" });
		a.ecs.spawnBundle(Extra({ e: 1 }));
		const b = build();
		const e = b.ecs.spawnBundle(b.P({ x: 9 }));
		expect(() => b.ecs.snapshots.restore(a.ecs.snapshots.capture())).toThrow(ECSRestoreError);
		expect(b.ecs.getField(e, b.P, "x")).toBe(9);
	});
});

describe("SAFE-40 a queued host command does not outlive the load", () => {
	it("control: without a load the command runs", () => {
		const w = build();
		const queue = installHostCommands(w.ecs);
		w.ecs.startup();
		const enemy = w.ecs.spawnBundle(w.P({ x: 1 }));
		queue.despawn(enemy);
		w.ecs.update(0);
		expect(w.ecs.isAlive(enemy)).toBe(false);
	});

	// contract: COMMAND-13
	it("does not hit the entity that takes the id after the load", () => {
		const w = build();
		const queue = installHostCommands(w.ecs);
		w.ecs.startup();
		const save = w.ecs.snapshots.capture();
		queue.despawn(w.ecs.spawnBundle(w.P({ x: 1 })));
		w.ecs.snapshots.restore(save);
		const player = w.ecs.spawnBundle(w.P({ x: 2 }));
		w.ecs.update(0);
		expect(w.ecs.isAlive(player)).toBe(true);
	});

	// contract: COMMAND-13
	it("keeps the queue when the load is refused", () => {
		const w = build();
		const queue = installHostCommands(w.ecs);
		w.ecs.startup();
		const enemy = w.ecs.spawnBundle(w.P({ x: 1 }));
		queue.despawn(enemy);
		expect(() => w.ecs.snapshots.restore(new Uint8Array(64))).toThrow(ECSRestoreError);
		w.ecs.update(0);
		expect(w.ecs.isAlive(enemy)).toBe(false);
	});
});

describe("SAFE-41 changed() reports a load", () => {
	function watched() {
		const w = build();
		const seen: number[] = [];
		const fired: string[] = [];
		const q = w.ecs.query(w.P);
		w.ecs.observe(w.P, {
			granularity: "entity",
			onSet: () => void fired.push("entity"),
			access: { reads: [w.P] }
		});
		w.ecs.observe(w.P, {
			granularity: "archetype",
			onSet: () => void fired.push("archetype"),
			access: { reads: [w.P] }
		});
		w.ecs.addSystems(
			SCHEDULE.UPDATE,
			w.ecs.registerSystem({
				reads: [w.P],
				writes: [],
				fn: () => {
					let n = 0;
					q.changed(w.P).forEachColumns((cols, count) => {
						const ticks = cols.ticksRead(w.P);
						for (let i = 0; i < count; i++) if (ticks[i] > cols.since) n++;
					});
					seen.push(n);
				}
			})
		);
		w.ecs.startup();
		return { ...w, seen, fired };
	}

	// contract: CHANGE-4, PHASE-7
	it("once for each loaded row, and without an onSet call", () => {
		const w = watched();
		const a = w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.spawnBundle(w.P({ x: 2 }));
		w.ecs.update(0);
		w.ecs.update(0);
		const save = w.ecs.snapshots.capture();
		w.ecs.setField(a, w.P, "x", 9);
		w.ecs.update(0);
		w.seen.length = 0;
		w.fired.length = 0;
		w.ecs.snapshots.restore(save);
		w.ecs.update(0);
		w.ecs.update(0);
		expect(w.seen).toEqual([2, 0]);
		expect(w.fired).toEqual([]);
		w.ecs.setField(a, w.P, "x", 5);
		w.ecs.update(0);
		expect(w.seen.at(-1)).toBe(1);
		expect(w.fired.sort()).toEqual(["archetype", "entity"]);
	});

	it("a host write right after the load reaches onSet", () => {
		const w = watched();
		const a = w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.update(0);
		w.ecs.snapshots.restore(w.ecs.snapshots.capture());
		w.fired.length = 0;
		w.ecs.setField(a, w.P, "x", 5);
		w.ecs.update(0);
		expect(w.fired.sort()).toEqual(["archetype", "entity"]);
	});

	it("onRestore runs after a load, not after a refused one, until it is taken out", () => {
		const w = build();
		const e = w.ecs.spawnBundle(w.P({ x: 1 }));
		const save = w.ecs.snapshots.capture();
		const seen: number[] = [];
		const off = w.ecs.onRestore(() => void seen.push(w.ecs.getField(e, w.P, "x")));
		w.ecs.setField(e, w.P, "x", 2);
		expect(() => w.ecs.snapshots.restore(new Uint8Array(64))).toThrow();
		expect(seen).toEqual([]);
		w.ecs.snapshots.restore(save);
		expect(seen).toEqual([1]);
		off();
		w.ecs.snapshots.restore(save);
		expect(seen).toEqual([1]);
	});
});

describe("SAFE-42 a loaded world loops in the order of the saved one", () => {
	function linked() {
		const w = build();
		const ids: EntityID[] = [];
		for (let i = 0; i < 6; i++) ids.push(w.ecs.spawnBundle(w.P({ x: i })));
		return { w, ids };
	}
	function orders(w: World, target: EntityID) {
		const walk = (run: (cb: (e: EntityID) => void) => void) => {
			const out: EntityID[] = [];
			run((e) => void out.push(e));
			return out;
		};
		return {
			sparse: walk((cb) => w.ecs.query(w.P, w.S).forEachEntity(cb)),
			relation: walk((cb) => w.ecs.query(w.P).andRelation(w.One).forEachEntity(cb)),
			one: walk((cb) => w.ecs.relations.forEachSource(target, w.One, cb)),
			many: walk((cb) => w.ecs.relations.forEachSource(target, w.Many, cb))
		};
	}
	function fill({ w, ids }: ReturnType<typeof linked>, order: number[]) {
		for (const i of order) w.ecs.addComponent(ids[i], w.S({ s: i }));
		w.ecs.relations.add(ids[order[0]], w.One, ids[5]);
		for (const i of order) w.ecs.relations.add(ids[i], w.One, ids[4]);
		for (const i of order) w.ecs.relations.add(ids[i], w.Many, ids[4]);
		w.ecs.relations.remove(ids[order[0]], w.One);
		w.ecs.relations.add(ids[order[0]], w.One, ids[4]);
	}

	// contract: SPARSE-3, RELATION-5
	it.each([
		["joined in id order (control)", [0, 1, 2, 3]],
		["joined in another order", [3, 0, 2, 1]]
	])("%s", (_, order) => {
		const a = linked();
		fill(a, order);
		const before = orders(a.w, a.ids[4]);
		expect(before.sparse).toEqual(order.map((i) => a.ids[i]));
		const save = a.w.ecs.snapshots.capture();
		const b = build();
		b.ecs.snapshots.restore(save);
		expect(orders(b, a.ids[4])).toEqual(before);
		a.w.ecs.snapshots.restore(save);
		expect(orders(a.w, a.ids[4])).toEqual(before);
	});

	// contract: SPARSE-3, RELATION-5
	it("a failed transact keeps the order too", () => {
		const a = linked();
		fill(a, [3, 0, 2, 1]);
		let bad = false;
		a.w.ecs.addSystems(
			SCHEDULE.UPDATE,
			a.w.ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					if (!bad) return;
					for (const rel of [a.w.One, a.w.Many]) {
						ctx.removeRelation(a.ids[0], rel);
						ctx.addRelation(a.ids[0], rel, a.ids[4]);
					}
					moved = orders(a.w, a.ids[4]);
					throw new Error("boom");
				}
			})
		);
		a.w.ecs.startup();
		const before = orders(a.w, a.ids[4]);
		let moved = before;
		bad = true;
		expect(() => a.w.ecs.transact(0)).toThrow("boom");
		expect(moved.one).not.toEqual(before.one);
		expect(moved.many).not.toEqual(before.many);
		expect(orders(a.w, a.ids[4])).toEqual(before);
	});
});

describe("SAFE-43 a failed transact leaves no trace of a new combination", () => {
	// contract: ARCH-2, HASH-5
	it("keeps the hash, and the save made before it still loads", () => {
		const w = build();
		const e = w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.addSystems(
			SCHEDULE.UPDATE,
			w.ecs.registerSystem({
				reads: [],
				writes: [],
				exclusive: true,
				fn: (ctx) => {
					ctx.commands.add(e, w.Q({ q: 1, r: 1 }));
					ctx.flush();
					throw new Error("boom");
				}
			})
		);
		w.ecs.startup();
		const save = w.ecs.snapshots.capture();
		const hash = hashOf(w);
		expect(() => w.ecs.transact(0)).toThrow("boom");
		expect(hashOf(w)).toBe(hash);
		w.ecs.snapshots.restore(save);
		expect(hashOf(w)).toBe(hash);
	});

	const attempts: [string, (w: World, e: EntityID) => void][] = [
		["nothing (control)", () => {}],
		[
			"a rewind",
			(w, e) => {
				const save = w.ecs.snapshots.capture();
				w.ecs.addComponent(e, w.Q({ q: 1, r: 1 }));
				w.ecs.snapshots.restore(save);
			}
		],
		[
			"a failed transact",
			(w, e) => {
				const off = w.ecs.registerSystem({
					reads: [],
					writes: [],
					exclusive: true,
					fn: (ctx) => {
						ctx.commands.add(e, w.Q({ q: 1, r: 1 }));
						ctx.flush();
						throw new Error("boom");
					}
				});
				w.ecs.addSystems(SCHEDULE.UPDATE, off);
				expect(() => w.ecs.transact(0)).toThrow("boom");
				w.ecs.removeSystem(off);
			}
		]
	];
	it.each(attempts)("later combinations hash and loop the same after %s", (_, attempt) => {
		const run = (disturb: (w: World, e: EntityID) => void) => {
			const w = build();
			const e = w.ecs.spawnBundle(w.P({ x: 1 }));
			const f = w.ecs.spawnBundle(w.P({ x: 2 }));
			const live = w.ecs.query(w.P);
			live.forEachEntity(() => {});
			w.ecs.startup();
			disturb(w, e);
			w.ecs.addComponent(f, w.T);
			w.ecs.addComponent(e, w.Q({ q: 3, r: 4 }));
			const seen: EntityID[] = [];
			live.forEachEntity((id) => void seen.push(id));
			w.ecs.query(w.P).forEachArchetype((arch) => void seen.push(arch.entityCount as EntityID));
			return { hash: hashOf(w), seen };
		};
		expect(run(attempt)).toEqual(run(() => {}));
	});

	// contract: ARCH-1
	it("one save gives one hash and one loop order in worlds with different pasts", () => {
		const a = build();
		const p = a.ecs.spawnBundle(a.P({ x: 1 }));
		a.ecs.addComponent(p, a.Q({ q: 1, r: 1 }));
		a.ecs.addComponent(a.ecs.spawnBundle(a.P({ x: 2 })), a.T);
		const b = build();
		b.ecs.addComponent(b.ecs.spawnBundle(b.P({ x: 9 })), b.T);
		b.ecs.query(b.P).forEachEntity(() => {});
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		const loop = (w: World) => {
			const out: EntityID[] = [];
			w.ecs.query(w.P).forEachEntity((e) => void out.push(e));
			return out;
		};
		expect(loop(b)).toEqual(loop(a));
		expect(hashOf(b)).toBe(hashOf(a));
	});

	it("control: the hash still sees an entity in the new combination", () => {
		const w = build();
		const e = w.ecs.spawnBundle(w.P({ x: 1 }));
		const hash = hashOf(w);
		w.ecs.addComponent(e, w.T);
		expect(hashOf(w)).not.toBe(hash);
	});
});

describe("SAFE-44 restoreSparse refuses data for an entity that is gone", () => {
	function saved() {
		const w = build();
		const b = w.ecs.spawnBundle(w.P({ x: 1 }));
		const a = w.ecs.spawnBundle(w.P({ x: 2 }));
		w.ecs.addComponent(a, w.S({ s: 7 }));
		w.ecs.relations.add(a, w.One, b);
		return { w, a, b, bytes: w.ecs.snapshots.captureSparse() };
	}

	// contract: RESTORE-11
	it("control: loads while the entity lives", () => {
		const { w, a, b, bytes } = saved();
		w.ecs.removeComponent(a, w.S);
		w.ecs.snapshots.restoreSparse(bytes);
		expect(w.ecs.getField(a, w.S, "s")).toBe(7);
		expect(w.ecs.relations.targetOf(a, w.One)).toBe(b);
	});

	// contract: RESTORE-11
	it("after the entity died", () => {
		const { w, a, bytes } = saved();
		w.ecs.despawn(a);
		expect(() => w.ecs.snapshots.restoreSparse(bytes)).toThrow(SparseRestoreError);
		const c = w.ecs.spawnBundle(w.P({ x: 3 }));
		expect(w.ecs.hasSparse(c, w.S)).toBe(false);
	});

	// contract: RESTORE-11
	it("after another entity took the slot", () => {
		const { w, a, bytes } = saved();
		w.ecs.despawn(a);
		const c = w.ecs.spawnBundle(w.P({ x: 3 }));
		expect(() => w.ecs.snapshots.restoreSparse(bytes)).toThrow(SparseRestoreError);
		expect(w.ecs.hasSparse(c, w.S)).toBe(false);
	});

	// contract: RESTORE-11
	it("takes bytes of an older version, and refuses them when the slot is empty", () => {
		const { w, a, bytes } = saved();
		const view = new DataView(bytes.buffer);
		const old = bytes.slice(0, 8 + view.getUint32(0, true) + view.getUint32(4, true));
		expect(old.length).toBeLessThan(bytes.length);
		w.ecs.setField(a, w.S, "s", 1);
		w.ecs.snapshots.restoreSparse(old);
		expect(w.ecs.getField(a, w.S, "s")).toBe(7);
		w.ecs.despawn(a);
		expect(() => w.ecs.snapshots.restoreSparse(old)).toThrow(SparseRestoreError);
	});
});

describe("SAFE-79 a layout stamp never comes back", () => {
	it.each(["shared", "heap"] as const)("on the %s backing", (backing) => {
		const w = build({ memory: { entities: 5000, columnCapacity: 16, backing } });
		const stamp = () => w.ecs.columnStore.view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true);
		w.ecs.spawnBundle(w.P({ x: 1 }));
		const save = w.ecs.snapshots.capture();
		for (let i = 0; i < 40; i++) w.ecs.spawnBundle(w.P({ x: i }));
		const grown = stamp();
		w.ecs.snapshots.restore(save);
		expect(stamp()).toBeGreaterThanOrEqual(grown);
		for (let i = 0; i < 200; i++) w.ecs.spawnBundle(w.Q({ q: i, r: 0 }));
		expect(stamp()).toBeGreaterThan(grown);
	});
});
