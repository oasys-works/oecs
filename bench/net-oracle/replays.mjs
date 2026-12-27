/**
 * The replay layer: random sessions with a recorder, and a replay of each one into a second
 * world that is built the same way.
 *
 * A replay ends in the world of the recording, or it throws `REPLAY_DIVERGED`. The layer notes
 * itself what a log can't hold, such as a direct write of the host. So it knows the update at
 * which a replay must stop, and that a `beforeTick` with the same input makes it match. It
 * compares its own dump of the state after each update, and takes each hash itself.
 *
 * The dump holds the ids and the free slots too, so the hash must cover both. The recording ends
 * with its last update, so what the host does after that is no input of the log.
 */
import { Difference, differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { ending } from "./guard.mjs";
import { LOG_FAMILIES } from "./logs.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import {
	BOOM,
	DIVERGED,
	DRAINS,
	ReplayWorld,
	SITES,
	codeOf,
	firstOther,
	keyOf,
	text
} from "./replay_world.mjs";
import { rng } from "./spec.mjs";

const SALT = 0x7e91a4;
const ODD = [Infinity, -Infinity, NaN, -0];
const QUEUED = "a command that the simulation queued";

const SAW = {
	back: "a restore that takes the log back",
	lost: "a restore of a save from a path that was dropped",
	foreign: "a restore of a save from another world",
	copy: "a restore of a save from a file",
	held: "a save that was made while a command of the simulation waited",
	threw: "an update that throws",
	threwEarly: "an update that throws with commands in the queue",
	threwDrain: "a drain that throws",
	again: "an update right after one that threw",
	rolled: "a transact that throws",
	refused: "an update that the world refuses",
	empty: "an update without a command",
	split: "an update with commands in two drains",
	next: "a command of an onSpawned callback",
	nextSim: "a command of an onSpawned callback that a system queued",
	effect: "a command of a Solid effect",
	edit: "an edit of the editor",
	undo: "an undo or a redo of the editor",
	ring: "a command from the ring",
	odd: "a number that JSON doesn't have",
	direct: "a direct write of the host",
	emit: "an event of the host",
	wind: "a resource of the host",
	atHash: "a replay that stops at another hash",
	atFail: "a replay that stops because an update didn't throw",
	atRestore: "a replay that stops at a restore",
	atCommand: "a replay that stops at another command of the simulation",
	ownError: "a replay with an update that throws by itself",
	spoiled: "a beforeTick that queues a command",
	refusal: "a world that isn't deterministic, with a log that has hashes",
	none: "a session with no update at all",
	tail: "a replay without a write that the host made after the last update",
	tailNone: "a replay without a write that the host made after startup, with no update",
	lastThrows: "a replay that stops at another hash of a last update that throws",
	same: "a restore with no update since the save",
	loaded: "a session that starts from a save",
	unloaded: "a replay without the save that the session started from",
	changed: "a restore of a save whose bytes the host changed",
	atStartup: "a replay that stops at another hash of the startup",
	silent: "a session without a recorder",
	oldLog: "a log of an older version"
};
const from = (site) => `${QUEUED} in ${SITES[site]}`;

class Session {
	constructor(lib, made, stats, options = {}) {
		Object.assign(this, { lib, made, stats, at: "the start", entries: [], saves: [], host: [] });
		Object.assign(this, { restored: false, rewound: false, wind: 0, lastThrew: false });
		this.world = new ReplayWorld(lib, made, { ...options, effects: true });
		const { world } = this;
		world.onSim = (site) => stats.saw(from(site));
		world.onSpawned = (sim) => stats.saw(sim ? SAW.nextSim : SAW.next);
		world.onEffect = () => stats.saw(SAW.effect);
		if (made.editor) {
			const read = (id, def, field) => world.ecs.tryGetField(id, def, field);
			this.editor = new lib.Editor(world.queue, read);
		}
	}

	play() {
		const { made, stats, world } = this;
		if (made.load > 0) {
			stats.saw(SAW.loaded);
			this.first = this.foreignSave(made.load);
			world.restore(this.first);
		}
		for (const spec of made.startup) world.ask(spec, false);
		if (made.dawn > 0) world.ecs.resources.set(world.Wind, made.dawn);
		world.start();
		world.ecs.resources.set(world.Wind, 0);
		made.ops.forEach((op, i) => {
			this.at = `op ${i}, ${showOp(op)}`;
			this[op.op](op);
			this.stats.ops++;
		});
		this.at = "the end";
		return this;
	}

	command({ spec }) {
		if (spec.ring) this.stats.saw(SAW.ring);
		if (this.made.odd && ODD.some((v) => Object.is(v, spec.v))) this.stats.saw(SAW.odd);
		this.world.ask(spec, false);
	}

	edit({ spec, back }) {
		const { editor, world, stats } = this;
		if (back !== undefined) {
			if (editor[back]()) {
				stats.saw(SAW.undo);
				world.pending.push({ edit: true });
			}
			return;
		}
		const c = world.resolve(spec);
		const before = world.queue.pendingCount;
		editor.transaction((tx) => {
			if (c.kind === "spawn") tx.spawn(c.components);
			else if (c.kind === "set_field") tx.setField(c.eid, c.def, c.field, c.value);
			else if (c.kind === "add_component") tx.add(c.eid, c.def, c.values);
			else if (c.kind === "remove_component") tx.remove(c.eid, c.def);
			else tx[c.kind](c.eid);
		});
		stats.saw(SAW.edit);
		const more = world.queue.pendingCount - before;
		for (let i = 0; i < more; i++) world.pending.push({ edit: true });
	}

	direct({ spec }) {
		const c = this.world.resolve(spec);
		this.stats.saw(SAW.direct);
		this.world.direct(c);
		this.host.push({ what: "direct", c });
	}

	emit() {
		this.stats.saw(SAW.emit);
		this.world.ecs.events.emit(this.world.Go);
		this.host.push({ what: "emit" });
	}

	blow({ wind }) {
		this.stats.saw(SAW.wind);
		this.wind = wind;
	}

	/** `mood` lets a system queue a command, `whim` is the value of one that it queues anyway, and `boom` lets the update throw at that place. */
	update({ dt, transact = false, mood = false, whim = 0, boom = null }) {
		const { world, stats, wind } = this;
		const count = world.runs.length;
		const waiting = [...world.pending];
		const input = {
			redo: this.host,
			mood,
			whim,
			boom,
			wind,
			restored: this.restored,
			rewound: this.rewound
		};
		world.setHost(input);
		let error = null;
		try {
			if (transact) world.ecs.transact(dt);
			else world.ecs.update(dt);
		} catch (thrown) {
			error = thrown;
		}
		world.setHost({ mood: false, whim: 0, boom: null, wind });
		if (world.runs.length === count) {
			if (error === null) differ("an update that didn't run", `update(${text(dt)}) ran nothing`);
			stats.saw(SAW.refused);
			return;
		}
		const run = world.runs.at(-1);
		if (error !== null && transact) {
			world.pending = waiting;
			world.runs.pop();
			stats.saw(SAW.rolled);
			return;
		}
		if (error !== null) {
			stats.saw(SAW.threw);
			if (world.pending.length > 0) stats.saw(SAW.threwEarly);
			if (error.message !== BOOM) {
				if (codeOf(error) !== "COMPONENT_NOT_REGISTERED") throw error;
				stats.saw(SAW.threwDrain);
			}
		}
		if (this.lastThrew) stats.saw(SAW.again);
		this.lastThrew = error !== null;
		if (run.drains.flat().length === 0) stats.saw(SAW.empty);
		if (run.drains.filter((items) => items.length > 0).length > 1) stats.saw(SAW.split);
		this.entries.push({ ...run, ...input });
		Object.assign(this, { host: [], restored: false, rewound: false });
	}

	save() {
		this.saves.push({
			save: this.world.ecs.snapshots.capture(),
			entries: [...this.entries],
			host: [...this.host],
			restored: this.restored,
			held: this.world.pending.some(({ sim }) => sim)
		});
	}

	restore({ which, copy }) {
		if (this.saves.length === 0) return;
		const saved = this.saves[which % this.saves.length];
		const { save, entries } = saved;
		const k = entries.length;
		const holds = k <= this.entries.length && (k === 0 || this.entries[k - 1] === entries[k - 1]);
		const { stats } = this;
		if (copy) {
			stats.saw(SAW.copy);
			this.foreign(save.slice());
			return;
		}
		if (!holds) {
			stats.saw(SAW.lost);
			this.foreign(save);
			return;
		}
		stats.saw(k < this.entries.length ? SAW.back : SAW.same);
		if (saved.held) stats.saw(SAW.held);
		this.world.restore(save);
		this.entries = [...entries];
		// The replay loads its own world again by itself. After input of the host, the host does it.
		const more = saved.changed || saved.host.length > 0;
		const host = more ? [...saved.host, { what: "restore", save: save.slice() }] : [];
		if (saved.changed) stats.saw(SAW.changed);
		Object.assign(this, { host, restored: saved.restored, rewound: true });
	}

	/** A save that the log knows nothing of. */
	foreign(save) {
		this.world.restore(save);
		Object.assign(this, {
			host: [{ what: "restore", save: save.slice() }],
			restored: true,
			rewound: false
		});
	}

	/** The host writes the bytes of one save into the array of another one. */
	change({ which, by }) {
		if (this.saves.length === 0) return;
		const one = this.saves[which % this.saves.length];
		const { save } = this.saves[by % this.saves.length];
		if (save.length !== one.save.length || Buffer.compare(save, one.save) === 0) return;
		one.save.set(save);
		one.changed = true;
	}

	other({ updates }) {
		this.stats.saw(SAW.foreign);
		this.foreign(this.foreignSave(updates));
	}

	foreignSave(updates) {
		const other = new ReplayWorld(this.lib, { ...this.made, startup: [] });
		other.start();
		for (let i = 0; i < updates; i++) {
			other.mood = true;
			try {
				other.ecs.update(0.03);
			} catch (error) {
				if (error.message !== BOOM) throw error;
			}
		}
		return other.ecs.snapshots.capture();
	}
}

// ── the log ───────────────────────────────────────────────────────────────────

const same = (kind, got, want, where) => {
	if (Object.is(got, want)) return;
	differ(kind, `${where} is ${text(got)}, and ${text(want)} is right`);
};

function checkCommands(commands, items, where) {
	if (items.some(({ edit }) => edit)) return;
	const got = commands.map(keyOf);
	const want = items.map(({ key }) => key);
	const other = firstOther(want, got);
	if (other !== null) {
		differ("the commands of the log", `${where} must hold ${other} (${got.length}/${want.length})`);
	}
}

function checkHash(got, want, made, where) {
	if (got !== undefined) same("the hash of the log", got, want, `the hash of ${where}`);
	else if (made.hashes && want !== null) {
		differ("the hash of the log", `${where} has no hash, and the world is deterministic`);
	}
}

/** The fields that say which drain applied a command, and which ones the simulation queued. */
function checkParts(drains, simulated, items, where) {
	if (items.flat().some(({ edit }) => edit)) return;
	const kind = "the drains of the log";
	const list = (numbers) => `[${numbers.join(", ")}]`;
	const wanted = items.flat().flatMap(({ sim }, i) => (sim ? [i] : []));
	if (drains !== undefined) {
		const counts = items.map(({ length }) => length);
		while (counts.at(-1) === 0) counts.pop();
		same(kind, list(drains), list(counts), `the drains of ${where}`);
	}
	if (simulated === undefined) return;
	same(kind, list(simulated), list(wanted), `the simulated commands of ${where}`);
	if (simulated.length === 0) differ("a field that says nothing", `${where} has simulated: []`);
}

/** The log holds each update of the path that led to this world, and nothing more. */
function checkLog(session, log, seed) {
	const { entries, made, world } = session;
	same("the seed", log.seed, seed, "the seed of the log");
	checkCommands(log.startup, world.startup.flat(), "the startup part");
	checkParts(log.startupDrains, log.startupSimulated, world.startup, "the startup part");
	checkHash(log.startupHash, world.startHash, made, "the startup part");
	same("the updates of the log", log.ticks.length, entries.length, "the number of its entries");
	entries.forEach((entry, i) => {
		const tick = log.ticks[i];
		const where = `entry ${i}`;
		same("the dt of the log", tick.dt, entry.dt, `the dt of ${where}`);
		if (!entry.loose) checkCommands(tick.commands, entry.drains.flat(), where);
		if (!entry.loose) checkParts(tick.drains, tick.simulated, entry.drains, where);
		checkHash(tick.hash, entry.hash, made, where);
		const flags = {
			failed: entry.error !== null,
			restored: entry.restored,
			rewound: entry.rewound
		};
		// After a restore from outside the log, a second restore says nothing new.
		if (entry.restored) delete flags.rewound;
		for (const [name, on] of Object.entries(flags)) {
			if (on !== (tick[name] === true) && (made.flags || tick[name] !== undefined)) {
				differ("the flags of the log", `${where} has ${name}: ${tick[name]}, and ${on} is right`);
			}
			if (!on && name in tick) differ("a field that says nothing", `${where} has a field ${name}`);
		}
	});
}

/** Each value of two logs, also the numbers that JSON doesn't have. */
function checkTrip(a, b, path) {
	if (typeof a === "function") return same("the trip through JSON", b?.id, a.id, `${path}.id`);
	if (a === null || typeof a !== "object") return same("the trip through JSON", b, a, path);
	if (b === null || typeof b !== "object") differ("the trip through JSON", `${path} is ${b}`);
	const names = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const name of names)
		if (a[name] !== undefined) checkTrip(a[name], b[name], `${path}.${name}`);
}

/** The text that the version before these rules wrote. */
const oldText = ({ seed, startup, ticks }) =>
	JSON.stringify(
		{ seed, startup, ticks: ticks.map(({ tick, dt, commands }) => ({ tick, dt, commands })) },
		(_name, value) => (typeof value === "function" ? { __component_def: value.id } : value)
	);

// ── the replay ────────────────────────────────────────────────────────────────

/** The host did something before the update that the log can't hold. */
const hasInput = ({ redo, restored, mood, whim, boom, wind }) =>
	redo.length > 0 || restored || mood || whim !== 0 || boom !== null || wind !== 0;

const sims = (run) =>
	run.drains.map((items) =>
		items
			.filter(({ sim }) => sim)
			.map(({ key }) => key)
			.join("; ")
	);

/** Why a replay must stop at `entry`, by what its own world did there. */
function causeOf(entry, run, { hash, hook }) {
	if (entry.restored && !hook) return SAW.atRestore;
	if (run === undefined) return null;
	const mine = sims(run);
	const wanted = sims(entry);
	const drains = Math.max(mine.length, wanted.length);
	for (let i = 0; i < drains; i++) {
		if (mine[i] === wanted[i]) continue;
		// An update that throws has no later drains, in one of the two worlds.
		if ((mine[i] ?? "") !== (wanted[i] ?? "")) return SAW.atCommand;
	}
	if (codeOf(run.error) === DIVERGED) return null;
	if (entry.error !== null && run.error === null) return SAW.atFail;
	if (entry.error === null && run.error !== null) return SAW.ownError;
	if (hash && run.hash !== entry.hash) return SAW.atHash;
	return null;
}

class Replay {
	constructor(session, log, how) {
		const { made, lib } = session;
		Object.assign(this, { session, log, how, told: [] });
		this.world = new ReplayWorld(lib, made);
		this.world.appliedIn = (index, drain) =>
			(session.entries[index]?.drains[drain] ?? []).filter(({ sim }) => sim).length;
	}

	run() {
		const { world, how, log } = this;
		const { first } = this.session;
		if (first !== undefined && !how.unloaded) world.restore(first);
		const { entries } = this.session;
		const options = {};
		if (how.hash === false) options.hash = false;
		if (how.hook) {
			options.beforeTick = (tick, index) => {
				if (!world.started) this.told.push(`startup() didn't run before it`);
				if (index !== this.told.length || tick !== log.ticks[index]) {
					this.told.push(`the call ${this.told.length} got the entry ${index}`);
				} else this.told.push("");
				world.redo(entries[index]);
				if (how.spoil === index) world.queue.push({ kind: "flush" });
				if (how.boom === index) world.boom = "update";
			};
		}
		try {
			this.result = this.session.lib.replayCommandLog(world.ecs, world.queue, log, options);
		} catch (error) {
			this.error = error;
		}
		return this;
	}

	differ(message) {
		const { entries } = this.session;
		const inputs = entries.flatMap((entry, i) => (hasInput(entry) ? [i] : []));
		const more =
			inputs.length === 0 ? "" : ` (the log can't hold the input at ${inputs.join(", ")})`;
		differ(this.how.name, `${message}${more}`);
	}

	/** Each update before `end` gave the state of the recording. */
	checkStates(end) {
		const { entries } = this.session;
		for (let i = 0; i < end; i++) {
			const run = this.world.runs[i];
			const other = firstOther(entries[i].dump, run.dump);
			if (other === null) continue;
			const alone = !this.how.hook && entries.slice(0, i + 1).some(hasInput);
			if (alone && this.how.hash === false) return;
			this.differ(`another world without an error, after update ${i}: ${other}`);
		}
	}

	check() {
		const { error, how, session, told, world } = this;
		const { entries, made, stats } = session;
		const { runs } = world;
		const wrong = told.find((each) => each !== "");
		if (wrong !== undefined) this.differ(`beforeTick: ${wrong}`);
		const context = { hash: how.hash !== false && !how.old, hook: how.hook };
		if (context.hash && world.startHash !== session.world.startHash) return this.checkStartup();
		const causes = entries.map((entry, i) => causeOf(entry, runs[i], context));
		if (how.boom !== undefined) return this.checkBoom(causes);
		let first = causes.findIndex((cause) => cause !== null);
		if (how.spoil !== undefined && (first === -1 || how.spoil <= first)) first = how.spoil;
		if (error === undefined) {
			if (first !== -1) {
				const why = how.spoil === first ? SAW.spoiled : causes[first];
				this.differ(`the replay must stop at update ${first} (${why}), and it went on`);
			}
			if (!made.dawn) {
				const start = firstOther(session.world.startDump, world.startDump ?? []);
				if (start !== null) this.differ(`another world after startup: ${start}`);
			}
			same("the updates of a replay", runs.length, entries.length, "the number of them");
			this.checkStates(entries.length);
			const { stateHashes } = this.result;
			const whole = entries.filter((entry) => entry.error === null);
			const each = stateHashes.length === entries.length ? entries : whole;
			if (made.deterministic && how.hash !== false) {
				same("the hashes of a replay", stateHashes.length, each.length, "the number of them");
				stateHashes.forEach((hash, i) => {
					same("the hashes of a replay", hash, each[i].hash, `the hash ${i} that it gives`);
				});
			}
			const tail = session.host.length > 0 || session.restored;
			if (tail) stats.saw(entries.length === 0 ? SAW.tailNone : SAW.tail);
			return;
		}
		if (causes[first] === SAW.ownError && first !== how.spoil) {
			if (error !== runs[first].error) this.differ(`the error of update ${first} didn't come out`);
			this.checkStates(first);
			return;
		}
		if (codeOf(error) !== DIVERGED) this.differ(`it threw ${codeOf(error)}: ${error.message}`);
		const at = Math.max(told.length, runs.length) - 1;
		const index = causes[first] === SAW.atRestore ? first : at;
		if (first === -1 || index !== first) {
			this.differ(
				first === -1
					? `it stopped at update ${at}, and nothing differs there: ${error.message}`
					: `it stopped at update ${index}, and update ${first} is the first one that differs`
			);
		}
		if (causes[first] === SAW.atRestore && runs.length > first) {
			this.differ(`it ran update ${first}, and the restore before it isn't in the log`);
		}
		this.checkStates(first);
		stats.saw(how.spoil === first ? SAW.spoiled : causes[first]);
		const last = first === entries.length - 1 && entries[first].error !== null;
		if (last && causes[first] === SAW.atHash) stats.saw(SAW.lastThrows);
		const hashes = causes[first] === SAW.atHash ? [entries[first].hash, runs[first].hash] : [];
		this.checkNames([first, ...hashes]);
	}

	/** The error names these numbers, as decimals or as hexadecimals. */
	checkNames(numbers) {
		const { error } = this;
		const said = `${error.message} ${JSON.stringify(error.context ?? {})}`;
		for (const one of numbers) {
			if (said.includes(`${one}`) || said.includes(one.toString(16))) continue;
			this.differ(`its error doesn't name ${one}: ${error.message}`);
		}
	}

	/** The host gave the startup an input that no hook can give again. */
	checkStartup() {
		const { error, how, session, told, world } = this;
		const wanted = session.world.startHash;
		if (codeOf(error) !== DIVERGED) {
			this.differ(`the startup has another hash, and it threw ${error?.message ?? "nothing"}`);
		}
		if (how.unloaded) session.stats.saw(SAW.unloaded);
		if (told.length > 0 || world.runs.length > 0) {
			this.differ("the startup has another hash, and it went on to the first update");
		}
		this.checkNames([wanted, world.startHash]);
		session.stats.saw(SAW.atStartup);
	}

	/** The update throws in the replay alone, so its own error comes out. */
	checkBoom(causes) {
		const { error, how, session } = this;
		const { boom } = how;
		if (causes.slice(0, boom).some((cause) => cause !== null)) return;
		if (error?.message !== BOOM) {
			this.differ(`update ${boom} throws, and its error didn't come out: ${error?.message}`);
		}
		session.stats.saw(SAW.ownError);
	}
}

// ── one case ──────────────────────────────────────────────────────────────────

function sessionChecks(lib, made, stats, place) {
	const seed = made.odd ? ODD[made.pickOdd] : 7;
	const recorder = new lib.HostCommandRecorder(seed);
	const live = new Session(lib, made, stats, { recorder });
	const at = (name) => (place.at = name);
	place.live = live;
	live.play();
	at("the log");
	const log = made.stable ? recorder.snapshotLog() : recorder.log();
	checkLog(live, log, seed);
	const back = lib.deserializeCommandLog(lib.serializeCommandLog(log));
	checkTrip(log, back, "log");
	stats.checks += live.entries.length;

	const hooked = live.entries.some(hasInput);
	const count = live.entries.length;
	const ways = [{ name: "a replay of the log" }];
	if (hooked) ways.push({ name: "a replay that does the input again", hook: true });
	if (count === 0) stats.saw(SAW.none);
	if (made.load > 0) {
		const bare = new Replay(live, back, {
			name: "a replay without the first save",
			unloaded: true
		});
		at(bare.how.name);
		bare.run();
		if (bare.world.startHash !== live.world.startHash) bare.check();
	}
	if (made.extras && count > 0 && !made.dawn) {
		const spot = made.spot % count;
		ways.push({ name: "a replay without the hash", hash: false, hook: hooked });
		if (hooked) ways.push({ name: "a replay without the hash and the input", hash: false });
		if (made.flags) {
			ways.push({ name: "a replay whose beforeTick queues a command", hook: true, spoil: spot });
			if (live.entries[spot].error === null) {
				ways.push({ name: "a replay with an update that throws", hook: true, boom: spot });
			}
		}
		const drains = [...live.world.startup, ...live.entries.flatMap((entry) => entry.drains)];
		const marks = drains.flat().some(({ sim }) => sim);
		const whole = live.entries.every(({ error, rewound }) => error === null && !rewound);
		const plain = whole && !made.odd;
		if (!marks && plain && !hooked && ["one", "last"].includes(made.drains)) {
			ways.push({ name: "a replay of an old log", old: true });
		}
	}
	for (const how of ways) {
		at(how.name);
		if (how.old) stats.saw(SAW.oldLog);
		const own = how.old ? lib.deserializeCommandLog(oldText(log)) : how.hash === false ? log : back;
		new Replay(live, own, how).run().check();
		stats.checks += count;
	}
	if (made.plainWorld) checkRefusal(live, back, stats, at);
	if (made.extras) checkSilent(live, stats, at);
}

/** A world without hashes can't check a log that has them. */
function checkRefusal(live, log, stats, at) {
	const name = "a replay into a world that isn't deterministic";
	at(name);
	const { lib, made } = live;
	const world = new ReplayWorld(lib, { ...made, deterministic: false });
	const before = world.dump();
	let error;
	try {
		lib.replayCommandLog(world.ecs, world.queue, log);
	} catch (thrown) {
		error = thrown;
	}
	if (log.startupHash !== undefined || log.ticks.some(({ hash }) => hash !== undefined)) {
		if (codeOf(error) !== DIVERGED) differ(name, `it must throw ${DIVERGED}: ${error?.message}`);
		const other = firstOther(before, world.dump());
		if (other !== null || world.runs.length > 0) differ(name, `it changed the world: ${other}`);
		stats.saw(SAW.refusal);
	}
	// Such a world has no saves, so it can't load itself again at a `rewound` entry.
	if (made.dawn || made.load || live.entries.some((entry) => hasInput(entry) || entry.rewound))
		return;
	const free = new ReplayWorld(lib, { ...made, deterministic: false });
	lib.replayCommandLog(free.ecs, free.queue, log, { hash: false });
	live.entries.forEach(({ dump }, i) => {
		const other = firstOther(dump, free.runs[i]?.dump ?? []);
		if (other !== null) differ(name, `with hash: false, after update ${i}: ${other}`);
	});
}

/** The same session with no recorder: the same world, and nobody takes a hash. */
function checkSilent(live, stats, at) {
	const { lib, made } = live;
	const quiet = { saw: () => {}, ops: 0 };
	at("a session without a recorder");
	const silent = new Session(lib, made, quiet, {}).play();
	const kind = "a session without a recorder";
	same(kind, silent.world.hashes, 0, "the number of hashes that the engine takes");
	silent.entries.forEach(({ dump }, i) => {
		const other = firstOther(live.entries[i].dump, dump);
		if (other !== null) differ(kind, `after update ${i}: ${other}`);
	});
	at("a session with a sink of an older version");
	const keys = [];
	const sink = { openTick: () => {}, record: (c) => keys.push(keyOf(c)) };
	const plain = new Session(lib, { ...made }, quiet, { recorder: sink });
	plain.play();
	const wanted = plain.world.runs.map(({ drains }) => drains.flat());
	const items = [...plain.world.startup, ...wanted].flat();
	const rolled = made.ops.some(({ transact }) => transact);
	if (!rolled && !made.editor) {
		const other = firstOther(
			items.map(({ key }) => key),
			keys
		);
		if (other !== null) differ("a sink of an older version", `it must get ${other}`);
	}
	stats.saw(SAW.silent);
}

function attempt(lib, made, stats) {
	const place = { at: "the recording", live: null };
	const where = () =>
		place.at === "the recording" ? `the recording, ${place.live?.at}` : place.at;
	try {
		ending(() => sessionChecks(lib, made, stats, place), where, 5000);
	} catch (error) {
		if (!(error instanceof Difference)) throw error;
		throw new Difference(error.kind, `${error.message} [${where()}]`);
	}
}

// ── the cases ─────────────────────────────────────────────────────────────────

const HOST_KINDS = [
	"spawn",
	"spawn",
	"set_field",
	"set_field",
	"add_component",
	"remove_component",
	"despawn",
	"disable",
	"enable",
	"add_relation",
	"remove_relation"
];

const sessions = (rules) => (seed) => {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ SALT) >>> 0);
	const below = (n) => Math.floor(rand() * n);
	const chance = (p) => rand() < p;
	const times = (n, make) => Array.from({ length: n }, make);
	const { odd = false, sites = [], throws = [], input = [], deterministic = true } = rules;
	const value = () => (odd && chance(0.5) ? pick(rand, ODD) : below(90));

	// In dev, a set after an add in one drain throws, and the rules leave a startup that throws open.
	const nested = rules.starts ? HOST_KINDS.filter((kind) => kind !== "add_component") : HOST_KINDS;
	const spec = (kinds = HOST_KINDS, { next = rules.next === true } = {}) => {
		const kind = pick(rand, kinds);
		const on = pick(rand, ["P", "P", "Q", "T", "S"]);
		const one = { kind, who: below(9), on, v: value() };
		if (kind === "spawn") {
			one.with = ["P", ...["Q", "T", "S"].filter(() => chance(0.3))];
			if (next && chance(0.6)) {
				const self = () => ({ kind: "set_field", on: "P", v: below(90), own: true });
				one.next = times(1 + below(2), () =>
					chance(0.6) ? self() : spec(nested, { next: false })
				);
			}
		}
		if (kind.endsWith("relation"))
			Object.assign(one, { on: pick(rand, ["one", "many"]), to: below(9) });
		if (rules.ring && chance(0.6)) one.ring = true;
		return one;
	};
	const editable = HOST_KINDS.filter((kind) => !kind.endsWith("relation"));
	const direct = () => ({ op: "direct", spec: spec(HOST_KINDS, { next: false }) });

	const plan = times(sites.length + throws.length > 0 ? 3 + below(4) : 0, () => {
		const step = {};
		if (sites.length > 0 && chance(0.7)) step[pick(rand, sites)] = { queue: [spec()] };
		if (throws.length > 0 && chance(0.3)) {
			const site = pick(rand, throws);
			step[site] = { ...step[site], throws: true };
		}
		return step;
	});
	const size = () => (odd && chance(0.2) ? -0 : pick(rand, [0, 0.01, 0.02, 0.05]));
	const update = () => {
		const op = { op: "update", dt: size() };
		if (rules.transact && chance(0.4)) op.transact = true;
		if (op.transact ? rules.rolls && chance(0.5) : input.includes("boom") && chance(0.3)) {
			op.boom = pick(rand, ["early", "update", "late"]);
		}
		if (input.includes("mood") && chance(0.3)) op.mood = true;
		if (input.includes("whim") && chance(0.3)) op.whim = 1 + below(9);
		return op;
	};
	// In dev, a set after an add in one drain throws. So the control families don't make one.
	const added = new Set();
	const command = () => {
		const one = spec();
		const on = one.on === "T" ? "P" : one.on;
		if (one.kind === "add_component") added.add(on);
		if (one.kind === "set_field" && !rules.flags && added.has(on)) one.kind = "enable";
		return { op: "command", spec: one };
	};
	const ops = [];
	const idle = rules.tail === true && chance(0.1);
	for (let i = idle ? 0 : 3 + below(8); i > 0; i--) {
		for (let j = below(4); j > 0; j--) {
			if (rules.edits && chance(0.6)) {
				ops.push(
					chance(0.35)
						? { op: "edit", back: pick(rand, ["undo", "undo", "redo"]) }
						: { op: "edit", spec: spec(editable, { next: false }) }
				);
			} else if (rules.hosted !== false) ops.push(command());
		}
		if (input.includes("direct") && chance(0.4)) ops.push(direct());
		if (input.includes("emit") && chance(0.3)) ops.push({ op: "emit" });
		if (input.includes("wind") && chance(0.3)) ops.push({ op: "blow", wind: below(4) });
		if (rules.refused && chance(0.2))
			ops.push({ op: "update", dt: pick(rand, [NaN, -1, Infinity]) });
		if (rules.saves && chance(0.4)) ops.push({ op: "save" });
		if (rules.saves && chance(0.3)) ops.push({ op: "restore", which: below(5) });
		if (rules.copies && chance(0.3)) ops.push({ op: "restore", which: below(5), copy: true });
		if (rules.changes && chance(0.2)) ops.push({ op: "change", which: below(5), by: below(5) });
		if (rules.others && chance(0.15)) ops.push({ op: "other", updates: 1 + below(3) });
		ops.push(update());
		if (!ops.at(-1).boom) added.clear();
	}
	if (rules.tail && (idle || chance(0.4))) {
		ops.push(direct());
		if (input.includes("emit") && chance(0.3)) ops.push({ op: "emit" });
		if (rules.others && chance(0.3)) ops.push({ op: "other", updates: 1 });
	}
	return {
		load: rules.load && chance(0.5) ? 1 + below(3) : 0,
		dawn: rules.dawn && chance(0.5) ? 1 + below(3) : 0,
		deterministic,
		odd,
		pickOdd: below(ODD.length),
		hashes: rules.hashes === true,
		flags: rules.flags === true,
		plainWorld: rules.hashes === true && chance(0.3),
		drains: pick(rand, rules.drains ?? ["one"]),
		ring: rules.ring === true,
		editor: rules.edits === true,
		solid: rules.effects === true,
		bare: rules.effects === true && chance(0.4),
		effects: rules.effects ? times(3, () => times(below(2), () => spec())) : [],
		stable: chance(0.5),
		extras: chance(0.3),
		spot: below(20),
		startup: times(1 + below(4), () => spec(["spawn", "spawn", "spawn", "add_component"])),
		whims: input.includes("whim") && chance(0.5),
		starts: rules.starts ? times(below(3), () => spec(["spawn", "disable"], { next: false })) : [],
		plan,
		ops
	};
};

const saws = (...names) => names.map((name) => SAW[name]);
const INSIDE = ["fixed", "test", "update", "add", "set"];
const MANY = ["late", "three", "last"];
export const REPLAY_FAMILIES = {
	// what the host queues, in one drain.
	commands: {
		seeds: 250,
		make: sessions({ refused: true }),
		needs: saws("refused", "empty", "silent", "oldLog")
	},
	rings: { seeds: 100, make: sessions({ ring: true }), needs: saws("ring") },
	edits: { seeds: 150, make: sessions({ edits: true }), needs: saws("edit", "undo") },
	rolls: {
		seeds: 150,
		make: sessions({ transact: true, rolls: true, edits: true }),
		needs: saws("rolled")
	},
	// the hash of each update in the log, and the check of it.
	hashes: {
		seeds: 150,
		make: sessions({ hashes: true, refused: true, transact: true }),
		needs: saws("refusal", "silent")
	},
	numbers: {
		seeds: 150,
		make: sessions({ odd: true, deterministic: false }),
		needs: saws("odd")
	},
	// several drains, and commands of an onSpawned callback.
	drains: {
		seeds: 200,
		make: sessions({ drains: MANY, next: true }),
		needs: saws("split", "next")
	},
	startups: {
		seeds: 150,
		make: sessions({ drains: ["starts"], next: true, starts: true }),
		needs: saws("next")
	},
	// updates that throw.
	throws: {
		seeds: 200,
		make: sessions({ throws: ["early", "fixed", "update", "late", "add", "set"], flags: true }),
		needs: saws("threw", "threwEarly", "again", "empty")
	},
	lasts: {
		seeds: 200,
		make: sessions({
			throws: ["update", "late", "set"],
			input: ["direct"],
			hashes: true,
			flags: true
		}),
		needs: saws("threw", "direct", "atHash", "lastThrows")
	},
	booms: {
		seeds: 200,
		make: sessions({ input: ["boom"], flags: true, drains: ["one", ...MANY] }),
		needs: saws("threw", "again", "atFail", "ownError", "spoiled")
	},
	// commands that the simulation queues.
	systems: {
		seeds: 250,
		make: sessions({ sites: INSIDE, starts: true, next: true }),
		needs: [...INSIDE.map(from), ...saws("nextSim")]
	},
	moods: {
		seeds: 200,
		make: sessions({
			sites: INSIDE,
			input: ["mood", "whim"],
			drains: ["one", ...MANY],
			flags: true
		}),
		needs: saws("atCommand", "ownError")
	},
	effects: {
		seeds: 100,
		make: sessions({ effects: true, sites: INSIDE }),
		needs: saws("effect")
	},
	// what the host does without a command.
	writes: {
		seeds: 200,
		make: sessions({ input: ["direct"] }),
		needs: saws("direct", "atHash")
	},
	ends: {
		seeds: 200,
		make: sessions({ tail: true, others: true, flags: true }),
		needs: saws("none", "tail", "tailNone")
	},
	dawns: {
		seeds: 100,
		make: sessions({ dawn: true, hashes: true }),
		needs: saws("atStartup")
	},
	signals: {
		seeds: 200,
		make: sessions({ input: ["emit", "wind"] }),
		needs: saws("emit", "wind", "atHash")
	},
	// saves of the recording, of a dropped path, of a file and of another world.
	saves: {
		seeds: 250,
		make: sessions({ saves: true, flags: true }),
		needs: saws("back", "same", "lost", "atRestore")
	},
	helds: {
		seeds: 200,
		make: sessions({ saves: true, sites: INSIDE, flags: true, input: ["direct"] }),
		needs: saws("held", "back", "direct")
	},
	files: {
		seeds: 150,
		make: sessions({ saves: true, copies: true, flags: true }),
		needs: saws("copy", "atRestore")
	},
	changes: {
		seeds: 150,
		make: sessions({ saves: true, changes: true, flags: true, hashes: true }),
		needs: saws("changed", "atHash")
	},
	loads: {
		seeds: 150,
		make: sessions({ load: true, tail: true, hashes: true, flags: true }),
		needs: saws("loaded", "unloaded", "atStartup", "none")
	},
	others: {
		seeds: 150,
		make: sessions({ saves: true, others: true, flags: true }),
		needs: saws("foreign", "back", "atRestore")
	},
	mixed: {
		seeds: 400,
		make: sessions({
			sites: ["early", "late", ...INSIDE],
			throws: ["early", "fixed", "update", "late", "add", "set"],
			input: ["direct", "emit", "wind", "mood", "whim", "boom"],
			drains: Object.keys(DRAINS).filter((name) => name !== "starts"),
			next: true,
			transact: true,
			rolls: true,
			refused: true,
			edits: true,
			saves: true,
			others: true,
			tail: true,
			changes: true,
			copies: true,
			load: true,
			hashes: true,
			flags: true
		}),
		needs: saws(
			"none",
			"tail",
			"tailNone",
			"lastThrows",
			"same",
			"back",
			"lost",
			"held",
			"foreign",
			"threw",
			"threwEarly",
			"again",
			"rolled",
			"split",
			"next",
			"nextSim",
			"atHash",
			"atFail",
			"atRestore",
			"atCommand",
			"spoiled",
			"ownError"
		)
	},
	...LOG_FAMILIES
};

function* cutsOf(made) {
	yield* partsOf(made.ops);
	yield* partsOf(made.startup);
	if (made.starts.length > 0) yield* partsOf(made.starts);
	if (made.plan.length > 0) yield () => (made.plan.length = 0);
	for (const step of made.plan) {
		for (const site of Object.keys(step)) yield () => delete step[site];
	}
	for (const op of made.ops) {
		if (op.spec?.next !== undefined) yield () => delete op.spec.next;
		if (op.dt > 0) yield () => (op.dt = 0);
	}
	if (made.load > 0) yield () => (made.load = 0);
	if (made.dawn > 0) yield () => (made.dawn = 0);
	if (made.whims) yield () => (made.whims = false);
	if (made.extras) yield () => (made.extras = false);
	if (made.plainWorld) yield () => (made.plainWorld = false);
}

function showSpec({ kind, who, on, v, to, with: parts, next, ring, own }) {
	const name = own ? "it" : `entity ${who}`;
	const calls = {
		spawn: () => `spawn ${parts.join("+")} with ${text(v)}`,
		set_field: () => `set ${on} of ${name} to ${text(v)}`,
		add_component: () => `add ${on} ${text(v)} to ${name}`,
		remove_component: () => `remove ${on} of ${name}`,
		add_relation: () => `link ${on} from ${name} to ${to}`,
		remove_relation: () => `unlink ${on} from ${name} to ${to}`
	};
	const call = calls[kind]?.() ?? `${kind} ${name}`;
	const more = next === undefined ? "" : `, and onSpawned queues: ${next.map(showSpec).join(", ")}`;
	return `${call}${ring ? " through the ring" : ""}${more}`;
}

function showOp({
	op,
	spec,
	back,
	dt,
	transact,
	mood,
	whim,
	boom,
	which,
	by,
	copy,
	wind,
	updates
}) {
	switch (op) {
		case "command":
			return `queue ${showSpec(spec)}`;
		case "edit":
			return back === undefined ? `the editor: ${showSpec(spec)}` : `${back} of the editor`;
		case "direct":
			return `the host writes: ${showSpec(spec)}`;
		case "emit":
			return "the host emits";
		case "blow":
			return `the host sets the resource to ${wind}`;
		case "save":
			return "save";
		case "restore":
			return `restore ${copy ? "a copy of " : ""}save ${which}`;
		case "change":
			return `write the bytes of save ${by} into save ${which}`;
		case "other":
			return `restore a save of another world, after ${updates} updates`;
		default: {
			const more = [
				mood ? "a system queues for the host" : "",
				whim ? `the host sets the value of a queued command to ${whim}` : "",
				boom ? `${SITES[boom]} throws` : ""
			];
			const call = `${transact ? "transact" : "update"}(${text(dt)})`;
			return [call, ...more.filter((part) => part !== "")].join(", ");
		}
	}
}

function show(made) {
	const kind = made.deterministic ? "a deterministic world" : "a world that isn't deterministic";
	const lines = [`${kind}, drains at ${DRAINS[made.drains].join(", ")}`];
	if (made.load > 0) lines.push(`restore a save of another world, after ${made.load} updates`);
	if (made.dawn > 0) lines.push(`before startup, the host sets the resource to ${made.dawn}`);
	for (const spec of made.startup) lines.push(`before startup: ${showSpec(spec)}`);
	if (made.whims)
		lines.push("a system after UPDATE queues: set P of entity 0 to the value of the host");
	for (const spec of made.starts) lines.push(`a startup system queues: ${showSpec(spec)}`);
	made.plan.forEach((step, i) => {
		for (const [site, { queue = [], throws }] of Object.entries(step)) {
			const does = [
				...queue.map((spec) => `queues ${showSpec(spec)}`),
				...(throws ? ["throws"] : [])
			];
			lines.push(
				`in update ${i + 1} of each ${made.plan.length}, ${SITES[site]} ${does.join(", ")}`
			);
		}
	});
	made.effects.forEach((specs, i) => {
		if (specs.length > 0) lines.push(`effect ${i} queues ${specs.map(showSpec).join(", ")}`);
	});
	return [...lines, ...made.ops.map(showOp)];
}

const LAYER = {
	flag: "replays",
	title: (family) => `the ${family} replays`,
	families: REPLAY_FAMILIES,
	attempt,
	cutsOf,
	show
};

export const replayArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeReplayFailure = (failure, options) => describeLayer(LAYER, failure, options);
