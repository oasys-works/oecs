/**
 * The command log. A recording of the host commands and the updates of a world, and
 * its replay in another world.
 *
 * `HostCommandRecorder` is the sink that `host_commands.ts` feeds.
 * `replayCommandLog` runs a world from a log, and gives its commands to the queue
 * through a `ReplayFeed`.
 *
 *   log: startup commands | one entry for each update: tick, dt, commands, hash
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
	/** Before this update, the world loaded a save that the log does not hold, or
	 * the sparse half of one with `restoreSparse`. A replay needs
	 * `ReplayOptions.beforeTick` to load it again. */
	readonly restored?: true;
	/** Before this update, a restore took the world back to this point of the
	 * log. A replay reloads its world here, as the restore did. */
	readonly rewound?: true;
	/** Before this update, `queue.clear()` of the host dropped commands that the
	 * simulation had queued. A replay drops them here too. */
	readonly cleared?: true;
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

// contract: COMMAND-30
function stripOnSpawned(cmd: HostCommand): HostCommand {
	return cmd.kind === "spawn" && cmd.onSpawned !== undefined
		? { kind: "spawn", components: cmd.components }
		: cmd;
}

function copyCommand(cmd: HostCommand): HostCommand {
	if (cmd.kind === "add_component") return { ...cmd, values: { ...cmd.values } };
	if (cmd.kind !== "spawn") return { ...cmd };
	return {
		...cmd,
		components: cmd.components.map(({ def, values }) => ({ def, values: { ...values } }))
	};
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
	private _sink: Bucket = this._startup;
	private _updating = false;

	constructor(seed = 0) {
		this.seed = seed;
		this._log = { seed, startup: this._startup.commands, ticks: this._ticks };
	}

	closeStartup(hash: number): void {
		this._log.startupHash = hash;
	}

	openUpdate(
		tick: number,
		dt: number,
		loaded: "restored" | "rewound" | undefined,
		also?: { readonly restored?: true; readonly cleared?: true }
	): void {
		const entry: MutableTick = { tick, dt, commands: [], ...also };
		if (loaded !== undefined) entry[loaded] = true;
		// contract: COMMAND-18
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
		// contract: COMMAND-29
		if (this._updating) return;
		const last = this._ticks[this._ticks.length - 1];
		if (last === undefined || last.tick !== tick) this._ticks.push({ tick, dt, commands: [] });
		this._sink = this._ticks[this._ticks.length - 1];
	}

	readonly record = (cmd: HostCommand, drain = 0, simulated = false): void => {
		const sink = this._sink;
		const at = sink.commands.length;
		if (simulated) (sink.simulated ??= []).push(at);
		// contract: COMMAND-20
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
		// contract: COMMAND-12
		return () => {
			ticks.length = tickCount;
			sink.commands.length = commandCount;
			this._sink = sink;
		};
	}

	mark(): () => boolean {
		const ticks = this._ticks;
		const count = ticks.length;
		// contract: COMMAND-23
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
	// contract: COMMAND-31
	log(): CommandLog {
		return this._log;
	}

	/** A stable deep copy of the accumulated stream, safe to hold across
	 * further recording (the safe default, `log()` is the zero-copy live view). */
	// contract: COMMAND-31
	snapshotLog(): CommandLog {
		const copy = (commands: readonly HostCommand[]) => commands.map(copyCommand);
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

const DEF_TAG = "__component_def";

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
		// contract: COMMAND-27
		if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
			return { [NUMBER_TAG]: Object.is(value, -0) ? "-0" : String(value) };
		}
		// contract: COMMAND-27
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
	// contract: COMMAND-27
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
	/** Runs at an entry with `rewound`, before the replay reloads its world. Do
	 * here what the host did before it took the save: a direct write, a spawn. The
	 * rules of `beforeTick` hold here too, and `beforeTick` still runs after the
	 * reload. */
	readonly beforeRewind?: (tick: RecordedTick, index: number) => void;
}

function sameParts(a: unknown, b: unknown): boolean {
	if (typeof a === "function" && typeof b === "function")
		return (a as ComponentDef).id === (b as ComponentDef).id;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null)
		return Object.is(a, b);
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	return Object.keys({ ...x, ...y }).every(
		// contract: COMMAND-30
		(key) => key === "onSpawned" || sameParts(x[key], y[key])
	);
}

const nameOf = (cmd: HostCommand | HostEdit): string =>
	"eid" in cmd ? `${cmd.kind} command for entity ${cmd.eid}` : `${cmd.kind} command`;

class LogFeed implements ReplayFeed {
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

	// contract: COMMAND-20
	openDrain(): void {
		this._end += this._drains[++this._drain] ?? 0;
	}

	// contract: COMMAND-21
	nextOutside(): HostCommand | undefined {
		if (this._next >= this._end || this._simulated.has(this._next)) return undefined;
		return this._commands[this._next++];
	}

	// contract: COMMAND-21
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

	// contract: COMMAND-22
	readonly refuse = (cmd: HostCommand | HostEdit): never =>
		this._fail(
			`a ${nameOf(cmd)} came from outside the simulation, and the log already holds every such command. Queue nothing during a replay`
		);

	// contract: COMMAND-21
	closeDrain(): void {
		if (this._next < this._end)
			this._fail(
				`the simulation did not queue the ${nameOf(this._commands[this._next])} of the log`
			);
	}

	// contract: COMMAND-17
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

// contract: COMMAND-23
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
		// contract: COMMAND-28
		if (!("eid" in cmd) || getEntityGeneration(cmd.eid) >= INITIAL_GENERATION) continue;
		throw new ECSError(
			ECS_ERROR.ENTITY_NOT_ALIVE,
			`replayCommandLog: the ${cmd.kind} command names entity ${cmd.eid}, an id that this version never gives out. The log was recorded by an older version of oecs, and its commands would not find their entities. Record the session again, or replay it with the version that recorded it`,
			{ entity: cmd.eid }
		);
	}
	const { deterministic } = ecs.snapshots;
	const hashed = [log.startupHash, ...log.ticks.map((t) => t.hash)].some((h) => h !== undefined);
	// contract: COMMAND-32
	if (!deterministic && opts?.hash !== false && hashed) {
		throw new ECSError(
			ECS_ERROR.REPLAY_DIVERGED,
			"replayCommandLog: the log holds state hashes, and this world is not deterministic, so nothing can compare them. Create the world with { deterministic: true }, or pass { hash: false } to replay without the check"
		);
	}

	const refuseForeign = (feed: LogFeed): void => {
		// contract: COMMAND-22
		const foreign = queue["_pending"].find((entry) => !(entry instanceof SimulatedEntry));
		if (foreign !== undefined) feed.refuse(foreign);
	};
	const run = (feed: LogFeed, failed: boolean, frame: () => void): boolean => {
		refuseForeign(feed);
		queue["_replay"] = feed;
		let threw = false;
		try {
			frame();
		} catch (error) {
			threw = true;
			// contract: COMMAND-17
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
		// contract: COMMAND-17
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
			const feed = new LogFeed(at, tick.commands, tick.drains, tick.simulated);
			// contract: COMMAND-23, COMMAND-33
			if (tick.rewound) {
				opts?.beforeRewind?.(tick, index);
				refuseForeign(feed);
				reload(ecs, queue);
			}
			// contract: COMMAND-34
			if (tick.cleared) queue.clear();
			// contract: COMMAND-24
			if (tick.restored && opts?.beforeTick === undefined) {
				throw diverged(
					at,
					"the recorded world loaded a save before it, and the log does not hold that save. Pass beforeTick, and restore the same save there when tick.restored is true",
					{ tick: index }
				);
			}
			opts?.beforeTick?.(tick, index);
			const threw = run(feed, tick.failed === true, () => ecs.update(tick.dt));
			// contract: COMMAND-17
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
