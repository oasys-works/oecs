/** A save holds the waiting events, how far each reader is, and the pause. */
import { describe, expect, it } from "vitest";
import { ECS, ECSRestoreError, type SystemContext } from "../../../index";
import { DEV } from "../../../dev_flag";
import { snapshots } from "../../snapshots";
import { parseSavedEvents, serializeSavedEvents } from "../../snapshots/saved_events";
import type { SavedEventRows } from "../../../core/ecs/event";
import { observers } from "../../observers";
import { relations } from "../../relations";
import {
	HASH_VERSION_4,
	oldWorld,
	SAVE_VERSION_4
} from "../../../core/ecs/__tests__/fixtures/save_version_4";
import { PHASE, ruleWorld, SHORT, STEP, type RuleWorld } from "./rule_world";

const HEADER_WORDS = 8;
const EVENTS_WORD = 7;

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const eventsLength = (save: Uint8Array) => view(save).getUint32(EVENTS_WORD * 4, true);
const bodyOf = (save: Uint8Array) => save.subarray(0, save.length - eventsLength(save));
const eventsOf = (save: Uint8Array) => save.slice(save.length - eventsLength(save));
/** `save` with other bytes in its events section. */
const withEvents = (save: Uint8Array, events: Uint8Array) => {
	const body = bodyOf(save);
	const out = new Uint8Array(body.length + events.length);
	out.set(body);
	out.set(events, body.length);
	view(out).setUint32(EVENTS_WORD * 4, events.length, true);
	return out;
};

/** A save has megabytes, and `toEqual` walks it in steps of one byte. */
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** Every kind of reader, and what each of its runs gets. */
function busyWorld() {
	const w = ruleWorld(["a", "b"]);
	const log: string[] = [];
	const read = (name: string, ctx: SystemContext) =>
		void log.push(`${name}${w.now}: ${[...ctx.readEvents(w.K).n]} | ${[...ctx.readEvents(w.L).b]}`);
	const spawn = (ctx: SystemContext) => void ctx.commands.spawn(w.P({ x: 1 }));
	const gate = (every: number) => ({ name: "gate", evaluate: () => w.now % every === 0 });
	w.observe({ name: "o", onAdd: (_e, ctx) => read("observer", ctx) });
	w.system(PHASE.FIXED_UPDATE, (ctx) => read("step", ctx), "step");
	w.system(PHASE.UPDATE, (ctx) => read("first", ctx), "first");
	w.system(PHASE.UPDATE, (ctx) => {
		if (w.now % 3 !== 0) ctx.emit(w.K, { n: w.now });
		ctx.emit(w.L, { a: -w.now, b: w.now / 8 });
	});
	w.system(PHASE.UPDATE, (ctx) => read("middle", ctx), "middle", gate(2));
	w.system(PHASE.UPDATE, () => {
		if (w.now === 6) throw new Error("boom");
	});
	w.system(PHASE.UPDATE, (ctx) => ctx.emit(w.K, { n: 100 + w.now }));
	w.system(PHASE.POST_UPDATE, (ctx) => read("last", ctx), "last");
	w.system(PHASE.POST_UPDATE, spawn, "spawn", gate(3));
	const frame = (now: number) => {
		w.now = now - 1;
		w.emit(1000 + now);
		if (now % 2 === 0) log.push(`host${now}: ${w.read()}`);
		w.emit(2000 + now);
		if (now % 5 === 0) log.push(`host${now}: ${w.read()}`);
		// A step, a pause with its end, an update that throws, and more steps.
		const dt = [STEP, SHORT, 0, 0, 0, SHORT, SHORT, STEP, 0, SHORT, 2 * STEP, SHORT][now - 1];
		if (now === 6) expect(w.failed(dt)).toBe("boom");
		else w.update(dt);
	};
	return { ...w, w, log, frame };
}

describe("a save of a world with events", () => {
	const LAST = 12;

	// contract: EVENT-15, EVENT-16
	it("a restored reader gets exactly what it would have got", () => {
		for (let at = 0; at < LAST; at++) {
			const first = busyWorld();
			first.ecs.startup();
			for (let now = 1; now <= at; now++) first.frame(now);
			const save = first.ecs.snapshots.capture();
			first.log.length = 0;
			for (let now = at + 1; now <= LAST; now++) first.frame(now);
			const expected = [...first.log];
			expect(expected.length).toBeGreaterThan(0);

			const other = busyWorld();
			other.ecs.startup();
			for (let now = 1; now <= 3; now++) other.frame(now);
			for (const world of [first, other]) {
				world.ecs.snapshots.restore(save);
				expect(eventsOf(world.ecs.snapshots.capture())).toEqual(eventsOf(save));
				world.log.length = 0;
				for (let now = at + 1; now <= LAST; now++) world.frame(now);
				expect(world.log).toEqual(expected);
			}
			const dropped = [...first.warnings, ...other.warnings].filter((text) =>
				text.startsWith("restore")
			);
			expect(dropped).toEqual([]);
		}
	});

	it("after a transact that went back loads", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.UPDATE, () => {
			if (w.now === 2) throw new Error("boom");
		});
		w.ecs.startup();
		w.update();
		w.emit(1);
		expect(w.failed(3 * STEP, (dt) => w.ecs.transact(dt))).toBe("boom");
		w.ecs.snapshots.restore(w.ecs.snapshots.capture());
		w.update(STEP);
		expect(runs.at(-1)).toEqual([1]);
	});

	// contract: EVENT-15
	it("holds the place of the host in the stretch between two updates", () => {
		const w = ruleWorld();
		w.ecs.startup();
		w.emit(1);
		w.update();
		w.read();
		w.emit(2);
		w.read();
		w.emit(3);
		const save = w.ecs.snapshots.capture();
		const other = ruleWorld();
		other.ecs.startup();
		other.ecs.snapshots.restore(save);
		expect(other.read()).toEqual([1, 2, 3]);
		other.update();
		expect(other.read()).toEqual([]);
	});

	// contract: EVENT-21
	it("knows a system whose name starts with a byte order mark", () => {
		const world = () => {
			const w = ruleWorld();
			const { runs } = w.reader(PHASE.UPDATE, undefined, "\uFEFFread");
			w.ecs.startup();
			return { w, runs };
		};
		const from = world();
		from.w.emit(1);
		const to = world();
		to.w.ecs.snapshots.restore(from.w.ecs.snapshots.capture());
		to.w.update();
		expect([to.runs, to.w.warnings]).toEqual([[[1]], []]);
	});

	it("drops the events of the world before", () => {
		const w = ruleWorld();
		const { runs } = w.reader();
		w.ecs.startup();
		const save = w.ecs.snapshots.capture();
		w.emit(1);
		w.ecs.snapshots.restore(save);
		expect(w.waiting()).toBe(0);
		w.emit(2);
		w.update();
		expect(runs).toEqual([[2]]);
	});

	// contract: EVENT-15
	it.each([
		["in a pause", 0, []],
		["when time moves", SHORT, [1]]
	])("holds the state of the pause: %s", (_name, dt, expected) => {
		const w = ruleWorld();
		w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update(dt);
		const other = ruleWorld();
		const { runs } = other.reader(PHASE.FIXED_UPDATE);
		other.ecs.startup();
		other.ecs.snapshots.restore(w.ecs.snapshots.capture());
		other.emit(1);
		other.update(0, 3);
		other.update(STEP);
		expect(runs).toEqual([expected]);
	});

	// contract: EVENT-17
	it("that drops its events, or has none, ends the pause", () => {
		const paused = (names: string[]) => {
			const w = ruleWorld();
			const { runs } = w.reader(PHASE.FIXED_UPDATE, undefined, "step");
			for (const name of names) w.reader(PHASE.UPDATE, undefined, name);
			w.ecs.startup();
			w.update(0, 2);
			return { w, runs };
		};
		const got = (save: Uint8Array) => {
			const { w, runs } = paused(["a"]);
			w.ecs.snapshots.restore(save);
			w.emit(7);
			w.update(0, 3);
			w.update(STEP);
			return runs;
		};
		const save = (names: string[], emits: boolean) => {
			const { w } = paused(names);
			if (emits) w.emit(1);
			return w.ecs.snapshots.capture();
		};
		// Control: a save of the same world holds the pause.
		expect([got(save(["a"], false)), got(save(["a"], true))]).toEqual([[[]], [[]]]);
		expect([got(save(["b"], false)), got(save(["b"], true))]).toEqual([[[7]], [[7]]]);
		expect(got(withEvents(save(["a"], true), new Uint8Array(0)))).toEqual([[7]]);
	});

	// contract: EVENT-18
	it.each([
		["one step", 1, 1],
		["two steps", 0, 2],
		["three steps", 0, 3]
	])("after %s in the last update holds %i of the older events", (_name, events, steps) => {
		const w = ruleWorld();
		const late = w.reader(PHASE.FIXED_UPDATE, (now) => now > 2);
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT);
		w.update(steps * STEP);
		const save = w.ecs.snapshots.capture();
		expect(parseSavedEvents(eventsOf(save)).ranks).toBe(events);

		w.update(STEP);
		expect(late.runs).toEqual([[]]);
		w.ecs.snapshots.restore(save);
		w.update(STEP);
		expect(late.runs).toEqual([[], []]);
		w.emit(2);
		w.update(STEP);
		expect(late.runs).toEqual([[], [], [2]]);
	});

	it("isn't in the state hash", () => {
		const hashes = [0, 1].map((events) => {
			const w = ruleWorld();
			w.ecs.startup();
			for (let i = 0; i < events; i++) w.emit(1);
			w.update();
			return w.ecs.snapshots.stateHash();
		});
		expect(hashes[1]).toBe(hashes[0]);
	});

	it("keeps each value of a field", () => {
		const values = [0, -0, NaN, Infinity, -Infinity, 2 ** 53, 5e-324, 0.1];
		const w = ruleWorld();
		w.ecs.startup();
		for (const n of values) w.emit(n);
		w.ecs.snapshots.restore(w.ecs.snapshots.capture());
		expect(w.read()).toEqual(values);
	});
});

describe("a save for another world", () => {
	const saved = () => {
		const w = ruleWorld();
		for (const name of ["a", "b"]) w.reader(PHASE.UPDATE, undefined, name);
		w.ecs.startup();
		return w;
	};
	const restored = (save: Uint8Array, w: RuleWorld, names: string[]) => {
		const readers = names.map((name) => w.reader(PHASE.UPDATE, undefined, name));
		w.ecs.startup();
		w.emit(9);
		w.ecs.snapshots.restore(save);
		w.update();
		return readers.map(({ runs }) => runs[0]);
	};
	const DROPPED = DEV ? [expect.stringMatching(/other systems or other events.*dropped/)] : [];

	it("control: the same systems and events get them", () => {
		const from = saved();
		from.emit(1);
		const w = ruleWorld();
		expect(restored(from.ecs.snapshots.capture(), w, ["a", "b"])).toEqual([[1], [1]]);
		expect(w.warnings).toEqual([]);
	});

	// contract: SYSTEM-15
	it("gets the events of a world that has removed a system", () => {
		const from = ruleWorld();
		const extra = from.ecs.registerSystem({ name: "x", reads: [], writes: [], fn: () => {} });
		from.ecs.addSystems(PHASE.UPDATE, extra);
		for (const name of ["a", "b", "c"]) from.reader(PHASE.UPDATE, undefined, name);
		from.ecs.startup();
		from.ecs.removeSystem(extra);
		from.update();
		from.emit(1);
		const w = ruleWorld();
		const got = restored(from.ecs.snapshots.capture(), w, ["a", "b", "c"]);
		expect(got).toEqual([[1], [1], [1]]);
		expect(w.warnings).toEqual([]);
	});

	// contract: SYSTEM-15
	it.each([
		["another name", ["a", "c"]],
		["another order", ["b", "a"]],
		["one system less", ["a"]],
		["one system more", ["a", "b", "c"]]
	])("drops the events with %s, and dev says so", (_name, names) => {
		const from = saved();
		from.emit(1);
		const w = ruleWorld();
		expect(restored(from.ecs.snapshots.capture(), w, names).flat()).toEqual([]);
		expect(w.warnings).toEqual(DROPPED);

		const quiet = ruleWorld();
		restored(saved().ecs.snapshots.capture(), quiet, names);
		expect(quiet.warnings).toEqual([]);
	});

	// contract: EVENT-17
	it.each([
		["another event", ["n"], "M"],
		["other fields", ["m"], "L"],
		["one field more", ["n", "m"], "L"]
	])("drops the events in a world with %s, and dev says so", (_name, fields, second) => {
		const from = saved();
		from.emit(1);
		const w = ruleWorld(fields, second);
		expect(restored(from.ecs.snapshots.capture(), w, ["a", "b"])).toEqual([[], []]);
		expect(w.warnings).toEqual(DROPPED);
	});

	const bare = (warnings: string[]) => {
		const ecs = ECS.create({
			fixedTimestep: STEP,
			deterministic: true,
			memory: { maxBytes: 4 << 20 },
			plugins: [relations(), observers(), snapshots()],
			onWarn: (message) => void warnings.push(message)
		});
		ecs.registerComponent({ x: "i32" }, { name: "P" });
		return ecs;
	};

	it("loads in a world without the events plugin, and dev says what is lost", () => {
		const from = ruleWorld();
		const empty = from.ecs.snapshots.capture();
		from.emit(1);
		const warnings: string[] = [];
		const ecs = bare(warnings);
		ecs.snapshots.restore(empty);
		expect(warnings).toEqual([]);
		ecs.snapshots.restore(from.ecs.snapshots.capture());
		expect(warnings).toEqual(DROPPED);
	});

	// contract: EVENT-17
	it("from a world without the events plugin has no events", () => {
		const save = bare([]).snapshots.capture();
		expect(eventsLength(save)).toBe(0);
		const w = ruleWorld();
		w.emit(1);
		w.ecs.snapshots.restore(save);
		expect([w.waiting(), w.warnings]).toEqual([0, []]);
	});

	// contract: SAVE-5
	it("that the version before wrote loads, and has no events", () => {
		expect(view(SAVE_VERSION_4).getUint32(4, true)).toBe(4);
		const { ecs, warnings, Pos, Mark, Likes, Hit } = oldWorld();
		const got: number[][] = [];
		ecs.addSystems(
			PHASE.UPDATE,
			ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx: SystemContext) => void got.push([...ctx.readEvents(Hit).n])
			})
		);
		ecs.startup();
		ecs.events.emit(Hit, { n: 5 });
		ecs.snapshots.restore(SAVE_VERSION_4);
		expect(ecs.snapshots.stateHash()).toBe(HASH_VERSION_4);
		expect([...ecs.events.read(Hit).n]).toEqual([]);
		const rows: number[][] = [];
		ecs.query(Pos).forEachEntity((e) => {
			const mark = ecs.hasSparse(e, Mark) ? ecs.getField(e, Mark, "n") : 0;
			const { x, y } = { x: ecs.getField(e, Pos, "x"), y: ecs.getField(e, Pos, "y") };
			rows.push([x, y, mark, ecs.relations.targetsOf(e, Likes).length]);
		});
		expect(rows).toEqual([
			[15, -2, 0, 1],
			[9, 3, 7, 0]
		]);
		ecs.update(0.25);
		expect([got, warnings]).toEqual([[[]], []]);
	});

	// contract: SAVE-5
	it("with no events section loads, and has no events", () => {
		const from = saved();
		from.ecs.spawnBundle(from.P({ x: 7 }));
		from.emit(1);
		const save = from.ecs.snapshots.capture();
		const body = bodyOf(save);
		// Version 4 has no header word for the events, and no count of the steps at the
		// end of the host section.
		const [dense, sparse, host] = [2, 3, 4].map((word) => view(save).getUint32(word * 4, true));
		const steps = HEADER_WORDS * 4 + dense + sparse + host - 8;
		const old = new Uint8Array(body.length - 12);
		old.set(body.subarray(0, EVENTS_WORD * 4));
		old.set(body.subarray(HEADER_WORDS * 4, steps), EVENTS_WORD * 4);
		old.set(body.subarray(steps + 8), steps - 4);
		view(old).setUint32(4, 4, true);
		view(old).setUint32(16, host - 8, true);
		const w = ruleWorld();
		expect(restored(old, w, ["a", "b"])).toEqual([[], []]);
		expect([w.ecs.entityCount, w.warnings]).toEqual([1, []]);
	});
});

describe("an observer in a save", () => {
	const world = (names: string[], first: boolean) => {
		const w = ruleWorld();
		const log: string[] = [];
		for (const name of names) {
			w.observe({
				name,
				onAdd: (_e, ctx) => void log.push(`${name}: ${[...ctx.readEvents(w.K).n]}`)
			});
		}
		w.emitter(PHASE.PRE_UPDATE, (now) => (now === 1 && first ? 1 : undefined));
		w.system(PHASE.UPDATE, (ctx) => void (w.now % 2 === 1 && ctx.commands.spawn(w.P({ x: 1 }))));
		w.ecs.startup();
		return { ...w, w, log };
	};
	/** The save is from after a round that read event 1. Event 2 came later. */
	const saveOf = (names: string[]) => {
		const from = world(names, true);
		from.w.update();
		from.emit(2);
		return from.ecs.snapshots.capture();
	};
	const load = (save: Uint8Array, names: string[]) => {
		const to = world(names, false);
		to.ecs.snapshots.restore(save);
		to.w.update();
		return { log: to.log, warnings: to.warnings };
	};

	// contract: OBSERVER-15
	it("is found by its name, and by its place among those with the same name", () => {
		expect(load(saveOf(["a", "b", "a"]), ["b", "a", "a"]).log).toEqual(["b: 2", "a: 2", "a: 2"]);
	});

	// contract: OBSERVER-15
	it("with the name of another one keeps its own place", () => {
		const from = ruleWorld();
		const to = ruleWorld();
		const log: string[] = [];
		const observe = (w: RuleWorld, which: string) =>
			w.observe({
				name: "same",
				onAdd: (_e, ctx) => void log.push(`${which}: ${[...ctx.readEvents(w.K).n]}`)
			});
		const spawner = (w: RuleWorld) =>
			w.system(PHASE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 1 })));
		observe(from, "old");
		from.emitter(PHASE.PRE_UPDATE, () => 1);
		spawner(from);
		from.ecs.startup();
		from.update();
		observe(from, "new");
		from.emit(2);
		for (const which of ["old", "new"]) observe(to, which);
		to.emitter(PHASE.PRE_UPDATE, () => undefined);
		spawner(to);
		to.ecs.startup();
		to.ecs.snapshots.restore(from.ecs.snapshots.capture());
		log.length = 0;
		to.update();
		expect(log).toEqual(["old: 2", "new: 1,2"]);
	});

	// contract: OBSERVER-15
	it("is found by its component too", () => {
		const world = (order: ("P" | "Q")[], first: boolean) => {
			const w = ruleWorld();
			const defs = { P: w.P, Q: w.ecs.registerComponent({ x: "i32" }, { name: "Q" }) };
			const log: string[] = [];
			for (const name of order) {
				w.ecs.observe(defs[name], {
					name: "o",
					access: { exclusive: true } as never,
					onAdd: (_e, ctx) => void log.push(`${name}: ${[...ctx.readEvents(w.K).n]}`)
				});
			}
			let adds: ("P" | "Q")[] = [];
			w.emitter(PHASE.PRE_UPDATE, (now) => (now === 1 && first ? 1 : undefined));
			w.system(PHASE.UPDATE, (ctx) => {
				for (const name of adds) ctx.commands.spawn(defs[name]({ x: 1 }));
			});
			w.ecs.startup();
			const update = (...names: ("P" | "Q")[]) => {
				adds = names;
				w.update();
			};
			return { ...w, log, update };
		};
		const from = world(["P", "Q"], true);
		from.update("P");
		from.emit(2);
		const save = from.ecs.snapshots.capture();
		const to = world(["Q", "P"], false);
		to.ecs.snapshots.restore(save);
		to.update("P", "Q");
		expect(to.log).toEqual(["P: 2", "Q: 1,2"]);
	});

	// contract: OBSERVER-15
	it("counts as new when it isn't in the save, or not as often", () => {
		expect(load(saveOf(["a", "b"]), ["a", "c"])).toEqual({ log: ["a: 2", "c: 1,2"], warnings: [] });
		expect(load(saveOf(["a", "b"]), ["a", "a", "b"])).toEqual({
			log: ["a: 1,2", "a: 1,2", "b: 2"],
			warnings: []
		});
	});
});

describe("a damaged events section", () => {
	/** Two channels, each kind of rows, a pause, and the host in a stretch. */
	const full = () => {
		const w = ruleWorld();
		w.reader(PHASE.FIXED_UPDATE, undefined, "step");
		w.emitter(PHASE.UPDATE, (now) => now);
		w.observe({ onAdd: () => {} });
		w.ecs.startup();
		w.update(SHORT, 3);
		w.read();
		w.update(0);
		w.emit(5);
		w.ecs.events.emit(w.L, { n: 6 });
		return w;
	};
	const refused = (save: Uint8Array) => {
		const w = full();
		w.emit(7);
		const before = w.ecs.snapshots.capture();
		expect(() => w.ecs.snapshots.restore(save)).toThrow(ECSRestoreError);
		expect(same(w.ecs.snapshots.capture(), before)).toBe(true);
	};

	// contract: RESTORE-1, RESTORE-2
	it("is refused when it is cut, and the world stays as it was", () => {
		const save = full().ecs.snapshots.capture();
		const events = eventsOf(save);
		expect(events.length).toBeGreaterThan(100);
		for (let length = 1; length < events.length; length++)
			refused(withEvents(save, events.slice(0, length)));
		refused(withEvents(save, new Uint8Array([...events, 0])));
		refused(save.slice(0, save.length - 1));
	});

	it("is refused, or it loads as a save with other values", () => {
		const save = full().ecs.snapshots.capture();
		const events = eventsOf(save);
		const w = full();
		let threw = 0;
		for (let at = 0; at < events.length; at++)
			for (const value of [0, 1, 0x7f, 0xff]) {
				if (events[at] === value) continue;
				const damaged = events.slice();
				damaged[at] = value;
				const bytes = withEvents(save, damaged);
				const before = w.ecs.snapshots.capture();
				try {
					w.ecs.snapshots.restore(bytes);
				} catch (error) {
					threw++;
					expect(error).toBeInstanceOf(ECSRestoreError);
					expect(same(w.ecs.snapshots.capture(), before)).toBe(true);
					continue;
				}
				if (w.waiting() > 0) expect(eventsLength(w.ecs.snapshots.capture())).toBe(events.length);
				w.update(STEP);
				w.ecs.snapshots.restore(save);
			}
		expect(threw).toBeGreaterThan(events.length);
	});

	describe("with one number that can't be right", () => {
		const good = () => parseSavedEvents(eventsOf(full().ecs.snapshots.capture()));
		type Saved = ReturnType<typeof good>;
		const channel = (saved: Saved, change: object): Saved => ({
			...saved,
			channels: [{ ...saved.channels[0], ...change }, ...saved.channels.slice(1)]
		});
		const rows = (saved: Saved, change: (rows: SavedEventRows) => object): Saved =>
			channel(saved, { rows: saved.channels[0].rows.map((r) => ({ ...r, ...change(r) })) });

		it("control: as it was, it is read back", () => {
			const saved = good();
			expect(saved.channels[0].rows.map(({ count }) => count)).toEqual([2, 1, 2]);
			expect(parseSavedEvents(serializeSavedEvents(saved))).toEqual(saved);
		});

		it.each<[string, (saved: Saved) => Saved]>([
			["a rank that no event has", (s) => ({ ...s, ranks: s.ranks + 1 })],
			["a last step above the ranks", (s) => ({ ...s, lastStep: 99 })],
			["a floor above the last step", (s) => ({ ...s, floor: s.lastStep + 1 })],
			["a pause above the ranks", (s) => ({ ...s, pausedAfter: 99 })],
			["a host past the events", (s) => channel(s, { hostRead: 99 })],
			["a stretch past the events", (s) => channel(s, { hostStart: 99 })],
			["a tick above the ranks", (s) => rows(s, () => ({ ticks: [99] }))],
			["ticks that go back", (s) => rows(s, (r) => ({ ticks: [...r.ticks].reverse() }))],
			["a tick with no event", (s) => rows(s, (r) => ({ starts: r.starts.map((n) => n + 9) }))],
			["events with no tick", (s) => rows(s, () => ({ ticks: [], starts: [] }))],
			[
				"a system above the ranks",
				(s) => ({ ...s, systems: [{ key: "a", rank: 99, unread: [] }] })
			],
			[
				"an observer above the ranks",
				(s) => ({ ...s, observers: [{ key: "a", rank: 99, unread: [] }] })
			]
		])("is refused: %s", (_name, damage) => {
			expect(() => parseSavedEvents(serializeSavedEvents(damage(good())))).toThrow(ECSRestoreError);
		});
	});

	it("is refused also in a world without events", () => {
		const save = full().ecs.snapshots.capture();
		const ecs = ECS.create({
			deterministic: true,
			memory: { maxBytes: 4 << 20 },
			plugins: [relations(), observers(), snapshots()]
		});
		ecs.registerComponent({ x: "i32" }, { name: "P" });
		expect(() => ecs.snapshots.restore(withEvents(save, eventsOf(save).slice(0, 40)))).toThrow(
			ECSRestoreError
		);
	});
});
