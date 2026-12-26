/** SAFE-59 and RES-17: a replay ends in the world of the recording, or it throws. */

import { createEffect, createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
	ECS,
	ECSError,
	HostCommandRecorder,
	SCHEDULE,
	deserializeCommandLog,
	installHostCommands,
	replayCommandLog,
	resourceKey,
	serializeCommandLog,
	signalKey,
	spawnEntry,
	uninstallHostCommands
} from "../../../../index";
import type {
	CommandLog,
	EntityID,
	HostCommand,
	HostCommandSink,
	PluginHost,
	RecordedTick,
	ReplayOptions,
	SchedulePhase,
	SystemContext
} from "../../../../index";
import { HostCommandDispatcher, ringSetFieldCodec } from "../../host_commands";
import { pushCommand } from "../../../store";
import { Editor } from "../../../../plugins/editor";
import { events } from "../../../../plugins/events";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { solid } from "../../../../plugins/solid";

// The `node` condition picks a build of solid-js that runs no effect.
vi.mock("solid-js", () => import("solid-js/dist/solid.js" as string));

const { PRE_STARTUP, STARTUP, POST_STARTUP, PRE_UPDATE, UPDATE, POST_UPDATE, FIXED_UPDATE } =
	SCHEDULE;
const DIVERGED = "REPLAY_DIVERGED";
const DT = 1 / 60;

interface Config {
	readonly deterministic?: boolean;
	readonly schedules?: readonly SchedulePhase[];
	readonly setup?: (w: World) => void;
	readonly sink?: (recorder: HostCommandRecorder) => HostCommandSink;
	readonly recorded?: boolean;
	readonly ring?: boolean;
}

type World = ReturnType<typeof build>;

function build(config: Config = {}, replaying = false) {
	const ecs = ECS.create({
		deterministic: config.deterministic ?? true,
		memory: { maxBytes: 4 << 20 },
		fixedTimestep: 1 / 20,
		onWarn: () => {},
		plugins: [relations(), events(), observers(), snapshots(), solid()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" });
	const Clock = ecs.registerComponent({ ms: "i32", steps: "i32" });
	const Seen = ecs.registerComponent({ n: "i32" });
	const Likes = ecs.relations.register({ multi: true });
	const recorder = new HostCommandRecorder(7);
	const ring = config.ring ? new HostCommandDispatcher() : undefined;
	ring?.onCommand(1, ringSetFieldCodec(P, "x"));
	const queue = installHostCommands(ecs, {
		...(config.recorded === false ? {} : { recorder: config.sink?.(recorder) ?? recorder }),
		...(config.schedules ? { schedules: config.schedules } : {}),
		...(ring ? { ring } : {})
	});
	const system = (phase: SchedulePhase, fn: (ctx: SystemContext, dt: number) => void) => {
		const made = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
		ecs.addSystems(phase, made);
		return made;
	};
	const all = ecs.query(P).includeDisabled();
	const ids = () => {
		const out: EntityID[] = [];
		all.forEachEntity((e) => void out.push(e));
		return out;
	};
	const add = (field: "ms" | "steps", by: number) =>
		ecs
			.query(Clock)
			.forEachEntity((e) => ecs.setField(e, Clock, field, ecs.getField(e, Clock, field) + by));
	system(FIXED_UPDATE, () => add("steps", 1));
	system(UPDATE, (_ctx, dt) => add("ms", Math.round(dt * 1000)));
	const hashes: number[] = [];
	const world = {
		ecs,
		P,
		Clock,
		Seen,
		Likes,
		recorder,
		queue,
		ring,
		system,
		ids,
		replaying,
		hashes,
		shared: {} as Record<string, unknown>,
		start() {
			queue.spawn([spawnEntry(Clock, { ms: 0, steps: 0 })]).spawn([spawnEntry(P, { x: 1, y: 0 })]);
			ecs.startup();
		},
		tick(dt = DT) {
			ecs.update(dt);
			if (ecs.snapshots.deterministic) hashes.push(ecs.snapshots.stateHash());
		},
		state() {
			const out: string[] = [];
			ecs.query(Clock).forEachEntity((e) => {
				out.push(`clock ${ecs.getField(e, Clock, "ms")} ${ecs.getField(e, Clock, "steps")}`);
			});
			for (const e of ids())
				out.push(
					`${e}${ecs.isDisabled(e) ? "off" : ""} ${ecs.getField(e, P, "x")} ${ecs.getField(e, P, "y")}`
				);
			return out;
		}
	};
	config.setup?.(world);
	return world;
}

const thrown = (call: () => unknown): ECSError | null => {
	try {
		call();
	} catch (error) {
		return error as ECSError;
	}
	return null;
};
const category = (call: () => unknown): unknown => thrown(call)?.category;

function record(config: Config, script: (w: World) => void): World {
	const live = build(config);
	script(live);
	return live;
}

const throughJson = (log: CommandLog) => deserializeCommandLog(serializeCommandLog(log));

function replay(config: Config, log: CommandLog, options?: (twin: World) => ReplayOptions) {
	const twin = build(config, true);
	const result = replayCommandLog(twin.ecs, twin.queue, log, options?.(twin));
	return { twin, result };
}

/** The replay ends in the world of `live`, from the log in memory and from its JSON. */
function matches(config: Config, live: World, options?: (twin: World) => ReplayOptions): void {
	for (const log of [live.recorder.log(), throughJson(live.recorder.log())]) {
		const { twin, result } = replay(config, log, options);
		expect(twin.state()).toEqual(live.state());
		if (config.deterministic !== false) {
			log.ticks.forEach((t, i) =>
				expect(t.hash ?? result.stateHashes[i]).toBe(result.stateHashes[i])
			);
			expect(twin.ecs.snapshots.stateHash()).toBe(live.ecs.snapshots.stateHash());
		}
		// The log of the replay is the log that it replayed.
		if (config.sink === undefined)
			expect(serializeCommandLog(twin.recorder.log())).toBe(serializeCommandLog(log));
	}
}

const diverges = (
	config: Config,
	live: World,
	options?: (twin: World) => ReplayOptions
): string => {
	const error = thrown(() => replay(config, throughJson(live.recorder.log()), options));
	expect(error?.category).toBe(DIVERGED);
	return error!.message;
};

const setX = (w: World, x: number, at = 0) => w.queue.setField(w.ids()[at], w.P, "x", x);
const spawnP = (w: World, x: number, onSpawned?: (id: EntityID) => void) =>
	w.queue.spawn([spawnEntry(w.P, { x, y: 0 })], onSpawned);
const ticks = (w: World) => w.recorder.log().ticks;

describe("rules 1 and 2, the hash of each tick", () => {
	const plain: Config = {};
	const session = (w: World) => {
		w.start();
		for (let i = 0; i < 4; i++) {
			setX(w, i + 5);
			w.tick(0.02 * (i + 1));
		}
	};

	it("control: a run that only the queue changes replays", () => {
		matches(plain, record(plain, session));
	});

	it("records what stateHash gives when the update has returned", () => {
		const config: Config = {
			setup: (w) => {
				w.ecs.observe(w.P, {
					granularity: "entity",
					access: { reads: [w.P], writes: [w.P] },
					onSet: (e, ctx) => ctx.setField(e, w.P, "y", ctx.getField(e, w.P, "x") * 3)
				});
			}
		};
		const live = record(config, session);
		expect(live.state()[1]).toContain(" 8 24");
		expect(ticks(live).map((t) => t.hash)).toEqual(live.hashes);
		matches(config, live);
	});

	// contract: COMMAND-17
	it("throws at the first tick that differs, and names both hashes", () => {
		const live = record(plain, session);
		const log = live.recorder.snapshotLog();
		const changed: CommandLog = {
			...log,
			ticks: log.ticks.map((t, i) => (i === 2 ? { ...t, dt: 1 } : t))
		};
		const twin = build(plain);
		const error = thrown(() => replayCommandLog(twin.ecs, twin.queue, changed))!;
		expect(error.category).toBe(DIVERGED);
		expect(error.message).toContain("tick 2 ");
		expect(error.message).toContain(String(live.hashes[2]));
		expect(error.message).toContain(String(twin.ecs.snapshots.stateHash()));
		expect(twin.hashes.length).toBe(0);
		expect(twin.recorder.log().ticks.length).toBe(3);
	});

	it("hash: false turns the check off", () => {
		const live = record(plain, session);
		const log = live.recorder.snapshotLog();
		const changed = { ...log, ticks: log.ticks.map((t) => ({ ...t, dt: 1 })) };
		expect(replay(plain, changed, () => ({ hash: false })).result.stateHashes).toEqual([]);
	});

	// contract: COMMAND-32
	it("refuses a world that is not deterministic, and has not touched it", () => {
		const log = record(plain, session).recorder.log();
		for (const hash of [undefined, true]) {
			const twin = build({ deterministic: false });
			expect(category(() => replayCommandLog(twin.ecs, twin.queue, log, { hash }))).toBe(DIVERGED);
			expect(twin.ecs.entityCount).toBe(0);
			expect(twin.queue.pendingCount).toBe(0);
			twin.ecs.startup();
		}
		const twin = build({ deterministic: false });
		replayCommandLog(twin.ecs, twin.queue, log, { hash: false });
		expect(twin.state()).toEqual(record(plain, session).state());
	});

	it("replays a log without hashes, and a world that is not deterministic has none", () => {
		const live = record(plain, session);
		const old = {
			...live.recorder.snapshotLog(),
			ticks: ticks(live).map(({ tick, dt, commands }) => ({ tick, dt, commands }))
		};
		expect(replay(plain, old).result.stateHashes).toEqual(live.hashes);
		const config: Config = { deterministic: false };
		const loose = record(config, session);
		expect(ticks(loose).every((t) => !("hash" in t))).toBe(true);
		matches(config, loose);
	});
});

describe("rules 1 and 2, the hash of the startup", () => {
	const seeded = (x: number): Config => ({
		setup: (w) => w.system(STARTUP, (ctx) => void ctx.commands.spawn(w.P({ x, y: 0 })))
	});
	const startupHash = (w: World) => w.recorder.log().startupHash;

	it("is what stateHash gives when startup() has returned, also without an update", () => {
		let started = 0;
		const live = record(seeded(5), (w) => {
			w.start();
			started = w.ecs.snapshots.stateHash();
		});
		expect(startupHash(live)).toBe(started);
		expect(live.recorder.snapshotLog().startupHash).toBe(started);
		matches(seeded(5), live);
		live.tick();
		expect(startupHash(live)).toBe(started);
	});

	// contract: COMMAND-17
	it("is compared before the first beforeTick, and names both hashes", () => {
		for (const updates of [0, 2]) {
			const live = record(seeded(5), (w) => {
				w.start();
				for (let i = 0; i < updates; i++) w.tick();
			});
			let calls = 0;
			let twin!: World;
			const message = diverges(seeded(6), live, (w) => {
				twin = w;
				return { beforeTick: () => void calls++ };
			});
			expect(message).toContain("the startup of the log");
			expect(message).toContain("before you call replayCommandLog");
			expect(message).toContain(String(startupHash(live)));
			expect(message).toContain(String(twin.ecs.snapshots.stateHash()));
			expect(calls).toBe(0);
			expect(() =>
				replay(seeded(6), throughJson(live.recorder.log()), () => ({ hash: false }))
			).not.toThrow();
		}
	});

	it("a world that is not deterministic has none, and refuses a log that has only this one", () => {
		const loose = record({ deterministic: false }, (w) => w.start());
		expect("startupHash" in loose.recorder.log()).toBe(false);
		const twin = build({ deterministic: false });
		const log = record({}, (w) => w.start()).recorder.log();
		expect(category(() => replayCommandLog(twin.ecs, twin.queue, log))).toBe(DIVERGED);
		expect(twin.queue.pendingCount).toBe(0);
		twin.ecs.startup();
	});

	it("comes from the startup() that ends, and not from one that throws", () => {
		const config: Config = {
			setup: (w) => {
				let armed = !w.replaying;
				w.system(POST_STARTUP, () => {
					if (!armed) return;
					armed = false;
					throw new Error("startup");
				});
			}
		};
		const live = record(config, (w) => {
			expect(() => w.start()).toThrow("startup");
			expect("startupHash" in w.recorder.log()).toBe(false);
			w.ecs.startup();
			expect(startupHash(w)).toBe(w.ecs.snapshots.stateHash());
			w.tick();
		});
		matches(config, live);
	});

	it("stays after a restore to the point behind startup(), and after a failed transact", () => {
		let fail = false;
		const config: Config = {
			setup: (w) =>
				w.system(UPDATE, () => {
					if (fail) throw new Error("once");
				})
		};
		const live = record(config, (w) => {
			w.start();
			const started = startupHash(w);
			expect(started).toBe(w.ecs.snapshots.stateHash());
			const json = serializeCommandLog(w.recorder.log());
			const save = w.ecs.snapshots.capture();
			fail = true;
			expect(() => w.ecs.transact(DT)).toThrow("once");
			fail = false;
			expect(serializeCommandLog(w.recorder.log())).toBe(json);
			w.tick();
			w.ecs.snapshots.restore(save);
			expect(startupHash(w)).toBe(started);
			expect(serializeCommandLog(w.recorder.log())).toBe(json);
			w.tick();
		});
		matches(config, live);
	});

	it("the recording ends with its last update, or with startup()", () => {
		for (const updates of [0, 1]) {
			const live = record({}, (w) => {
				w.start();
				for (let i = 0; i < updates; i++) w.tick();
			});
			const before = live.state();
			live.ecs.setField(live.ids()[0], live.P, "x", 77);
			expect(replay({}, throughJson(live.recorder.log())).twin.state()).toEqual(before);
		}
	});
});

describe("rule 3, beforeTick", () => {
	const Bonus = resourceKey<number>("Bonus");
	const Go = signalKey("Go");
	const config: Config = {
		setup: (w) => {
			w.ecs.events.registerSignal(Go);
			w.ecs.resources.register(Bonus, 0);
			w.system(UPDATE, (ctx) => {
				if (ctx.readEvents(Go).length > 0) ctx.commands.spawn(w.P({ x: 40, y: 4 }));
				ctx.setField(w.ids()[0], w.P, "y", ctx.getResource(Bonus));
			});
		}
	};
	const host: readonly ((w: World) => void)[] = [
		(w) => w.ecs.setField(w.ids()[0], w.P, "x", 77),
		(w) => w.ecs.events.emit(Go),
		(w) => w.ecs.resources.set(Bonus, 9),
		(w) => void w.ecs.spawnBundle(w.P({ x: 3, y: 3 }))
	];
	const session = (w: World) => {
		w.start();
		for (const act of host) {
			act(w);
			w.tick();
		}
	};

	it("lets the host do again what the log does not hold", () => {
		matches(config, record(config, session), (twin) => ({
			beforeTick: (_tick, index) => host[index](twin)
		}));
	});

	it.each([0, 1, 2, 3])("without act %i of the host, the replay throws at its tick", (left) => {
		const message = diverges(config, record(config, session), (twin) => ({
			beforeTick: (_tick, index) => (index === left ? undefined : host[index](twin))
		}));
		expect(message).toContain(`tick ${left} `);
	});

	it("runs after startup() and before each update, with the entry and its index", () => {
		const log = record(config, session).recorder.log();
		const calls: [RecordedTick, number, number][] = [];
		replay(config, log, (twin) => ({
			beforeTick: (tick, index) => {
				calls.push([tick, index, twin.ecs.entityCount]);
				host[index](twin);
			}
		}));
		expect(calls.map(([tick, index]) => [tick === log.ticks[index], index])).toEqual([
			[true, 0],
			[true, 1],
			[true, 2],
			[true, 3]
		]);
		expect(calls[0][2]).toBe(2);
	});
});

describe("rules 4 to 6, an update that throws", () => {
	const failing = (failInReplay: boolean): Config => ({
		setup: (w) => {
			let n = 0;
			w.system(POST_UPDATE, () => {
				if (++n === 2 && (failInReplay || !w.replaying)) throw new Error("once");
			});
		}
	});
	const session = (update: "update" | "transact") => (w: World) => {
		w.start();
		w.tick(0.01);
		setX(w, 50);
		expect(() => w.ecs[update](0.02)).toThrow("once");
		setX(w, 60);
		w.tick(0.03);
	};

	// contract: COMMAND-18
	it("has its own entry, marked and with the hash of the world that it left", () => {
		let left = 0;
		const live = record(failing(true), (w) => {
			w.start();
			w.tick(0.01);
			setX(w, 50);
			expect(() => w.ecs.update(0.02)).toThrow("once");
			left = w.ecs.snapshots.stateHash();
			setX(w, 60);
			w.tick(0.03);
		});
		expect(ticks(live).map((t) => [t.dt, t.failed, t.hash])).toEqual([
			[0.01, undefined, live.hashes[0]],
			[0.02, true, left],
			[0.03, undefined, live.hashes[1]]
		]);
		expect(ticks(live)[1].tick).toBe(ticks(live)[2].tick);
		matches(failing(true), live);
	});

	it("reports a change before a last update that throws", () => {
		const script = (write: boolean) => (w: World) => {
			w.start();
			w.tick(0.01);
			if (write) w.ecs.setField(w.ids()[0], w.P, "x", 77);
			expect(() => w.ecs.update(0.02)).toThrow("once");
		};
		matches(failing(true), record(failing(true), script(false)));
		const live = record(failing(true), script(true));
		const message = diverges(failing(true), live);
		expect(message).toContain("tick 1 ");
		expect(message).toContain(String(ticks(live)[1].hash));
		matches(failing(true), live, (twin) => ({
			beforeTick: (_tick, index) =>
				void (index === 1 && twin.ecs.setField(twin.ids()[0], twin.P, "x", 77))
		}));
	});

	// contract: COMMAND-26
	it("a hash that throws does not hide the error of the system", () => {
		const w = build(failing(true));
		w.start();
		w.tick(0.01);
		const hash = vi.spyOn(w.ecs["_store"], "stateHash").mockImplementation(() => {
			throw new Error("no hash");
		});
		expect(() => w.ecs.update(0.02)).toThrow("once");
		expect(() => w.ecs.update(0.02)).toThrow("no hash");
		hash.mockRestore();
		w.tick(0.03);
		expect(ticks(w).map((t) => [t.dt, t.failed, t.hash !== undefined])).toEqual([
			[0.01, undefined, true],
			[0.02, true, false],
			[0.02, undefined, false],
			[0.03, undefined, true]
		]);
	});

	it("a world that is not deterministic gives no hash to it", () => {
		const config = { ...failing(true), deterministic: false };
		const live = record(config, session("update"));
		expect(ticks(live).map((t) => [t.failed, "hash" in t])).toEqual([
			[undefined, false],
			[true, false],
			[undefined, false]
		]);
		matches(config, live);
	});

	// contract: COMMAND-17
	it("throws when the update does not throw in the replay", () => {
		const live = record(failing(true), session("update"));
		expect(diverges(failing(false), live)).toContain("tick 1 ");
	});

	// contract: COMMAND-17
	it("names the command that differs, also when the recorded update threw", () => {
		const config = (extra: boolean): Config => ({
			deterministic: false,
			setup: (w) => {
				let n = 0;
				w.system(UPDATE, () => {
					if (++n === 1 && extra) spawnP(w, 3);
					if (n === 2) throw new Error("once");
				});
			}
		});
		const live = record(config(false), (w) => {
			w.start();
			w.tick();
			expect(() => w.tick()).toThrow("once");
		});
		matches(config(false), live);
		expect(diverges(config(true), live)).toContain("queued a spawn command");
	});

	// contract: COMMAND-17
	it("lets the error of another update out", () => {
		const live = record({}, (w) => {
			w.start();
			for (let i = 0; i < 3; i++) w.tick();
		});
		expect(() => replay(failing(true), live.recorder.log())).toThrow("once");
	});

	it("control: a transact that throws leaves no entry", () => {
		const live = record(failing(false), session("transact"));
		expect(ticks(live).map((t) => t.dt)).toEqual([0.01, 0.03]);
		matches({}, live);
	});

	it("gives no entry to an update that the world refuses", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick();
			for (const bad of [NaN, -1, Infinity]) expect(() => w.ecs.update(bad)).toThrow();
			w.tick();
		});
		expect(ticks(live).length).toBe(2);
		matches({}, live);
	});

	// contract: COMMAND-18
	it("gives an entry to an update without a drain", () => {
		const config: Config = { schedules: [PRE_STARTUP] };
		const live = record(config, (w) => {
			w.start();
			w.tick(0.01);
			w.tick(0.02);
		});
		expect(ticks(live).map((t) => t.dt)).toEqual([0.01, 0.02]);
		matches(config, live);
	});

	// contract: COMMAND-19, COMMAND-21
	it("an update inside an update has no entry of its own", () => {
		for (const schedules of [undefined, [PRE_STARTUP, PRE_UPDATE, POST_UPDATE]]) {
			const config: Config = {
				schedules,
				setup: (w) => {
					let nested = false;
					w.system(UPDATE, () => {
						if (nested) return;
						nested = true;
						w.ecs.update(0.25);
						spawnP(w, 3);
					});
				}
			};
			const live = record(config, (w) => {
				w.start();
				setX(w, 5);
				w.tick(0.01);
				w.tick(0.02);
			});
			expect(ticks(live).map((t) => t.dt)).toEqual([0.01, 0.02]);
			matches(config, live);
		}
	});

	// contract: COMMAND-19
	it("a caught error of an update inside an update does not mark the outer one", () => {
		const config: Config = {
			setup: (w) => {
				let runs = 0;
				w.system(UPDATE, () => {
					if (++runs === 2) throw new Error("inner");
					if (runs === 1) expect(() => w.ecs.update(0.25)).toThrow("inner");
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
		});
		expect(ticks(live).map((t) => t.failed)).toEqual([undefined]);
		matches(config, live);
	});

	// contract: COMMAND-7
	it("keeps the commands behind the one that threw for the next drain", () => {
		const config: Config = {
			setup: (w) => {
				let armed = true;
				w.ecs.observe(w.Seen, {
					onAdd: () => {
						if (!armed) return;
						armed = false;
						throw new Error("in the drain");
					}
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.queue.spawn([spawnEntry(w.P, { x: 2, y: 0 }), spawnEntry(w.Seen, { n: 1 })]);
			w.queue.push({ kind: "flush" });
			setX(w, 9);
			expect(() => w.ecs.update(DT)).toThrow("in the drain");
			setX(w, 10, 1);
			w.tick();
		});
		expect(ticks(live).map((t) => t.commands.map((c) => c.kind))).toEqual([
			["spawn", "flush"],
			["set_field", "set_field"]
		]);
		matches(config, live);
	});
});

describe("an update that throws, with commands of the simulation", () => {
	// contract: COMMAND-7
	it("keeps the ones behind the one that threw for the next drain", () => {
		const config: Config = {
			setup: (w) => {
				let armed = true;
				w.ecs.observe(w.Seen, {
					onAdd: () => {
						if (!armed) return;
						armed = false;
						throw new Error("in the drain");
					}
				});
				let done = false;
				w.system(UPDATE, () => {
					if (done) return;
					done = true;
					w.queue.spawn([spawnEntry(w.Seen, { n: 1 })]).push({ kind: "flush" });
					setX(w, 9);
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
			expect(() => w.ecs.update(DT)).toThrow("in the drain");
			w.tick();
		});
		expect(ticks(live).map((t) => t.commands.map((c) => c.kind))).toEqual([
			[],
			["spawn", "flush"],
			["set_field"]
		]);
		matches(config, live);
	});
});

describe("rule 7, each drain gets its own commands", () => {
	const both = [PRE_STARTUP, PRE_UPDATE, POST_UPDATE];

	it("control: commands of the first drain", () => {
		const config: Config = { schedules: both };
		const live = record(config, (w) => {
			w.start();
			setX(w, 3);
			w.tick();
		});
		expect(Object.keys(ticks(live)[0]).sort()).toEqual(["commands", "dt", "hash", "tick"]);
		matches(config, live);
	});

	// contract: COMMAND-6
	it("applies what onSpawned queued in the second drain", () => {
		const config: Config = { schedules: both };
		const live = record(config, (w) => {
			w.start();
			spawnP(w, 2, (id) => w.queue.setField(id, w.P, "y", 7));
			w.tick();
			w.tick();
		});
		expect(live.state()[2]).toContain(" 2 7");
		matches(config, live);
	});

	// contract: COMMAND-20
	it("does not move a command over the systems between two drains", () => {
		const config: Config = {
			schedules: both,
			setup: (w) => {
				w.system(UPDATE, (ctx) => {
					const [e] = w.ids();
					ctx.setField(e, w.P, "x", ctx.getField(e, w.P, "x") * 2);
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			spawnP(w, 5, (id) => w.queue.setField(id, w.P, "x", 100).setField(w.ids()[0], w.P, "x", 30));
			w.tick();
		});
		expect(
			live
				.state()
				.slice(1)
				.map((s) => s.split(" ")[1])
		).toEqual(["30", "100"]);
		matches(config, live);
	});

	// contract: COMMAND-20
	it("keeps the drains of startup apart", () => {
		const config: Config = {
			schedules: [PRE_STARTUP, POST_STARTUP, PRE_UPDATE],
			setup: (w) => {
				w.system(STARTUP, (ctx) => {
					for (const e of w.ids()) ctx.setField(e, w.P, "x", ctx.getField(e, w.P, "x") * 2);
				});
			}
		};
		const live = record(config, (w) => {
			spawnP(w, 4, (id) => w.queue.setField(id, w.P, "x", 100));
			w.start();
			w.tick();
		});
		expect(live.state()[1]).toContain(" 100 0");
		matches(config, live);
	});

	it("throws when the replay does not drain the queue", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick();
		});
		diverges({ schedules: [PRE_UPDATE] }, live);
	});

	// contract: COMMAND-1
	it("replays the ring in the drain that read it, after the typed queue", () => {
		const config: Config = { ring: true };
		const live = record(config, (w) => {
			w.start();
			setX(w, 3);
			const store = w.ecs.columnStore;
			const cmd: HostCommand = {
				kind: "set_field",
				eid: w.ids()[0],
				def: w.P,
				field: "x",
				value: 4
			};
			pushCommand(
				store.view,
				store.header.commandRingOff,
				1,
				ringSetFieldCodec(w.P, "x").encode(cmd)
			);
			w.tick();
		});
		expect(live.state()[1]).toContain(" 4 0");
		matches(config, live);
	});
});

describe("rule 8, commands that the simulation queues", () => {
	const once = (call: (w: World) => void) => {
		return (w: World) => {
			let done = false;
			return () => {
				if (done) return;
				done = true;
				call(w);
			};
		};
	};
	const three = (w: World) => spawnP(w, 3);
	const session = (w: World) => {
		w.start();
		for (let i = 0; i < 3; i++) {
			setX(w, 10 + i);
			w.tick();
		}
	};
	/** Each way in which the simulation can queue a command. */
	const sources: Record<string, (w: World, act: (w: World) => void) => void> = {
		"a system": (w, act) => void w.system(UPDATE, once(act)(w)),
		"a startup system": (w, act) => void w.system(STARTUP, once(act)(w)),
		"a fixed system": (w, act) => void w.system(FIXED_UPDATE, once(act)(w)),
		"a run condition": (w, act) => {
			const go = once(act)(w);
			w.ecs.addSystems(UPDATE, {
				system: w.ecs.registerSystem({ reads: [], writes: [], fn: () => {} }),
				runIf: { name: "queues", evaluate: () => (go(), true) }
			});
		},
		"an onAdded hook": (w, act) =>
			void w.ecs.addSystems(
				UPDATE,
				w.ecs.registerSystem({
					reads: [],
					writes: [],
					fn: () => {},
					onAdded: once(act)(w)
				})
			),
		"an onRemoved hook": (w, act) => {
			const gone = w.ecs.registerSystem({
				reads: [],
				writes: [],
				fn: () => {},
				onRemoved: once(act)(w)
			});
			w.system(UPDATE, once(() => w.ecs.removeSystem(gone))(w));
		},
		"an onAdd observer": (w, act) => void w.ecs.observe(w.P, { onAdd: once(act)(w) }),
		"an onAdd observer of what exists": (w, act) =>
			void w.system(
				UPDATE,
				once(() => void w.ecs.observe(w.P, { yieldExisting: true, onAdd: once(act)(w) }))(w)
			),
		"an entity onSet observer": (w, act) =>
			void w.ecs.observe(w.P, { granularity: "entity", onSet: once(act)(w) }),
		"an archetype onSet observer": (w, act) =>
			void w.ecs.observe(w.P, { granularity: "archetype", onSet: once(act)(w) }),
		"onSpawned of a spawn from a system": (w, act) =>
			void w.system(UPDATE, once(() => void spawnP(w, 8, once(act)(w)))(w))
	};

	it("control: the same commands from outside", () => {
		const live = record({}, (w) => {
			w.start();
			three(w);
			w.tick();
		});
		expect(ticks(live)[0].commands.length).toBe(1);
		matches({}, live);
	});

	// contract: COMMAND-6, COMMAND-21, COMMAND-30
	it.each(Object.keys(sources))("%s", (name) => {
		const config: Config = { setup: (w) => sources[name](w, three) };
		const live = record(config, session);
		expect(live.state().filter((s) => s.includes(" 3 0")).length).toBe(1);
		matches(config, live);
	});

	// contract: COMMAND-21
	it("an onAdd observer of what exists, added from outside", () => {
		const config: Config = {
			setup: (w) => {
				w.ecs.spawnBundle(w.P({ x: 1, y: 0 }));
				w.ecs.observe(w.P, { yieldExisting: true, onAdd: once(three)(w) });
			}
		};
		const live = record(config, session);
		expect(live.state().filter((s) => s.includes(" 3 0")).length).toBe(1);
		matches(config, live);
	});

	it("in worlds that are not deterministic, and with two drains", () => {
		for (const schedules of [undefined, [PRE_STARTUP, PRE_UPDATE, POST_UPDATE]])
			for (const [name, source] of Object.entries(sources)) {
				const config: Config = {
					deterministic: false,
					schedules,
					setup: (w) => source(w, three)
				};
				const live = record(config, session);
				expect([name, live.state().length]).toEqual([name, name.startsWith("onSpawned") ? 4 : 3]);
				matches(config, live);
			}
	});

	it("a Solid effect at the end of an update is outside", () => {
		const effect = (w: World) => {
			if (w.replaying) return;
			createRoot(() => {
				const view = w.ecs.solid.component(w.P, (row) => row.field("x"));
				createEffect(() => {
					for (const e of view.keys()) if (view.cell(e)() === 11) spawnP(w, 200);
				});
			});
		};
		const config: Config = { setup: effect };
		const live = record(config, session);
		expect(live.state().some((s) => s.includes(" 200 0"))).toBe(true);
		matches(config, live);
	});

	// contract: COMMAND-21
	it("an onRemoved hook is the simulation, also when the host removes the system", () => {
		const config: Config = {
			setup: (w) => {
				const made = w.ecs.registerSystem({
					reads: [],
					writes: [],
					fn: () => {},
					onRemoved: () => void spawnP(w, 8)
				});
				w.ecs.addSystems(UPDATE, made);
				w.shared.remove = () => w.ecs.removeSystem(made);
			}
		};
		const remove = (w: World) => (w.shared.remove as () => void)();
		const live = record(config, (w) => {
			w.start();
			w.tick();
			remove(w);
			w.tick();
		});
		expect(ticks(live)[1].simulated).toEqual([0]);
		matches(config, live, (twin) => ({
			beforeTick: (_tick, index) => void (index === 1 && remove(twin))
		}));
	});

	it("an observer that yields what exists is the simulation", () => {
		const observe = (w: World) =>
			w.ecs.observe(w.P, {
				yieldExisting: true,
				onAdd: () => void w.queue.setField(w.ids()[0], w.P, "y", 4)
			});
		const live = record({}, (w) => {
			w.start();
			w.tick();
			observe(w);
			w.tick();
		});
		expect(ticks(live)[1].simulated).toEqual([0]);
		matches({}, live, (twin) => ({
			beforeTick: (_tick, index) => void (index === 1 && observe(twin))
		}));
	});

	// contract: COMMAND-21
	it.each([PRE_UPDATE, UPDATE, null])(
		"without hashes, a command of the simulation must come in the same drain (%s)",
		(phase) => {
			const config: Config = {
				deterministic: false,
				schedules: [PRE_STARTUP, PRE_UPDATE, POST_UPDATE],
				setup: (w) => {
					let updates = 0;
					const at = w.replaying ? phase : UPDATE;
					if (at === null) return;
					w.system(at, () => void (updates++ === 0 && spawnP(w, 8)));
				}
			};
			const live = record(config, (w) => {
				w.start();
				w.tick();
				w.tick();
			});
			expect(ticks(live)[0].simulated).toEqual([0]);
			if (phase === null) expect(diverges(config, live)).toContain("did not queue the spawn");
			else matches(config, live);
		}
	);

	it("without hashes, one drain later is another place", () => {
		const config: Config = {
			deterministic: false,
			schedules: [PRE_STARTUP, PRE_UPDATE, UPDATE, POST_UPDATE],
			setup: (w) => {
				let updates = 0;
				w.system(w.replaying ? UPDATE : PRE_UPDATE, () => void (updates++ === 0 && spawnP(w, 8)));
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
		});
		expect(ticks(live)[0].drains).toEqual([0, 1]);
		expect(diverges(config, live)).toContain("did not queue the spawn");
	});

	// contract: COMMAND-17
	it("without hashes, a queue that this world does not drain is an error", () => {
		const live = record({ deterministic: false }, (w) => w.start());
		const twin = build({ deterministic: false }, true);
		const stranger = build({ deterministic: false }, true);
		expect(category(() => replayCommandLog(twin.ecs, stranger.queue, live.recorder.log()))).toBe(
			DIVERGED
		);
		expect(diverges({ deterministic: false, schedules: [PRE_UPDATE] }, live)).toContain(
			"no drain took the spawn"
		);
	});

	// contract: COMMAND-21
	it("a hook of another plugin is outside", () => {
		for (const kind of ["settle", "structural"] as const) {
			const make = (sink?: HostCommandSink) => {
				let act = () => {};
				const ecs = ECS.create({
					deterministic: true,
					memory: { maxBytes: 4 << 20 },
					plugins: [
						observers(),
						{
							name: "other",
							install(host: PluginHost) {
								if (kind === "settle") host.onSettle(() => act());
								else host.changes.addStructuralHook(() => act());
								return {};
							}
						}
					]
				});
				const P = ecs.registerComponent({ x: "i32" });
				// Without an observer, no structural event reaches a hook.
				ecs.observe(P, { onAdd: () => {} });
				const queue = installHostCommands(ecs, { recorder: sink });
				return { ecs, P, queue, act: (fn: () => void) => void (act = fn) };
			};
			const recorder = new HostCommandRecorder();
			const live = make(recorder);
			live.queue.spawn([spawnEntry(live.P, { x: 1 })]);
			live.ecs.startup();
			live.act(() => {
				live.act(() => {});
				live.queue.spawn([spawnEntry(live.P, { x: 2 })]);
			});
			live.queue.spawn([spawnEntry(live.P, { x: 3 })]);
			for (let i = 0; i < 3; i++) live.ecs.update(DT);
			expect(live.ecs.entityCount).toBe(3);
			const twin = make();
			replayCommandLog(twin.ecs, twin.queue, throughJson(recorder.log()));
			expect(twin.ecs.entityCount).toBe(3);
		}
	});

	// contract: COMMAND-21
	it("a callback of an outside spawn is outside, also when it spawns", () => {
		const live = record({}, (w) => {
			w.start();
			spawnP(w, 5, (a) => {
				w.queue.setField(a, w.P, "y", 1);
				spawnP(w, 6, (b) => w.queue.setField(b, w.P, "y", 2));
			});
			for (let i = 0; i < 3; i++) w.tick();
		});
		expect(
			live
				.state()
				.slice(2)
				.map((s) => s.slice(s.indexOf(" ")))
		).toEqual([" 5 1", " 6 2"]);
		matches({}, live);
	});

	// contract: COMMAND-21
	it("keeps the order of the two sides in one drain", () => {
		const config: Config = {
			setup: (w) => void w.system(UPDATE, () => void w.queue.setField(w.ids()[0], w.P, "x", 500))
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
			setX(w, 1);
			w.tick();
			w.tick();
		});
		expect(ticks(live)[1].commands.map((c) => c.kind === "set_field" && c.value)).toEqual([500, 1]);
		matches(config, live);
	});

	// contract: COMMAND-21
	it("throws when the replay queues another value, one less or one more", () => {
		const from = (n: number, x: number): Config => ({
			setup: (w) => {
				let left = n;
				w.system(UPDATE, () => {
					if (left-- > 0) spawnP(w, x);
				});
			}
		});
		for (const deterministic of [true, false]) {
			const config = (n: number, x: number) => ({ ...from(n, x), deterministic });
			const live = record(config(1, 3), session);
			matches(config(1, 3), live);
			expect(diverges(config(1, 4), live)).toContain("tick 1 ");
			expect(diverges(config(0, 3), live)).toContain("tick 1 ");
			expect(diverges(config(2, 3), live)).toContain("tick 2 ");
		}
	});

	it("throws when beforeTick queues a command, also before the last tick", () => {
		const live = record({ deterministic: false }, session);
		for (const at of [0, 2]) {
			const message = diverges({ deterministic: false }, live, (twin) => ({
				beforeTick: (_tick, index) => void (index === at && setX(twin, 1))
			}));
			expect(message).toContain(`tick ${at} `);
		}
	});

	// contract: COMMAND-22
	it("refuses a command that comes through the ring during a replay", () => {
		const live = record({ ring: true, deterministic: false }, session);
		const message = diverges({ ring: true, deterministic: false }, live, (twin) => ({
			beforeTick: (_tick, index) => {
				if (index !== 1) return;
				const { view, header } = twin.ecs.columnStore;
				const codec = ringSetFieldCodec(twin.P, "x");
				const eid = twin.ids()[0];
				const bytes = codec.encode({ kind: "set_field", eid, def: twin.P, field: "x", value: 4 });
				pushCommand(view, header.commandRingOff, 1, bytes);
			}
		}));
		expect(message).toContain("tick 1 ");
	});

	// contract: COMMAND-22
	it("refuses a command that beforeTick queues for an update without a drain", () => {
		const config: Config = { deterministic: false, schedules: [PRE_STARTUP] };
		const live = record(config, session);
		const message = diverges(config, live, (twin) => ({
			beforeTick: (_tick, index) => void (index === 2 && setX(twin, 1))
		}));
		expect(message).toContain("came from outside the simulation");
	});

	// contract: COMMAND-22
	it("refuses a command that a hook of another plugin queues between two drains", () => {
		const config: Config = {
			deterministic: false,
			schedules: [PRE_STARTUP, PRE_UPDATE, POST_UPDATE],
			setup: (w) => {
				w.ecs.observe(w.Seen, { onAdd: () => {} });
				let armed = w.replaying;
				w.ecs["_store"].addStructuralHook(() => {
					if (!armed || w.ids().length === 0) return;
					armed = false;
					setX(w, 4);
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.queue.spawn([spawnEntry(w.Seen, { n: 1 })]);
			w.tick();
		});
		expect(diverges(config, live)).toContain("came from outside the simulation");
	});

	// contract: COMMAND-10
	it("replays the edits of an editor, from outside and from a system", () => {
		const config: Config = {
			setup: (w) => {
				const editor = new Editor(w.queue, (e, def, field) => w.ecs.tryGetField(e, def, field));
				w.shared.editor = editor;
				let n = 0;
				w.system(UPDATE, () => {
					n++;
					if (n === 1) editor.setField(w.ids()[0], w.P, "y", 5);
					if (n === 2) editor.spawn([spawnEntry(w.P, { x: 6, y: 6 })]);
					if (n === 2) editor.setField(w.ids()[0], w.P, "x", 77);
					if (n === 4) editor.undo();
					if (n === 6) editor.undo();
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			for (let i = 0; i < 8; i++) {
				if (i === 1) spawnP(w, 9);
				if (i === 3) w.queue.despawn(w.ids()[1]);
				w.tick();
			}
		});
		expect(
			ticks(live)
				.flatMap((t) => t.commands)
				.some((c) => c.kind === "flush")
		).toBe(true);
		matches(config, live);

		const outside = record({}, (w) => {
			const editor = new Editor(w.queue, (e, def, field) => w.ecs.tryGetField(e, def, field));
			w.start();
			editor.transaction((tx) => {
				tx.setField(w.ids()[0], w.P, "x", 8);
				tx.despawn(w.ids()[0]);
			});
			w.tick();
			editor.undo();
			w.tick();
		});
		matches({}, outside);
	});

	it("replays an observer that clears the queue in the flush before an edit", () => {
		const config: Config = {
			setup: (w) => {
				const editor = new Editor(w.queue, (e, def, field) => w.ecs.tryGetField(e, def, field));
				w.ecs.observe(w.Seen, { onAdd: () => void w.queue.clear() });
				let done = false;
				w.system(UPDATE, () => {
					if (done) return;
					done = true;
					w.queue.spawn([spawnEntry(w.Seen, { n: 1 })]);
					editor.setField(w.ids()[0], w.P, "x", 7);
					spawnP(w, 8);
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			for (let i = 0; i < 3; i++) w.tick();
		});
		expect(ticks(live).flatMap((t) => t.commands.map((c) => c.kind))).toEqual(["spawn", "flush"]);
		matches(config, live);
	});

	it("counts the commands that a system drops with clear()", () => {
		const config: Config = {
			setup: (w) => {
				let n = 0;
				w.system(UPDATE, () => {
					if (n === 0) three(w);
					if (n++ === 1) w.queue.clear();
				});
			},
			schedules: [PRE_STARTUP, POST_UPDATE]
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
			setX(w, 70);
			w.tick();
			w.tick();
		});
		expect(live.state()[1]).toContain(" 1 0");
		matches(config, live);
	});
});

describe("rule 9, a restore while recording", () => {
	const spawner: Config = {
		setup: (w) => {
			w.system(UPDATE, () => {
				let ms = 0;
				w.ecs.query(w.Clock).forEachEntity((e) => void (ms = w.ecs.getField(e, w.Clock, "ms")));
				if (ms % 30 === 0) spawnP(w, ms);
			});
		}
	};

	it("control: a capture alone changes nothing", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
			w.ecs.snapshots.capture();
			w.tick(0.02);
		});
		matches({}, live);
		expect(ticks(live).length).toBe(2);
	});

	// contract: COMMAND-23
	it("goes back to the point of the save, and goes on from there", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
			const save = w.ecs.snapshots.capture();
			setX(w, 50);
			spawnP(w, 9);
			w.tick(0.02);
			w.tick(0.04);
			w.ecs.snapshots.restore(save);
			w.tick(0.08);
		});
		expect(ticks(live).map((t) => t.dt)).toEqual([0.01, 0.08]);
		matches({}, live);
	});

	it("goes back to the start, and to one save again and again", () => {
		const live = record({}, (w) => {
			w.start();
			const first = w.ecs.snapshots.capture();
			w.tick(0.01);
			const second = w.ecs.snapshots.capture();
			for (let i = 0; i < 3; i++) {
				spawnP(w, i);
				w.tick(0.02);
				w.ecs.snapshots.restore(second);
			}
			w.tick(0.03);
			w.ecs.snapshots.restore(first);
			setX(w, 6);
			w.tick(0.05);
		});
		expect(ticks(live).map((t) => t.dt)).toEqual([0.05]);
		matches({}, live);
	});

	// contract: COMMAND-23
	it("does not take a save of a dropped path for a point with the same tick", () => {
		const session = (saves: Uint8Array[]) => (w: World) => {
			w.start();
			const start = w.ecs.snapshots.capture();
			setX(w, 50);
			w.tick(0.01);
			saves.push(w.ecs.snapshots.capture());
			w.ecs.snapshots.restore(start);
			setX(w, 60);
			w.tick(0.01);
			w.ecs.snapshots.restore(saves[0]);
			w.tick(0.02);
		};
		const saves: Uint8Array[] = [];
		const live = record({}, session(saves));
		expect(live.state()[1]).toContain(" 50 0");
		expect(ticks(live).map((t) => [t.dt, t.restored])).toEqual([
			[0.01, undefined],
			[0.02, true]
		]);
		expect(diverges({}, live)).toContain("tick 1 ");
		matches({}, live, (twin) => ({
			beforeTick: (tick) => void (tick.restored && twin.ecs.snapshots.restore(saves[0]))
		}));
	});

	// contract: COMMAND-24
	it("marks the entry after any other save, and needs beforeTick there", () => {
		const other = record({}, (w) => {
			w.start();
			for (let i = 0; i < 3; i++) spawnP(w, i);
			w.tick();
		});
		const file = other.ecs.snapshots.capture();
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
			w.ecs.snapshots.restore(file);
			w.tick(0.02);
			w.tick(0.03);
		});
		expect(ticks(live).map((t) => t.restored)).toEqual([undefined, true, undefined]);
		const message = diverges({}, live);
		expect(message).toContain("tick 1 ");
		expect(message).toContain("beforeTick");
		const load = (twin: World) => ({
			beforeTick: (tick: RecordedTick) => void (tick.restored && twin.ecs.snapshots.restore(file))
		});
		matches({}, live, load);
		expect(diverges({}, live, () => ({ beforeTick: () => {} }))).toContain("tick 1 ");
	});

	it("throws at the next tick when the host changed the bytes of a save", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
			const save = w.ecs.snapshots.capture();
			setX(w, 50);
			w.tick(0.02);
			save.set(w.ecs.snapshots.capture());
			w.ecs.snapshots.restore(save);
			w.tick(0.03);
		});
		expect(ticks(live).map((t) => t.rewound)).toEqual([undefined, true]);
		expect(diverges({}, live)).toContain("tick 1 of the log");
	});

	it("reads no byte of a save that it follows", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
		});
		const reads = vi.spyOn(DataView.prototype, "getInt32");
		live.ecs.snapshots.capture();
		const recorded = reads.mock.calls.length;
		reads.mockClear();
		uninstallHostCommands(live.ecs, live.queue);
		live.ecs.snapshots.capture();
		const plain = reads.mock.calls.length;
		reads.mockRestore();
		expect(recorded).toBe(plain);
	});

	// contract: COMMAND-25
	it("takes a save that is loaded before startup() as a part of the world", () => {
		const other = record({}, (w) => {
			w.start();
			setX(w, 33);
			w.tick(0.01);
		});
		const save = other.ecs.snapshots.capture();
		const loads = { setup: (w: World) => w.ecs.snapshots.restore(save) };
		const live = record(loads, (w) => {
			w.start();
			w.tick(0.02);
			w.tick(0.03);
		});
		expect(live.state().join()).toContain(" 33 ");
		expect(ticks(live).map((t) => t.restored)).toEqual([undefined, undefined]);
		matches(loads, live);
		expect(diverges({}, live)).toContain("the startup of the log");
	});

	// contract: COMMAND-25
	it("does not take a save from before or inside startup() for a point", () => {
		const live = record({}, (w) => {
			const early = w.ecs.snapshots.capture();
			w.start();
			w.tick(0.01);
			w.ecs.snapshots.restore(early);
			w.tick(0.02);
		});
		expect(ticks(live).map((t) => t.restored)).toEqual([undefined, true]);
	});

	// contract: COMMAND-23
	it("drops the commands of the simulation that waited at the save", () => {
		const live = record(spawner, (w) => {
			w.start();
			w.tick(0.03);
			expect(w.queue.pendingCount).toBe(1);
			const save = w.ecs.snapshots.capture();
			w.tick(0.01);
			w.ecs.snapshots.restore(save);
			w.tick(0.01);
			w.tick(0.02);
		});
		expect(live.state().length).toBe(2);
		matches(spawner, live);
	});

	// contract: COMMAND-23
	it("drops them also in a world that is not deterministic", () => {
		const live = record(spawner, (w) => {
			w.start();
			w.tick(0.03);
			const save = w.ecs.snapshots.capture();
			w.tick(0.01);
			w.ecs.snapshots.restore(save);
			w.tick(0.01);
			w.tick(0.02);
		});
		const config = { ...spawner, deterministic: false };
		const { twin } = replay(config, live.recorder.log(), () => ({ hash: false }));
		expect(twin.state().length).toBe(live.state().length);
	});

	// contract: COMMAND-23
	it("flushes the commands that wait when it loads", () => {
		const config: Config = {
			setup: (w) => void w.system(UPDATE, (ctx) => void (w.shared.ctx = ctx))
		};
		const spawnLater = (w: World) =>
			void (w.shared.ctx as SystemContext).commands.spawn(w.P({ x: 30, y: 0 }));
		const live = record(config, (w) => {
			w.start();
			w.tick();
			spawnLater(w);
			w.ecs.flush();
			const save = w.ecs.snapshots.capture();
			w.tick();
			w.ecs.snapshots.restore(save);
			w.tick();
		});
		expect(ticks(live)[1].rewound).toBe(true);
		matches(config, live, (twin) => ({ beforeRewind: () => spawnLater(twin) }));
	});

	// contract: COMMAND-24
	it("a restore of any other save needs beforeTick, also without hashes", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick();
			w.ecs.snapshots.restore(w.ecs.snapshots.capture().slice());
			w.tick();
		});
		expect(ticks(live)[1].restored).toBe(true);
		const message = diverges({}, live, () => ({ hash: false }));
		expect(message).toContain("Pass beforeTick");
	});

	// contract: COMMAND-23
	it("gives changed() the same answer as after the restore", () => {
		const config: Config = {
			setup: (w) => {
				const changed = w.ecs.query(w.P).changed(w.P);
				w.system(UPDATE, (ctx) => {
					const hit: EntityID[] = [];
					changed.forEachArchetype(
						(arch) =>
							void hit.push(
								...Array.from({ length: arch.entityCount }, (_, i) => arch.entityIds[i])
							)
					);
					for (const e of hit) ctx.setField(e, w.P, "y", ctx.getField(e, w.P, "y") + 1);
				});
				w.ecs.observe(w.P, {
					granularity: "entity",
					access: { reads: [w.Clock], writes: [w.Clock] },
					onSet: (_e, ctx) =>
						w.ecs.query(w.Clock).forEachEntity((c) => {
							ctx.setField(c, w.Clock, "ms", ctx.getField(c, w.Clock, "ms") + 1000);
						})
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			spawnP(w, 4);
			for (let i = 0; i < 3; i++) w.tick();
			const save = w.ecs.snapshots.capture();
			w.tick();
			w.ecs.snapshots.restore(save);
			for (let i = 0; i < 3; i++) w.tick();
		});
		matches(config, live);
	});

	it("flushes what an observer left, as the recorded world did before its save", () => {
		const config: Config = {
			setup: (w) => {
				w.ecs.observe(w.P, {
					granularity: "entity",
					access: { exclusive: true } as never,
					onSet: (_e, ctx) => {
						if (w.ecs.entityCount < 5) ctx.commands.spawn(w.P({ x: 30, y: 0 }));
					}
				});
			}
		};
		const live = record(config, (w) => {
			w.start();
			w.tick();
			w.ecs.flush();
			const save = w.ecs.snapshots.capture();
			w.tick();
			w.ecs.snapshots.restore(save);
			for (let i = 0; i < 3; i++) w.tick();
		});
		expect(ticks(live)[1].rewound).toBe(true);
		matches(config, live);
	});

	// contract: COMMAND-12
	it("keeps the mark when the transact that would carry it throws", () => {
		const file = record({}, (w) => (w.start(), w.tick())).ecs.snapshots.capture();
		const live = record({}, (w) => {
			let armed = false;
			w.system(POST_UPDATE, () => {
				if (armed) throw new Error("once");
			});
			w.start();
			w.ecs.snapshots.restore(file);
			armed = true;
			expect(() => w.ecs.transact(DT)).toThrow("once");
			armed = false;
			w.tick();
		});
		expect(ticks(live).map((t) => t.restored)).toEqual([true]);
	});

	// contract: COMMAND-23
	it("goes back to a point that itself waits for a mark", () => {
		const file = record({}, (w) => (w.start(), spawnP(w, 3), w.tick())).ecs.snapshots.capture();
		const live = record({}, (w) => {
			w.start();
			w.tick(0.01);
			w.ecs.snapshots.restore(file);
			const save = w.ecs.snapshots.capture();
			w.tick(0.02);
			w.ecs.snapshots.restore(save);
			w.tick(0.03);
		});
		expect(ticks(live).map((t) => [t.dt, t.restored])).toEqual([
			[0.01, undefined],
			[0.03, true]
		]);
	});
});

describe("rules 10 to 12, the log and the sink", () => {
	// contract: COMMAND-27
	it.each([Infinity, -Infinity, NaN, -0, 1.5])("%s comes back from JSON", (value) => {
		const config: Config = { deterministic: false };
		const build2 = () => {
			const w = build(config);
			const B = w.ecs.registerComponent({ v: "f64" });
			return { w, B };
		};
		const { w, B } = build2();
		w.queue.spawn([spawnEntry(B, { v: value })]);
		w.ecs.startup();
		let id!: EntityID;
		w.queue.spawn([spawnEntry(B, { v: value })], (e) => (id = e));
		w.tick();
		w.queue.setField(id, B, "v", 0);
		w.queue.setField(id, B, "v", value);
		w.queue.add(id, w.P, { x: 1, y: 0 });
		w.tick(0);
		const read = (from: ECS, def: typeof B) => {
			const out: number[] = [];
			from.query(def).forEachEntity((e) => void out.push(from.getField(e, def, "v")));
			return out;
		};
		const twin = build2();
		const log = throughJson({ ...w.recorder.log(), seed: value });
		expect(log.seed).toBe(value);
		replayCommandLog(twin.w.ecs, twin.w.queue, log);
		expect(read(twin.w.ecs, twin.B)).toEqual([value, value]);
		expect(read(twin.w.ecs, twin.B)).toEqual(read(w.ecs, B));
	});

	it("loads and replays a log of an older version", () => {
		const live = record({}, (w) => {
			w.start();
			w.queue.push({
				kind: "add_relation",
				eid: w.ids()[0],
				relation: w.Likes,
				target: w.ids()[0]
			});
			setX(w, 4);
			w.tick();
		});
		const old = JSON.stringify({
			seed: 7,
			startup: JSON.parse(serializeCommandLog(live.recorder.log())).startup,
			ticks: [
				{
					tick: 0,
					dt: DT,
					commands: JSON.parse(serializeCommandLog(live.recorder.log())).ticks[0].commands
				}
			]
		});
		const { twin, result } = replay({}, deserializeCommandLog(old));
		expect(result.stateHashes).toEqual(live.hashes);
		expect(twin.state()).toEqual(live.state());
	});

	// contract: COMMAND-29
	it("calls a sink from before with the same calls", () => {
		const calls: string[] = [];
		const config: Config = {
			sink: () => ({
				openTick: (tick, dt) => void calls.push(`tick ${tick} ${dt}`),
				record: (cmd) => void calls.push(cmd.kind)
			}),
			schedules: [PRE_STARTUP, PRE_UPDATE, POST_UPDATE]
		};
		record(config, (w) => {
			w.start();
			setX(w, 3);
			w.tick(0.5);
			w.ecs.snapshots.restore(w.ecs.snapshots.capture());
			w.tick(0.25);
		});
		expect(calls).toEqual([
			"spawn",
			"spawn",
			"tick 0 0.5",
			"set_field",
			"tick 0 0.5",
			"tick 1 0.25",
			"tick 1 0.25"
		]);
	});

	// contract: COMMAND-29
	it("a sink from before that forwards to a recorder gives a log that replays", () => {
		const config: Config = {
			sink: (recorder) => ({
				openTick: (tick, dt) => recorder.openTick(tick, dt),
				record: (cmd) => recorder.record(cmd)
			})
		};
		const live = record(config, (w) => {
			w.start();
			setX(w, 3);
			w.tick();
			w.tick();
		});
		expect(Object.keys(ticks(live)[0]).sort()).toEqual(["commands", "dt", "tick"]);
		expect(replay({}, live.recorder.log()).twin.state()).toEqual(live.state());
	});

	it("a world without a recorder takes no hash", () => {
		for (const recorded of [false, true]) {
			const w = build({ recorded });
			const hash = vi.spyOn(w.ecs["_store"], "stateHash");
			w.start();
			w.ecs.update(DT);
			w.ecs.update(DT);
			expect(hash).toHaveBeenCalledTimes(recorded ? 3 : 0);
		}
	});

	// contract: COMMAND-27
	it("a field may have the name of the tag of a number", () => {
		const w = build({ deterministic: false });
		const Odd = w.ecs.registerComponent({ __number: "f64" });
		w.queue.spawn([spawnEntry(Odd, { __number: Infinity })]);
		w.queue.spawn([spawnEntry(Odd, { __number: 4 })]);
		w.ecs.startup();
		const values = throughJson(w.recorder.log()).startup.map(
			(c) => c.kind === "spawn" && c.components[0].values
		);
		expect(values).toEqual([{ __number: Infinity }, { __number: 4 }]);
	});

	it("uninstallHostCommands ends the recording", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick();
			uninstallHostCommands(w.ecs, w.queue);
			w.ecs.update(DT);
		});
		expect(ticks(live).length).toBe(1);
	});

	it("each of two recorders in one world gets each update", () => {
		const w = build();
		const second = new HostCommandRecorder();
		const other = installHostCommands(w.ecs, { name: "second", recorder: second });
		w.start();
		w.tick();
		other.setField(w.ids()[0], w.P, "x", 5);
		w.tick();
		expect(second.log().ticks.map((t) => t.commands.length)).toEqual([0, 1]);
		expect(second.log().ticks.map((t) => t.hash)).toEqual(w.hashes);
		expect(ticks(w).map((t) => t.hash)).toEqual(w.hashes);
	});

	// contract: COMMAND-16
	it.each(["installs one", "uninstalls itself"])(
		"a recorder that %s in an update leaves the other one whole",
		(what) => {
			const w = build();
			const second = new HostCommandRecorder();
			const third = new HostCommandRecorder();
			const other = installHostCommands(w.ecs, { name: "second", recorder: second });
			let done = false;
			w.system(UPDATE, () => {
				if (done) return;
				done = true;
				if (what === "installs one") installHostCommands(w.ecs, { name: "third", recorder: third });
				else uninstallHostCommands(w.ecs, w.queue);
			});
			w.start();
			w.tick();
			expect(second.log().ticks.map((t) => t.hash)).toEqual(w.hashes);
			expect(ticks(w).map((t) => t.hash)).toEqual(w.hashes);
			expect(third.log().ticks).toEqual([]);
			uninstallHostCommands(w.ecs, other);
		}
	);

	// contract: COMMAND-31
	it("snapshotLog holds still while the recorder goes on", () => {
		const config: Config = {
			schedules: [PRE_STARTUP, POST_STARTUP, PRE_UPDATE],
			setup: (w) => void w.system(STARTUP, () => void spawnP(w, 3))
		};
		const w = build(config);
		const early = w.recorder.log();
		w.start();
		w.tick();
		expect([early.startupDrains, early.startupSimulated]).toEqual([[2, 1], [2]]);
		const copy = w.recorder.snapshotLog();
		const json = serializeCommandLog(copy);
		setX(w, 1);
		w.tick();
		expect(serializeCommandLog(copy)).toBe(json);
	});

	it("a replay leaves the queue as it was", () => {
		const live = record({}, (w) => {
			w.start();
			w.tick();
		});
		for (const recorded of [false, true]) {
			const { twin } = replay({ recorded }, live.recorder.log());
			spawnP(twin, 12);
			twin.ecs.update(DT);
			expect(twin.state().at(-1)).toContain(" 12 0");
		}
	});
});
