/**
 * The random calls around a command log. The rules:
 *
 *   - a `clear()` by the host drops what the simulation queued, and the next entry says so with
 *     `cleared`. A replay drops the same commands,
 *   - a `restoreSparse` marks the next entry with `restored`,
 *   - a replay repeats a direct write from before a save in `beforeRewind`, and one from after
 *     the load in `beforeTick`. The queue refuses a command in both,
 *   - a copy from `snapshotLog()` shares nothing with the log,
 *   - `queue.push` copies its command.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";
import { errorOf } from "./watchers.mjs";

const SALT = 0x5e02c7a9;
/** The simulation uses the first two rows, and a command can end the others. */
const ROWS = 5;

const SAW = {
	clear: "a clear by the host that drops commands of the simulation",
	mixed: "a clear by the host that also drops its own commands",
	own: "a clear by a system",
	sparse: "a sparse load",
	before: "a direct write from before a save that is loaded",
	after: "a direct write from after a load",
	again: "a save that is loaded two times",
	refused: "a command in beforeRewind"
};

class LogWorld {
	constructor(lib, { clears }) {
		const recorder = new lib.HostCommandRecorder(7);
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { maxBytes: 4 << 20 },
			onWarn: () => {},
			plugins: [lib.snapshots()]
		});
		this.queue = lib.installHostCommands(ecs, { recorder });
		Object.assign(this, { ecs, recorder });
		this.P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		this.S = ecs.registerComponent({ v: "i32" }, { name: "S", storage: "sparse" });
		this.rows = times(ROWS, (i) => {
			const e = ecs.spawn();
			ecs.addComponent(e, this.P, { x: i });
			ecs.addComponent(e, this.S, { v: i });
			return e;
		});
		const [first, second] = this.rows;
		this.cleared = 0;
		ecs.addSystems(
			lib.SCHEDULE.UPDATE,
			ecs.registerSystem({
				name: "simulation",
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					const x = ctx.getField(first, this.P, "x");
					if (clears && x % 4 === 3) {
						this.queue.setField(second, this.P, "x", -1);
						this.cleared += this.queue.clear();
					}
					ctx.setField(first, this.P, "x", x + 1);
					if (x % 3 !== 0) this.queue.setField(second, this.P, "x", 100 + x);
				}
			})
		);
	}

	write({ sparse, row, value }) {
		const [def, field] = sparse ? [this.S, "v"] : [this.P, "x"];
		this.ecs.setField(this.rows[row], def, field, value);
	}
}

/** Record a script, and note for each entry what the host must do again. */
function record(world, script, stats) {
	const { ecs, queue, recorder } = world;
	ecs.startup();
	const host = [];
	const open = () => ({ rewind: [], writes: [], sparse: null, cleared: false });
	let next = open();
	let save = null;
	let sparse = null;
	let loaded = false;
	let queued = 0;
	for (const op of script) {
		stats.ops++;
		switch (op.op) {
			case "update":
				ecs.update(op.dt);
				host.push(next);
				next = open();
				queued = 0;
				loaded = false;
				break;
			case "write":
				world.write(op);
				if (loaded) stats.saw(SAW.after);
				next.writes.push(op);
				break;
			case "queue":
				queue.setField(world.rows[op.row], world.P, "x", op.value);
				queued++;
				break;
			case "clear": {
				const waits = queue.pendingCount;
				if (waits === 0) break;
				queue.clear();
				const mine = queued;
				queued = 0;
				if (waits === mine) break;
				stats.saw(mine > 0 ? SAW.mixed : SAW.clear);
				next.cleared = true;
				break;
			}
			case "saveSparse":
				sparse = ecs.snapshots.captureSparse();
				break;
			case "loadSparse":
				if (sparse === null) break;
				stats.saw(SAW.sparse);
				ecs.snapshots.restoreSparse(sparse);
				next.sparse = sparse;
				next.writes = next.writes.filter((write) => !write.sparse);
				break;
			case "save":
				// A save right after a load would need two reloads at one entry.
				if (loaded || queue.pendingCount > 0) break;
				save = {
					bytes: ecs.snapshots.capture(),
					at: host.length,
					writes: [...next.writes],
					loads: 0
				};
				break;
			case "load":
				if (save === null) break;
				ecs.snapshots.restore(save.bytes);
				if (save.writes.length > 0) stats.saw(SAW.before);
				if (++save.loads > 1) stats.saw(SAW.again);
				host.length = save.at;
				queued = 0;
				next = { ...open(), rewind: save.writes };
				loaded = true;
				break;
			default:
				throw new Error(`no step ${op.op}`);
		}
	}
	ecs.update(1);
	host.push(next);
	return { host, log: recorder.snapshotLog() };
}

const playLog =
	(kind) =>
	(lib, { clears, script, refuses }, stats) => {
		const world = new LogWorld(lib, { clears });
		const { host, log } = record(world, script, stats);
		if (world.cleared > 0) stats.saw(SAW.own);
		stats.checks++;
		if (log.ticks.length !== host.length)
			differ("the entries of a log", `${log.ticks.length} entries, want ${host.length}`);
		host.forEach(({ cleared, sparse }, i) => {
			const entry = log.ticks[i];
			if ((entry.cleared === true) !== cleared)
				differ("the mark of a clear() by the host", `entry ${i} has cleared: ${entry.cleared}`);
			if ((entry.restored === true) !== (sparse !== null))
				differ("the mark of a sparse load", `entry ${i} has restored: ${entry.restored}`);
		});
		const again = new LogWorld(lib, { clears });
		const { ecs, queue } = again;
		const rewinds = host.flatMap(({ rewind }, i) => (rewind.length > 0 ? [i] : []));
		let refusal;
		const options = {
			beforeTick: (_tick, i) => {
				for (const write of host[i].writes) again.write(write);
				if (host[i].sparse !== null) {
					ecs.snapshots.restoreSparse(host[i].sparse);
					for (const write of host[i].writes) if (write.sparse) again.write(write);
				}
			},
			beforeRewind: (tick, i) => {
				if (tick.rewound !== true) differ("beforeRewind", `it ran at entry ${i}, with no load`);
				for (const write of host[i].rewind) again.write(write);
				if (refuses && i === rewinds[0]) queue.setField(again.rows[0], again.P, "x", 0);
			}
		};
		const error = errorOf(() => lib.replayCommandLog(ecs, queue, log, options));
		if (refuses && rewinds.length > 0) {
			refusal = error?.category;
			stats.saw(SAW.refused);
			if (refusal !== "REPLAY_DIVERGED" || !/outside the simulation/.test(error.message))
				differ("a command in beforeRewind", `the replay gave ${error?.message ?? "no error"}`);
			return;
		}
		if (error !== null) differ(kind, `the replay threw ${error.category}: ${error.message}`);
		const [want, got] = [world, again].map((one) => one.ecs.snapshots.stateHash());
		if (want !== got) differ(kind, "the hash of the replay is another one");
	};

const makeLog =
	(kinds, { clears = false, refuses = false } = {}) =>
	(rand) => ({
		clears,
		refuses: refuses && chance(rand, 0.15),
		script: times(6 + upTo(rand, 12), () => {
			const op = pick(rand, ["update", "update", "update", ...kinds]);
			if (op === "update") return { op, dt: 1 + upTo(rand, 3) };
			if (op === "write")
				return {
					op,
					sparse: chance(rand, 0.4),
					row: upTo(rand, ROWS),
					value: 200 + upTo(rand, 99)
				};
			if (op === "queue") return { op, row: upTo(rand, ROWS), value: upTo(rand, 99) };
			return { op };
		})
	});

// ── copies ──────────────────────────────────────────────────────────────────
const COPY = {
	kinds: "a log with each kind of command",
	drains: "a log with commands of the simulation",
	pushed: "a pushed command that the caller changes",
	reused: "one command object that is pushed several times"
};

const objects = (root) => {
	const found = new Set();
	const open = [[root, "log"]];
	const paths = new Map();
	while (open.length > 0) {
		const [one, path] = open.pop();
		// A definition is a function that the caller owns.
		if (typeof one !== "object" || one === null || found.has(one)) continue;
		found.add(one);
		paths.set(one, path);
		for (const [key, value] of Object.entries(one)) open.push([value, `${path}.${key}`]);
	}
	return paths;
};

const COMMANDS = {
	set_field: ({ P }, e, value) => ({ kind: "set_field", eid: e, def: P, field: "x", value }),
	add_component: ({ N }, e, value) => ({
		kind: "add_component",
		eid: e,
		def: N,
		values: { n: value }
	}),
	remove_component: ({ S }, e) => ({ kind: "remove_component", eid: e, def: S }),
	spawn: ({ P }, _e, value) => ({ kind: "spawn", components: [{ def: P, values: { x: value } }] }),
	despawn: (_w, e) => ({ kind: "despawn", eid: e }),
	disable: (_w, e) => ({ kind: "disable", eid: e })
};

/** Change every part of a command that the caller holds. */
function spoil(one, other) {
	for (const key of Object.keys(one)) {
		const value = one[key];
		if (key === "eid") one[key] = other;
		else if (typeof value === "number") one[key] = -77;
		else if (Array.isArray(value)) {
			for (const part of value) spoil(part, other);
			value.length = 0;
		} else if (typeof value === "object" && value !== null) spoil(value, other);
	}
}

function playCopies(lib, { commands, twice }, stats) {
	const world = new LogWorld(lib, { clears: false });
	const { ecs, queue, recorder } = world;
	world.N = ecs.registerComponent({ n: "i32" }, { name: "N" });
	ecs.startup();
	for (const [i, { kind, row }] of commands.entries()) {
		stats.ops++;
		const e = world.rows[row];
		if (!ecs.isAlive(e)) continue;
		queue.push(COMMANDS[kind](world, e, i));
		if (i % 2 === 1) ecs.update(1);
	}
	ecs.update(1);
	const live = recorder.log();
	if (live.ticks.some(({ simulated }) => simulated?.length > 0)) stats.saw(COPY.drains);
	if (new Set(commands.map(({ kind }) => kind)).size > 3) stats.saw(COPY.kinds);
	const copies = times(twice ? 2 : 1, () => recorder.snapshotLog());
	const held = [objects(live), ...copies.map(objects)];
	const text = lib.serializeCommandLog(live);
	held.forEach((mine, i) => {
		for (const theirs of held.slice(i + 1)) {
			stats.checks++;
			const shared = [...mine.keys()].find((one) => theirs.has(one));
			if (shared !== undefined)
				differ("what a copy of a log shares", `${mine.get(shared)} is in both`);
		}
	});
	for (const copy of copies) {
		if (lib.serializeCommandLog(copy) !== text)
			differ("a copy of a log", "it differs from the log");
	}
}

function playPushes(lib, { commands, reuses }, stats) {
	const made = [false, true].map((spoils) => {
		const world = new LogWorld(lib, { clears: false });
		const { ecs, queue } = world;
		world.N = ecs.registerComponent({ n: "i32" }, { name: "N" });
		ecs.startup();
		const one = COMMANDS.set_field(world, world.rows[0], 0);
		for (const [i, { kind, row }] of commands.entries()) {
			stats.ops++;
			const e = world.rows[row];
			if (reuses && kind === "set_field") {
				const cmd = spoils
					? Object.assign(one, { eid: e, value: 300 + i })
					: { ...one, eid: e, value: 300 + i };
				queue.push(cmd);
				if (spoils) stats.saw(COPY.reused);
			} else {
				const cmd = COMMANDS[kind](world, e, 300 + i);
				queue.push(cmd);
				if (spoils) spoil(cmd, world.rows[(row + 1) % ROWS]);
				if (spoils) stats.saw(COPY.pushed);
			}
			if (kind === "despawn") break;
		}
		ecs.update(1);
		return ecs.snapshots.stateHash();
	});
	stats.checks++;
	if (made[0] !== made[1])
		differ("a pushed command that the caller changed later", "it did something else in the world");
}

const randomCommand = (kinds) => (rand) => ({
	kind: pick(rand, kinds),
	row: 2 + upTo(rand, ROWS - 2)
});
const some = (rand, n, kinds) => times(1 + upTo(rand, n), () => randomCommand(kinds)(rand));
const ALL = Object.keys(COMMANDS);

const family = (seeds, make, play, needs) => plainFamily({ salt: SALT, seeds, make, play, needs });

export const LOG_FAMILIES = {
	clears: family(
		100,
		makeLog(["clear", "clear", "queue"], { clears: true }),
		playLog("a replay after a clear() by the host"),
		[SAW.clear, SAW.mixed, SAW.own]
	),
	"sparse-loads": family(
		80,
		makeLog(["saveSparse", "loadSparse", "write", "queue"]),
		playLog("a replay with a sparse load"),
		[SAW.sparse]
	),
	rewinds: family(
		100,
		makeLog(["save", "load", "write", "write"], { refuses: true }),
		playLog("a replay with a write from before a load"),
		[SAW.before, SAW.after, SAW.again, SAW.refused]
	),
	copies: family(
		40,
		(rand) => ({ commands: some(rand, 10, ALL), twice: chance(rand, 0.5) }),
		playCopies,
		[COPY.kinds, COPY.drains]
	),
	pushes: family(
		60,
		(rand) => ({ commands: some(rand, 6, ALL), reuses: chance(rand, 0.5) }),
		playPushes,
		[COPY.pushed, COPY.reused]
	)
};
