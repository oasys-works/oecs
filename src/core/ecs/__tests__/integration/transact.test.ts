import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID, StoredEntity } from "../../entity";
import type { SystemContext } from "../../system_context";
import type { Plugin } from "../../plugin";
import { ECS_ERROR } from "../../utils/error";
import { eventKey, signalKey } from "../../event";
import { resourceKey } from "../../resource";
import { HostCommandRecorder, replayCommandLog } from "../../command_log";
import { installHostCommands } from "../../host_commands";
import { snapshots } from "../../../../plugins/snapshots";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { events } from "../../../../plugins/events";
import { fixedSabAllocator, readStoreHeader } from "../../../store";

const STEP = 1 / 64;
const Counter = resourceKey<number>("counter");
const Hit = eventKey<{ v: number }>("hit");
const Ping = signalKey("ping");

function rng(seed: number): (n: number) => number {
	let s = seed | 0;
	return (n) => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
}

const base = (options: object = {}) =>
	ECS.create({
		fixedTimestep: STEP,
		plugins: [snapshots(), events(), relations(), observers()],
		...options
	});

function system(world: ECS<any>, phase: SCHEDULE, fn: (ctx: SystemContext) => void): void {
	world.addSystems(
		phase,
		world.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => fn(ctx) })
	);
}

function code(fn: () => unknown): unknown {
	try {
		fn();
	} catch (err) {
		return (err as { category?: unknown }).category ?? err;
	}
	return "no throw";
}

function lockstepWorld(seed: number, float: boolean) {
	const type = float ? "f64" : "i32";
	const world = base({ deterministic: !float, memory: { columnCapacity: 4 } });
	const A = world.registerComponent({ x: type, y: "i16" } as { x: "f64"; y: "i16" });
	const B = world.registerComponent({ z: type } as { z: "f64" });
	const T = world.registerTag();
	const S = world.registerComponent({ s: type } as { s: "f64" }, { storage: "sparse" });
	const Parent = world.relations.register({ onDeleteTarget: "delete" });
	const Likes = world.relations.register({ multi: true, onDeleteTarget: "clear" });
	world.events.register(Hit, ["v"]);
	world.events.registerSignal(Ping);
	world.resources.register(Counter, 0);
	world.trackRows(B);
	const all = world.query(A).includeDisabled();
	const bs = world.query(B).includeDisabled();
	const changedA = world.query(A).changed(A);
	const sparse = world.query().and(S);

	const log: unknown[] = [];
	const fault = { left: -1, seen: 0 };
	const point = () => {
		fault.seen++;
		if (fault.left >= 0 && fault.left-- === 0) throw new Error("injected");
	};
	const num = (pick: (n: number) => number) =>
		float ? pick(1 << 30) / 7 : pick(1 << 30) - (1 << 29);

	const observe = (name: string) => (e: StoredEntity) => {
		point();
		log.push([name, e]);
	};
	world.observe(A, {
		onAdd: (e, ctx) => {
			observe("add")(e);
			if ((e as number) % 5 === 0) ctx.commands.add(e, T);
		},
		onRemove: observe("remove"),
		onDisable: observe("disable"),
		onEnable: observe("enable"),
		access: { reads: [A], writes: [T] } as never
	});
	world.observe(A, {
		granularity: "entity",
		onSet: (e, ctx) => {
			observe("set")(e);
			if ((e as number) % 3 === 0) ctx.commands.add(e, B, { z: 1 });
		},
		access: { reads: [A], writes: [B] }
	});
	world.observe(B, {
		onSet: (arch) => {
			point();
			log.push(["archset", arch.id, arch.entityCount]);
		},
		access: { reads: [B] }
	});
	world.observe(S, {
		granularity: "entity",
		onSet: observe("sparseset"),
		access: {}
	});

	const list = (q: { forEachEntity(cb: (e: EntityID) => void): void }) => {
		const out: EntityID[] = [];
		q.forEachEntity((e) => void out.push(e));
		return out;
	};

	[SCHEDULE.FIXED_UPDATE, SCHEDULE.PRE_UPDATE, SCHEDULE.UPDATE, SCHEDULE.POST_UPDATE].forEach(
		(phase, p) => {
			system(world, phase, (ctx) => {
				const n = ctx.getResource(Counter);
				ctx.setResource(Counter, n + 1);
				const pick = rng(seed * 7919 + n * 31 + p);
				const live = [...new Set([...list(all), ...list(bs)])];
				log.push([
					"phase",
					p,
					ctx.ecsTick,
					ctx.readEvents(Hit).v.slice(),
					ctx.readEvents(Ping).length
				]);
				const changed: unknown[] = [];
				changedA.forEachArchetype((arch) => {
					if (arch.entityCount > 0) changed.push([arch.id, arch.entityCount]);
				});
				log.push(["changed", changed]);
				for (let i = 0; i < 6 + pick(10); i++) {
					point();
					const v = num(pick);
					const op = pick(15);
					if (op < 3 || live.length === 0) {
						const e = ctx.commands.spawn(A({ x: v, y: i }));
						if (op === 1) ctx.commands.add(e, B, { z: v });
						continue;
					}
					const e = live[pick(live.length)];
					const o = live[pick(live.length)];
					if (op === 3) ctx.commands.add(e, B, { z: v });
					else if (op === 4) ctx.commands.remove(e, pick(2) ? A : B);
					else if (op === 5) ctx.commands.remove(e, A).add(e, A, { x: v, y: i });
					else if (op === 6) ctx.commands.add(e, T).disable(e);
					else if (op === 7) ctx.commands.enable(e);
					else if (op === 8) ctx.commands.despawn(e);
					else if (op === 9) ctx.addSparse(e, S, { s: v });
					else if (op === 10 && ctx.hasSparse(e, S)) {
						if (pick(2)) ctx.removeSparse(e, S);
						else ctx.setField(e, S, "s", v);
					} else if (op === 11 && o < e) ctx.addRelation(e, Parent, o);
					else if (op === 12) ctx.addRelation(e, Likes, o);
					else if (op === 13) {
						ctx.emit(Hit, { v: i });
						ctx.emit(Ping);
						if (ctx.hasRelation(e, Likes)) ctx.removeRelation(e, Likes);
					} else if (ctx.hasComponent(e, A)) ctx.setField(e, A, "x", v);
				}
			});
		}
	);
	world.startup();

	const dump = () => {
		const ids = [...new Set([...list(all), ...list(bs), ...list(sparse)])];
		return JSON.stringify([
			world.entityCount,
			world.fixedAlpha,
			world.resources.get(Counter),
			list(all),
			list(bs),
			list(world.query(A)),
			list(world.query(B, T)),
			list(sparse),
			ids.map((e) => [
				e,
				world.isDisabled(e),
				world.hasComponent(e, A) ? [world.getField(e, A, "x"), world.getField(e, A, "y")] : 0,
				world.hasComponent(e, B) ? world.getField(e, B, "z") : 0,
				world.hasComponent(e, T),
				world.hasSparse(e, S) ? world.getField(e, S, "s") : 0,
				world.relations.targetOf(e, Parent) ?? 0,
				world.relations.targetsOf(e, Likes),
				world.relations.sourcesOf(e, Parent),
				world.relations.sourcesOf(e, Likes)
			])
		]);
	};
	const hostWrite = (frame: number) => {
		const pick = rng(seed * 131 + frame);
		const live = list(all);
		if (live.length > 0) {
			world.setField(live[pick(live.length)], A, "x", num(pick));
			if (pick(4) === 0) world.despawn(live[pick(live.length)]);
		}
		if (pick(3) === 0) world.events.emit(Hit, { v: 1000 + frame });
	};
	return { world, log, fault, dump, hostWrite };
}

describe("transact: a world that fails and retries equals a world that never failed", () => {
	for (const float of [false, true]) {
		// contract: CHANGE-5, RESTORE-13, RESTORE-19, ROW-6, QUERY-10
		it(`random faults in every frame, ${float ? "float" : "integer"} columns`, () => {
			let failures = 0;
			for (let seed = 1; seed <= 25; seed++) {
				const clean = lockstepWorld(seed, float);
				const faulty = lockstepWorld(seed, float);
				const pick = rng(seed);
				for (let frame = 0; frame < 30; frame++) {
					const where = `seed ${seed} frame ${frame}`;
					const dt = [0, 0.5, 1, 1.75, 2.5][pick(5)] * STEP;
					clean.hostWrite(frame);
					faulty.hostWrite(frame);
					const before = faulty.dump();
					const logged = faulty.log.length;
					clean.fault.seen = 0;
					clean.world.update(dt);
					for (let attempt = 0; attempt < 2; attempt++) {
						faulty.fault.left = pick(clean.fault.seen);
						expect(() => faulty.world.transact(dt), where).toThrow("injected");
						failures++;
						expect(faulty.dump(), `${where} rolled back`).toBe(before);
						faulty.log.length = logged;
					}
					faulty.fault.left = -1;
					faulty.world.transact(dt);
					expect(faulty.dump(), where).toBe(clean.dump());
					expect(JSON.stringify(faulty.log), where).toBe(JSON.stringify(clean.log));
					if (!float) {
						expect(faulty.world.snapshots.stateHash(), where).toBe(
							clean.world.snapshots.stateHash()
						);
					}
				}
			}
			expect(failures).toBe(25 * 30 * 2);
		}, 60_000);
	}
});

describe("transact: what a failed frame gives back", () => {
	it("throws the original error", () => {
		const world = base();
		const boom = new Error("boom");
		system(world, SCHEDULE.UPDATE, () => {
			throw boom;
		});
		world.startup();
		let got: unknown;
		try {
			world.transact(STEP);
		} catch (err) {
			got = err;
		}
		expect(got).toBe(boom);
	});

	// contract: DEFER-15
	it("the commands that waited before the frame go back", () => {
		const run = (fails: boolean) => {
			let ctx!: SystemContext;
			const early: Plugin<{}> = {
				name: "early",
				install(host) {
					ctx = host.context;
					return {};
				}
			};
			const world = ECS.create({ plugins: [snapshots(), early] });
			const A = world.registerComponent({ x: "i32" });
			const B = world.registerComponent({ z: "i32" });
			const ids = [1, 2, 3, 4, 5].map((x) => world.spawnBundle(A({ x })));
			system(world, SCHEDULE.UPDATE, (own) => {
				own.flush();
				own.commands.add(ids[4], B, { z: -1 }).add(ids[0], B, { z: -2 }).despawn(ids[0]);
				throw new Error("boom");
			});
			world.startup();
			ctx.commands.add(ids[0], B, { z: 7 }).remove(ids[1], A).despawn(ids[2]).disable(ids[3]);
			ctx.commands.spawn(B({ z: 8 }));
			if (fails) expect(() => world.transact(STEP)).toThrow("boom");
			world.flush();
			const bs: number[] = [];
			world.query(B).forEachEntity((e) => void bs.push(world.getField(e, B, "z")));
			const left = ids.map((e) =>
				world.isAlive(e) ? [world.hasComponent(e, A), world.isDisabled(e)] : "dead"
			);
			return { bs: bs.sort(), left };
		};
		const never = run(false);
		expect(never.bs).toEqual([7, 8]);
		expect(never.left).toEqual([
			[true, false],
			[false, false],
			"dead",
			[true, true],
			[true, false]
		]);
		expect(run(true)).toEqual(never);
	});

	// contract: RESTORE-13, RESTORE-16
	it("a fixed step that throws and is retried counts once", () => {
		const world = base();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0 });
		let bad = true;
		system(world, SCHEDULE.FIXED_UPDATE, (ctx) => {
			ctx.setField(e, P, "x", ctx.getField(e, P, "x") + 1);
			if (bad) throw new Error("boom");
		});
		world.startup();
		expect(() => world.transact(STEP * 1.5)).toThrow("boom");
		expect(world.fixedAlpha).toBe(0);
		bad = false;
		world.transact(STEP * 1.5);
		expect(world.getField(e, P, "x")).toBe(1);
		expect(world.fixedAlpha).toBe(0.5);
	});

	// contract: STORE-22
	it("a memory cap hit inside a flush leaves no partial batch", () => {
		const world = ECS.create({
			memory: { columnCapacity: 64, maxBytes: 4 << 20 },
			plugins: [snapshots()]
		});
		const P = world.registerComponent({ a: "f64", b: "f64", c: "f64", d: "f64" });
		const Q = world.registerComponent({ x: "i32" });
		const ids: EntityID[] = [];
		for (let i = 0; i < 40_000; i++) {
			const e = world.spawn();
			world.addComponent(e, Q, { x: i });
			ids.push(e);
		}
		let grow = true;
		system(world, SCHEDULE.UPDATE, (ctx) => {
			for (const e of grow ? ids : ids.slice(0, 3)) {
				ctx.commands.add(e, P, { a: 1, b: 2, c: 3, d: 4 });
			}
		});
		world.startup();
		const withP = world.query(P);
		expect(code(() => world.transact(0))).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(withP.entityCount).toBe(0);
		expect(world.query(Q).entityCount).toBe(40_000);
		expect(ids.every((e, i) => world.getField(e, Q, "x") === i)).toBe(true);
		grow = false;
		world.transact(0);
		expect(withP.entityCount).toBe(3);
	});

	describe("the memory that a failed frame took", () => {
		const cap = 4 << 20;
		const backings = {
			heap: () => "heap" as const,
			shared: () => "shared" as const,
			"fixed shared": () => ({ allocator: fixedSabAllocator(cap) }),
			wasm: () => ({ wasm: { maximumPages: 72 } })
		};
		const eight = () =>
			({ a: "i32", b: "i32", c: "i32", d: "i32", e: "i32", f: "i32", g: "i32", h: "i32" }) as const;
		const row = (v: number) => ({ a: v, b: v, c: v, d: v, e: v, f: v, g: v, h: v });

		function cappedWorld(backing: ReturnType<(typeof backings)[keyof typeof backings]>) {
			const world = ECS.create({
				deterministic: true,
				memory: {
					backing,
					columnCapacity: 64,
					...(typeof backing === "object" && "wasm" in backing ? {} : { maxBytes: cap })
				},
				plugins: [snapshots()]
			});
			const Kept = world.registerComponent({ v: "i32" });
			const Flood = world.registerComponent(eight());
			const Normal = world.registerComponent(eight());
			const kept: EntityID[] = [];
			for (let i = 0; i < 100; i++) kept.push(world.spawnBundle(Kept({ v: i })));
			world.spawnBundle(Flood(row(-1)));
			let mode: "flood" | "normal" | "idle" = "idle";
			system(world, SCHEDULE.UPDATE, (ctx) => {
				if (mode === "flood") {
					for (let i = 0; i < 60_000; i++) {
						ctx.commands.spawn(Flood(row(i)));
						if (i % 500 === 499) ctx.flush();
					}
				}
				if (mode === "normal") for (let i = 0; i < 20_000; i++) ctx.commands.spawn(Normal(row(i)));
			});
			world.startup();
			const frame = (next: typeof mode) => {
				mode = next;
				return code(() => world.transact(0));
			};
			return { world, Kept, Flood, Normal, kept, frame };
		}

		for (const name of Object.keys(backings) as (keyof typeof backings)[]) {
			// contract: RESTORE-14
			it(`is free for the next frame, ${name}`, () => {
				const clean = cappedWorld(backings[name]());
				expect(clean.frame("normal")).toBe("no throw");

				const faulty = cappedWorld(backings[name]());
				for (let i = 0; i < 3; i++)
					expect(faulty.frame("flood")).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
				expect(faulty.world.entityCount).toBe(101);
				expect(faulty.frame("normal")).toBe("no throw");

				const { world, Kept, Flood, Normal, kept } = faulty;
				expect(kept.every((e, i) => world.getField(e, Kept, "v") === i)).toBe(true);
				expect(world.query(Flood).entityCount).toBe(1);
				let wrong = 0;
				let next = 0;
				world.query(Normal).forEachArchetype((arch) => {
					const a = arch.getColumnRead(Normal, "a");
					const h = arch.getColumnRead(Normal, "h");
					for (let i = 0; i < arch.entityCount; i++, next++)
						if (a[i] !== next || h[i] !== next) wrong++;
				});
				expect([next, wrong]).toEqual([20_000, 0]);
				expect(world.snapshots.stateHash()).toBe(clean.world.snapshots.stateHash());
			});
		}

		it("is free after a capture is restored into the world", () => {
			const { world, frame } = cappedWorld("heap");
			const bytes = world.snapshots.capture();
			world.snapshots.restore(bytes);
			expect(frame("flood")).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(frame("normal")).toBe("no throw");
		});

		// contract: RESTORE-15
		it("a listener of the layout hears that the columns moved", () => {
			const { world, frame } = cappedWorld("heap");
			let calls = 0;
			let stampAtCall = -1;
			const stamp = () => readStoreHeader(world.columnStore.view).viewStamp;
			world.subscribeLayout({
				setLayout: () => {
					calls++;
					stampAtCall = stamp();
				}
			});
			calls = 0;
			frame("flood");
			const after = stamp();
			expect(calls).toBeGreaterThan(0);
			expect(stampAtCall).toBe(after);
			calls = 0;
			frame("idle");
			expect(calls).toBe(0);
		});
	});

	// contract: COMMAND-12
	it("host commands stay queued, and the recorder logs the frame once", () => {
		const build = (recorder?: HostCommandRecorder) => {
			const world = base({ deterministic: true });
			const P = world.registerComponent({ x: "i32" });
			const queue = installHostCommands(world, { recorder });
			return { world, P, queue };
		};
		const recorder = new HostCommandRecorder(0);
		const { world, P, queue } = build(recorder);
		let bad = false;
		system(world, SCHEDULE.UPDATE, () => {
			if (bad) throw new Error("boom");
		});
		world.startup();
		const hashes: number[] = [];
		for (let i = 0; i < 4; i++) {
			queue.spawn([{ def: P, values: { x: i } }] as never);
			bad = i % 2 === 1;
			if (bad) {
				expect(() => world.transact(STEP)).toThrow("boom");
				expect(queue.pendingCount).toBe(1);
				bad = false;
			}
			world.transact(STEP);
			hashes.push(world.snapshots.stateHash());
		}
		expect(world.entityCount).toBe(4);
		expect(recorder.log().ticks.map((t) => t.commands.length)).toEqual([1, 1, 1, 1]);
		const again = build();
		expect(replayCommandLog(again.world, again.queue, recorder.log()).stateHashes).toEqual(hashes);
	});

	it("onTransact restores state that the world does not own", () => {
		const world = base();
		const Bag = resourceKey<{ items: number[] }>("bag");
		world.resources.register(Bag, { items: [1] });
		const off = world.onTransact(() => {
			const bag = world.resources.get(Bag);
			const items = bag.items.slice();
			return () => void (bag.items = items);
		});
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ctx.getResource(Bag).items.push(2);
			throw new Error("boom");
		});
		world.startup();
		expect(() => world.transact(0)).toThrow("boom");
		expect(world.resources.get(Bag).items).toEqual([1]);
		off();
		expect(() => world.transact(0)).toThrow("boom");
		expect(world.resources.get(Bag).items).toEqual([1, 2]);
	});

	// contract: RESOURCE-2
	it("a resource that the frame removed or registered goes back", () => {
		const world = base();
		const Old = resourceKey<number>("old");
		const Fresh = resourceKey<number>("fresh");
		world.resources.register(Old, 1);
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ctx.removeResource(Old);
			world.resources.register(Fresh, 2);
			throw new Error("boom");
		});
		world.startup();
		expect(() => world.transact(0)).toThrow("boom");
		expect(world.resources.get(Old)).toBe(1);
		expect(world.resources.has(Fresh)).toBe(false);
	});

	// contract: RESTORE-13
	it("the bytes of a consumer region go back, across a grow", () => {
		const world = base({
			memory: { columnCapacity: 4 },
			regions: [{ id: 7, name: "seven", bytes: 16, init: () => {} }]
		});
		const P = world.registerComponent({ x: "i32" });
		const region = () => {
			const h = world.regionHandles(7)[0];
			return new Uint8Array(h.buffer, h.offset, h.bytes);
		};
		region().fill(5);
		system(world, SCHEDULE.UPDATE, (ctx) => {
			for (let i = 0; i < 5000; i++) ctx.commands.spawn(P({ x: i }));
			region().fill(9);
		});
		system(world, SCHEDULE.POST_UPDATE, () => {
			throw new Error("boom");
		});
		world.startup();
		expect(() => world.transact(0)).toThrow("boom");
		expect([...region()]).toEqual(new Array(16).fill(5));
		expect(world.entityCount).toBe(0);
	});

	// contract: RESTORE-13
	it("a plugin store with capture goes back", () => {
		let held = [1];
		const world = ECS.create({
			plugins: [
				snapshots(),
				{
					name: "held",
					install(host) {
						host.registerStorage({
							name: "held",
							capture: () => Uint8Array.from(held),
							restore: (bytes) => void (held = [...bytes])
						});
						return {};
					}
				}
			]
		});
		system(world, SCHEDULE.UPDATE, () => {
			held.push(2);
			throw new Error("boom");
		});
		world.startup();
		expect(() => world.transact(0)).toThrow("boom");
		expect(held).toEqual([1]);
	});

	// contract: RESTORE-15
	it("a restore hook that throws reports both errors, and the world is back", () => {
		const world = base();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 1 });
		const boom = new Error("boom");
		const second = new Error("second");
		let ran = false;
		world.onTransact(() => () => {
			throw second;
		});
		world.onTransact(() => () => void (ran = true));
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ctx.setField(e, P, "x", 2);
			throw boom;
		});
		world.startup();
		let got: unknown;
		try {
			world.transact(0);
		} catch (err) {
			got = err;
		}
		expect((got as AggregateError).errors).toEqual([boom, second]);
		expect(ran).toBe(true);
		expect(world.getField(e, P, "x")).toBe(1);
	});
});

describe("transact: a change that a failed frame already reported is reported again", () => {
	function lateWorld() {
		const late = { fail: false };
		const world = ECS.create({
			plugins: [
				snapshots(),
				observers(),
				{
					name: "late",
					install(host) {
						host.onSettle(() => {
							if (late.fail) throw new Error("late");
						});
						return {};
					}
				}
			]
		});
		return { world, late };
	}

	// contract: CHANGE-5
	it("onSet on an entity, past the length where the list becomes a scan", () => {
		const { world, late } = lateWorld();
		const P = world.registerComponent({ x: "i32" });
		const ids = Array.from({ length: 200 }, () => {
			const e = world.spawn();
			world.addComponent(e, P, { x: 0 });
			return e;
		});
		let seen: EntityID[] = [];
		world.observe(P, {
			granularity: "entity",
			onSet: (e) => void seen.push(e),
			access: { reads: [P] }
		});
		world.startup();
		world.transact(0);
		for (const e of ids) world.setField(e, P, "x", 1);
		seen = [];
		late.fail = true;
		expect(() => world.transact(0)).toThrow("late");
		expect(seen).toEqual(ids);
		seen = [];
		late.fail = false;
		world.transact(0);
		expect(seen).toEqual(ids);
	});

	// contract: CHANGE-5
	it("onSet on an archetype", () => {
		const { world, late } = lateWorld();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0 });
		let fired = 0;
		world.observe(P, { onSet: () => void fired++, access: { reads: [P] } });
		world.startup();
		world.transact(0);
		world.setField(e, P, "x", 1);
		fired = 0;
		late.fail = true;
		expect(() => world.transact(0)).toThrow("late");
		late.fail = false;
		world.transact(0);
		expect(fired).toBe(2);
		world.transact(0);
		expect(fired).toBe(2);
	});

	// contract: CHANGE-5
	it("onSet on a sparse component, and only for the write that stayed", () => {
		const { world, late } = lateWorld();
		const S = world.registerComponent({ s: "i32" }, { storage: "sparse" });
		const [a, b] = [world.spawn(), world.spawn()];
		world.addComponent(a, S, { s: 0 });
		world.addComponent(b, S, { s: 0 });
		let seen: EntityID[] = [];
		world.observe(S, { granularity: "entity", onSet: (e) => void seen.push(e), access: {} });
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (late.fail) ctx.setField(a, S, "s", 9);
		});
		world.startup();
		world.transact(0);
		world.setField(b, S, "s", 1);
		seen = [];
		late.fail = true;
		expect(() => world.transact(0)).toThrow("late");
		expect(seen).toEqual([a, b]);
		seen = [];
		late.fail = false;
		world.transact(0);
		expect(seen).toEqual([b]);
	});

	it("a capture after the rollback has the bytes of a capture before the frame", () => {
		const world = base({ deterministic: true, memory: { columnCapacity: 4 } });
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 1 });
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ctx.setField(e, P, "x", 2);
			if (ctx.ecsTick === 2) throw new Error("boom");
		});
		world.startup();
		world.transact(0);
		world.transact(0);
		const before = world.snapshots.capture();
		expect(() => world.transact(0)).toThrow("boom");
		const after = world.snapshots.capture();
		expect(after.length).toBe(before.length);
		expect(after.findIndex((byte, i) => byte !== before[i])).toBe(-1);
	});

	// contract: COMMAND-12
	it("the recorder keeps what a plain update of the same tick logged", () => {
		const world = base({ deterministic: true });
		const P = world.registerComponent({ x: "i32" });
		const recorder = new HostCommandRecorder(0);
		const queue = installHostCommands(world, { recorder });
		let bad = true;
		system(world, SCHEDULE.UPDATE, () => {
			if (bad) throw new Error("boom");
		});
		world.startup();
		queue.spawn([{ def: P, values: { x: 1 } }] as never);
		expect(() => world.update(0)).toThrow("boom");
		queue.spawn([{ def: P, values: { x: 2 } }] as never);
		expect(() => world.transact(0)).toThrow("boom");
		bad = false;
		world.transact(0);
		expect(recorder.log().ticks.map((t) => t.commands.length)).toEqual([1, 1]);
	});
});

describe("transact: what it refuses", () => {
	// contract: PLUGIN-4
	it("a world without the snapshots plugin names the plugin", () => {
		const world = new ECS() as unknown as { transact(dt: number): void };
		expect(code(() => world.transact(0))).toBe(ECS_ERROR.PLUGIN_NOT_INSTALLED);
	});

	// contract: RESTORE-6
	it("a plugin store with no capture, before the frame runs", () => {
		let ran = false;
		const world = ECS.create({
			plugins: [
				snapshots(),
				{
					name: "held",
					install(host) {
						host.registerStorage({ name: "held" });
						return {};
					}
				}
			]
		});
		system(world, SCHEDULE.UPDATE, () => void (ran = true));
		world.startup();
		expect(code(() => world.transact(0))).toBe(ECS_ERROR.TRANSACTION_REFUSED);
		expect(ran).toBe(false);
	});

	// contract: RESTORE-16
	it("a transaction inside a transaction of the same world", () => {
		const world = base();
		let inner: unknown;
		system(world, SCHEDULE.UPDATE, () => {
			inner = code(() => world.transact(0));
		});
		world.startup();
		world.transact(0);
		expect(inner).toBe(ECS_ERROR.TRANSACTION_REFUSED);
		world.transact(0);
	});

	it("a dt that is not a time", () => {
		const world = base();
		world.startup();
		expect(code(() => world.transact(NaN))).toBe(ECS_ERROR.INVALID_DELTA_TIME);
	});
});
