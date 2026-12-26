/**
 * Record and replay over the host command log, the final layer of the
 * host → ECS write seam. The deterministic-sim payoff the write seam was
 * always pointing at: because every world mutation crosses one chokepoint
 * (`applyHostCommand`, drained by the blessed apply system at the schedule
 * head), logging the `HostCommand`s applied each tick, alongside that
 * tick's `dt` and the session `seed`, is enough to replay a whole session
 * deterministically. Record and replay, save and load, and deterministic debugging fall
 * out of the command stream, independent of any network.
 *
 * Two pieces:
 *   - {@link HostCommandRecorder}, a {@link HostCommandSink} the apply system
 *     feeds (wire it via `installHostCommands(world, { recorder })`). It
 *     buckets commands by tick, separating seed-time (PRE_STARTUP) drains from
 *     per-frame (PRE_UPDATE) drains, and captures both transports (typed queue +
 *     `onCommand`-bound ring ops) since both flow through the one apply path.
 *   - {@link replayCommandLog}, re-applies a {@link CommandLog} against a
 *     fresh world (built identically: same components and systems, same `seed`),
 *     reproducing the original run tick-for-tick.
 *
 * **A replay ends in the world of the recording, or it throws.** On a
 * deterministic world (`new ECS({ deterministic: true })`) the log holds the
 * `ecs.snapshots.stateHash()` of each tick, and the replay throws
 * `REPLAY_DIVERGED` at the first one that differs. With determinism off there is
 * no hash, so the replay checks only the commands that the simulation queues,
 * the updates that throw, and the restores.
 *
 * **The log is plain, serializable data.** `HostCommand` is mostly plain data.
 * The non-serializable members are a `spawn`'s `onSpawned` callback (which the
 * recorder strips, a replayed spawn reproduces the same id deterministically, so
 * downstream commands that reference it still resolve) and each `ComponentDef`
 * (a callable handle). {@link serializeCommandLog} and {@link deserializeCommandLog}
 * round-trip the log through JSON: `EntityID` rides as the plain number it is, and
 * a def is tagged by its numeric `.id` and reconstructed on parse (replay only
 * reads `def.id`, and the fresh world re-registers components in the same order).
 *
 * See `docs/api/host-write-seam.md`.
 */
import { asComponentId, createComponentDef, type ComponentDef } from "./component";
import { getEntityGeneration } from "./entity";
import { INITIAL_GENERATION } from "./utils/constants";
import { ECS_ERROR, ECSError } from "./utils/error";
import type { ECS } from "./ecs";
import {
	SimulatedEntry,
	type HostCommand,
	type HostCommandQueue,
	type HostCommandSink,
	type HostEdit,
	type ReplayFeed
} from "./host_commands";

/** One recorded update: the commands that its drains applied, plus the `dt`
 * passed to `ecs.update(dt)`. Each update that ran has an entry of its own, even
 * an empty one, since `dt` itself drives the sim (movement, timers), not only
 * the commands. An optional field is absent when it says nothing. */
export interface RecordedTick {
	/** The ECS tick (`ctx.ecsTick`) this bucket belongs to. */
	readonly tick: number;
	/** The `dt` `ecs.update(dt)` was called with for this tick. */
	readonly dt: number;
	/** Commands applied this tick, in apply order (typed queue first, then ring),
	 * `onSpawned` stripped. */
	readonly commands: readonly HostCommand[];
	/** How many of `commands` each drain of the update applied. Absent when the
	 * first drain applied them all. */
	readonly drains?: readonly number[];
	/** The positions in `commands` of those that the simulation queued. A replay
	 * waits for them, because its own systems queue them again. */
	readonly simulated?: readonly number[];
	/** `ecs.snapshots.stateHash()` after the update, also when it threw, on a
	 * deterministic world. */
	readonly hash?: number;
	/** The update threw. */
	readonly failed?: true;
	/** Before this update, the world loaded a save that the log does not hold. A
	 * replay needs `ReplayOptions.beforeTick` to load it again. */
	readonly restored?: true;
	/** Before this update, a restore took the world back to this point of the
	 * log. A replay reloads its world here, as the restore did. */
	readonly rewound?: true;
}

/**
 * A recorded session: the `seed` it ran under, the seed-time commands drained at
 * startup, and the per-tick command stream. Plain, serializable data, the
 * record-side mirror of the typed `HostCommand` vocabulary. Replay it with
 * {@link replayCommandLog}. Persist it with {@link serializeCommandLog}.
 */
export interface CommandLog {
	/** Session seed, the implementer's deterministic input (e.g. an RNG seed).
	 * Opaque to the engine, because the core tick takes only `dt`. Carried so a replay
	 * rebuilds the world the same way the original was built. */
	readonly seed: number;
	/** Commands drained at the `PRE_STARTUP` head (seed-time edits), applied before
	 * the first update tick. Enqueued before `ecs.startup()` on replay. */
	readonly startup: readonly HostCommand[];
	/** As `RecordedTick.drains`, for the drains of the startup phases. */
	readonly startupDrains?: readonly number[];
	/** As `RecordedTick.simulated`, for `startup`. */
	readonly startupSimulated?: readonly number[];
	/** As `RecordedTick.hash`, after `startup()`. */
	readonly startupHash?: number;
	/** One entry for each update that ran, in order. */
	readonly ticks: readonly RecordedTick[];
}

/** Drop a `spawn`'s `onSpawned` callback so the recorded command is plain,
 * serializable data. Every other command is already plain, returned as-is. */
function stripOnSpawned(cmd: HostCommand): HostCommand {
	return cmd.kind === "spawn" && cmd.onSpawned !== undefined
		? { kind: "spawn", components: cmd.components }
		: cmd;
}

type Mutable<T> = {
	-readonly [K in keyof T]: T[K] extends readonly (infer E)[] | undefined ? E[] : T[K];
};

interface Bucket {
	readonly commands: HostCommand[];
	drains?: number[];
	simulated?: number[];
}

type MutableTick = Mutable<RecordedTick> & Bucket;

/**
 * The record side of record and replay: a {@link HostCommandSink} the apply system
 * feeds. Construct one with the session `seed`, hand it to
 * `installHostCommands(world, { recorder })`, and it accumulates the
 * command stream as the ECS ticks. Read it back with {@link log} (a live view,
 * ready to {@link serializeCommandLog serialize}).
 *
 * Bucketing: a `STARTUP`-phase drain appends to the {@link startup} bucket. Each
 * update opens an entry of its own with {@link openUpdate}, and its drains append
 * to that, so every tick's `dt` is recorded even when no commands were applied.
 *
 * One recorder per session, don't share across worlds.
 */
export class HostCommandRecorder implements HostCommandSink {
	/** Session seed, echoed into the produced {@link CommandLog}. */
	public readonly seed: number;
	private readonly _startup: Bucket = { commands: [] };
	private readonly _ticks: MutableTick[] = [];
	private readonly _log: Mutable<CommandLog>;
	/** Where {@link record} appends. Defaults to the startup bucket (seed-time
	 * drains happen before the first update). */
	private _sink: Bucket = this._startup;
	private _updating = false;

	constructor(seed = 0) {
		this.seed = seed;
		this._log = { seed, startup: this._startup.commands, ticks: this._ticks };
	}

	closeStartup(hash: number): void {
		this._log.startupHash = hash;
	}

	openUpdate(tick: number, dt: number, loaded: "restored" | "rewound" | undefined): void {
		const entry: MutableTick = { tick, dt, commands: [] };
		if (loaded !== undefined) entry[loaded] = true;
		this._ticks.push(entry);
		this._sink = entry;
		this._updating = true;
	}

	closeUpdate(failed: boolean, hash: number | undefined): void {
		const entry = this._ticks[this._ticks.length - 1];
		if (failed) entry.failed = true;
		if (hash !== undefined) entry.hash = hash;
		this._updating = false;
	}

	/** Opens an entry only for a caller that has no {@link openUpdate}. */
	openTick(tick: number, dt: number): void {
		if (this._updating) return;
		const last = this._ticks[this._ticks.length - 1];
		// Same tick again (a second update-phase drain this frame) → reuse its
		// bucket so the frame's commands stay in one entry.
		if (last === undefined || last.tick !== tick) this._ticks.push({ tick, dt, commands: [] });
		this._sink = this._ticks[this._ticks.length - 1];
	}

	readonly record = (cmd: HostCommand, drain = 0, simulated = false): void => {
		const sink = this._sink;
		const at = sink.commands.length;
		if (simulated) (sink.simulated ??= []).push(at);
		if (drain > 0 || sink.drains !== undefined) {
			const drains = (sink.drains ??= [at]);
			while (drains.length <= drain) drains.push(0);
			drains[drain]++;
		}
		sink.commands.push(stripOnSpawned(cmd));
		if (sink !== this._startup) return;
		if (sink.drains !== undefined) this._log.startupDrains = sink.drains;
		if (sink.simulated !== undefined) this._log.startupSimulated = sink.simulated;
	};

	save(): () => void {
		const { _sink: sink, _ticks: ticks } = this;
		const tickCount = ticks.length;
		const commandCount = sink.commands.length;
		return () => {
			ticks.length = tickCount;
			sink.commands.length = commandCount;
			this._sink = sink;
		};
	}

	mark(): () => boolean {
		const ticks = this._ticks;
		const count = ticks.length;
		// The entry and not its tick number, which a dropped path can share.
		const last = ticks[count - 1];
		return () => {
			if (ticks[count - 1] !== last) return false;
			ticks.length = count;
			this._sink = last ?? this._startup;
			return true;
		};
	}

	/** A live {@link CommandLog} view over the accumulated stream, not a copy.
	 * Serialize it (which deep-copies through JSON) before mutating the world
	 * further if you need a stable snapshot, or use {@link snapshotLog}. */
	log(): CommandLog {
		return this._log;
	}

	/** A stable deep copy of the accumulated stream, safe to hold across
	 * further recording (the safe default, `log()` is the zero-copy live view). */
	snapshotLog(): CommandLog {
		const copy = (commands: readonly HostCommand[]) => commands.map((c) => ({ ...c }));
		const { startupDrains, startupSimulated } = this._log;
		return {
			...this._log,
			startup: copy(this._log.startup),
			...(startupDrains && { startupDrains: startupDrains.slice() }),
			...(startupSimulated && { startupSimulated: startupSimulated.slice() }),
			ticks: this._ticks.map((t) => ({
				...t,
				commands: copy(t.commands),
				...(t.drains && { drains: t.drains.slice() }),
				...(t.simulated && { simulated: t.simulated.slice() })
			}))
		};
	}
}

/** JSON tag for a serialized component def, carries only its numeric id (a def
 *  is a callable at runtime, so it can't be JSON'd directly). Reconstructed into
 *  a fresh callable def on parse. Replay only ever reads `def.id`, and the replay
 *  world re-registers components in the same order, so ids line up. The tag is
 *  in-band, so a command's *values* map (`Record<string, number>`, with arbitrary
 *  field names) could carry this exact key and be mis-revived as a def, the
 *  serializer refuses that collision rather than emit a log that can't round-trip
 *  (see {@link serializeCommandLog}). */
const DEF_TAG = "__component_def";

/** JSON tag for a number that JSON has no spelling for. Its value is a string,
 * so it can't be mistaken for a field of this name, which holds a number. */
const NUMBER_TAG = "__number";

/** Serialize a {@link CommandLog} to a JSON string. `EntityID` is a plain number
 * and round-trips as-is. A `ComponentDef` is a callable, so the replacer writes
 * it as `{ [DEF_TAG]: id }`. (The recorder already stripped `onSpawned`, the
 * only other non-serializable member.)
 *
 * Throws {@link ECS_ERROR.COMMAND_LOG_TAG_COLLISION} if any non-def object in the
 * log (i.e. a command's `values` map) owns a field named {@link DEF_TAG}: the
 * reviver tags defs in-band, so such a value would be silently revived as a def,
 * dropping the real field data. Field names are arbitrary, so this is reachable.
 * Failing here keeps the round-trip lossless instead of corrupting on parse. */
export function serializeCommandLog(log: CommandLog): string {
	return JSON.stringify(log, (_key, value) => {
		if (typeof value === "function" && "id" in value) {
			return { [DEF_TAG]: (value as ComponentDef).id };
		}
		if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
			return { [NUMBER_TAG]: Object.is(value, -0) ? "-0" : String(value) };
		}
		// A plain (non-def) object carrying the sentinel key collides with a
		// serialized def. `deserializeCommandLog` keys solely off the presence of
		// DEF_TAG, so it would rebuild this `values` map into a `ComponentDef` and
		// lose the data. Refuse to produce a log that can't faithfully round-trip.
		// (The `{ [DEF_TAG]: id }` objects this replacer returns are not re-passed
		// to it, so they don't trip this guard.)
		if (value !== null && typeof value === "object" && DEF_TAG in value) {
			throw new ECSError(
				ECS_ERROR.COMMAND_LOG_TAG_COLLISION,
				`cannot serialize the command log, a value object owns a field named ` +
					`"${DEF_TAG}", the reserved tag the serializer uses for component defs. ` +
					`Rename that component field so the log can round-trip losslessly.`
			);
		}
		return value;
	});
}

/** Parse a {@link CommandLog} from {@link serializeCommandLog} output. */
export function deserializeCommandLog(json: string): CommandLog {
	// boundary: JSON ingress, the serialized form is structurally a CommandLog,
	// with EntityID carried as a plain number and each ComponentDef tagged by the
	// replacer. The reviver reconstructs a callable def from its id. The producer
	// is `serializeCommandLog`.
	return JSON.parse(json, (_key, value) => {
		if (value !== null && typeof value === "object" && DEF_TAG in value) {
			return createComponentDef(asComponentId((value as Record<string, number>)[DEF_TAG]));
		}
		if (value !== null && typeof value === "object" && typeof value[NUMBER_TAG] === "string") {
			return Number(value[NUMBER_TAG]);
		}
		return value;
	}) as CommandLog;
}

/** Outcome of {@link replayCommandLog}. */
export interface ReplayResult {
	/** Seed-time commands re-applied before the first tick. */
	readonly startupCommands: number;
	/** Update ticks replayed. */
	readonly ticks: number;
	/** Per-tick `stateHash` captured after each `update`, in tick order, empty
	 * unless the world is deterministic (or `hash` was forced). */
	readonly stateHashes: readonly number[];
}

/** Options for {@link replayCommandLog}. */
export interface ReplayOptions {
	/** Capture `ecs.snapshots.stateHash()` after `startup()` and each tick, and throw
	 * `REPLAY_DIVERGED` when it is not the hash of the log. Defaults to the world's
	 * `deterministic` flag. `false` turns the check off, and lets a log with hashes
	 * replay on a world that is not deterministic. Force `true` only on a
	 * deterministic world. */
	readonly hash?: boolean;
	/** Runs before each recorded update, and after `startup()`. Do here what the
	 * log does not hold: a direct write, an event, a resource, a restore. A command
	 * for the queue is in the log, so the replay refuses one that you queue here.
	 *
	 * @example
	 * replayCommandLog(ecs, queue, log, {
	 *   beforeTick: (tick) => {
	 *     if (tick.restored) ecs.snapshots.restore(save);
	 *   }
	 * }); */
	readonly beforeTick?: (tick: RecordedTick, index: number) => void;
}

/** Whether two parts of a command are equal. A log from JSON has definitions of
 * its own, so only their ids count, and it has no `onSpawned`. */
function sameParts(a: unknown, b: unknown): boolean {
	if (typeof a === "function" && typeof b === "function")
		return (a as ComponentDef).id === (b as ComponentDef).id;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null)
		return Object.is(a, b);
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	return Object.keys({ ...x, ...y }).every(
		(key) => key === "onSpawned" || sameParts(x[key], y[key])
	);
}

const nameOf = (cmd: HostCommand | HostEdit): string =>
	"eid" in cmd ? `${cmd.kind} command for entity ${cmd.eid}` : `${cmd.kind} command`;

/** Gives the commands of one entry to the drains of a replay, and compares what
 * the simulation queues. */
class LogFeed implements ReplayFeed {
	/** The first difference. An update can end with another error after it. */
	fault: ECSError | undefined;
	private readonly _simulated: ReadonlySet<number>;
	private _next = 0;
	private _drain = -1;
	private _end = 0;

	constructor(
		private readonly _where: string,
		private readonly _commands: readonly HostCommand[],
		private readonly _drains: readonly number[] = [_commands.length],
		simulated: readonly number[] = []
	) {
		this._simulated = new Set(simulated);
	}

	openDrain(): void {
		this._end += this._drains[++this._drain] ?? 0;
	}

	nextOutside(): HostCommand | undefined {
		if (this._next >= this._end || this._simulated.has(this._next)) return undefined;
		return this._commands[this._next++];
	}

	check(cmd: HostCommand): void {
		if (this._next >= this._end)
			this._fail(`the simulation queued a ${nameOf(cmd)}, and the log has none here`);
		const recorded = this._commands[this._next];
		if (!this._simulated.has(this._next) || !sameParts(cmd, recorded))
			this._fail(
				`the simulation queued a ${nameOf(cmd)}, and the log has another ${nameOf(recorded)} here`
			);
		this._next++;
	}

	readonly refuse = (cmd: HostCommand | HostEdit): never =>
		this._fail(
			`a ${nameOf(cmd)} came from outside the simulation, and the log already holds every such command. Queue nothing during a replay`
		);

	closeDrain(): void {
		if (this._next < this._end)
			this._fail(
				`the simulation did not queue the ${nameOf(this._commands[this._next])} of the log`
			);
	}

	/** Every command of the entry has been applied. */
	close(): void {
		if (this.fault !== undefined) throw this.fault;
		if (this._next < this._commands.length)
			this._fail(
				`no drain took the ${nameOf(this._commands[this._next])} of the log. Pass the queue that installHostCommands returned for this world, and install it with the schedules of the recording`
			);
	}

	private _fail(what: string): never {
		this.fault ??= diverged(this._where, what);
		throw this.fault;
	}
}

function diverged(where: string, what: string, context?: Record<string, unknown>): ECSError {
	return new ECSError(
		ECS_ERROR.REPLAY_DIVERGED,
		`replayCommandLog: the replay is not the recorded run at ${where}: ${what}`,
		context
	);
}

/** Load the world that is already there, because a restore also reports every
 * value as changed and drops the commands that wait. */
function reload(ecs: ECS, queue: HostCommandQueue): void {
	const store = ecs["_store"];
	if (store.deterministic && store["_snapshots"] !== null) {
		ecs.flush();
		store.restore(store.snapshot());
	}
	queue.clear();
}

/**
 * Replay a recorded {@link CommandLog} against `world`, reproducing the original
 * session tick-for-tick. `world` must be fresh and not yet started, built
 * identically to the recorded run (same components registered in the same order,
 * same systems, same `seed` from `log.seed`) and seam-installed, pass the
 * `HostCommandQueue` `installHostCommands` returned as `queue`. The driver
 * owns startup: it calls `ecs.startup()`, and then `ecs.update(dt)` with the
 * recorded `dt` for each entry. Each drain applies the commands that the same
 * drain applied in the recorded run.
 *
 * The replay ends in the recorded world, or it throws `REPLAY_DIVERGED` at the
 * first difference. It compares the hash of each tick, the commands that the
 * simulation queues, and which updates throw. What the log does not hold, such
 * as a direct write, goes in {@link ReplayOptions.beforeTick}. The recording ends
 * with its last update, or with `startup()` when no update followed, so the replay
 * does not report what the host changed after that.
 */
export function replayCommandLog(
	ecs: ECS,
	queue: HostCommandQueue,
	log: CommandLog,
	opts?: ReplayOptions
): ReplayResult {
	for (const cmd of [log.startup, ...log.ticks.map((t) => t.commands)].flat()) {
		if (!("eid" in cmd) || getEntityGeneration(cmd.eid) >= INITIAL_GENERATION) continue;
		throw new ECSError(
			ECS_ERROR.ENTITY_NOT_ALIVE,
			`replayCommandLog: the ${cmd.kind} command names entity ${cmd.eid}, an id that this version never gives out. The log was recorded by an older version of oecs, and its commands would not find their entities. Record the session again, or replay it with the version that recorded it`,
			{ entity: cmd.eid }
		);
	}
	const { deterministic } = ecs.snapshots;
	const hashed = [log.startupHash, ...log.ticks.map((t) => t.hash)].some((h) => h !== undefined);
	if (!deterministic && opts?.hash !== false && hashed) {
		throw new ECSError(
			ECS_ERROR.REPLAY_DIVERGED,
			"replayCommandLog: the log holds state hashes, and this world is not deterministic, so nothing can compare them. Create the world with { deterministic: true }, or pass { hash: false } to replay without the check"
		);
	}

	/** Whether `frame` threw, which only a `failed` entry allows. */
	const run = (feed: LogFeed, failed: boolean, frame: () => void): boolean => {
		const foreign = queue["_pending"].find((entry) => !(entry instanceof SimulatedEntry));
		if (foreign !== undefined) feed.refuse(foreign);
		queue["_replay"] = feed;
		let threw = false;
		try {
			frame();
		} catch (error) {
			threw = true;
			if (!failed && feed.fault === undefined) throw error;
		} finally {
			queue["_replay"] = null;
		}
		feed.close();
		return threw;
	};

	const wantHash = opts?.hash ?? deterministic;
	const stateHashes: number[] = [];
	const compare = (
		where: string,
		recorded: number | undefined,
		replayed: number,
		tick?: number
	): void => {
		if (recorded === undefined || recorded === replayed) return;
		throw diverged(
			where,
			`the log has the state hash ${recorded}, and the replay has ${replayed}. Something outside the log changed the recorded world, such as a direct write or an event, or this world is built in another way. Do the same ${tick === undefined ? "to this world before you call replayCommandLog" : "in beforeTick"}, and register the same components and systems`,
			{ tick, recorded, replayed }
		);
	};
	const tracked = queue["_tracked"];
	queue["_tracked"] = ecs["_store"];
	try {
		const { startup, startupDrains, startupSimulated } = log;
		const where = "the startup of the log";
		run(new LogFeed(where, startup, startupDrains, startupSimulated), false, () => ecs.startup());
		if (wantHash && log.startupHash !== undefined)
			compare(where, log.startupHash, ecs.snapshots.stateHash());
		log.ticks.forEach((tick, index) => {
			const at = `tick ${index} of the log`;
			if (tick.rewound) reload(ecs, queue);
			if (tick.restored && opts?.beforeTick === undefined) {
				throw diverged(
					at,
					"the recorded world loaded a save before it, and the log does not hold that save. Pass beforeTick, and restore the same save there when tick.restored is true",
					{ tick: index }
				);
			}
			opts?.beforeTick?.(tick, index);
			const feed = new LogFeed(at, tick.commands, tick.drains, tick.simulated);
			const threw = run(feed, tick.failed === true, () => ecs.update(tick.dt));
			if (tick.failed && !threw)
				throw diverged(at, "the recorded update threw, and this one did not", { tick: index });
			if (!wantHash) return;
			const hash = ecs.snapshots.stateHash();
			stateHashes.push(hash);
			compare(at, tick.hash, hash, index);
		});
	} finally {
		queue["_tracked"] = tracked;
	}
	return { startupCommands: log.startup.length, ticks: log.ticks.length, stateHashes };
}
