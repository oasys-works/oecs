/**
 * The random events. Systems, observers and the host emit on a few channels, and they read them.
 * The model of event_model.mjs follows the page of the event rule and says what each read owes.
 * The layer holds both sides of it: an event that waits must come, and one that the reader had,
 * or that is gone, must not. It also holds these rules:
 *
 *   - a read gives the events in the order of their emission, each with its own values, and
 *     `length` is the length of each column,
 *   - a frame that throws, `transact`, a save and a load leave the events, the positions and the
 *     pause as the page says,
 *   - `stateHash` leaves events out,
 *   - a channel stores no more events than still wait, and none when none waits,
 *   - the calls of `observe()` for the entities that are there already are one round of that
 *     observer, on the host and in a system. A system that makes the observer in its run gets the
 *     events of these calls, as it gets those of a flush,
 *   - dev warns about events that a skipped system or the host lost, once, and in no other case,
 *   - a refused `register` or `emit` changes nothing and leaves the key free,
 *   - a field has any name, but not `length`, which the reader needs for itself, and not
 *     `__proto__`. A register refuses both, and its key stays free,
 *   - a change of the caller's list of names after the register changes nothing.
 */
import { brotliDecompressSync } from "node:zlib";
import { Difference } from "./entities.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { CHANGES, EventModel, MUST, REFUSALS, historyOf } from "./event_model.mjs";

const LAST = "POST_UPDATE";
const FIXED = "FIXED_UPDATE";
/** The rare states that the families must reach. */
const SAW = {
	before: "a system that gets an event of the previous update",
	skipped: "a system that runIf skipped, and that gets the events from before it",
	lost: "an event that is gone for a skipped system",
	waited: "an event that waited for a step for several updates",
	outside: "an event that waits for a step and is gone for the other systems",
	stepLost: "an event that is gone for a system that runIf skipped in a step",
	several: "a step that does not get the events of the step before the last one",
	pauseLost: "an event of a pause that is gone, although no step came",
	pauseKept: "an event from before a pause that reaches the step after it",
	woken: "an event of a pause that waits for a step after the pause",
	wokenLong: "an event of the last update of a pause that waits through updates without a step",
	joined: "a new system that gets an event from before it",
	unfixed: "an event that waited for a step until the world lost its fixed loop, after a throw",
	watched: "a new observer that gets an event from before it",
	moved: "an event that a run never read, and that a later run does not get",
	again: "a second read in a run that gives the same events",
	fresh: "a second read in a run that gives a new event",
	held: "a reader object that a run holds while the host reads the same channel from another place",
	round: "a round with several calls that get the same event",
	rounds: "a second round of a flush that does not get the event again",
	loop: "an observer in a step that gets an event that only waits for a step",
	flushed: "an event of the flush of a run that the run gets",
	owed: "an event of the flush of a run that the next run gets",
	inside: "the host reads inside an update",
	host: "the host gets an event of a system after the update",
	hostLate: "the host gets an event of an update after the next one",
	hostLost: "an event that is gone for the host",
	setup: "an event from before startup() in the first update",
	startup: "an event of startup() in the first update",
	ended: "an event of a phase that ended in a startup() that threw",
	last: "an event of an onAdd in the last phase",
	removed: "an event of an onRemove",
	settled: "an event of an onSet that a system gets in the next update",
	settledHost: "an event of an onSet that the host gets after the update",
	glowed: "an event of a Solid effect that a system gets in the next update",
	glowedHost: "an event of a Solid effect that the host gets after the update",
	hostStep: "the host gets an event in a step, and it is gone for the steps",
	survived: "an event from before an update that threw",
	longer: "an event that waits longer, because an update threw",
	broken: "a reader that gets the events of its broken run again",
	kept: "a reader that ended its run before the update threw",
	back: "an event that a reader had in a frame that transact took back",
	retry: "a frame that runs again after it threw",
	loadMust: "a reader that gets an event after a load",
	loadPast: "a reader that had an event before the save, and not again after the load",
	loadStretch: "the host reads again after a load, in the stretch of the save",
	loadPause: "a load in a pause",
	loadCalm: "an event after a load in a pause, from a save with no event",
	loadTorn: "an event after a load, from before the update that threw before the save",
	loadFound: "an observer that a load finds again",
	loadNew: "an observer that counts as new after a load",
	loadSpent: "a load that drops a save, after a throw and with no event that anybody can get",
	loadStepped: "a load that drops a save, whose last event a step of the update before it ended",
	warned: "a warning for a skipped system",
	warnedStep: "a warning for a skipped system of the fixed loop",
	warnedHost: "a warning for the host",
	when: "a condition that reads events",
	group: "a condition of a set that answers its members in two ways",
	groupHad: "a member of a set that had an event from after the look of the set",
	hash: "stateHash with events that wait",
	first: "the host reads again on the other side of startup(), before the first update",
	hostKept: "the host read in an update that threw, and does not get the event again",
	hostBack: "the host reads again after a frame that transact took back, in the same stretch",
	restarted: "a system whose run ended in a phase that threw, and that runs again",
	dropped: "a host event after a load without events that waits for a step in a pause",
	shared: "an event that several readers had",
	empty: "a channel whose events are all gone",
	yielded: "a yieldExisting call that gets an event from before its observer",
	yieldedRound: "a yieldExisting round with several calls that get the same event",
	yieldedStep: "a yieldExisting call in a step that gets an event that only waits for a step",
	yieldedIn: "a yieldExisting call inside the run of a system",
	yieldedLater: "a round after a yieldExisting round, that does not get the event again",
	nested: "an event after a flush inside a yieldExisting call inside the run of a system"
};
const FREE = "a refused key that a register took later";
const changed = (change) => `a list of field names that the caller changed: ${change}`;
const MADE = "an instance of a class that misses the field constructor";
const SYMBOLS = "a channel with an odd field name";
const refused = (what) => `refused: ${REFUSALS[what].text}`;
const VALUES = [NaN, -0, Infinity, -Infinity, 0.1, 2 ** 53, -1, 1e-300];

/** The worlds that can load a save, and whether they are the world of the save. */
const LOADS = {
	same: "this world",
	new: "a new world with the same systems",
	observers: "a new world with one observer less",
	fewer: "a new world with one system less",
	more: "a new world with one system more",
	renamed: "a new world with a system of another name",
	order: "a new world with its systems in another order",
	channel: "a new world with a channel of another name",
	fields: "a new world with a channel of more fields",
	field: "a new world with a channel whose field has another name",
	plain: "a new world without the events plugin",
	old: "this world, from a save of an older version"
};
/** A save of the engine from before saves held events: a world of this layer after one update. */
const OLD_SAVE =
	"W+NADWF4aL/hu+MEg8IP0RC/YDAaLAbLHCyUhSjE8gADCjxMNeA4tRgjTWU38xccGA6cY4wuHIzW9ljfXtz5fZ5eeI9Zw47CiOe610DmdN8nG/6LORvfFgPe7wGAMKYEAYL4AGAV8Ho+ALr3AzcAoPgA4BUImD0fAOMDgC4QoHwA0AeEHlKngEACABIq/rsOAgID3j4rqkwoeR9IAEAgkQgA";
const oldSave = () => new Uint8Array(brotliDecompressSync(Buffer.from(OLD_SAVE, "base64")));
const loaded = (into) => `a load into ${LOADS[into]}`;
const STRANGE = ["fewer", "more", "renamed", "order", "channel", "fields", "field"];

const quote = (values) => values.map((v) => (Object.is(v, -0) ? "-0" : String(v))).join(", ");
const isKey = (key) => /^r\d+$/.test(key);

class Values {}

class EventWorld {
	constructor(lib, made, stats, rules, mute = false) {
		const { channels, systems, observers, script, last, mark } = made;
		Object.assign(this, { lib, systems, script, stats, rules, mute, mark, wrong: null });
		Object.assign(this, { observers, last, frame: null, thrown: null, started: false });
		Object.assign(this, { runs: 0, frames: 0, steps: 0, ran: {}, awake: {}, clocks: 0 });
		Object.assign(this, { held: null, looked: 0, calm: null, torn: null, yielding: null });
		this.model = new EventModel(channels.length);
		this.specs = channels;
		this.fates = new Map();
		this.said = new Set();
		this.born = new Map();
		this.dying = new Set();
		this.settling = [];
		this.glowing = [];
		this.flushes = 0;
		const order = systems.map((_, key) => key).filter((key) => !systems[key].late);
		const names = order.map((key) => `r${key}`);
		if (order.some((key) => systems[key].phase === FIXED)) names.unshift(this.clockName());
		const watchers = observers.map((_, key) => key).filter((key) => !observers[key].late);
		this.mount(this.build(names, watchers, { kind: null, renamed: [] }));
		for (const name of names) this.addModel(name);
		for (const key of watchers) this.model.addReader(`o${key}`, "observer");
		if (rules.hashes && !mute) {
			this.twin = new EventWorld(lib, made, stats, rules, true);
		}
	}

	fail(kind, message) {
		this.wrong ??= new Difference(kind, `${this.where()}, ${message}`);
	}

	where() {
		const { stage, update } = this.model.s;
		if (stage === "setup") return "before startup()";
		if (stage === "startup") return "in startup()";
		if (stage === "update") return `in update ${update}`;
		return update === 0 ? "after startup()" : `after update ${update}`;
	}

	nameOf(key) {
		if (key === "host") return "the host";
		if (key.startsWith("o")) {
			const { on, name } = this.observers[key.slice(1)];
			return `observer ${key} (${name} on ${on})`;
		}
		return `reader ${key} in ${this.systems[key.slice(1)].phase}`;
	}

	// ── the worlds ──────────────────────────────────────────────────────────
	/** A world with these systems and observers, in this order. `kind` names what is different about
	 * its channels, and `renamed` holds the systems with another name. */
	build(names, watchers, { kind, renamed }) {
		const { lib } = this;
		const w = { kind, renamed: new Set(renamed), names: [], watchers: [] };
		Object.assign(w, { handles: new Map(), quiet: false });
		const plugins = [lib.observers(), lib.snapshots()];
		if (kind !== "plain") plugins.unshift(lib.events());
		if (this.rules.glows) plugins.push(lib.solid());
		w.ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20 },
			fixedTimestep: 1,
			maxFixedSteps: 8,
			deterministic: true,
			onWarn: (message) => this.warn(w, String(message)),
			plugins
		});
		w.free = lib.eventKey("free");
		w.Born = w.ecs.registerComponent({ n: "i32" }, { name: `${this.mark}Born` });
		w.Pet = w.ecs.registerComponent({ v: "i32" }, { name: `${this.mark}Pet` });
		w.pets = [0, 1].map(() => w.ecs.spawnBundle(w.Pet({ v: 0 })));
		if (kind !== "plain") {
			w.keys = this.specs.map((spec, i) => this.register(w, i, spec));
			const spare = lib.eventKey(kind === "channel" ? "elsewhere" : "spare");
			w.ecs.events.register(spare, { fields: ["a", "b"], field: ["b"] }[kind] ?? ["a"]);
		}
		if (this.rules.glows) this.watchPets(w);
		if (this.last !== true) this.observeMothers(w);
		for (const key of watchers) this.observe(w, key);
		if (this.last === true) this.observeMothers(w);
		if (this.systems.some(({ member }) => member)) {
			w.set = lib.systemSet("members");
			const evaluate = (ctx) => w.quiet || this.askGroup(ctx);
			w.ecs.configureSet(w.set, { runIf: { name: "group", evaluate } });
		}
		for (const name of names) this.add(w, name);
		return w;
	}

	mount(w) {
		Object.assign(this, { w, ecs: w.ecs });
	}

	register(w, i, { fields, barred, change }) {
		const { ecs } = w;
		const key = this.lib.eventKey(`${this.mark}c${i}`);
		if (barred !== null) {
			const { name, at } = barred;
			const names = [...fields.slice(0, at), name, ...fields.slice(at)];
			const what = `register(c${i}, [${names.join(", ")}])`;
			const call = () => ecs.events.register(key, names);
			this.refuses(`a field named ${name}`, what, call, "FIELD_NOT_REGISTERED");
			if (this.wrong !== null) throw this.wrong;
			this.stats.saw(FREE);
		}
		const names = [...fields];
		if (names.length === 0) ecs.events.registerSignal(key);
		else ecs.events.register(key, names);
		if (change !== null) {
			CHANGES[change](names);
			this.stats.saw(changed(change));
		}
		if (fields.some((name) => name in Object.prototype)) this.stats.saw(SYMBOLS);
		return { ch: i, name: `c${i}`, fields, key, changed: change !== null };
	}

	/** The observers that emit for the spawns, the kills and the writes. */
	observeMothers(w) {
		const access = { exclusive: true };
		w.ecs.observe(w.Born, {
			name: "mother",
			access,
			onAdd: (id, ctx) => this.bear(w, id, "ch", "an onAdd", ctx),
			onRemove: (id, ctx) => this.bear(w, id, "end", "an onRemove", ctx)
		});
		w.ecs.observe(w.Pet, {
			name: "mother",
			access,
			granularity: "entity",
			onSet: (_, ctx) => {
				if (w.quiet || this.wrong !== null) return;
				for (const ch of this.settling.splice(0))
					this.emit({ ch, n: 1, how: "a literal" }, ctx, "an onSet");
			}
		});
	}

	bear(w, id, end, by, ctx) {
		const child = this.born.get(id);
		if (w.quiet || this.wrong !== null || child === undefined) return;
		if (child[end] !== null) this.emit({ ch: child[end], n: 1, how: "a literal" }, ctx, by);
		if (end === "ch" && child.child !== null) this.birth(child.child, ctx, 1);
	}

	/** A Solid effect that runs after each write of a pet. */
	watchPets(w) {
		const { createRoot, createEffect } = this.lib.reactive;
		const view = w.ecs.solid.component(w.Pet, (row) => row.field("v"), { granularity: "entity" });
		createRoot((end) => {
			w.end = end;
			createEffect(() => {
				for (const id of view.keys()) view.cell(id)();
				if (w.quiet || this.wrong !== null || this.model.s.stage !== "update") return;
				this.model.closeStep();
				for (const ch of this.glowing.splice(0)) {
					this.emit({ ch, n: 1, how: "a literal" }, undefined, "a Solid effect");
				}
			});
		});
	}

	close(w) {
		w.end?.();
		w.ecs.dispose();
	}

	observe(w, key, yieldExisting = false) {
		const { on, hooks, name } = this.observers[key];
		const config = { name, access: { exclusive: true } };
		if (on === "Pet" && hooks.includes("onSet")) config.granularity = "entity";
		if (yieldExisting) config.yieldExisting = true;
		for (const hook of hooks) {
			config[hook] = (id, ctx) => {
				if (!w.quiet && this.wrong === null) this.heard(key, hook, id, ctx);
			};
		}
		w.handles.set(`o${key}`, w.ecs.observe(w[on], config));
		w.watchers.push(key);
	}

	clockName() {
		return `clock${++this.clocks}`;
	}

	/** Add a system by its name. A clock is the first system of each step. */
	add(w, name) {
		const { SCHEDULE } = this.lib;
		const spec = isKey(name) ? this.systems[name.slice(1)] : null;
		const fn = (ctx) => {
			this.runs++;
			if (w.quiet || this.wrong !== null) return;
			if (spec !== null) this.run(name, ctx);
			else {
				this.steps++;
				this.model.startStep();
			}
		};
		const config = {
			name: `${this.mark}${name}${w.renamed.has(name) ? "x" : ""}`,
			exclusive: true,
			reads: [],
			writes: [],
			fn
		};
		if (spec !== null && spec.hook !== null) {
			config.onAdded = (ctx) => {
				if (w.quiet || this.wrong !== null) return;
				this.model.startUnit(`h${name}`);
				this.emit({ ch: spec.hook, n: 1, how: "a literal" }, ctx, "an onAdded");
				if (this.frame?.throws === `h${name.slice(1)}`) this.raise();
			};
		}
		const entry = { system: w.ecs.registerSystem(config) };
		if (spec?.gated) {
			const evaluate = (ctx) => w.quiet || this.ask(name, ctx);
			entry.runIf = { name: `gate${name}`, evaluate };
		}
		if (spec?.member) entry.set = w.set;
		const phase = spec?.phase ?? FIXED;
		w.ecs.addSystems(SCHEDULE[phase], entry);
		w.handles.set(name, entry.system);
		w.names.push(name);
	}

	addModel(name) {
		if (!isKey(name)) return;
		this.model.addReader(name, "system", this.systems[name.slice(1)].phase === FIXED);
		for (const text of this.said) if (text.startsWith(`${name} `)) this.said.delete(text);
	}

	hasFixed() {
		return this.w.names.some((name) => name.startsWith("clock"));
	}

	remove(name) {
		const { w } = this;
		w.ecs.removeSystem(w.handles.get(name));
		w.names.splice(w.names.indexOf(name), 1);
		w.renamed.delete(name);
	}

	join({ key }) {
		const name = `r${key}`;
		const { w } = this;
		if (w.names.includes(name) || !this.started) return;
		const fixed = this.systems[key].phase === FIXED;
		if (fixed && !this.hasFixed()) this.add(w, this.clockName());
		this.add(w, name);
		this.addModel(name);
	}

	leave({ key }) {
		const { w } = this;
		if (!w.names.includes(`r${key}`)) return;
		this.remove(`r${key}`);
		this.model.removeReader(`r${key}`);
		const fixed = w.names.some(
			(name) => isKey(name) && this.systems[name.slice(1)].phase === FIXED
		);
		const clock = w.names.find((name) => name.startsWith("clock"));
		if (!fixed && clock !== undefined) this.remove(clock);
	}

	watch({ key }, ctx, name) {
		if (this.w.watchers.includes(key)) return;
		this.model.addReader(`o${key}`, "observer");
		const inside = name !== undefined;
		this.yielding = this.observers[key].yields ? { key, calls: 0, inside } : null;
		const observe = () => this.observe(this.w, key, this.yielding !== null);
		// The first calls of the observer run inside the run of a system that makes it.
		if (name === undefined) observe();
		else this.model.flushing(name, observe);
		if (this.yielding?.calls > 0 && ctx !== undefined) this.stats.saw(SAW.yieldedIn);
		this.yielding = null;
	}

	unwatch({ key }) {
		const { w } = this;
		if (!w.watchers.includes(key)) return;
		w.handles.get(`o${key}`).dispose();
		w.watchers.splice(w.watchers.indexOf(key), 1);
		this.model.removeReader(`o${key}`);
	}

	/** The error of a getter goes to the caller as it is. Each other refusal is an error of the
	 * engine, with the category `code` if one is given. */
	refuses(kind, what, call, code) {
		this.thrown = null;
		let error = null;
		try {
			call();
		} catch (err) {
			error = err;
		}
		if (error === null) {
			this.fail(kind, `${what} was not refused`);
			return;
		}
		const engines =
			error instanceof this.lib.ECSError && error.category === (code ?? error.category);
		if (this.thrown === null ? engines : error === this.thrown) return;
		const want =
			this.thrown === null ? (code ?? "an error of the engine") : "the error of the getter";
		this.fail(kind, `${what} threw ${error.category ?? error}, want ${want}`);
	}

	// ── the emits ───────────────────────────────────────────────────────────
	valuesOf(channel, how, serial) {
		const { fields } = channel;
		const list = fields.map((_, i) =>
			i === 0 ? serial : VALUES[(serial * 7 + i) % VALUES.length]
		);
		const own = (target, get) => {
			fields.forEach((name, i) => {
				const what = get ? { get: () => list[i] } : { value: list[i] };
				Object.defineProperty(target, name, { ...what, enumerable: true, configurable: true });
			});
			return target;
		};
		if (how === "an instance") return [list, Object.create(own({}, true))];
		if (how === "more fields") return [list, Object.assign(own({}, false), { spare: 1, more: 2 })];
		return [list, own({}, how === "getters")];
	}

	emit({ ch, n, how, host = false }, given, by) {
		if (this.mute) return;
		const ctx = host ? undefined : given;
		const channel = this.w.keys[ch];
		const { model } = this;
		for (let i = 0; i < n; i++) {
			const [values, object] = this.valuesOf(channel, how, model.s.t + 1);
			const args = channel.fields.length === 0 ? [channel.key] : [channel.key, object];
			try {
				if (ctx === undefined) this.ecs.events.emit(...args);
				else ctx.emit(...args);
			} catch (err) {
				const late = channel.changed
					? ", whose list of names the caller changed after register,"
					: "";
				const from = by === undefined ? "" : ` from ${by}`;
				const text = `an emit on ${channel.name}${late}${from} threw ${err.category ?? err}`;
				this.fail("an emit that was refused", text);
				return;
			}
			const who = by ?? (ctx === undefined ? "the host" : "a system");
			model.emit(ch, { values, by: who, phase: this.phase });
		}
	}

	birth({ ch, end, child }, ctx, depth = 0) {
		const id = ctx.commands.spawn(this.w.Born({ n: depth }));
		this.born.set(id, { ch, end, child, depth, frame: this.frames });
	}

	kill(_, ctx) {
		for (const [id, { frame }] of this.born) {
			if (frame === this.frames || this.dying.has(id) || !this.ecs.isAlive(id)) continue;
			this.dying.add(id);
			ctx.commands.despawn(id);
			return;
		}
	}

	/** The changes of the run land in it, with the calls of the observers. */
	flush({ again }, ctx, name) {
		this.flushes++;
		this.model.flushing(name, () => ctx.flush());
		this.flushes++;
		if (again)
			for (const ch of this.systems[name.slice(1)].reads) this.take(ch, name, ctx, "again");
	}

	glow({ ch }, ctx) {
		this.glowing.push(ch);
		this.write({ ch: null }, ctx);
	}

	write({ ch }, ctx) {
		if (ch !== null) this.settling.push(ch);
		for (const pet of this.w.pets) ctx.setField(pet, this.w.Pet, "v", this.frames);
	}

	refuse({ what, ch, made }, ctx) {
		const channel = this.w.keys[ch];
		const { stats } = this;
		const { fields, key } = channel;
		if (this.mute) return;
		if (!REFUSALS[what].both && !stats.dev) return;
		if (fields.length === 0 && ["throws", "missing", "bare", "nested"].includes(what)) return;
		const emit = (...args) =>
			ctx === undefined ? this.ecs.events.emit(...args) : ctx.emit(...args);
		const read = (k) => (ctx === undefined ? this.ecs.events.read(k) : ctx.readEvents(k));
		const last = fields.at(-1);
		const [, values] = this.valuesOf(channel, "a literal", 0);
		const calls = {
			unknown: () => emit(this.w.free, { x: 1 }),
			read: () => read(this.w.free),
			twice: () => this.ecs.events.register(key, ["other"]),
			throws: () => {
				const get = () => {
					throw (this.thrown = new Error("a getter threw"));
				};
				emit(key, Object.defineProperty(values, last, { get }));
			},
			missing: () => {
				delete values[last];
				emit(key, made ? Object.assign(new Values(), values) : values);
			},
			bare: () => emit(key),
			nested: () => {
				const get = () => (emit(key, this.valuesOf(channel, "a literal", 0)[1]), 1);
				emit(key, Object.defineProperty(values, last, { get }));
			}
		};
		// A name of Object.prototype is there in each object.
		if (what === "missing" && last in Object.prototype && !this.rules.inherited) return;
		const text = `${REFUSALS[what].text} (${channel.name}${what === "missing" ? `, no ${last}${made ? " in an instance of a class" : ""}` : ""})`;
		this.refuses(REFUSALS[what].text, text, calls[what], REFUSALS[what].code);
		stats.saw(refused(what));
		if (what === "missing" && made && last === "constructor") stats.saw(MADE);
	}

	// ── the runs ────────────────────────────────────────────────────────────
	raise() {
		throw (this.thrown = new Error("a callback threw"));
	}

	/** A system outside the fixed loop comes after the last step. */
	enter(phase) {
		this.phase = phase;
		const { model } = this;
		if (model.s.stage === "startup") {
			if (model.s.unit !== phase) model.startUnit(phase);
		} else if (phase !== FIXED) model.closeStep();
	}

	run(name, ctx) {
		const { model, frame } = this;
		const spec = this.systems[name.slice(1)];
		this.enter(spec.phase);
		this.ran[name] = (this.ran[name] ?? 0) + 1;
		if (spec.member && this.awake[name] !== true) {
			this.fail("a system that its set skips", `${name} ran, and no event waits for it`);
			return;
		}
		model.begin(name, `run ${this.runs}`);
		this.held = [];
		try {
			if (!frame.silent?.includes(Number(name.slice(1)))) {
				for (const ch of spec.reads) this.take(ch, name, ctx);
				if (spec.twice) {
					this.emit({ ch: spec.reads[0], n: 1, how: "a literal" }, ctx);
					for (const ch of spec.reads) this.take(ch, name, ctx, "again");
				}
				if (spec.beside) for (const ch of spec.reads) this.take(ch, "host");
			}
			for (const { key, run, ops } of frame.acts) {
				if (`r${key}` === name && run === this.ran[name]) this.act(ops, ctx, name);
			}
			this.checkHeld();
			if (this.wrong === null && frame.throws === name) this.raise();
		} catch (error) {
			model.finish(name, false);
			throw error;
		}
		model.finish(name, true);
	}

	/** A reader object goes on to show its rows while the run holds it. What comes after them waits
	 * for the same reader. */
	checkHeld() {
		const { held, stats } = this;
		this.held = null;
		if (this.wrong !== null) return;
		for (const { got, channel, rows, who, from, key } of held) {
			const now = this.rowsOf(channel, got, `${who}, holds the reader`);
			if (now === null) return;
			const same = rows.every((row, i) => now[i]?.every((v, c) => Object.is(v, row[c])));
			if (now.length < rows.length || !same) {
				const text = `${who}, and the reader has other rows at the end of the run`;
				this.fail("a reader that changes under a run", text);
				return;
			}
			// What others emit in a flush of the run comes with its next read, and not here.
			const { heard = [] } = this.model.s.readers[key];
			const waits = new Set(heard.map(([t]) => t));
			const later = [...this.model.living()].filter(
				(e) => e.ch === channel.ch && e.t > from && !waits.has(e.t)
			);
			if (now.length - rows.length > later.length) {
				this.fail("a reader that changes under a run", `${who}, and the reader has rows of others`);
				return;
			}
			const other = held.find((h) => h.channel === channel && h.key !== key);
			if (rows.length > 0 && other?.rows.length > 0 && other.rows.length !== rows.length) {
				stats.saw(SAW.held);
			}
		}
	}

	heard(key, hook, id, ctx) {
		const { model } = this;
		const name = `o${key}`;
		const { reads, chatty, flushes } = this.observers[key];
		const { depth = 0 } = this.born.get(id) ?? {};
		if (hook === "onSet") model.closeStep();
		// The kills of a flush are one round, and the entities that an onAdd spawns wait for the next.
		const round = hook === "onAdd" ? `adds ${depth}` : "kills";
		const yielding = this.yielding?.key === key ? this.yielding : null;
		if (yielding !== null) yielding.calls++;
		const flush =
			yielding !== null
				? `observe ${this.runs}`
				: hook === "onSet"
					? `end ${this.frames}`
					: `flush ${this.runs} ${this.flushes} ${round}`;
		const first = model.s.readers[name].run !== flush;
		model.begin(name, flush);
		try {
			for (const ch of reads) this.take(ch, name, ctx, first ? "first" : "round");
			if (yielding !== null && flushes && first && this.wrong === null) {
				this.birth({ ch: reads[0], end: null, child: null }, ctx);
				this.flush({ again: false }, ctx, name);
				if (chatty && yielding.inside) this.stats.saw(SAW.nested);
			}
			if (chatty && first) this.emit({ ch: reads[0], n: 1, how: "a literal" }, ctx, "an observer");
			if (this.wrong === null && this.frame?.throws === name && first) this.raise();
		} catch (error) {
			model.finish(name, false);
			throw error;
		}
		model.finish(name, true);
	}

	/** The condition of a system. */
	ask(name, ctx) {
		if (this.wrong !== null) return false;
		const key = Number(name.slice(1));
		const { phase, peek, when } = this.systems[key];
		this.enter(phase);
		const step = phase === FIXED ? this.steps : null;
		const sleeps = (s) => s.key === key && (s.step === null || s.step === step);
		let ok = this.frame.skips?.some(sleeps) !== true;
		if (peek !== null) {
			const rows = this.take(peek, name, ctx, "peek");
			if (when && !this.mute) {
				ok &&= rows > 0;
				this.stats.saw(SAW.when);
			}
		}
		if (!ok) {
			this.model.skip(name);
			this.slept.add(name);
		}
		return ok;
	}

	/** The members of the set run if an event of the first channel waits for them. A set looks one
	 * time in a phase, before its first member. */
	look() {
		this.enter("PRE_UPDATE");
		for (const name of this.w.names) {
			if (!isKey(name) || !this.systems[name.slice(1)].member || this.slept.has(name)) continue;
			const claims = this.model.claims(0, name);
			this.awake[name] = claims.some(([, verdict]) => verdict === MUST);
			if (this.awake[name]) continue;
			this.model.skip(name);
			const { lo } = this.model.placeOf(0, name);
			const had = claims.some(([e]) => !e.gone && e.t > this.looked && e.t <= lo);
			if (had) this.stats.saw(SAW.groupHad);
		}
		this.looked = this.model.s.t;
		if (new Set(Object.values(this.awake)).size > 1) this.stats.saw(SAW.group);
	}

	askGroup(ctx) {
		if (this.wrong !== null) return false;
		if (Object.keys(this.awake).length === 0) this.look();
		return ctx.readEvents(this.w.keys[0].key).length > 0;
	}

	checkGroup() {
		for (const [name, awake] of Object.entries(this.awake)) {
			if (!awake || this.ran[name] > 0 || this.slept.has(name)) continue;
			this.fail("a system that its set wakes", `${name} did not run, and an event waits for it`);
			return;
		}
	}

	// ── the reads ───────────────────────────────────────────────────────────
	read({ ch }) {
		this.take(ch, "host");
	}

	/** Read a channel and hold it against the model. Gives the number of events. */
	take(ch, key, ctx, how = "first") {
		const channel = this.w.keys[ch];
		const get = () =>
			key === "host" ? this.ecs.events.read(channel.key) : ctx.readEvents(channel.key);
		if (this.mute) return get().length;
		if (this.wrong !== null) return 0;
		const { stats, model } = this;
		stats.checks++;
		const claims = model.claims(ch, key);
		const due = stats.dev && !this.said.has(`${key} ${ch}`) && model.warning(ch, key);
		const got = get();
		const who = `${this.nameOf(key)} reads ${channel.name}${how === "peek" ? " in its condition" : ""}`;
		if (this.wrong !== null) return 0;
		if (due && !this.said.has(`${key} ${ch}`)) {
			this.fail("a warning that is missing", `${who}, and no warning says that it lost events`);
			return 0;
		}
		const rows = this.rowsOf(channel, got, who);
		if (rows === null) return 0;
		if (channel.fields.length === 0) this.count(rows, claims, who);
		else this.match(rows, claims, who);
		if (this.wrong !== null) return 0;
		for (const [e, verdict] of claims) this.note(e, verdict, key, how);
		if (how !== "peek") {
			model.took(ch, key);
			this.held?.push({ got, channel, rows, who, from: model.s.t, key });
		}
		return rows.length;
	}

	/** The columns as rows, or null if they are not one table. */
	rowsOf(channel, got, who) {
		const { length } = got;
		if (typeof length !== "number") {
			this.fail("the length", `${who}, and its length is not a number`);
			return null;
		}
		const columns = channel.fields.map((name) => got[name]);
		for (const [i, name] of channel.fields.entries()) {
			const col = columns[i];
			const text = `${who}, and its column ${JSON.stringify(name)}`;
			if (!Array.isArray(col)) {
				this.fail(`a column that is not there`, `${text} is no column`);
				return null;
			}
			if (col.length !== length) {
				this.fail("the length", `${text} has ${col.length} values, and its length is ${length}`);
				return null;
			}
		}
		return Array.from({ length }, (_, row) => columns.map((col) => col[row]));
	}

	/** Find the event of each row. Its first field has a value that no other event has. */
	match(rows, claims, who) {
		const given = new Set();
		const byId = new Map(claims.map((claim) => [claim[0].values[0], claim]));
		let last = null;
		for (const row of rows) {
			const [e, verdict] = byId.get(row[0]) ?? [];
			if (e === undefined && this.fates.has(row[0])) {
				const { kind, text } = this.fates.get(row[0]);
				this.fail(kind, `${who} and gets an event ${text}`);
				return;
			}
			if (e === undefined || !row.every((v, i) => Object.is(v, e.values[i]))) {
				const want = e === undefined ? "nobody emitted that" : `want ${quote(e.values)}`;
				this.fail("the values", `${who} and gets the values ${quote(row)}, ${want}`);
				return;
			}
			const text = `${who} and gets ${this.showEvent(e)}`;
			if (given.has(e)) this.fail("two times in one read", `${text} two times in one read`);
			else if (verdict !== MUST) this.failPast(e, text);
			else if (last !== null && e.t < last.t) {
				this.fail("the order of the events", `${text} after ${this.showEvent(last)}`);
			}
			if (this.wrong !== null) return;
			given.add(e);
			last = e;
		}
		for (const [e, verdict] of claims) {
			if (verdict !== MUST || given.has(e)) continue;
			this.fail(`missing: ${this.kindOf(e)}`, `${who} and misses ${this.showEvent(e)}`);
			return;
		}
	}

	failPast(e, text) {
		if (e.why === "threw") {
			this.fail("an event of an update that threw", `${text}, and that call threw`);
		} else if (e.why === "before") {
			this.fail("an event from before a load", `${text}, from before the load`);
		} else if (e.gone || e.goneFixed) {
			const ran = `${e.whole} whole updates and ${e.steps} whole steps ran since`;
			this.fail("an event that is gone", `${text}, which is gone, because ${ran}`);
		} else this.fail("a second time", `${text}, from before the end of its previous run or read`);
	}

	/** The events of a signal are all the same, so only their number says something. */
	count(rows, claims, who) {
		const must = claims.filter(([, verdict]) => verdict === MUST).map(([e]) => e);
		const text = `${who} and gets ${rows.length} signals`;
		if (rows.length > must.length) {
			this.fail("a second time", `${text}, and only ${must.length} wait for it`);
		} else if (rows.length < must.length) {
			const example = `such as ${this.showEvent(must[0])}`;
			this.fail(
				`missing: ${this.kindOf(must[0])}`,
				`${text}, and ${must.length} wait for it, ${example}`
			);
		}
	}

	kindOf({ by, stage }) {
		return stage === "setup" ? "an event from before startup()" : `an event of ${by}`;
	}

	showEvent({ by, stage, update, t }) {
		const from = {
			setup: "before startup()",
			startup: "in startup()",
			gap: update === 0 ? "after startup()" : `after update ${update}`,
			update: `in update ${update}`
		};
		return `event ${t}, which ${by} emitted ${from[stage]}`;
	}

	note(e, verdict, key, how) {
		const { stats, model } = this;
		const { s } = model;
		const r = s.readers[key];
		const saw = (name, test) => test && stats.saw(SAW[name]);
		const system = r.kind === "system";
		const inUpdate = s.stage === "update";
		const inStep = system ? r.fixed : r.kind === "observer" && s.step !== null;
		if (verdict === MUST) {
			const previous = e.stage === "update" && e.update === s.update - 1 && inUpdate;
			saw("before", system && previous);
			saw("skipped", system && r.skipped && (previous || (r.fixed && e.t <= s.begin)));
			saw("waited", system && r.fixed && e.whole > 1);
			saw("pauseKept", system && r.fixed && !e.woken && e.pauses > 1 && e.whole > 1);
			saw("woken", system && r.fixed && e.woken);
			saw("wokenLong", system && r.fixed && e.woken && e.gone);
			saw("joined", system && e.t <= r.born && !r.ran);
			saw("watched", r.kind === "observer" && e.t <= r.born && !r.ran);
			saw("again", how === "again" && r.seen[e.ch] >= e.t);
			saw("fresh", how === "again" && r.seen[e.ch] < e.t);
			saw("round", how === "round" && r.seen[e.ch] >= e.t);
			saw("loop", r.kind === "observer" && inStep && e.gone);
			saw("yielded", this.yielding !== null && e.t <= r.born && r.kind === "observer");
			saw("yieldedRound", this.yielding !== null && how === "round" && r.seen[e.ch] >= e.t);
			saw("yieldedStep", this.yielding !== null && inStep && r.kind === "observer" && e.gone);
			saw("flushed", system && r.active && r.heard.some(([t]) => t === e.t));
			saw("owed", system && r.active && r.owed.includes(e.t));
			saw("inside", key === "host" && inUpdate);
			const place = key === "host" ? r.places[e.ch] : null;
			const again = place !== null && e.t <= place.at;
			saw("first", again && s.update === 0 && place.stage !== s.stage);
			saw("hostBack", again && place.back === true);
			saw("dropped", system && r.fixed && e.dropped === true && e.gone);
			saw("hostStep", key === "host" && s.step !== null && e.goneFixed);
			saw("host", key === "host" && !inUpdate && e.stage === "update" && e.update === s.update);
			saw("hostLate", key === "host" && !inUpdate && e.stage === "update" && e.update < s.update);
			saw("setup", system && inUpdate && e.stage === "setup");
			saw("startup", system && inUpdate && e.stage === "startup");
			saw("ended", system && e.stage === "startup" && e.survived);
			saw("last", e.by === "an onAdd" && e.phase === LAST);
			saw("removed", e.by === "an onRemove");
			saw("settled", e.by === "an onSet" && system);
			saw("settledHost", e.by === "an onSet" && key === "host");
			saw("glowed", e.by === "a Solid effect" && system);
			saw("glowedHost", e.by === "a Solid effect" && key === "host" && !inUpdate);
			saw("survived", e.survived && r.kind !== "host");
			saw("longer", e.survived && e.whole === 0 && system && s.update - e.update > 1);
			saw("broken", r.redo >= e.t && r.redo > 0);
			saw("back", e.returned === true && system);
			saw("loadMust", r.loaded === true && r.kind !== "host");
			saw("loadTorn", system && e.survived && inUpdate && this.torn === s.update - 1);
			saw("loadStretch", key === "host" && r.places[e.ch].loaded && e.t <= r.places[e.ch].at);
			saw("shared", ++e.had === 2);
			return;
		}
		if (e.why !== null) return;
		const { lo } = model.placeOf(e.ch, key);
		if (e.t > lo) {
			const gone = system && r.skipped;
			saw("lost", gone && !r.fixed);
			saw("stepLost", gone && r.fixed && !e.paused);
			saw("pauseLost", r.fixed && e.paused);
			saw("unfixed", r.fixed && e.unfixed === true);
			saw("loadCalm", r.fixed && e.paused && e.stage === "gap" && e.gap === this.calm);
			saw("outside", system && !r.fixed && e.gone && !e.goneFixed && this.hasFixed());
			saw("hostLost", key === "host");
			return;
		}
		const waits = inStep ? !e.goneFixed : !e.gone;
		saw("hostKept", waits && key === "host" && r.places[e.ch].broke === true && e.survived);
		saw("restarted", waits && system && r.again === true);
		saw("moved", waits && system && !(r.seen[e.ch] >= e.t));
		saw("several", waits && system && r.fixed && this.steps > 1);
		saw("rounds", waits && r.kind === "observer" && how === "first" && e.t > s.begin);
		saw("kept", waits && e.survived && system);
		saw("yieldedLater", waits && r.kind === "observer" && how === "first" && e.t <= r.born);
		saw("loadPast", waits && r.loaded === true && system);
	}

	// ── the warnings ────────────────────────────────────────────────────────
	warn(w, message) {
		if (w !== this.w || w.quiet) {
			w.heard = [...(w.heard ?? []), message];
			return;
		}
		if (this.loading !== undefined) this.loading.push(message);
		const event = /\bc(\d)\b/.exec(message);
		const reader =
			/\b(r\d+|o[ab])x?\b/.exec(message)?.[1] ?? (/\bhost\b/i.test(message) ? "host" : null);
		if (event === null || reader === null || this.wrong !== null || this.mute) return;
		const ch = Number(event[1]);
		const text = `a warning says that ${reader} lost events of c${ch}`;
		const kind = "a warning that is wrong";
		if (reader.startsWith("o")) this.fail(kind, `${text}, and an observer gets no warning`);
		else if (this.model.s.readers[reader] === undefined)
			this.fail(kind, `${text}, and it is not here`);
		else if (this.said.has(`${reader} ${ch}`)) this.fail(kind, `${text}, for the second time`);
		else if (!this.model.warning(ch, reader)) this.fail(kind, `${text}, and it did not`);
		this.said.add(`${reader} ${ch}`);
		const fixed = isKey(reader) && this.systems[reader.slice(1)].phase === FIXED;
		this.stats.saw(SAW[reader === "host" ? "warnedHost" : fixed ? "warnedStep" : "warned"]);
	}

	// ── the frames ──────────────────────────────────────────────────────────
	act(ops, ctx, name) {
		for (const op of ops) {
			if (this.wrong !== null) return;
			if (op.op === "flush" || op.op === "watch") this[op.op](op, ctx, name);
			else this[op.op](op, ctx);
			this.stats.ops++;
		}
	}

	/** Make a call that a callback of ours can end. Gives false if it did. */
	attempt(call, op) {
		Object.assign(this, { frame: op, thrown: null, steps: 0, ran: {}, awake: {} });
		this.slept = new Set();
		this.frames++;
		this.dying.clear();
		this.settling.length = 0;
		this.glowing.length = 0;
		try {
			call();
			return true;
		} catch (err) {
			if (this.wrong !== null) throw this.wrong;
			if (this.thrown === null || err !== this.thrown) throw err;
			return false;
		}
	}

	startup(op) {
		if (this.started) return;
		this.model.startUnit(null);
		this.started = this.attempt(() => this.ecs.startup(), op);
		if (this.started) this.model.endStartup();
		else this.model.failStartup();
	}

	framed(op) {
		const { ecs, model } = this;
		if (!this.started) this.startup({ op: "startup", acts: [] });
		if (this.wrong !== null) return;
		const undo = op.transact ? model.save() : null;
		const from = model.s.t;
		model.startUpdate(op.dt, this.hasFixed());
		const call = () => (op.transact ? ecs.transact(op.dt) : ecs.update(op.dt));
		if (this.attempt(call, op)) {
			model.endUpdate();
			this.checkGroup();
			return;
		}
		if (undo === null) {
			model.failUpdate();
			this.failed = this.frames;
		} else {
			const text = "of a frame that transact took back";
			const had = new Set();
			for (const e of model.living()) {
				if (e.t > from)
					this.fates.set(e.t, { kind: "an event of a frame that was taken back", text });
				else if (e.had > 0) had.add(e.t);
			}
			model.put(undo);
			for (const place of model.s.readers.host.places) place.back = true;
			for (const e of model.living()) if (had.has(e.t)) e.returned = true;
		}
		if (op.retry) {
			this.stats.saw(SAW.retry);
			this.framed({ ...op, throws: undefined, retry: false });
		}
	}

	// ── the saves ───────────────────────────────────────────────────────────
	save() {
		if (!this.started) return;
		const { names, watchers, kind, renamed } = this.w;
		const bytes = this.ecs.snapshots.capture();
		const lists = { names: [...names], watchers: [...watchers], renamed: [...renamed] };
		lists.threw = this.failed === this.frames - 1;
		lists.torn = this.failed === this.frames;
		const { update } = this.model.s;
		lists.stepped = [...this.model.living()].some((e) => e.gone && e.endedIn === update);
		this.saved = { bytes, state: this.model.save(), kind, ...lists };
	}

	load({ into }) {
		const { saved } = this;
		if (saved === undefined) return;
		const { model } = this;
		const old = into === "old";
		const waits = !old && [...this.savedEvents()].length > 0;
		const place = loaded(into);
		let w = this.w;
		if (into !== "same" && !old) {
			const made = this.worldFor(into);
			if (made === null) return;
			w = made;
			w.quiet = true;
			w.ecs.startup();
			if (into !== "plain") this.litter(w);
		}
		const named = [w.names, [...w.renamed].sort(), w.kind];
		const match =
			!old && String(named) === String([saved.names, [...saved.renamed].sort(), saved.kind]);
		for (const e of model.living()) {
			this.fates.set(e.t, { kind: "an event from before a load", text: "from before the load" });
		}
		if (!old) for (const e of this.savedEvents()) this.fates.delete(e.t);
		const heard = (this.loading = []);
		w.heard = heard;
		const restore = () => w.ecs.snapshots.restore(old ? oldSave() : saved.bytes);
		try {
			restore();
		} catch (err) {
			this.fail("a load that is refused", `${place} threw ${err.category ?? err}`);
			return;
		}
		this.loading = undefined;
		const said = (w.heard.length > heard.length ? w.heard : heard).filter((text) =>
			/event/i.test(text)
		);
		if (match && said.length > 0) {
			this.fail("a warning that is wrong", `${place} warns about events, and it keeps them`);
			return;
		}
		if (!match && waits && this.stats.dev && said.length === 0) {
			this.fail("a warning that is missing", `${place} drops events and gives no warning`);
			return;
		}
		if (!match && !waits && said.length > 0) {
			this.fail("a warning that is wrong", `${place} warns about events, and the save has none`);
			return;
		}
		this.stats.saw(loaded(into));
		if (!match && !waits && saved.threw) this.stats.saw(SAW.loadSpent);
		if (!match && !waits && saved.stepped) this.stats.saw(SAW.loadStepped);
		if (into === "plain") {
			this.close(w);
			for (const e of model.living()) this.fates.delete(e.t);
			return;
		}
		const before = this.w;
		if (w !== this.w) {
			this.close(this.w);
			w.quiet = false;
			this.mount(w);
			this.said.clear();
		}
		if (match) model.load(saved.state, this.found());
		else this.loadNothing(w === before);
		if (match && saved.state.dt === 0) this.stats.saw(SAW.loadPause);
		this.torn = match && saved.torn ? model.s.update : null;
		this.calm = match && !waits && saved.state.dt === 0 ? model.s.gap : null;
	}

	*savedEvents() {
		for (const list of this.saved.state.events) {
			for (const e of list) if (e.why === null && !(e.gone && e.goneFixed)) yield e;
		}
	}

	/** Events of the new world that the load takes away. */
	litter(w) {
		for (const { key, fields } of w.keys) {
			const id = ++this.model.s.t;
			this.fates.set(id, { kind: "an event from before a load", text: "from before the load" });
			if (fields.length === 0) w.ecs.events.emit(key);
			else
				w.ecs.events.emit(
					key,
					Object.fromEntries(fields.map((name, i) => [name, i === 0 ? id : 0]))
				);
		}
	}

	/** In a new world no reader had a run yet. */
	loadNothing(same) {
		const { model } = this;
		model.loadNothing();
		if (!same) model.addHost();
		const { host, ...others } = model.s.readers;
		const rest = same ? others : {};
		model.s.readers = { host };
		for (const name of this.w.names) {
			if (rest[name] === undefined) this.addModel(name);
			else model.s.readers[name] = rest[name];
		}
		for (const key of this.w.watchers) model.addReader(`o${key}`, "observer");
	}

	/** The observers of the save that this world has again. */
	found() {
		const { saved, w, observers } = this;
		const groupOf = (keys, key) => {
			const { on, name } = observers[key];
			return keys.filter((k) => observers[k].on === on && observers[k].name === name);
		};
		return w.watchers.map((key) => {
			const here = groupOf(w.watchers, key);
			const there = groupOf(saved.watchers, key);
			const same = here.length === there.length;
			this.stats.saw(same ? SAW.loadFound : SAW.loadNew);
			return [`o${key}`, same ? `o${there[here.indexOf(key)]}` : null];
		});
	}

	/** A new world for a save, or null if the save has nothing that can differ in this way. */
	worldFor(into) {
		const { names, watchers, kind, renamed } = this.saved;
		const change = { kind, renamed: [...renamed] };
		const list = [...names];
		const less = [...watchers];
		if (into === "observers") {
			if (less.pop() === undefined) return null;
		}
		const last = list.findLastIndex(isKey);
		if (["fewer", "renamed"].includes(into) && last !== list.length - 1) return null;
		if (into === "fewer") {
			const phase = (name) => this.systems[name.slice(1)].phase;
			if (list.length < 2 || phase(list[last]) === FIXED) return null;
			list.pop();
		}
		if (into === "more") {
			const spare = this.systems.findIndex(
				(s, key) => s.phase !== FIXED && !list.includes(`r${key}`)
			);
			if (spare < 0) return null;
			list.push(`r${spare}`);
		}
		if (into === "order") {
			const phase = (name) => (isKey(name) ? this.systems[name.slice(1)].phase : name);
			const at = list.findIndex((name, i) => i > 0 && phase(name) === phase(list[i - 1]));
			if (at < 0) return null;
			list.splice(at - 1, 2, list[at], list[at - 1]);
		}
		if (["channel", "fields", "field", "plain"].includes(into)) {
			if (kind === into) return null;
			change.kind = into;
		}
		if (into === "renamed") {
			if (renamed.includes(list.at(-1))) return null;
			change.renamed.push(list.at(-1));
		}
		return this.build(list, less, change);
	}

	play() {
		for (const op of this.script) {
			this.step(op);
			if (this.wrong !== null) throw this.wrong;
		}
		this.takeKey();
		if (this.wrong !== null) throw this.wrong;
		this.close(this.w);
		if (this.twin !== undefined) this.close(this.twin.w);
	}

	/** The arrays of numbers that `at` holds, without `spans`, which holds ticks and no events. */
	*stores(at, seen = new Set()) {
		if (at === null || typeof at !== "object" || seen.has(at)) return;
		seen.add(at);
		const flat = ArrayBuffer.isView(at) || (Array.isArray(at) && typeof at[0] === "number");
		if (flat) yield at;
		else {
			for (const [name, value] of Object.entries(at))
				if (name !== "spans") yield* this.stores(value, seen);
		}
	}

	/** A channel, and each array in it, is no longer than the list of the events that can still come. */
	checkStores() {
		const { model, stats, w } = this;
		if (w.keys === undefined) return;
		const { _channels: channels } = this.ecs._store.events;
		for (const [ch, { name }] of w.keys.entries()) {
			const events = model.s.events[ch].filter(({ why }) => why === null);
			// The step that ends an event leaves its row to the next update.
			const kept = events.filter(
				(e) => !(e.gone && e.goneFixed) || e.endedIn === model.s.update
			).length;
			const lengths = [...this.stores(channels[ch])].map(({ length }) => length);
			const most = Math.max(channels[ch].count, ...lengths);
			stats.checks++;
			if (events.length > 0 && kept === 0) stats.saw(SAW.empty);
			if (most <= kept) continue;
			const text = `${name} stores ${most} events, and ${kept} events can still come`;
			this.fail("the memory of events that are gone", text);
			return;
		}
	}

	step(op) {
		this[op.op === "frame" ? "framed" : op.op](op);
		if (!this.mute && this.wrong === null) this.checkStores();
		this.stats.ops++;
		if (this.twin === undefined || this.wrong !== null) return;
		this.twin.step(op);
		if (this.ecs.snapshots.stateHash() !== this.twin.ecs.snapshots.stateHash()) {
			this.fail("the hash", "stateHash is not the one of the same world without events");
		}
		for (const e of this.model.living()) if (!e.gone) this.stats.saw(SAW.hash);
	}

	/** The key of the refused calls is still free. */
	takeKey() {
		const { events } = this.ecs;
		const { free } = this.w;
		events.register(free, ["x"]);
		events.emit(free, { x: 5 });
		const { length, x } = events.read(free);
		if (length !== 1 || x.length !== 1 || x[0] !== 5) {
			this.fail(
				"a refused key",
				`a channel under a key of refused calls gives ${length} events, want 1`
			);
		}
	}
}

// ── the families ────────────────────────────────────────────────────────────
const FRAME = { phases: ["UPDATE", LAST], emitters: ["PRE_UPDATE"], dts: [1] };
const ALL_PHASES = ["PRE_UPDATE", FIXED, "UPDATE", LAST];
const BOTH = Object.keys(REFUSALS).filter((what) => REFUSALS[what].both);
const DEV_ONLY = Object.keys(REFUSALS).filter((what) => !REFUSALS[what].both);
const saws = (...names) => names.map((name) => SAW[name]);
const familyOf = (seeds, needs, rules, more) => ({
	seeds,
	needs,
	rules,
	make: (seed) => historyOf(seed, rules),
	...more
});

export const EVENT_FAMILIES = {
	// readers that run in each frame, after the emitters, and the host.
	frames: familyOf(200, saws("shared", "host", "hostLate", "inside", "held", "empty"), {
		...FRAME,
		host: true,
		asks: true,
		inner: true
	}),
	// calls that the engine refuses, in systems and on the host.
	refusals: familyOf(
		200,
		BOTH.map(refused),
		{ ...FRAME, host: true, asks: true, refuse: true },
		{ devNeeds: DEV_ONLY.map(refused) }
	),
	// field names that an object has of its own.
	names: familyOf(150, [SYMBOLS], { ...FRAME, host: true, odd: true }),
	// a list of names that the caller changes after the register.
	fields: familyOf(80, Object.keys(CHANGES).map(changed), { ...FRAME, host: true, changes: true }),
	inherited: familyOf(
		100,
		[],
		{ ...FRAME, odd: true, refuse: true, wrong: ["missing"], inherited: true },
		{ devNeeds: [refused("missing"), MADE] }
	),
	// field names that a register refuses.
	length: familyOf(60, [FREE], { ...FRAME, host: true, barred: "length" }),
	proto: familyOf(60, [FREE], { ...FRAME, host: true, odd: true, barred: "__proto__" }),
	// readers that run before the emitters, two reads in a run, and runs that read nothing.
	before: familyOf(150, saws("before", "again", "fresh", "moved"), {
		phases: ["PRE_UPDATE", "UPDATE"],
		emitters: ["UPDATE", LAST],
		dts: [1],
		readersFirst: true,
		twice: true,
		silent: true
	}),
	// `runIf` for one update and for many.
	skips: familyOf(
		200,
		saws("skipped", "lost", "hostLost"),
		{ ...FRAME, phases: ["PRE_UPDATE", "UPDATE"], host: true, asks: true, gates: 0.7, long: true },
		{ devNeeds: saws("warned", "warnedHost") }
	),
	// conditions that read events, of a system and of a set.
	peeks: familyOf(300, saws("when", "group", "groupHad", "skipped"), {
		phases: ["PRE_UPDATE", "PRE_UPDATE", "UPDATE"],
		emitters: [FIXED, "UPDATE"],
		dts: [1],
		host: true,
		gates: 0.6,
		peeks: 0.8,
		group: true,
		twice: true
	}),
	// updates with several fixed steps.
	steps: familyOf(
		200,
		saws("several", "stepLost", "hostStep"),
		{
			phases: [FIXED],
			emitters: [FIXED, "UPDATE"],
			dts: [1, 2, 3],
			host: true,
			inner: true,
			gates: 0.4,
			long: true
		},
		{ devNeeds: saws("warnedStep") }
	),
	// updates with one fixed step or none.
	waits: familyOf(150, saws("waited", "outside", "empty"), {
		phases: [FIXED, "UPDATE"],
		emitters: ["PRE_UPDATE"],
		dts: [0.25, 0.5, 1],
		host: true,
		asks: true,
		gates: 0.3
	}),
	// updates with `dt` 0, short ones, and ones with a step.
	pauses: familyOf(300, saws("pauseLost", "pauseKept", "woken", "wokenLong", "waited"), {
		phases: [FIXED, FIXED, "UPDATE"],
		emitters: ["PRE_UPDATE", "UPDATE"],
		dts: [0, 0, 0.25, 0.25, 1],
		steady: true,
		updates: 16,
		host: true,
		asks: true,
		gates: 0.3
	}),
	// `onAdd` and `onRemove` that emit in the flush of a phase, and `onSet` at the end.
	births: familyOf(200, saws("last", "removed", "settled", "settledHost"), {
		phases: ["UPDATE", LAST],
		emitters: ["PRE_UPDATE", LAST],
		dts: [1],
		births: true,
		sets: true,
		asks: true
	}),
	// runs that flush, with observers that emit there.
	flushes: familyOf(300, saws("flushed", "owed", "round", "rounds"), {
		phases: ["PRE_UPDATE", FIXED, "UPDATE", LAST],
		emitters: ["PRE_UPDATE"],
		dts: [0.5, 1, 2],
		births: true,
		watch: true,
		asks: true,
		flushes: true,
		throws: 0.1
	}),
	// a save between two runs of a reader that flushes.
	"flush-saves": familyOf(200, saws("flushed", "owed", "loadMust", "loadPast", "loadFound"), {
		phases: ["PRE_UPDATE", FIXED, "UPDATE", LAST],
		emitters: ["PRE_UPDATE"],
		dts: [0.5, 1],
		births: true,
		watch: true,
		flushes: true,
		loads: ["same", "new"]
	}),
	// a Solid effect that emits at the end of an update.
	effects: familyOf(150, saws("glowed", "glowedHost"), {
		phases: ["PRE_UPDATE", LAST],
		emitters: ["PRE_UPDATE", LAST],
		dts: [1],
		glows: true,
		asks: true
	}),
	// observers that read, also in a step.
	watchers: familyOf(300, saws("round", "rounds", "watched", "loop"), {
		phases: ["UPDATE"],
		emitters: [FIXED, "UPDATE", LAST],
		dts: [0.5, 1, 2],
		host: true,
		births: true,
		sets: true,
		watch: true,
		late: true
	}),
	// observers that a host or a system makes, and that start with the entities that are there.
	yields: familyOf(
		300,
		saws(
			"yielded",
			"yieldedRound",
			"yieldedStep",
			"yieldedIn",
			"yieldedLater",
			"nested",
			"rounds",
			"flushed",
			"owed"
		),
		{
			phases: ["UPDATE"],
			emitters: [FIXED, "UPDATE", LAST],
			dts: [0.5, 1, 2],
			host: true,
			births: true,
			sets: true,
			watch: true,
			late: true,
			yields: true,
			flushes: true
		}
	),
	// systems that come and go, also the first and the last one of the fixed loop.
	joins: familyOf(200, saws("joined", "waited", "unfixed"), {
		phases: [FIXED, "UPDATE", LAST],
		emitters: ["PRE_UPDATE"],
		dts: [0, 0.5, 1],
		host: true,
		late: true,
		throws: 0.1,
		unfixed: 0.06
	}),
	// events from before `startup()` and from inside it.
	early: familyOf(150, saws("setup", "startup", "first"), {
		...FRAME,
		host: true,
		asks: true,
		early: true
	}),
	// a `startup()` that throws, and the second call.
	restarts: familyOf(200, saws("ended", "restarted"), {
		...FRAME,
		host: true,
		early: true,
		restart: true
	}),
	// frames that throw, with `transact` and without.
	throws: familyOf(
		300,
		saws("survived", "longer", "broken", "kept", "back", "retry", "hostKept", "hostBack"),
		{
			phases: ["PRE_UPDATE", FIXED, "UPDATE"],
			emitters: ["PRE_UPDATE", LAST],
			dts: [0, 0.5, 1, 2],
			host: true,
			asks: true,
			inner: true,
			births: true,
			watch: true,
			gates: 0.3,
			throws: 0.4,
			transact: 0.5
		}
	),
	// saves and loads into the world of the save.
	saves: familyOf(
		200,
		saws("loadMust", "loadPast", "loadStretch", "loadPause", "loadCalm", "loadTorn", "loadFound"),
		{
			marks: true,
			phases: [FIXED, "UPDATE", LAST],
			emitters: ["PRE_UPDATE"],
			dts: [0, 0, 0.5, 1],
			steady: true,
			host: true,
			asks: true,
			births: true,
			watch: true,
			gates: 0.3,
			calm: 0.06,
			torn: 0.06,
			loads: ["same", "new"]
		}
	),
	// loads into worlds that differ from the one of the save.
	worlds: familyOf(
		200,
		[...Object.keys(LOADS).map(loaded), ...saws("loadNew", "loadSpent", "loadStepped", "dropped")],
		{
			phases: [FIXED, "UPDATE"],
			emitters: ["PRE_UPDATE"],
			dts: [0, 0.5, 1],
			host: true,
			asks: true,
			births: true,
			watch: true,
			late: true,
			spent: 0.1,
			loads: Object.keys(LOADS)
		}
	),
	// `stateHash` beside a world that emits nothing.
	hash: familyOf(60, saws("hash"), {
		phases: ALL_PHASES,
		emitters: ALL_PHASES,
		dts: [0, 0.5, 1],
		host: true,
		asks: true,
		births: true,
		sets: true,
		watch: true,
		gates: 0.3,
		loads: ["same", "new"],
		hashes: true
	}),
	mixed: familyOf(
		400,
		[
			...saws(
				"waited",
				"several",
				"wokenLong",
				"pauseKept",
				"loop",
				"longer",
				"broken",
				"back",
				"loadMust"
			),
			...BOTH.map(refused)
		],
		{
			phases: ALL_PHASES,
			emitters: ALL_PHASES,
			dts: [0, 0, 0.5, 0.5, 1, 1, 2, 3],
			steady: true,
			updates: 14,
			host: true,
			asks: true,
			inner: true,
			births: true,
			sets: true,
			watch: true,
			early: true,
			restart: 0.2,
			gates: 0.4,
			long: 0.3,
			peeks: 0.3,
			late: true,
			throws: 0.2,
			transact: 0.5,
			loads: ["same", "same", "new", "observers", "old", ...STRANGE],
			refuse: true,
			shuffled: true,
			twice: true,
			silent: true
		},
		{ devNeeds: DEV_ONLY.map(refused) }
	)
};

// ── a smaller case with the same difference, and how it reads ───────────────
function* cutsOf({ channels, systems, observers, script }) {
	yield* partsOf(script);
	for (const { acts, skips, silent } of script) {
		if (acts !== undefined) yield* partsOf(acts);
		for (const { ops } of acts ?? []) yield* partsOf(ops);
		if (skips !== undefined) yield* partsOf(skips);
		if (silent !== undefined) yield* partsOf(silent);
	}
	for (const op of script) {
		if (op.throws !== undefined) yield () => delete op.throws;
		if (op.transact) yield () => (op.transact = false);
		if (op.retry) yield () => (op.retry = false);
		if (op.n > 1) yield () => (op.n = 1);
		for (const { ops } of op.acts ?? []) {
			for (const o of ops) {
				if (o.n > 1) yield () => (o.n = 1);
				if (o.child) yield () => (o.child = null);
				if (o.op === "birth" && o.end !== null) yield () => (o.end = null);
			}
		}
	}
	for (const spec of [...systems, ...observers]) {
		if (spec.reads.length > 0) yield* partsOf(spec.reads, spec.peek !== null ? 1 : 0);
		if (spec.twice) yield () => (spec.twice = false);
		if (spec.beside) yield () => (spec.beside = false);
		if (spec.gated) yield () => Object.assign(spec, { gated: false, peek: null, when: false });
		if (spec.peek !== null && spec.peek !== undefined)
			yield () => Object.assign(spec, { peek: null, when: false });
		if (spec.member) yield () => (spec.member = false);
		if (typeof spec.hook === "number") yield () => (spec.hook = null);
		if (spec.chatty) yield () => (spec.chatty = false);
		if (spec.yields) yield () => (spec.yields = false);
		if (spec.flushes) yield () => (spec.flushes = false);
	}
	for (const channel of channels) {
		if (channel.fields.length > 1) yield* partsOf(channel.fields, 1);
		if (channel.barred !== null) yield () => (channel.barred = null);
		if (channel.change !== null) yield () => (channel.change = null);
	}
}

const showBirth = ({ ch, end, child }) => {
	const parts = [];
	if (ch !== null) parts.push(`whose onAdd emits on c${ch}`);
	if (end !== null) parts.push(`whose onRemove emits on c${end}`);
	if (child !== null) parts.push(`whose onAdd spawns an entity ${showBirth(child)}`);
	return parts.join(" and ") || "that emits nothing";
};

function showOp(op) {
	const plain = {
		kill: "despawn an entity",
		flush: `flush${op.again ? ", and read again" : ""}`,
		save: "save the world",
		read: `the host reads c${op.ch}`,
		join: `add r${op.key}`,
		leave: `remove r${op.key}`,
		watch: `observe with o${op.key}`,
		unwatch: `dispose o${op.key}`,
		glow: `write a field, and an effect emits on c${op.ch}`,
		load: `load the save into ${LOADS[op.into]}`,
		write: `write a field${op.ch === null ? "" : `, and an onSet emits on c${op.ch}`}`
	};
	if (plain[op.op] !== undefined) return plain[op.op];
	if (op.op === "emit") {
		const how = op.how === "a literal" ? "" : ` with ${op.how}`;
		return `${op.host ? "the host emits" : "emit"} ${op.n} on c${op.ch}${how}`;
	}
	if (op.op === "birth") return `spawn an entity ${showBirth(op)}`;
	if (op.op === "refuse") {
		const made = op.what === "missing" && op.made ? ", in an instance of a class" : "";
		return `${REFUSALS[op.what].text} (c${op.ch})${made}`;
	}
	const parts = [];
	for (const { key, run, ops } of op.acts) {
		if (ops.length > 0) parts.push(`r${key} in its run ${run}: ${ops.map(showOp).join("; ")}`);
	}
	const skips = (op.skips ?? []).map(
		({ key, step }) => `r${key}${step === null ? "" : ` in step ${step}`}`
	);
	if (skips.length > 0) parts.push(`runIf skips ${skips.join(", ")}`);
	if (op.silent?.length > 0)
		parts.push(`${op.silent.map((k) => `r${k}`).join(", ")} reads nothing`);
	if (op.throws !== undefined) {
		const who = op.throws.startsWith("h") ? `onAdded of r${op.throws.slice(1)}` : op.throws;
		parts.push(`${who} throws${op.retry ? ", and the frame runs again" : ""}`);
	}
	const call =
		op.op === "startup" ? "startup()" : `${op.transact ? "transact" : "update"}(${op.dt})`;
	return [call, ...parts].join("\n      ");
}

function show({ channels, systems, observers, script, last, mark }) {
	const busy = new Set(script.flatMap(({ acts = [] }) => acts.map(({ key }) => key)));
	const listOf = (reads) => reads.map((ch) => `c${ch}`).join(", ");
	const showSystem = (
		{ phase, reads, twice, beside, gated, late, peek, when, member, hook },
		key
	) => {
		if (reads.length === 0 && hook === null)
			return busy.has(key) ? [`system r${key} in ${phase}`] : [];
		const more = [
			twice ? "two times in one run" : "",
			beside ? "and the host reads them too in there" : "",
			gated ? "with runIf" : "",
			peek === null ? "" : `whose condition reads c${peek}${when ? " and needs an event" : ""}`,
			member ? "in a set that needs an event of c0" : "",
			hook === null ? "" : `whose onAdded emits on c${hook}`,
			late ? "added later" : ""
		];
		const tail = more.filter((text) => text !== "").map((text) => `, ${text}`);
		return [`system r${key} in ${phase} reads ${listOf(reads) || "nothing"}${tail.join("")}`];
	};
	return [
		...channels.map(({ fields, barred, change }, i) => {
			const list = `[${fields.map((name) => JSON.stringify(name)).join(", ")}]`;
			const before = barred === null ? "" : `, after a register with "${barred.name}" too`;
			const later = change === null ? "" : `, and then the caller gives its list ${change}`;
			return `channel c${i} ${list}${before}${later}`;
		}),
		...systems.flatMap(showSystem),
		...observers.map(({ on, hooks, name, reads, late, chatty, yields, flushes }, key) => {
			const more = `${chatty ? ", emits on the first one" : ""}${late ? ", made later" : ""}${yields ? ", with yieldExisting" : ""}${flushes ? ", flushes in the first of these calls" : ""}`;
			return `observer o${key} (${name}) with ${hooks.join(", ")} of ${on} reads ${listOf(reads)}${more}`;
		}),
		...(last ? ["the observers that emit come last"] : []),
		...(mark === ""
			? []
			: [`each name starts with ${JSON.stringify(mark)}, code ${mark.charCodeAt(0)}`]),
		...script.map(showOp)
	];
}

const LAYER = {
	flag: "events",
	title: (family) => `the ${family} events`,
	families: EVENT_FAMILIES,
	attempt: (lib, made, stats, family) =>
		new EventWorld(lib, made, stats, EVENT_FAMILIES[family].rules).play(),
	cutsOf,
	show
};

export const eventArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeEventFailure = (failure, options) => describeLayer(LAYER, failure, options);
