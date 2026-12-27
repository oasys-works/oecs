/** What stateHash and transact keep from one call to the next, and when they look again. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import type { MutableColumnsForSchema } from "../../component";
import { ECS_ERROR } from "../../utils/error";
import { samePrefix } from "../../saved_state";
import { StateDigest } from "../../state_digest";
import { SparseComponentStore } from "../../sparse_store";
import type { ArchetypeID } from "../../archetype";
import { snapshots } from "../../../../plugins/snapshots";
import { relations } from "../../../../plugins/relations";
import { observers } from "../../../../plugins/observers";
import { DEV } from "../../../../dev_flag";

function rng(seed: number): (n: number) => number {
	let s = seed | 0;
	return (n) => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
}

const make = () =>
	ECS.create({
		deterministic: true,
		plugins: [snapshots(), relations(), observers()],
		memory: { columnCapacity: 4 }
	});

function modelWorld() {
	const ecs = make();
	const A = ecs.registerComponent({ x: "i32", y: "u8" }, { name: "A" });
	const B = ecs.registerComponent({ z: "i32" }, { name: "B" });
	const T = ecs.registerTag();
	const S = ecs.registerComponent({ s: "i32" }, { storage: "sparse", name: "S" });
	const Parent = ecs.relations.register({ onDeleteTarget: "delete" });
	const Likes = ecs.relations.register({ multi: true, onDeleteTarget: "clear" });
	const Knows = ecs.relations.register({ onDeleteTarget: "keep" });
	const as = ecs.query(A);
	const every = () => {
		const out: EntityID[] = [];
		const entities = (ecs as unknown as { _store: { entityAllocator: { highWater: number } } })
			._store.entityAllocator;
		const gens = (ecs as unknown as { _store: { entityAllocator: { generations: Int32Array } } })
			._store.entityAllocator.generations;
		for (let i = 0; i < entities.highWater; i++)
			if (gens[i] > 0) out.push(((gens[i] << 20) | i) as EntityID);
		return out;
	};
	const op = (pick: (n: number) => number, ctx?: SystemContext) => {
		const ids = every();
		const e = ids[pick(ids.length)];
		const other = ids[pick(ids.length)];
		const kind = pick(16);
		const values = { x: pick(1 << 30), y: 3 };
		const host = ctx ?? (ecs as never as SystemContext);
		if (e === undefined || kind < 3) {
			const bare = pick(8) === 0;
			if (ctx === undefined) void (bare ? ecs.spawn() : ecs.spawnBundle(A(values)));
			else void (bare ? ctx.commands.spawn() : ctx.commands.spawn(A(values)));
		} else if (kind === 3) (ctx?.commands ?? ecs).despawn(e);
		else if (kind === 4) {
			if (ctx !== undefined) {
				if (ecs.hasComponent(e, B)) ctx.commands.remove(e, B);
				else ctx.commands.add(e, B, { z: values.x });
			} else if (ecs.hasComponent(e, B)) ecs.removeComponent(e, B);
			else ecs.addComponent(e, B, { z: values.x });
		} else if (kind === 5) {
			if (ctx !== undefined) {
				if (ecs.hasComponent(e, T)) ctx.commands.remove(e, T);
				else ctx.commands.add(e, T);
			} else if (ecs.hasComponent(e, T)) ecs.removeComponent(e, T);
			else ecs.addComponent(e, T);
		} else if (kind === 6 && ecs.hasComponent(e, A)) host.setField(e, A, "x", values.x);
		else if (kind === 7)
			as.forEachColumns((cols, count) => {
				if (count > 0) cols.mut(A).x[pick(count)] ^= 5;
			});
		else if (kind === 8) (ctx?.commands ?? ecs).disable(e);
		else if (kind === 9) (ctx?.commands ?? ecs).enable(e);
		else if (kind === 10) {
			if (ctx !== undefined) ctx.addSparse(e, S, { s: values.x });
			else ecs.addComponent(e, S, { s: values.x });
		} else if (kind === 11 && ecs.hasSparse(e, S)) host.setField(e, S, "s", values.x);
		else if (kind === 12 && ecs.hasSparse(e, S)) {
			if (ctx !== undefined) ctx.removeSparse(e, S);
			else ecs.removeComponent(e, S);
		} else if (kind === 13) {
			if (other === e || ecs.relations.ancestorsOf(other, Parent).includes(e)) return;
			if (ctx !== undefined) ctx.addRelation(e, Parent, other);
			else ecs.relations.add(e, Parent, other);
		} else if (kind === 14) {
			if (values.x % 3 > 0) {
				if (ctx !== undefined) ctx.addRelation(e, Likes, other);
				else ecs.relations.add(e, Likes, other);
			} else if (ctx !== undefined) ctx.removeRelation(e, Likes);
			else ecs.relations.remove(e, Likes, other);
		} else if (kind === 15) {
			if (ctx !== undefined) ctx.addRelation(e, Knows, other);
			else ecs.relations.add(e, Knows, other);
		}
		ctx?.flush();
	};
	const frame: { fails: boolean; pick: (n: number) => number } = { fails: false, pick: rng(0) };
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				for (let i = 0; i < 6; i++) op(frame.pick, ctx);
				if (frame.fails) throw new Error("fails");
			}
		})
	);
	const orders = () =>
		every().map((e) => {
			const got: EntityID[] = [];
			ecs.relations.forEachSource(e, Parent, (s) => got.push(s));
			ecs.relations.forEachSource(e, Likes, (s) => got.push(s));
			return [e, got, ecs.relations.targetsOf(e, Likes), ecs.relations.targetOf(e, Knows)];
		});
	const fullHash = () => {
		const store = (ecs as unknown as { _store: { _stateDigest: StateDigest } })._store;
		const kept = store._stateDigest;
		store._stateDigest = new StateDigest(store as never, () => "");
		const hash = ecs.snapshots.stateHash();
		store._stateDigest = kept;
		return hash;
	};
	ecs.startup();
	return { ecs, op, frame, orders, fullHash };
}

const category = (fn: () => unknown): unknown => {
	try {
		fn();
	} catch (err) {
		return (err as { category?: unknown }).category ?? err;
	}
	return "no throw";
};

describe("a kept hash is the hash of the state", () => {
	// contract: HASH-10, HASH-11, RESTORE-18, RESTORE-19
	it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
		"in a world that hashes, saves and rolls back at any time, seed %i",
		(seed) => {
			const busy = modelWorld();
			const quiet = modelWorld();
			const look = rng(seed * 7919);
			for (let i = 0; i < 120; i++) {
				const between = look(3) === 0;
				for (const w of [busy, quiet]) {
					const pick = rng(seed * 104729 + i);
					if (between) for (let j = 0; j < 3; j++) w.op(pick);
					if (w === busy) {
						if (look(3) === 0) busy.ecs.snapshots.stateHash();
						if (look(12) === 0) busy.ecs.snapshots.restore(busy.ecs.snapshots.capture());
						if (look(3) === 0) {
							const before = [busy.fullHash(), busy.orders()];
							busy.frame.fails = true;
							busy.frame.pick = rng(seed + i * 31);
							expect(() => busy.ecs.transact(1)).toThrow("fails");
							busy.frame.fails = false;
							expect([busy.ecs.snapshots.stateHash(), busy.orders()]).toEqual(before);
							expect(busy.fullHash()).toBe(before[0]);
						}
					}
					w.frame.pick = pick;
					if (w === busy) w.ecs.transact(1);
					else w.ecs.update(1);
				}
				expect(busy.ecs.snapshots.stateHash()).toBe(busy.fullHash());
				expect(busy.fullHash()).toBe(quiet.fullHash());
				expect(busy.orders()).toEqual(quiet.orders());
			}
		}
	);
});

describe("the number of a part", () => {
	// contract: HASH-10
	it("sees a second write in the tick of the hash", () => {
		const { ecs, Vel, Heat, ids } = heldWorld();
		const seen = new Set<number>();
		for (let i = 0; i < 3; i++) {
			ecs.setField(ids[0], Vel, "vx", 500 + i);
			seen.add(ecs.snapshots.stateHash());
			ecs.setField(ids[0], Heat, "h", 500 + i);
			seen.add(ecs.snapshots.stateHash());
			ecs.spawn();
			seen.add(ecs.snapshots.stateHash());
			ecs.disable(ids[i]);
			seen.add(ecs.snapshots.stateHash());
		}
		expect(seen.size).toBe(12);
	});

	// contract: HASH-10
	it("keeps the numbers of two worlds apart", () => {
		const one = heldWorld();
		const two = heldWorld();
		const hash = one.ecs.snapshots.stateHash();
		expect(two.ecs.snapshots.stateHash()).toBe(hash);
		one.ecs.setField(one.ids[0], one.Vel, "vx", 500);
		expect(two.ecs.snapshots.stateHash()).toBe(hash);
		expect(one.ecs.snapshots.stateHash()).not.toBe(hash);
		two.ecs.setField(two.ids[0], two.Vel, "vx", 501);
		for (const w of [one, two]) w.ecs.update(1);
		const [first, second] = [one.ecs.snapshots.stateHash(), two.ecs.snapshots.stateHash()];
		expect(first).not.toBe(second);
		expect(one.ecs.snapshots.stateHash()).toBe(first);
	});

	// contract: HASH-10
	it.runIf(!DEV)("grows before a transacted frame, whose run conditions can write", () => {
		const { ecs, Vel, ids } = heldWorld();
		const run = { value: 2, fails: false };
		ecs.addSystems(SCHEDULE.PRE_UPDATE, {
			system: ecs.registerSystem({ reads: [], writes: [], fn: () => {} }),
			runIf: {
				name: "a condition that a dev build refuses",
				evaluate: () => {
					if (run.fails) throw new Error("fails");
					ecs.setField(ids[0], Vel, "vx", run.value);
					return true;
				}
			}
		});
		ecs.setField(ids[0], Vel, "vx", 1);
		ecs.transact(1);
		run.fails = true;
		expect(() => ecs.transact(1)).toThrow("fails");
		expect(ecs.getField(ids[0], Vel, "vx")).toBe(2);
	});
});

function heldWorld(count = 100) {
	const ecs = make();
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ vx: "i32" }, { name: "Vel" });
	const Heat = ecs.registerComponent({ h: "i32" }, { storage: "sparse", name: "Heat" });
	const ids = Array.from({ length: count }, (_, i) => {
		const id = ecs.spawnBundle(Pos({ x: i }), Vel({ vx: i }));
		ecs.addComponent(id, Heat, { h: i });
		return id;
	});
	const run: { fn: (ctx: SystemContext) => void } = { fn: () => {} };
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => run.fn(ctx) })
	);
	ecs.startup();
	let vel!: MutableColumnsForSchema<{ vx: "i32" }>;
	ecs.query(Vel).forEachColumns((cols) => (vel = cols.mut(Vel)));
	const held = { vel, heat: ecs.cursor(Heat) };
	ecs.update(1);
	const systemRun = (fn: (ctx: SystemContext) => void) => {
		run.fn = fn;
		ecs.update(1);
		run.fn = () => {};
	};
	return { ecs, Pos, Vel, Heat, ids, held, run, systemRun };
}

describe("a write that no change tick reports", () => {
	// contract: HASH-12
	it.runIf(DEV)("throws at the next hash, names the component, and only once", () => {
		const { ecs, held } = heldWorld();
		const before = ecs.snapshots.stateHash();
		held.vel.vx[5] = 99;
		expect(category(() => ecs.snapshots.stateHash())).toBe(ECS_ERROR.UNREPORTED_WRITE);
		const after = ecs.snapshots.stateHash();
		expect(after).not.toBe(before);
		held.vel.vx[5] = 5;
		expect(() => ecs.snapshots.stateHash()).toThrow("'Vel'");
		expect(ecs.snapshots.stateHash()).toBe(before);
	});

	// contract: HASH-12
	it.runIf(DEV)("throws at the next transact, and the copy after it is right", () => {
		const { ecs, Vel, ids, held } = heldWorld();
		ecs.transact(1);
		held.vel.vx[99] = 990;
		expect(() => ecs.transact(1)).toThrow("transact: 'Vel'");
		expect(category(() => ecs.transact(1))).toBe("no throw");
		expect(ecs.getField(ids[99], Vel, "vx")).toBe(990);
	});

	// contract: HASH-12
	it.each([Uint8Array, Int16Array, Int32Array, Float64Array])(
		"is found in each byte of the rows, and not behind them: %o",
		(Column) => {
			const size = Column.BYTES_PER_ELEMENT;
			for (const start of [16, 16 + size, 16 + 3 * size]) {
				for (let rows = 0; rows <= 5; rows++) {
					const room = new Column(new ArrayBuffer(128), start, 8);
					const live = new Uint8Array(room.buffer, start, room.byteLength);
					for (let i = 0; i < live.length; i++) live[i] = i;
					const kept = room.slice(0, rows);
					for (let i = 0; i < live.length; i++) {
						expect(samePrefix(kept, room, rows)).toBe(true);
						live[i] ^= 0x80;
						expect(samePrefix(kept, room, rows)).toBe(i >= rows * size);
						live[i] ^= 0x80;
					}
				}
			}
		}
	);

	// contract: HASH-12
	it.each(["u8", "i16", "i32"] as const)(
		"is found in a small column that starts anywhere: %s",
		(type) => {
			for (const columnCapacity of [1, 2, 3, 5]) {
				const ecs = ECS.create({
					deterministic: true,
					plugins: [snapshots()],
					memory: { entities: 64, columnCapacity }
				});
				const A = ecs.registerComponent({ a: type, b: type }, { name: "A" });
				ecs.spawnBundle(A({ a: 1, b: 1 }));
				ecs.startup();
				let cols!: MutableColumnsForSchema<{ a: typeof type; b: typeof type }>;
				ecs.query(A).forEachColumns((all) => (cols = all.mut(A)));
				ecs.transact(1);
				ecs.transact(1);
				cols.b[0] = 2;
				if (DEV) expect(() => ecs.transact(1)).toThrow("transact: 'A'");
				ecs.transact(1);
			}
		}
	);

	// contract: HASH-12
	it.runIf(DEV)("throws for a cursor over a sparse component that stayed in place", () => {
		for (const look of ["hash", "transact"]) {
			const { ecs, ids, held } = heldWorld();
			const read = () => (look === "hash" ? void ecs.snapshots.stateHash() : ecs.transact(1));
			const at = held.heat.at(ids[5]);
			ecs.update(1);
			read();
			at.h = 77;
			expect(read).toThrow("'Heat'");
			expect(read).not.toThrow();
		}
	});

	// contract: HASH-12
	it.runIf(!DEV)("is not seen in a production build, which doesn't read the column again", () => {
		const { ecs, Vel, ids, held } = heldWorld();
		const before = ecs.snapshots.stateHash();
		held.vel.vx[5] = 99;
		expect(ecs.snapshots.stateHash()).toBe(before);
		ecs.setField(ids[6], Vel, "vx", 6);
		expect(ecs.snapshots.stateHash()).not.toBe(before);
	});

	// contract: HASH-12
	it("is fine when the system reports it, or takes write access again", () => {
		const { ecs, Vel, Heat, ids, held, systemRun } = heldWorld();
		const seen = new Set<number>();
		const look = () => {
			ecs.transact(1);
			seen.add(ecs.snapshots.stateHash());
		};
		look();
		systemRun((ctx) => {
			held.vel.vx[1] = 1001;
			ctx.markChanged(ids[1], Vel);
		});
		look();
		systemRun((ctx) => void (ctx.ref(Vel, ids[1]).vx = 1002));
		look();
		systemRun((ctx) => void (ctx.cursor(Heat).at(ids[1]).h = 1003));
		look();
		systemRun((ctx) => ctx.setField(ids[1], Heat, "h", 1004));
		look();
		const at = held.heat.at(ids[1]);
		look();
		systemRun((ctx) => {
			at.h = 1005;
			ctx.markChanged(ids[1], Heat);
		});
		look();
		expect(seen.size).toBe(6);
	});
});

describe("a frame that fails goes back to", () => {
	const failsIn = (w: ReturnType<typeof heldWorld>, frame: (ctx: SystemContext) => void) => {
		w.run.fn = (ctx) => {
			frame(ctx);
			throw new Error("fails");
		};
		expect(() => w.ecs.transact(1)).toThrow("fails");
		w.run.fn = () => {};
	};

	// contract: RESTORE-18, HASH-10
	it("the rows that a batch call moved after the last copy", () => {
		const w = heldWorld(10);
		const { ecs, Pos } = w;
		const T = ecs.registerTag();
		const Extra = ecs.registerComponent({ n: "i32" });
		const calls = [
			(from: ArchetypeID) => ecs.batchAddComponent(from, T),
			(from: ArchetypeID) => ecs.batchAddComponent(from, Extra, { n: 4 }),
			(from: ArchetypeID) => ecs.batchRemoveComponent(from, T),
			(from: ArchetypeID) => ecs.batchRemoveComponent(from, Extra),
			(from: ArchetypeID) => ecs.batchRemoveComponent(from, Pos)
		];
		const all = () => {
			const out: string[] = [];
			for (const def of [Pos, w.Vel, Extra])
				ecs.query(def).forEachEntity((e) => out.push(`${def.id} ${e}`));
			return out;
		};
		for (const call of calls) {
			ecs.transact(1);
			let from!: ArchetypeID;
			ecs.query(w.Vel).forEachArchetype((arch) => (from = arch.id));
			call(from);
			const before = [ecs.snapshots.stateHash(), all()];
			failsIn(w, (ctx) => ctx.commands.despawn(w.ids[3]));
			expect([ecs.snapshots.stateHash(), all()]).toEqual(before);
		}
	});

	// contract: RESTORE-18, HASH-10
	it("a disabled entity that got its first tag after the last copy", () => {
		const w = heldWorld(2);
		const { ecs } = w;
		const T = ecs.registerTag();
		const [a, b] = [ecs.spawn(), ecs.spawn()];
		ecs.addComponent(a, T).disable(b);
		ecs.transact(1);
		ecs.addComponent(b, T);
		const before = ecs.snapshots.stateHash();
		failsIn(w, (ctx) => ctx.commands.enable(b));
		expect(ecs.snapshots.stateHash()).toBe(before);
		const got: EntityID[] = [];
		ecs
			.query(T)
			.includeDisabled()
			.forEachEntity((e) => got.push(e));
		expect(got).toEqual([a, b]);
	});

	// contract: RESTORE-19
	it("its links, also when the frame loaded a save", () => {
		const w = heldWorld(5);
		const { ecs, ids } = w;
		const Likes = ecs.relations.register({ multi: true });
		const ChildOf = ecs.relations.register();
		const link = (order: number[]) => {
			for (const i of order) ecs.relations.add(ids[i], Likes, ids[4]).add(ids[i], ChildOf, ids[4]);
		};
		const links = () =>
			[Likes, ChildOf].map((rel) => {
				const got: EntityID[] = [];
				ecs.relations.forEachSource(ids[4], rel, (e) => got.push(e));
				return [got, ids.map((e) => ecs.relations.targetsOf(e, rel))];
			});
		link([0, 3]);
		const save = ecs.snapshots.capture();
		const saved = links();
		ecs.relations.remove(ids[0], Likes).remove(ids[0], ChildOf);
		link([2, 1, 0]);
		const before = links();
		let inside: unknown;
		failsIn(w, () => {
			ecs.snapshots.restore(save);
			inside = links();
		});
		expect(inside).toEqual(saved);
		expect(links()).toEqual(before);
	});

	// contract: RESTORE-18, CHANGE-5
	it("the row ticks of a component that began to have them after the last copy", () => {
		const w = heldWorld(3);
		const { ecs, Pos, Vel, ids } = w;
		ecs.transact(1);
		ecs.trackRows(Pos);
		ecs.trackRows(Vel);
		ecs.setField(ids[1], Vel, "vx", 70);
		const ticks = () => {
			const out: number[][] = [];
			ecs.query(Pos, Vel).forEachColumns((cols, count) => {
				for (const def of [Pos, Vel])
					out.push(Array.from({ length: count }, (_, i) => cols.ticksRead(def)[i]));
			});
			return out;
		};
		const before = ticks();
		failsIn(w, (ctx) => {
			ctx.setField(ids[0], Vel, "vx", 71);
			ctx.setField(ids[0], Pos, "x", 71);
		});
		expect(ticks()).toEqual(before);
		expect(before[1][1]).toBeGreaterThan(0);
	});

	// contract: RESTORE-18, CHANGE-5
	it("the entities that left a sparse component since the last look, and not the ones before", () => {
		const w = heldWorld(4);
		const { ecs, Heat, ids } = w;
		const heard: EntityID[][] = [];
		let now: EntityID[] = [];
		ecs.observe(Heat, { onSet: (e: EntityID) => void now.push(e), granularity: "entity" });
		const frame = () => {
			now = [];
			ecs.transact(1);
			heard.push(now);
		};
		ecs.transact(1);
		ecs.setField(ids[2], Heat, "h", 5);
		ecs.removeComponent(ids[2], Heat).addComponent(ids[2], Heat, { h: 1 });
		failsIn(w, () => {});
		frame();
		ecs.setField(ids[0], Heat, "h", 2);
		failsIn(w, () => {});
		frame();
		expect(heard).toEqual([[ids[2]], [ids[0]]]);
	});
});

describe("a hash in a production build", () => {
	// contract: HASH-12
	it.runIf(!DEV)("reads no part again that carries the same number", () => {
		const { ecs } = heldWorld();
		const Likes = ecs.relations.register({ multi: true });
		const [a, b] = [ecs.spawn(), ecs.spawn()];
		ecs.relations.add(a, Likes, b);
		ecs.update(1);
		const hash = ecs.snapshots.stateHash();
		const store = ecs["_store"];
		const reads = [
			vi.spyOn(store.entityAllocator, "generations", "get"),
			vi.spyOn(SparseComponentStore.prototype, "canonicalIndices"),
			vi.spyOn(store.relations.stores[0], "forEachCanonicalTargetSet")
		];
		expect(ecs.snapshots.stateHash()).toBe(hash);
		expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0, 0]);
		ecs.relations.add(b, Likes, a);
		expect(ecs.snapshots.stateHash()).not.toBe(hash);
		expect(reads[2].mock.calls.length).toBe(1);
		vi.restoreAllMocks();
	});
});

describe("transact copies what changed", () => {
	afterEach(() => void vi.restoreAllMocks());

	function copiedBytes(fn: () => void): number {
		let bytes = 0;
		const proto = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
		const { set, slice } = proto;
		const setSpy = vi.spyOn(proto, "set").mockImplementation(function (this: Uint8Array, src, at) {
			bytes += (src as Uint8Array).byteLength ?? 0;
			set.call(this, src, at);
		});
		const sliceSpy = vi.spyOn(proto, "slice").mockImplementation(function (this: Uint8Array, a, b) {
			const out = slice.call(this, a, b);
			bytes += out.byteLength;
			return out;
		});
		fn();
		setSpy.mockRestore();
		sliceSpy.mockRestore();
		return bytes;
	}

	// contract: RESTORE-18
	it("one column of the many, and nothing in a frame after no change", () => {
		const { ecs, Vel, ids, systemRun } = heldWorld();
		const first = copiedBytes(() => ecs.transact(1));
		const idle = copiedBytes(() => ecs.transact(1));
		systemRun((ctx) => ctx.setField(ids[0], Vel, "vx", 7));
		const one = copiedBytes(() => ecs.transact(1));
		const regions = copiedBytes(() => ecs.transact(1));
		expect(idle).toBe(regions);
		const larger = heldWorld(200).ecs;
		larger.transact(1);
		expect(copiedBytes(() => larger.transact(1))).toBe(idle);
		expect(one - idle).toBe(ids.length * 4);
		expect(first - idle).toBeGreaterThan(10 * ids.length * 4);
	});

	// contract: RESTORE-19
	it("only the sources of the parents that a frame changes, and forgets them", () => {
		const ecs = make();
		const ChildOf = ecs.relations.register();
		const Likes = ecs.relations.register({ multi: true });
		const parents = Array.from({ length: 50 }, () => ecs.spawn());
		const children = parents.flatMap((parent) =>
			Array.from({ length: 10 }, () => {
				const child = ecs.spawn();
				ecs.relations.add(child, ChildOf, parent);
				ecs.relations.add(child, Likes, parent);
				return child;
			})
		);
		const kept: number[] = [];
		const records = () =>
			ecs["_store"].relations.stores.flatMap((rel) =>
				["_reverse", "_forward"].map(
					(side) =>
						(rel as never as Record<string, { _before: Map<number, unknown> } | undefined>)[side]
							?._before.size ?? 0
				)
			);
		const run = { fails: false };
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					ctx.addRelation(children[0], ChildOf, parents[7]);
					ctx.addRelation(children[0], Likes, parents[7]);
					kept.push(...records());
					if (run.fails) throw new Error("fails");
				}
			})
		);
		ecs.startup();
		const order = () => {
			const out: EntityID[][] = [];
			for (const rel of [ChildOf, Likes])
				for (const parent of parents) {
					const got: EntityID[] = [];
					ecs.relations.forEachSource(parent, rel, (s) => got.push(s));
					out.push(got);
				}
			return out;
		};
		const before = order();
		run.fails = true;
		expect(() => ecs.transact(1)).toThrow("fails");
		expect(order()).toEqual(before);
		expect(records()).toEqual([0, 0, 0, 0]);
		run.fails = false;
		ecs.transact(1);
		expect(order()).not.toEqual(before);
		expect(records()).toEqual([0, 0, 0, 0]);
		expect(kept).toEqual([2, 0, 1, 1, 2, 0, 1, 1]);
		ecs.relations.add(children[1], ChildOf, parents[8]).add(children[1], Likes, parents[8]);
		expect(records()).toEqual([0, 0, 0, 0]);
	});
});
