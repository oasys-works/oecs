// Section 1 of docs/API_AUDIT.md. Each test asserts what API_DESIGN.md asks for,
// so a red test confirms the finding and a green test refutes it.
// "control" tests must be green: they show that the probe itself works.
// A finding that the owner accepted is an expected failure. It goes red when the
// engine no longer behaves that way, and then the audit needs a new status.

import { describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	installHostCommands,
	isEcsError,
	runEveryNTicks,
	runIfAll,
	runIfAnyMatch,
	systemSet,
	uninstallHostCommands
} from "../../src/index";
import type { EntityID, SystemConfig, SystemContext } from "../../src/index";
import { observers } from "../../src/plugins/observers";
import { relations } from "../../src/plugins/relations";
import { snapshots } from "../../src/plugins/snapshots";
import { solid } from "../../src/plugins/solid";
import { typeErrors } from "./types";

declare const __DEV__: boolean;
const DEV = __DEV__;
const accepted = it.fails;
const acceptedInProd = DEV ? it : it.fails;

function world() {
	const w = ECS.create({
		deterministic: true,
		memory: { entities: 100, maxBytes: 4 << 20 },
		plugins: [relations(), snapshots()]
	});
	const P = w.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Q = w.registerComponent({ v: "i32" }, { name: "Q" });
	const S = w.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const R = w.relations.register();
	const M = w.relations.register({ multi: true });
	return { w, P, Q, S, R, M };
}

const system = (w: { registerSystem(config: SystemConfig): any }, config: Partial<SystemConfig>) =>
	w.registerSystem({ reads: [], writes: [], exclusive: true, ...config } as SystemConfig);

function inSystem(w: ReturnType<typeof world>["w"], fn: (ctx: SystemContext) => void): void {
	w.addSystems(SCHEDULE.UPDATE, system(w, { fn }));
	w.startup();
	w.update(0);
}

const THREW = Symbol("threw");
function orThrew<T>(fn: () => T): T | typeof THREW {
	try {
		return fn();
	} catch (e) {
		if (!isEcsError(e)) throw e;
		return THREW;
	}
}

function anyThrew<T>(fn: () => T): T | typeof THREW {
	try {
		return fn();
	} catch {
		return THREW;
	}
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

describe("SAFE-1 a changed query applies every filter or refuses", () => {
	// Two entities, of which the filter keeps `keep` only.
	function rows(filter: "not(sparse)" | "relation" | "sparse", includeDisabled = false) {
		const { w, P, S, R } = world();
		const keep = w.spawnBundle(P({ x: 1, y: 1 }));
		const drop = w.spawnBundle(P({ x: 2, y: 2 }));
		w.addComponent(filter === "sparse" ? keep : drop, S, { s: 1 });
		w.relations.add(keep, R, drop);
		const base: any = includeDisabled ? w.query(P).includeDisabled() : w.query(P);
		const q =
			filter === "relation" ? base.andRelation(R) : filter === "sparse" ? base.and(S) : base.not(S);
		return { keep, q };
	}
	for (const filter of ["not(sparse)", "relation", "sparse"] as const) {
		it(`control: the plain query applies ${filter}`, () => {
			const { keep, q } = rows(filter);
			const got: EntityID[] = [];
			q.forEachEntity((e: EntityID) => got.push(e));
			expect(got).toEqual([keep]);
		});
		for (const walk of ["forEachArchetype", "forEachColumns"] as const) {
			for (const disabled of [false, true]) {
				acceptedInProd(`${walk} with ${filter}${disabled ? " and includeDisabled" : ""}`, () => {
					const { q } = rows(filter, disabled);
					const P = q.defs[0];
					const got = orThrew(() => {
						let n = 0;
						q.changed(P)[walk]((c: any, count?: number) => (n += count ?? c.entityCount));
						return n;
					});
					expect([1, THREW]).toContain(got);
				});
			}
		}
	}
});

describe("SAFE-2 a dense walk applies a sparse term or refuses", () => {
	function setup() {
		const { w, P, S } = world();
		const e = w.spawnBundle(P({ x: 1, y: 1 }));
		w.spawnBundle(P({ x: 2, y: 2 }));
		w.addComponent(e, S, { s: 1 });
		return { w, P, S, q: w.query(P, S) as any, e };
	}
	acceptedInProd("entityCount", () => {
		expect([1, THREW]).toContain(orThrew(() => setup().q.entityCount));
	});
	acceptedInProd("forEachColumns", () => {
		const { q } = setup();
		let n = 0;
		const got = orThrew(() => (q.forEachColumns((_: unknown, c: number) => (n += c)), n));
		expect([1, THREW]).toContain(got);
	});
	acceptedInProd("forEachArchetype", () => {
		const { q } = setup();
		let n = 0;
		const got = orThrew(() => (q.forEachArchetype((a: any) => (n += a.entityCount)), n));
		expect([1, THREW]).toContain(got);
	});
	acceptedInProd("runIfAnyMatch does not run the system when nothing matches", () => {
		const { w, S, q, e } = setup();
		w.removeComponent(e, S);
		let runs = 0;
		orThrew(() => {
			w.addSystems(SCHEDULE.UPDATE, {
				system: system(w, { fn: () => void runs++ }),
				runIf: runIfAnyMatch(q)
			});
			w.startup();
			w.update(0);
		});
		expect(runs).toBe(0);
	});
	if (DEV) {
		it("control: a dense query compiles", () => {
			expect(typeErrors("w.query(P).entityCount; w.query(P).forEachColumns(() => {});")).toEqual(
				[]
			);
		});
		it("control: the types refuse query(P, S).forEachColumns", () => {
			expect(typeErrors("w.query(P, S).forEachColumns(() => {});")).not.toEqual([]);
		});
		for (const snippet of [
			"w.query(P, S).entityCount;",
			"w.query(P).not(S).entityCount;",
			"w.query(P).not(S).forEachColumns(() => {});",
			"w.query(P).andRelation(R).forEachColumns(() => {});",
			"w.query(P).not(S).changed(P).forEachArchetype(() => {});"
		]) {
			accepted(`the types refuse ${snippet}`, () => {
				expect(typeErrors(snippet)).not.toEqual([]);
			});
		}
	}
});

function savedWorld() {
	const s = world();
	const { w, P, Q, S, R, M } = s;
	const es: EntityID[] = [];
	for (let i = 0; i < 6; i++) es.push(w.spawnBundle(P({ x: i + 1, y: i + 2 })));
	w.addComponent(es[1], Q, { v: 7 });
	w.addComponent(es[2], S, { s: 9 });
	w.relations.add(es[0], R, es[1]);
	w.relations.add(es[3], M, es[4]);
	w.relations.add(es[3], M, es[5]);
	w.despawn(w.spawn());
	w.startup();
	return { ...s, es };
}

// The frame is [magic, version, dense, sparse, host, storage] lengths, then the sections.
function sectionOffsets(save: Uint8Array) {
	const v = new DataView(save.buffer, save.byteOffset, save.byteLength);
	const sparse = 24 + v.getUint32(8, true);
	const relation = sparse + 8 + v.getUint32(sparse, true);
	const host = sparse + v.getUint32(12, true);
	const freeCount = v.getUint32(host + 12, true);
	return { relation, host, firstRow: host + 16 + freeCount * 4 + 4 };
}

function patched(save: Uint8Array, offset: number, value: number): Uint8Array {
	const out = save.slice();
	new DataView(out.buffer).setUint32(offset, value, true);
	return out;
}

// The live world differs from the save, so a half-done restore shows.
function liveWorldAfterSave() {
	const s = savedWorld();
	const save = s.w.snapshots.capture();
	s.w.setField(s.es[0], s.P, "x", 999);
	return { ...s, save };
}

function* corruptions(save: Uint8Array) {
	for (let i = 0; i < save.length; i++) {
		if (save[i] === 0 && i >= 200 && i < save.length - 400) continue;
		for (const value of [0, 1, 169, 255]) {
			if (save[i] === value) continue;
			const bytes = save.slice();
			bytes[i] = value;
			yield { at: `byte ${i} = ${value}`, bytes };
		}
	}
}

describe("SAFE-3 a restore that throws leaves the world unchanged", () => {
	it("control: a good save restores, and a bad magic number changes nothing", () => {
		const { w, P, es, save } = liveWorldAfterSave();
		const before = w.snapshots.capture();
		expect(() => w.snapshots.restore(patched(save, 0, 0))).toThrow();
		expect(same(before, w.snapshots.capture())).toBe(true);
		w.snapshots.restore(save);
		expect(w.getField(es[0], P, "x")).toBe(1);
	});
	it("a wrong relation count", () => {
		const { w, P, es, save } = liveWorldAfterSave();
		expect(() => w.snapshots.restore(patched(save, sectionOffsets(save).relation, 77))).toThrow();
		expect(w.getField(es[0], P, "x")).toBe(999);
	});
	it("an unknown archetype in the host rows", () => {
		const { w, P, es, save } = liveWorldAfterSave();
		expect(() => w.snapshots.restore(patched(save, sectionOffsets(save).firstRow, 77))).toThrow();
		expect(w.getField(es[0], P, "x")).toBe(999);
	});
	it("every one-byte corruption that throws", () => {
		const { save } = liveWorldAfterSave();
		let live = liveWorldAfterSave();
		const before = live.w.snapshots.capture();
		const count = { tried: 0, threw: 0, differs: 0, cannotCapture: 0 };
		for (const { bytes } of corruptions(save)) {
			count.tried++;
			if (anyThrew(() => live.w.snapshots.restore(bytes)) === THREW) {
				count.threw++;
				const after = anyThrew(() => live.w.snapshots.capture());
				if (after === THREW) count.cannotCapture++;
				else if (!same(before, after)) count.differs++;
				else continue;
			}
			live = liveWorldAfterSave();
		}
		console.log(`SAFE-3 ${DEV ? "dev" : "prod"}`, count);
		expect(count.threw).toBeGreaterThan(0);
		expect(count.differs + count.cannotCapture).toBe(0);
	});
});

describe("SAFE-4 a malformed save is refused", () => {
	it("a free list that names a live entity", () => {
		const { w, P, es, save } = liveWorldAfterSave();
		const restored = anyThrew(() =>
			w.snapshots.restore(patched(save, sectionOffsets(save).host + 16, 0))
		);
		if (restored === THREW) return;
		const spawned: EntityID[] = [];
		anyThrew(() => {
			for (let i = 0; i < 4; i++) spawned.push(w.spawnBundle(P({ x: 0, y: 0 })));
		});
		expect(spawned.filter((e) => es.includes(e))).toEqual([]);
	});
	it("an enabled count above the row count", () => {
		const { w, save } = liveWorldAfterSave();
		const { firstRow } = sectionOffsets(save);
		expect(() => w.snapshots.restore(patched(save, firstRow + 8, 1000))).toThrow();
	});
	it("every one-byte corruption that loads gives a world that works", () => {
		const { save } = liveWorldAfterSave();
		const count = { tried: 0, loaded: 0, broken: 0 };
		const causes = new Map<string, string>();
		for (const { at, bytes } of corruptions(save)) {
			count.tried++;
			const { w, P, es } = savedWorld();
			if (anyThrew(() => w.snapshots.restore(bytes)) === THREW) continue;
			count.loaded++;
			try {
				w.query(P).forEachColumns((c, n) => {
					const x = c.read(P).x;
					for (let i = 0; i < n; i++) if (x[i] === undefined) throw new Error("row without data");
				});
				w.query(P).forEachEntity((e) => {
					if (!w.isAlive(e)) throw new Error("query gave a dead entity");
				});
				const known = new Set(es.filter((e) => w.isAlive(e)));
				for (let i = 0; i < 4; i++) {
					const e = w.spawnBundle(P({ x: 1, y: 1 }));
					if (known.has(e)) throw new Error("spawn gave a live id");
					known.add(e);
				}
				for (const e of known) w.despawn(e);
				w.update(0);
				w.snapshots.capture();
			} catch (e) {
				count.broken++;
				const cause = (e as Error).message.replace(/\d+/g, "N").slice(0, 70);
				if (!causes.has(cause)) causes.set(cause, at);
			}
		}
		console.log(`SAFE-4 ${DEV ? "dev" : "prod"}`, count, causes);
		expect(count.broken).toBe(0);
	});
	accepted("a changed field value is noticed", () => {
		const { w, save } = liveWorldAfterSave();
		const other = savedWorld();
		other.w.setField(other.es[0], other.P, "x", 77);
		const changed = other.w.snapshots.capture();
		const offset = save.findIndex((b, i) => b !== changed[i]);
		expect([save[offset], changed[offset]]).toEqual([1, 77]);
		expect(() => w.snapshots.restore(patched(save, offset, 77))).toThrow();
	});
});

describe("SAFE-5 an old ref never touches another entity", () => {
	it("control: a fresh ref writes its own entity", () => {
		const { w, P } = world();
		const e = w.spawnBundle(P({ x: 1, y: 1 }));
		inSystem(w, (ctx) => void (ctx.ref(P, e).x = 5));
		expect(w.getField(e, P, "x")).toBe(5);
	});
	acceptedInProd("ctx.ref kept across a flush that moves its entity", () => {
		const { w, P, Q } = world();
		const a = w.spawnBundle(P({ x: 1, y: 1 }));
		const b = w.spawnBundle(P({ x: 2, y: 2 }));
		const c = w.spawnBundle(P({ x: 3, y: 3 }));
		orThrew(() =>
			inSystem(w, (ctx) => {
				const r = ctx.ref(P, b);
				ctx.commands.add(b, Q({ v: 1 }));
				ctx.flush();
				r.x = 5;
			})
		);
		expect([w.getField(a, P, "x"), w.getField(c, P, "x")]).toEqual([1, 3]);
	});
	acceptedInProd("ecs.refRead kept after a despawn", () => {
		const { w, P } = world();
		const a = w.spawnBundle(P({ x: 1, y: 1 }));
		w.spawnBundle(P({ x: 2, y: 2 }));
		const r = w.refRead(P, a);
		w.despawn(a);
		expect(orThrew(() => r.x)).not.toBe(2);
	});
});

describe("SAFE-6 `after` a backend system orders the two", () => {
	function order(withBackend: boolean, bodyToo: boolean) {
		const { w } = world();
		const log: string[] = [];
		const be = system(w, {
			name: "be",
			backendHandle: 1 as any,
			...(bodyToo ? { fn: () => void log.push("be") } : {})
		});
		const user = system(w, { name: "user", fn: () => void log.push("user") });
		if (withBackend)
			w.attachBackend({ run: () => void log.push("be"), setLayout: () => {} } as any);
		w.addSystems(SCHEDULE.UPDATE, { system: user, ordering: { after: [be] } }, be);
		w.startup();
		w.update(0);
		return log;
	}
	it("control: a backend system that also has fn", () => {
		expect(order(true, true)).toEqual(["be", "user"]);
	});
	it("a backend system without fn", () => {
		const got = orThrew(() => order(true, false));
		if (got !== THREW) expect(got).toEqual(["be", "user"]);
	});
});

describe("SAFE-7 uninstalling from the wrong world", () => {
	it("control: the right world returns true", () => {
		const { w } = world();
		expect(uninstallHostCommands(w, installHostCommands(w))).toBe(true);
	});
	it("returns false and keeps the pending edit", () => {
		const { w, P } = world();
		const e = w.spawnBundle(P({ x: 1, y: 1 }));
		const queue = installHostCommands(w);
		w.startup();
		queue.setField(e, P, "x", 42);
		const result = orThrew(() => uninstallHostCommands(world().w, queue));
		w.update(0);
		expect([result === true, w.getField(e, P, "x")]).toEqual([false, 42]);
	});
});

describe("SAFE-8 cols.read arrays are read-only", () => {
	if (DEV) {
		it("control: reading compiles, and getColumnRead refuses a write", () => {
			expect(typeErrors("w.query(P).forEachColumns((c) => { void c.read(P).x[0]; });")).toEqual([]);
			expect(
				typeErrors('w.query(P).forEachArchetype((a) => { a.getColumnRead(P, "x")[0] = 1; });')
			).not.toEqual([]);
		});
		it("the types refuse a write", () => {
			expect(typeErrors("w.query(P).forEachColumns((c) => { c.read(P).x[0] = 1; });")).not.toEqual(
				[]
			);
		});
	}
	for (const how of ["mut", "read"] as const) {
		const run = how === "mut" ? it : accepted;
		run(
			`${how === "mut" ? "control: " : ""}changed() sees a write through cols.${how}, or it is refused`,
			() => {
				const { w, P } = world();
				w.spawnBundle(P({ x: 1, y: 1 }));
				let write = false;
				let refused = false;
				let seen = 0;
				const writer = system(w, {
					fn: () => {
						if (!write) return;
						refused =
							orThrew(() => w.query(P).forEachColumns((c) => void (c[how](P).x[0] = 9))) === THREW;
					}
				});
				const reader = system(w, {
					fn: () => {
						seen = 0;
						w.query(P)
							.changed(P)
							.forEachArchetype(() => void seen++);
					}
				});
				w.addSystems(SCHEDULE.UPDATE, writer, reader);
				w.startup();
				w.update(0);
				w.update(0);
				expect(seen).toBe(0);
				write = true;
				w.update(0);
				expect(refused || seen === 1).toBe(true);
			}
		);
	}
});

describe("SAFE-9 removing an undefined target removes nothing", () => {
	function linked() {
		const s = world();
		const [a, b, c] = [s.w.spawn(), s.w.spawn(), s.w.spawn()];
		s.w.relations.add(a, s.M, b).add(a, s.M, c);
		return { ...s, a, b, c };
	}
	it("control: one target removes one link, and an omitted target removes all", () => {
		const { w, M, a, b, c } = linked();
		w.relations.remove(a, M, b);
		expect(w.relations.targetsOf(a, M)).toEqual([c]);
		w.relations.remove(a, M);
		expect(w.relations.targetsOf(a, M)).toEqual([]);
	});
	it("ecs.relations.remove(a, M, undefined)", () => {
		const { w, M, a, b, c } = linked();
		orThrew(() => w.relations.remove(a, M, undefined));
		expect(w.relations.targetsOf(a, M)).toEqual([b, c]);
	});
	it("ctx.removeRelation(a, M, undefined)", () => {
		const { w, M, a, b, c } = linked();
		orThrew(() => inSystem(w, (ctx) => void ctx.removeRelation(a, M, undefined)));
		expect(w.relations.targetsOf(a, M)).toEqual([b, c]);
	});
	if (DEV) {
		it("control: an EntityID target compiles", () => {
			expect(typeErrors("w.relations.remove(a, M, a);")).toEqual([]);
		});
		it("the types refuse a target that may be undefined", () => {
			expect(typeErrors("w.relations.remove(a, M, maybe);")).not.toEqual([]);
		});
	}
});

describe("SAFE-10 a stale id never touches the entity that took its slot", () => {
	function reused() {
		const s = world();
		const old = s.w.spawnBundle(s.P({ x: 1, y: 1 }));
		s.w.despawn(old);
		const next = s.w.spawnBundle(s.P({ x: 2, y: 2 }));
		return { ...s, old, next };
	}
	it("control: the slot is reused under a new id", () => {
		const { w, old, next } = reused();
		expect([old === next, w.isAlive(old), w.isAlive(next)]).toEqual([false, false, true]);
	});
	it("getField", () => {
		const { w, P, old } = reused();
		expect(orThrew(() => w.getField(old, P, "x"))).not.toBe(2);
	});
	it("setField", () => {
		const { w, P, old, next } = reused();
		orThrew(() => w.setField(old, P, "x", 77));
		expect(w.getField(next, P, "x")).toBe(2);
	});
});

describe("SAFE-11 missing data never looks like data", () => {
	it("getField of a dense component the entity lacks", () => {
		const { w, P, Q } = world();
		const e = w.spawnBundle(P({ x: 1, y: 1 }));
		expect(typeof orThrew(() => w.getField(e, Q, "v"))).not.toBe("number");
	});
	it("getField of a sparse component the entity lacks", () => {
		const { w, P, S } = world();
		const e = w.spawnBundle(P({ x: 1, y: 1 }));
		expect(typeof orThrew(() => w.getField(e, S, "s"))).not.toBe("number");
	});
	it("singleEntity with no match", () => {
		const { w, P } = world();
		expect(orThrew(() => w.query(P).singleEntity())).not.toBe(undefined);
	});
	it("singleEntity with two matches", () => {
		const { w, P } = world();
		w.spawnBundle(P({ x: 1, y: 1 }));
		w.spawnBundle(P({ x: 2, y: 2 }));
		expect(orThrew(() => w.query(P).singleEntity())).toBe(THREW);
	});
});

// These are mistakes in the code, so the rules ask only the dev build to catch them.
describe.runIf(DEV)("SAFE-12 dev mode catches a life cycle mistake", () => {
	it("startup() twice", () => {
		const { w } = world();
		w.startup();
		expect(() => w.startup()).toThrow();
	});
	it("update() before startup() when startup work is waiting", () => {
		const { w } = world();
		w.addSystems(SCHEDULE.STARTUP, system(w, { fn: () => {} }));
		expect(() => w.update(0)).toThrow();
	});
	it("update() after dispose()", () => {
		const { w } = world();
		w.startup();
		w.dispose();
		expect(() => w.update(0)).toThrow();
	});
	it("spawnBundle() after dispose()", () => {
		const { w, P } = world();
		w.startup();
		w.dispose();
		expect(() => w.spawnBundle(P({ x: 1, y: 1 }))).toThrow();
	});
	it("removeSystem twice runs onRemoved once", () => {
		const { w } = world();
		let removed = 0;
		const s = system(w, { fn: () => {}, onRemoved: () => void removed++ });
		w.removeSystem(s);
		orThrew(() => w.removeSystem(s));
		expect(removed).toBe(1);
	});
	it("removeSystem with a system of another world", () => {
		const a = world().w;
		let removed = 0;
		const s = system(a, { fn: () => {}, onRemoved: () => void removed++ });
		orThrew(() => world().w.removeSystem(s));
		expect(removed).toBe(0);
	});
});

describe("SAFE-13 onAdded runs when a system is added", () => {
	it("control: a system scheduled before startup gets it once", () => {
		const { w } = world();
		let added = 0;
		w.addSystems(SCHEDULE.UPDATE, system(w, { fn: () => {}, onAdded: () => void added++ }));
		w.startup();
		expect(added).toBe(1);
	});
	it("a system added after startup gets it, or the call is refused", () => {
		const { w } = world();
		w.startup();
		let added = 0;
		const got = orThrew(() => {
			w.addSystems(SCHEDULE.UPDATE, system(w, { fn: () => {}, onAdded: () => void added++ }));
			w.update(0);
		});
		expect(got === THREW || added === 1).toBe(true);
	});
	it("a system that no phase holds does not get it", () => {
		const { w } = world();
		let added = 0;
		system(w, { fn: () => {}, onAdded: () => void added++ });
		w.startup();
		expect(added).toBe(0);
	});
});

describe("SAFE-34 changed() uses the clock of the one that asks", () => {
	// `Q` changes at frame 3. Each reader logs the frames in which it sees that.
	function sees(reader: "body" | "condition" | "set" | "observer" | "host", unrelated: boolean) {
		const w = ECS.create({ plugins: [observers()] });
		const P = w.registerComponent({ x: "i32" });
		const Q = w.registerComponent({ v: "i32" });
		const e = w.spawnBundle(P({ x: 0 }), Q({ v: 0 }));
		const at: number[] = [];
		let frame = 0;
		const changed = () => {
			let n = 0;
			w.query(Q)
				.changed(Q)
				.forEachArchetype(() => void n++);
			return n > 0;
		};
		const log = () => void at.push(frame);
		const look = () => void (changed() && log());
		const every = runEveryNTicks(5);
		const gate = runIfAll(every, { name: "changed", reads: [Q], evaluate: changed });
		if (reader === "body")
			w.addSystems(SCHEDULE.UPDATE, { system: system(w, { fn: look }), runIf: every });
		if (reader === "condition")
			w.addSystems(SCHEDULE.UPDATE, { system: system(w, { fn: log }), runIf: gate });
		if (reader === "set") {
			const set = systemSet("gated");
			w.configureSet(set, { runIf: gate });
			w.addSystems(SCHEDULE.UPDATE, { system: system(w, { fn: log }), set });
		}
		if (reader === "observer") w.observe(P, { access: { reads: [P, Q] }, onSet: look });
		w.addSystems(
			SCHEDULE.POST_UPDATE,
			system(w, {
				fn: (ctx) => {
					if (frame === 3) ctx.setField(e, Q, "v", 1);
					if (frame % 5 === 0) ctx.setField(e, P, "x", frame);
				}
			})
		);
		if (unrelated)
			w.addSystems(SCHEDULE.POST_UPDATE, {
				system: system(w, { fn: () => {} }),
				runIf: runEveryNTicks(4)
			});
		w.startup();
		for (; frame < 16; frame++) {
			w.update(0);
			if (reader === "host") look();
		}
		return at;
	}
	for (const unrelated of [false, true]) {
		const beside = unrelated ? ", beside an unrelated system" : "";
		it(`control: a system body${beside}`, () => {
			expect(sees("body", unrelated)).toEqual([0, 5]);
		});
		for (const reader of ["condition", "set", "observer"] as const) {
			it(`${reader}${beside}`, () => {
				expect(sees(reader, unrelated)).toEqual([0, 5]);
			});
		}
		it(`host${beside}`, () => {
			expect(sees("host", unrelated)).toEqual([0, 3]);
		});
	}
});

describe("SAFE-69 an archetype view reports each write after its last publish", () => {
	for (const granularity of ["entity", "archetype"] as const) {
		it(`${granularity === "entity" ? "control: " : ""}${granularity} view, a host write right after it is made`, () => {
			const w = ECS.create({ plugins: [solid()] });
			const P = w.registerComponent({ x: "i32" });
			const e = w.spawnBundle(P({ x: 1 }));
			w.startup();
			w.update(0);
			const view = w.solid.component(P, (row) => row.field("x"), { granularity });
			w.setField(e, P, "x", 7);
			w.update(0);
			w.update(0);
			expect(view.cell(e)()).toBe(7);
		});
		for (const first of ["solid", "observers"] as const) {
			it(`${granularity} view, a write in an onSet observer, ${first} first`, () => {
				const list = [solid(), observers()];
				if (first === "observers") list.reverse();
				const w = ECS.create({
					plugins: list as unknown as [ReturnType<typeof solid>, ReturnType<typeof observers>]
				});
				const P = w.registerComponent({ x: "i32" });
				const Q = w.registerComponent({ v: "i32" });
				const e = w.spawnBundle(P({ x: 1 }), Q({ v: 1 }));
				w.observe(P, {
					access: { reads: [P], writes: [Q] },
					onSet: (_, ctx) => void ctx.setField(e, Q, "v", ctx.getField(e, P, "x"))
				});
				w.startup();
				const view = w.solid.component(Q, (row) => row.field("v"), { granularity });
				w.update(0);
				w.update(0);
				w.setField(e, P, "x", 42);
				w.update(0);
				w.update(0);
				expect(view.cell(e)()).toBe(42);
			});
		}
	}
});
