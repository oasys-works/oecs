/** SAFE-156, SAFE-150 and COPY-6: what a host does between two updates reaches the replay. */

import { describe, expect, it } from "vitest";
import {
	ECS,
	HostCommandRecorder,
	SCHEDULE,
	deserializeCommandLog,
	installHostCommands,
	replayCommandLog,
	serializeCommandLog,
	spawnEntry
} from "../../../../index";
import type { CommandLog, EntityID, HostCommand, ReplayOptions } from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { maxBytes: 4 << 20 },
		plugins: [relations(), observers(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Mark = ecs.registerComponent({ n: "i32" }, { name: "Mark", storage: "sparse" });
	const Still = ecs.registerComponent({ n: "i32", changes: "i32" }, { name: "Still" });
	const still = ecs.spawnBundle(Still({ n: 0, changes: 0 }));
	ecs.observe(Still, {
		granularity: "entity",
		access: { reads: [], writes: [Still] },
		onSet: (e, ctx) => {
			if (ctx.getField(e, Still, "n") > 0) ctx.updateField(e, Still, "changes", (n) => n + 1);
		}
	});
	const recorder = new HostCommandRecorder(1);
	const queue = installHostCommands(ecs, { recorder });
	const state = { fails: false, clears: false };
	const all = ecs.query(P);
	const ids = () => {
		const out: EntityID[] = [];
		all.forEachEntity((e) => void out.push(e));
		return out;
	};
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			name: "queues",
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				for (const e of ids()) queue.setField(e, P, "x", ecs.getField(e, P, "x") + 1);
			}
		}),
		ecs.registerSystem({
			name: "clears",
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				if (state.clears) queue.clear();
				if (state.fails) throw new Error("planned");
			}
		})
	);
	ecs.observe(P, {
		access: { reads: [], writes: [] },
		onAdd: (e) => void queue.setField(e, P, "y", 40 + ids().length)
	});
	const spawnHere = (x: number) => {
		const e = ecs.spawnBundle(P({ x, y: 0 }));
		ecs.flush();
		return e;
	};
	/** A write that the log does not hold, and that an observer counts. */
	const poke = () => ecs.setField(still, Still, "n", ecs.getField(still, Still, "n") + 1);
	const values = () => [
		...ids().map((e) => [e, ecs.getField(e, P, "x"), ecs.getField(e, P, "y")]),
		[ecs.getField(still, Still, "n"), ecs.getField(still, Still, "changes")]
	];
	const start = () => {
		queue.spawn([spawnEntry(P, { x: 10, y: 0 }), spawnEntry(Mark, { n: 1 })]);
		ecs.startup();
	};
	return { ecs, P, Mark, recorder, queue, state, ids, spawnHere, poke, values, start };
}
type World = ReturnType<typeof build>;

const throughJson = (log: CommandLog) => deserializeCommandLog(serializeCommandLog(log));

function replay(log: CommandLog, options?: (twin: World) => ReplayOptions): World {
	const twin = build();
	replayCommandLog(twin.ecs, twin.queue, log, options?.(twin));
	return twin;
}

function matches(live: World, options?: (twin: World) => ReplayOptions): void {
	for (const log of [live.recorder.log(), throughJson(live.recorder.log())]) {
		const twin = replay(log, options);
		expect(twin.values()).toEqual(live.values());
		expect(twin.ecs.snapshots.stateHash()).toBe(live.ecs.snapshots.stateHash());
		expect(serializeCommandLog(twin.recorder.log())).toBe(serializeCommandLog(log));
	}
}

const marks = (live: World) =>
	live.recorder
		.log()
		.ticks.map(({ cleared, restored, rewound }) =>
			[cleared && "cleared", restored && "restored", rewound && "rewound"].filter(Boolean).join("+")
		);

describe("R1, the host drops commands of the simulation", () => {
	// contract: COMMAND-34
	it("marks the next entry, and the replay drops them too", () => {
		const live = build();
		live.start();
		for (let i = 0; i < 5; i++) {
			if (i === 2 || i === 4) expect(live.queue.clear()).toBe(1);
			live.ecs.update(0);
		}
		expect(marks(live)).toEqual(["", "", "cleared", "", "cleared"]);
		matches(live);
	});

	// contract: COMMAND-34
	it("before the first update", () => {
		const live = build();
		live.start();
		live.queue.clear();
		live.ecs.update(0);
		expect(marks(live)).toEqual(["cleared"]);
		matches(live);
	});

	// contract: COMMAND-34
	it("before the host changes the world in beforeTick", () => {
		const live = build();
		live.start();
		live.ecs.update(0);
		live.queue.clear();
		live.spawnHere(3);
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "cleared"]);
		matches(live, (twin) => ({
			beforeTick: (_tick, index) => void (index === 1 && twin.spawnHere(3))
		}));
	});

	// contract: COMMAND-12
	it("keeps the mark when the update after it is rolled back", () => {
		const live = build();
		live.start();
		live.ecs.update(0);
		live.queue.clear();
		live.state.fails = true;
		expect(() => live.ecs.transact(0)).toThrow("planned");
		live.state.fails = false;
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "cleared"]);
		matches(live);
	});

	// contract: COMMAND-34
	it("needs no mark for a clear by a system, for commands of the host, or for an empty queue", () => {
		const live = build();
		live.state.clears = true;
		live.start();
		live.ecs.update(0);
		live.ecs.update(0);
		live.queue.clear();
		live.queue.setField(live.ids()[0], live.P, "x", 99);
		live.queue.clear();
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "", ""]);
		const twin = build();
		twin.state.clears = true;
		replayCommandLog(twin.ecs, twin.queue, throughJson(live.recorder.log()));
		expect(twin.values()).toEqual(live.values());
	});

	// contract: COMMAND-34
	it("needs no mark when a load dropped them", () => {
		const live = build();
		live.start();
		live.ecs.update(0);
		const save = live.ecs.snapshots.capture();
		live.ecs.update(0);
		live.ecs.snapshots.restore(save);
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "rewound"]);
		matches(live);
	});

	it("control: a run without a clear has no mark", () => {
		const live = build();
		live.start();
		for (let i = 0; i < 4; i++) live.ecs.update(0);
		expect(live.recorder.log().ticks.every((t) => !("cleared" in t))).toBe(true);
		matches(live);
	});
});

describe("R2, restoreSparse is a save that the log does not hold", () => {
	const setMark = (w: World, n: number) => w.ecs.setField(w.ids()[0], w.Mark, "n", n);
	/** The bytes of the same world with another `Mark`. */
	function otherSparse(): Uint8Array {
		const w = build();
		w.start();
		setMark(w, 77);
		return w.ecs.snapshots.captureSparse();
	}

	// contract: COMMAND-24
	it("marks the next entry, and a replay without beforeTick names it", () => {
		const sparse = otherSparse();
		const live = build();
		live.start();
		live.ecs.update(0);
		live.ecs.snapshots.restoreSparse(sparse);
		live.ecs.update(0);
		live.ecs.update(0);
		expect(live.ecs.getField(live.ids()[0], live.Mark, "n")).toBe(77);
		expect(marks(live)).toEqual(["", "restored", ""]);
		expect(() => replay(live.recorder.log())).toThrow(/Pass beforeTick/);
		matches(live, (twin) => ({
			beforeTick: (tick) => void (tick.restored && twin.ecs.snapshots.restoreSparse(sparse))
		}));
	});

	// contract: COMMAND-24
	it("after a load that took the log back, the entry says both", () => {
		const sparse = otherSparse();
		const live = build();
		live.start();
		live.ecs.update(0);
		const save = live.ecs.snapshots.capture();
		live.ecs.update(0);
		live.ecs.snapshots.restore(save);
		live.ecs.snapshots.restoreSparse(sparse);
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "restored+rewound"]);
		matches(live, (twin) => ({
			beforeTick: (tick) => void (tick.restored && twin.ecs.snapshots.restoreSparse(sparse))
		}));
	});

	// contract: COMMAND-24
	it("a save from after it brings the mark back", () => {
		const sparse = otherSparse();
		const live = build();
		live.start();
		live.ecs.update(0);
		live.ecs.snapshots.restoreSparse(sparse);
		const save = live.ecs.snapshots.capture();
		live.ecs.update(0);
		live.ecs.snapshots.restore(save);
		live.ecs.update(0);
		expect(marks(live)).toEqual(["", "restored+rewound"]);
		matches(live, (twin) => ({
			beforeRewind: () => twin.ecs.snapshots.restoreSparse(sparse),
			beforeTick: () => {}
		}));
	});

	// contract: COMMAND-24
	it("a refused buffer, and a load before startup(), leave no mark", () => {
		const live = build();
		live.ecs.snapshots.restoreSparse(live.ecs.snapshots.captureSparse());
		live.start();
		expect(() => live.ecs.snapshots.restoreSparse(new Uint8Array(3))).toThrow();
		live.ecs.update(0);
		expect(marks(live)).toEqual([""]);
		matches(live);
	});

	it("control: a full load of a foreign save has the mark that it had", () => {
		const other = build();
		other.start();
		other.ecs.update(0);
		const save = other.ecs.snapshots.capture();
		const live = build();
		live.start();
		live.ecs.snapshots.restore(save);
		live.ecs.update(0);
		expect(marks(live)).toEqual(["restored"]);
		matches(live, (twin) => ({
			beforeTick: (tick) => void (tick.restored && twin.ecs.snapshots.restore(save))
		}));
	});
});

describe("R3, beforeRewind", () => {
	/** The host writes before the save, and the load drops what the observer would hear. */
	function session(): World {
		const live = build();
		live.start();
		live.ecs.update(0);
		live.poke();
		const save = live.ecs.snapshots.capture();
		live.ecs.update(0);
		live.ecs.snapshots.restore(save);
		live.ecs.update(0);
		live.ecs.update(0);
		return live;
	}

	// contract: COMMAND-33
	it("repeats a write from before the load, and beforeTick runs after the reload", () => {
		const live = session();
		const calls: string[] = [];
		matches(live, (twin) => {
			calls.length = 0;
			return {
				beforeRewind: (tick, index) => {
					calls.push(`beforeRewind ${index} ${tick.rewound} ${twin.queue.pendingCount}`);
					twin.poke();
				},
				beforeTick: (_tick, index) =>
					void calls.push(`beforeTick ${index} ${twin.queue.pendingCount}`)
			};
		});
		expect(calls).toEqual([
			"beforeTick 0 1",
			"beforeRewind 1 true 1",
			"beforeTick 1 0",
			"beforeTick 2 1"
		]);
	});

	it("control: the same write in beforeTick comes too late", () => {
		const live = session();
		expect(() =>
			replay(live.recorder.log(), (twin) => ({
				beforeTick: (tick) => void (tick.rewound && twin.poke())
			}))
		).toThrow(/the log has the state hash/);
	});

	// contract: COMMAND-22
	it("refuses a command for the queue", () => {
		const live = session();
		expect(() =>
			replay(live.recorder.log(), (twin) => ({
				beforeRewind: () => {
					twin.poke();
					twin.queue.setField(twin.ids()[0], twin.P, "x", 1);
				}
			}))
		).toThrow(/came from outside the simulation/);
	});

	// contract: COMMAND-33
	it("an error of it reaches the caller", () => {
		const live = session();
		expect(() =>
			replay(live.recorder.log(), () => ({
				beforeRewind: () => {
					throw new Error("mine");
				}
			}))
		).toThrow("mine");
	});

	it("control: does not run for a log without a load", () => {
		const live = build();
		live.start();
		live.ecs.update(0);
		let calls = 0;
		matches(live, () => ({ beforeRewind: () => void calls++ }));
		expect(calls).toBe(0);
	});
});

describe("R4, snapshotLog", () => {
	/** Change every object and list that `value` reaches. */
	function spoil(value: unknown): void {
		if (typeof value !== "object" || value === null) return;
		for (const key of Object.keys(value)) {
			const at = value as Record<string, unknown>;
			spoil(at[key]);
			if (typeof at[key] === "number") at[key] = -1;
		}
		if (Array.isArray(value)) value.push("spoiled");
		else (value as Record<string, unknown>).spoiled = true;
	}

	function session(): World {
		const live = build();
		live.start();
		const [e] = live.ids();
		const Likes = live.ecs.relations.register();
		live.queue
			.add(e, live.Mark, { n: 5 })
			.spawn([spawnEntry(live.P, { x: 1, y: 2 })])
			.push({ kind: "add_relation", eid: e, relation: Likes, target: e });
		live.ecs.update(0);
		live.ecs.update(0);
		return live;
	}

	it("shares nothing with the log", () => {
		const live = session();
		const before = serializeCommandLog(live.recorder.log());
		spoil(live.recorder.snapshotLog());
		expect(serializeCommandLog(live.recorder.log())).toBe(before);
		const copy = live.recorder.snapshotLog();
		spoil(live.recorder.log());
		expect(serializeCommandLog(copy)).toBe(before);
	});

	it("control: holds the same log, with the definitions of the world", () => {
		const live = session();
		const copy = live.recorder.snapshotLog();
		expect(serializeCommandLog(copy)).toBe(serializeCommandLog(live.recorder.log()));
		const spawn = copy.startup[0] as Extract<HostCommand, { kind: "spawn" }>;
		expect(spawn.components[0].def).toBe(live.P);
	});
});
