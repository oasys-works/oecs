/**
 * The world of the change layer: the engine and `change_model.mjs` side by side. Every
 * call goes to both, and every answer that a reader gets is compared at once.
 *
 * The world collects each kind of difference and goes on, so one fault hides no other.
 */
import {
	COLUMNS,
	DENSE,
	Ledger,
	NAMES,
	NEVER,
	PHASES,
	SHAPES,
	VALUED,
	isSparse,
	mainReason,
	matches,
	showQuery
} from "./change_model.mjs";
import { fillTable, layoutOf, movesOf, registerFill, wear } from "./moving.mjs";

const KERNELS_URL = new URL("./kernels.mjs", import.meta.url).href;
const STOP = new Error("the frame threw on purpose");
const LOOKS_IN_A_DISPATCH = 3;
const PASSES = [["spawn", "add", "over", "renew", "drop"], ["kill"], ["on", "off"]];
const VIEW_REASONS = [
	"a new component",
	"an enable",
	"a removal and an add in one flush",
	"a load"
];

export class World {
	constructor(lib, spec, stats, { log = null, workerUrl } = {}) {
		this.lib = lib;
		this.spec = spec;
		this.stats = stats;
		this.log = log;
		this.workerUrl = workerUrl;
		this.found = new Map();
		this.ledger = new Ledger({ tracked: spec.tracked });
		this.ids = new Map();
		this.keyOf = new Map();
		this.waiting = [];
		this.queued = [];
		this.passes = [];
		this.dispatch = 0;
		this.nested = 0;
		this.structurals = 0;
		this.reader = null;
		this.round = null;
		this.settle = null;
		this.frame = null;
		this.phase = null;
		this.inUpdate = false;
		const { systems, sets, observers, views } = spec;
		this.state = {
			systems: systems.map(() => ({ base: NEVER })),
			sets: sets.map(() => ({ bases: {}, asked: null, read: null, open: [], ran: [] })),
			observers: observers.map(() => ({
				base: NEVER,
				next: NEVER,
				from: 0,
				groups: new Map(),
				told: new Map()
			})),
			drains: {},
			views: views.map(() => ({ from: 0, shown: new Map() })),
			host: [NEVER, NEVER]
		};
		this.build();
	}

	// ── notes ───────────────────────────────────────────────────────────────
	differ(kind, message) {
		const old = this.found.get(kind);
		if (old !== undefined) old.count++;
		else {
			const where = this.frame === null ? "before the first frame" : `in frame ${this.frame.id}`;
			this.found.set(kind, { kind, message: `${where}, ${message}`, count: 1 });
		}
		this.log?.(`!! ${kind}: ${message}`);
	}

	missed(reader, whys, message) {
		const all = [...new Set(whys)].join(", ");
		this.differ(`${reader} missed ${mainReason(whys)}`, `${message} (${all})`);
	}

	extra(reader, message) {
		this.differ(`${reader} reported what nothing wrote`, message);
	}

	met(what) {
		this.stats.met[what] = (this.stats.met[what] ?? 0) + 1;
	}

	name(key) {
		return key === undefined ? "an entity that nobody made" : this.ledger.describe(key);
	}

	// ── the engine ──────────────────────────────────────────────────────────
	build() {
		const { lib, spec } = this;
		const readers = [];
		if (spec.observers.length > 0) readers.push(lib.observers());
		if (spec.views.length > 0) readers.push(lib.solid());
		if (spec.solidFirst) readers.reverse();
		if (spec.pool) readers.push(lib.workers());
		const ecs = lib.ECS.create({
			deterministic: true,
			fixedTimestep: 1,
			memory: {
				entities: spec.worn ? 2048 : 4096,
				columnCapacity: spec.capacity,
				maxBytes: 16 << 20,
				backing: spec.shared ? "shared" : "heap"
			},
			plugins: [this.watchRollbacks(), lib.snapshots(), ...readers]
		});
		this.ecs = ecs;
		this.def = {};
		for (const name of NAMES) {
			const options = isSparse(name) ? { name, storage: "sparse" } : { name };
			const schema = SHAPES[name].valued ? { x: "i32" } : {};
			this.def[name] = ecs.registerComponent(schema, options);
		}
		if (spec.moving) this.fill = registerFill(ecs);
		if (spec.moving && spec.worn) wear(lib, "changes", ecs);
		for (const name of spec.tracked) ecs.trackRows(this.def[name]);
		this.all = Object.fromEntries(COLUMNS.map((n) => [n, ecs.query(this.def[n])]));
		this.queries = spec.queries.map(({ all, none, any, disabled }) => {
			let q = ecs.query(...all.map((n) => this.def[n]));
			if (none.length > 0) q = q.not(...none.map((n) => this.def[n]));
			if (any.length > 0) q = q.or(...any.map((n) => this.def[n]));
			return disabled ? q.includeDisabled() : q;
		});
		this.sets = spec.sets.map((set, i) => {
			const handle = lib.systemSet(`set${i}`);
			ecs.configureSet(handle, { runIf: this.setConditions(set, i) });
			return handle;
		});
		if (spec.systems.some((s) => s.kind === "backend")) {
			ecs.attachBackend({ setLayout() {}, run: (handle, dt) => this.backend(handle, dt) });
		}
		for (const phase of PHASES) this.addPhase(phase);
		spec.observers.forEach((o, i) => this.observe(o, i));
		for (const op of spec.start) this.perform(op, "host");
		const addViews = () => spec.views.forEach((view, i) => this.addView(view, i));
		if (!spec.lateViews) addViews();
		// The queue drains at the head of the startup, and the flush comes after it.
		this.drain();
		ecs.startup();
		this.finishFlush();
		this.ledger.by = "the host";
		if (spec.lateViews) addViews();
	}

	/** The first plugin of the world, so it hears of a rollback before the readers do. */
	watchRollbacks() {
		const save = () => () => {
			this.rolledBack = true;
		};
		return { name: "oracle-rollbacks", install: (host) => (host.store.onTransact(save), {}) };
	}

	async attach() {
		if (this.spec.pool) {
			this.pool = await this.ecs.workers.attach({ count: 2, workerUrl: this.workerUrl });
		}
	}

	async close() {
		this.unroot?.forEach((end) => end());
		await this.pool?.detach();
		this.ecs.dispose();
	}

	throwAt(site, i) {
		if (!this.inUpdate || this.thrown) return;
		const { fail } = this.frame;
		if (fail === null || fail.site !== site || fail.i !== i) return;
		this.thrown = true;
		throw STOP;
	}

	condition(name, reads, evaluate) {
		return { name, reads: reads.map((n) => this.def[n]), evaluate };
	}

	gate(gate, base, where) {
		this.settlePasses();
		const got = this.look(gate.look, base, where, null);
		const open = gate.wants === "some" ? got > 0 : got === 0;
		this.met(open ? "a gate that opened" : "a gate that closed");
		return open;
	}

	/** Each phase starts with a system that never runs, so it moves no tick. Its condition
	 * tells the model where the frame is. */
	addPhase(phase) {
		const { ecs, lib, spec } = this;
		if (phase === "PRE_UPDATE") this.queue = lib.installHostCommands(ecs);
		const systems = spec.systems.map((s, i) => [s, i]).filter(([s]) => s.phase === phase);
		if (phase === "FIXED_UPDATE" && systems.length === 0) return;
		const system = ecs.registerSystem({ reads: [], writes: [], fn: () => {} });
		const runIf = this.condition(phase, [], () => {
			this.enterPhase(phase);
			return false;
		});
		ecs.addSystems(lib.SCHEDULE[phase], { system, runIf });
		for (const [s, i] of systems) this.addSystem(s, i);
	}

	addSystem(spec, i) {
		const { ecs, lib, def } = this;
		const { kind } = spec;
		const phase = lib.SCHEDULE[spec.phase];
		if (kind === "empty") {
			ecs.addSystems(phase, ecs.registerSystem({ reads: [], writes: [], fn: () => {} }));
			return;
		}
		const writes = spec.writes.map((n) => def[n]);
		const config = { reads: [], writes, exclusive: kind === "js" };
		if (kind === "js") config.fn = (ctx) => this.runSystem(i, ctx);
		if (kind === "backend") config.backendHandle = i;
		const runIf = [this.condition("skip", [], () => !spec.skips.includes(this.frame.id))];
		if (kind === "worker") {
			config.parallel = {
				kernel: { js: KERNELS_URL, export: "ageStepI32" },
				columns: writes.map((def) => [def, "x"]),
				minRows: 0,
				query: this.all[spec.writes[0]]
			};
			config.fn = () =>
				this.differ("the pool ran the plain body", `system ${i} ran its plain body`);
			runIf.push(this.condition("pass", [], () => this.passes.push(i) > 0));
		}
		if (spec.gate !== null) {
			const reads = spec.gate.look.names;
			runIf.push(
				this.condition("gate", reads, () => {
					this.throwAt("condition", i);
					return this.gate(spec.gate, this.state.systems[i].base, "a run condition");
				})
			);
		}
		const entry = { system: ecs.registerSystem(config), runIf };
		if (spec.sets.length > 0) entry.set = spec.sets.map((s) => this.sets[s]);
		ecs.addSystems(phase, entry);
		if (spec.renames) {
			// The caller uses its list again for something else.
			writes.splice(0, writes.length, this.def[spec.writes[0] === "A" ? "B" : "A"]);
			this.met("a list that the caller changed");
		}
	}

	// ── sets ────────────────────────────────────────────────────────────────
	setConditions({ gate, every, changedFirst }, i) {
		const changed = this.condition("changed", gate.look.names, () => {
			const base = this.asked(i).shift();
			this.state.sets[i].now = base;
			if (base === undefined) {
				this.differ("the looks of a set", `set ${i} read its conditions again`);
				return false;
			}
			return this.gate(gate, base, "a set condition");
		});
		const beat = this.lib.runEveryNTicks(every);
		const list = every === 1 ? [changed] : changedFirst ? [changed, beat] : [beat, changed];
		const last = list.pop();
		// All members share the time at which the conditions were read.
		const evaluate = (ctx) => {
			if (!last.evaluate(ctx)) return false;
			this.state.sets[i].read ??= this.base();
			this.opened(i);
			return true;
		};
		return [...list, { ...last, evaluate }];
	}

	/** The clocks that the first member of a set still has to ask for: one for each clock
	 * that a member in this phase has. */
	asked(s) {
		const set = this.state.sets[s];
		if (set.asked === null) {
			const { systems } = this.spec;
			const here = systems
				.map((_, i) => i)
				.filter((i) => {
					const { phase, sets } = systems[i];
					return phase === this.phase && sets.includes(s);
				});
			set.asked = [...new Set(here.map((i) => set.bases[i] ?? NEVER))];
			if (set.asked.length > 1) this.met("members with a clock of their own");
		}
		return set.asked;
	}

	/** The set lets each member with this clock run. When the beat comes first and is the
	 * only condition that says no, no clock gets here. */
	opened(s) {
		this.state.sets[s].open.push(this.state.sets[s].now);
	}

	lets(s, i) {
		const { open, bases } = this.state.sets[s];
		return open.includes(bases[i] ?? NEVER);
	}

	/** After a phase: each clock was asked for, and each member that nothing holds ran. */
	checkSets() {
		const { sets } = this.state;
		sets.forEach(({ asked }, s) => {
			if (asked !== null && asked.length > 0)
				this.differ("the looks of a set", `set ${s} left out the clock of a member`);
		});
		if (this.thrown) return;
		this.spec.systems.forEach((system, i) => {
			const held = system.gate !== null || system.skips.includes(this.frame.id);
			if (system.phase !== this.phase || system.kind !== "js" || held) return;
			if (system.sets.length === 0 || system.sets.some((s) => sets[s].ran.includes(i))) return;
			if (system.sets.every((s) => this.lets(s, i)))
				this.differ("a member of a set", `system ${i} did not run, and its sets let it`);
		});
	}

	/** A member that ran has seen what the look of each of its sets saw. */
	memberRan(i) {
		for (const s of this.spec.systems[i].sets) {
			this.state.sets[s].bases[i] = this.state.sets[s].read;
			this.state.sets[s].ran.push(i);
		}
	}

	base(run) {
		this.ledger.now();
		return this.ledger.base(this.spec.queries, run);
	}

	// ── systems ─────────────────────────────────────────────────────────────
	runSystem(i, ctx) {
		const spec = this.spec.systems[i];
		const state = this.state.systems[i];
		this.settlePasses();
		this.ledger.by = `system ${i}`;
		for (const s of spec.sets) {
			if (!this.lets(s, i))
				this.differ("a member of a set", `system ${i} ran, and set ${s} holds it back`);
		}
		const run = { heard: null, by: `system ${i}` };
		this.reader = run;
		if (!this.frame.fail?.late) this.throwAt("system", i);
		for (const step of spec.order) {
			if (step === "look") {
				for (const look of spec.looks) this.look(look, state.base, "a system", ctx);
			} else {
				for (const op of spec.ops[this.frame.id] ?? []) this.perform(op, "system", ctx);
			}
		}
		this.throwAt("system", i);
		this.reader = null;
		state.base = this.base(run);
		this.memberRan(i);
	}

	/** A pass over whole columns. It tells the engine nothing. The declared writes of the
	 * system say what it can have written. */
	backend(i, dt) {
		const [name] = this.spec.systems[i].writes;
		this.settlePasses();
		this.all[name].forEachArchetype((arch) => {
			const x = arch.getColumnRead(this.def[name], "x");
			for (let row = 0; row < arch.entityCount; row++) x[row] += dt;
		});
		this.passed(i, "a backend pass", dt);
	}

	passed(i, why, dt) {
		const { ledger, spec } = this;
		const { writes } = spec.systems[i];
		ledger.by = `system ${i}`;
		// A worker pass has a query, and it counts as a write of the rows of that query.
		const needs = why === "a worker pass" ? [writes[0]] : [];
		const keys = [...ledger.live.keys()].filter((k) => {
			const { off, held } = ledger.live.get(k);
			return !off && needs.every((n) => held.has(n)) && writes.some((n) => held.has(n));
		});
		const groups = new Set(keys.map((k) => ledger.group(ledger.live.get(k))));
		ledger.pass(keys, groups, writes, why, dt);
		this.state.systems[i].base = this.base();
		if (keys.length > 0) this.met(why);
	}

	/** The pool runs with no call into this thread, so its pass counts here, before the
	 * next thing that this thread sees. */
	settlePasses() {
		const dt = this.phase === "FIXED_UPDATE" ? 1 : this.frame?.dt;
		for (const i of this.passes.splice(0)) this.passed(i, "a worker pass", dt);
	}

	// ── a flush ─────────────────────────────────────────────────────────────
	enterPhase(phase) {
		this.settlePasses();
		if (this.phase !== null) {
			this.finishFlush();
			this.flushed = true;
			if (phase === "FIXED_UPDATE") this.met("a second fixed step");
		}
		if (this.phase !== null) this.checkSets();
		for (const set of this.state.sets) {
			set.asked = null;
			set.read = null;
			set.open = [];
			set.ran = [];
		}
		this.phase = phase;
		if (phase === "PRE_UPDATE") this.drain();
	}

	/** The queue ran just now. A write lands at once, and the rest waits for the flush. */
	drain() {
		this.ledger.by = "a command";
		for (const w of this.queued.splice(0)) {
			if (w.op !== "set") this.waiting.push({ ...w, from: "the queue" });
			else if (this.ledger.live.get(w.key)?.held.has(w.name)) {
				this.ledger.write(w.key, w.name, "queue.setField", { value: w.value });
			}
		}
	}

	beginRound() {
		const { ledger, spec } = this;
		const kinds = PASSES.find((ops) => this.waiting.some((w) => ops.includes(w.op)));
		const batch = this.waiting.filter((w) => kinds.includes(w.op));
		this.waiting = this.waiting.filter((w) => !kinds.includes(w.op));
		const expected = new Set();
		const tell = (hook, key, names) =>
			spec.observers.forEach((o, i) => {
				if (o.hooks.includes(hook) && names.includes(o.name)) expected.add(`${i} ${hook} ${key}`);
			});
		ledger.by = "a command";
		for (const last of [false, true]) {
			for (const w of batch) {
				ledger.from = w.from;
				if ((w.op === "drop") === last) this.land(w, tell);
			}
		}
		ledger.from = null;
		ledger.now();
		this.dispatch++;
		this.round = expected;
	}

	land({ op, key, names, values }, tell) {
		const { ledger } = this;
		if (op === "spawn") {
			ledger.spawn(key, names, values, true);
			tell("onAdd", key, names);
		} else if (op === "add" || op === "over") {
			tell("onAdd", key, ledger.add(key, names, values, "commands.add", true));
		} else if (op === "renew") {
			ledger.renew(key, names[0], values[0]);
			tell("onAdd", key, names);
			tell("onRemove", key, names);
		} else if (op === "drop") tell("onRemove", key, ledger.drop(key, names, true));
		else {
			const held = [...ledger.live.get(key).held];
			if (op === "kill") {
				ledger.kill(key);
				tell("onRemove", key, held);
			} else if (this.toggle(key, op === "off")) {
				tell(op === "off" ? "onDisable" : "onEnable", key, held);
				if (op === "off") this.met("a disabled entity");
			}
		}
	}

	toggle(key, off) {
		const changed = this.ledger.toggle(key, off);
		if (changed && !off) this.met("an enable");
		return changed;
	}

	finishRound() {
		for (const call of this.round ?? []) {
			const [o, hook, key] = call.split(" ");
			const message = `observer ${o} got no ${hook} for ${this.name(+key)}`;
			this.differ(`a structural observer missed ${hook}`, message);
		}
		this.round = null;
	}

	finishFlush() {
		for (;;) {
			this.finishRound();
			if (this.waiting.length === 0) return;
			this.beginRound();
		}
	}

	structural(o, hook, id, ctx) {
		this.settlePasses();
		if (this.settle !== null && this.nested === 0) this.endSettle();
		const key = this.keyOf.get(id);
		while (!this.round?.delete(`${o} ${hook} ${key}`)) {
			this.finishRound();
			if (this.waiting.length === 0) {
				const message = `observer ${o} got ${hook} for ${this.name(key)}`;
				this.differ(`a structural observer got an odd ${hook}`, message);
				return;
			}
			this.beginRound();
		}
		this.met("a structural call");
		this.structurals++;
		this.body(o, ctx, "observer", "callback");
	}

	/** The callbacks of one dispatch are one run, and they share its baseline. */
	body(o, ctx, who, site) {
		const spec = this.spec.observers[o];
		const state = this.state.observers[o];
		if (state.dispatch !== this.dispatch) {
			Object.assign(state, { base: state.next, dispatch: this.dispatch, calls: 0, broken: false });
			state.run = { heard: null, by: `${who} ${o}` };
		}
		this.ledger.by = `${who} ${o}`;
		const outer = this.reader;
		this.reader = state.run;
		const few = state.calls++ < LOOKS_IN_A_DISPATCH;
		const looks = () => {
			for (const look of few ? spec.looks : []) this.look(look, state.base, "an observer", ctx);
		};
		if (spec.lookFirst) looks();
		const frame = this.frame?.id;
		if (spec.ops[frame] !== undefined && state.acted !== frame) {
			state.acted = frame;
			for (const op of spec.ops[frame]) this.perform(op, who, ctx);
		}
		if (!spec.lookFirst) looks();
		try {
			this.throwAt(site, o);
		} catch (error) {
			this.faulted = true;
			state.broken = true;
			throw error;
		} finally {
			this.reader = outer;
			state.next = state.broken ? state.base : this.base(state.run);
		}
	}

	// ── the end of an update ────────────────────────────────────────────────
	enterSettle() {
		if (this.settle !== null) return;
		this.settlePasses();
		this.finishFlush();
		this.phase = "settle";
		this.flushed = true;
		this.dispatch++;
		const { ledger, spec, state } = this;
		const t = ledger.now();
		this.settle = {
			t,
			drains: {},
			ended: false,
			before: null,
			shut: Infinity,
			owed: spec.observers.map((o, i) => this.owed(o, state.observers[i], i)),
			groups: spec.observers.map(() => new Map()),
			told: spec.observers.map(() => new Map())
		};
		ledger.now();
	}

	/** What the coming dispatch must report to an `onSet` observer. */
	owed({ name, grain }, { told, from }, o) {
		const owed = new Map();
		if (grain === null) return owed;
		const { ledger, state } = this;
		for (const [key, e] of ledger.live) {
			if (e.off || !e.held.has(name)) continue;
			const entity = grain === "entity";
			const since = Math.max(told.get(key) ?? 0, entity ? (state.drains[name] ?? 0) : from);
			const list = (entity ? e.records[name] : e.changes[name]) ?? [];
			const whys = list.filter((c) => c.t > since && c.by !== `onSet ${o}`).map(({ why }) => why);
			if (entity && whys.length === 0 && e.ghosts?.[name]?.sure > since) {
				whys.push("a write before a removal and an add");
			}
			if (whys.length === 0) continue;
			const spot = entity ? key : ledger.group(e);
			owed.set(spot, { key, whys: [...(owed.get(spot)?.whys ?? []), ...whys] });
		}
		return owed;
	}

	onSetGroup(o, arch, ctx) {
		this.enterSettle();
		const { ledger, settle } = this;
		const { name } = this.spec.observers[o];
		const state = this.state.observers[o];
		const reader = "onSet with archetype grain";
		ledger.now();
		if (settle.ended) this.differ(`${reader} after the last flush`, `observer ${o} on ${name}`);
		if (arch.entityCount === 0) {
			const kind = `${reader} got an archetype with no enabled entity`;
			this.differ(kind, `observer ${o} on ${name}`);
			return;
		}
		const first = ledger.live.get(this.keyOf.get(arch.entityIds[0]));
		if (first === undefined) {
			this.differ(
				`${reader} got an archetype of the dead`,
				`observer ${o} got ${arch.entityIds[0]}`
			);
			return;
		}
		const group = ledger.group(first);
		const from = settle.groups[o].get(group) ?? Math.max(state.from, state.groups.get(group) ?? 0);
		const counts = (s) => s.by !== `onSet ${o}` || s.t > settle.t;
		if (!ledger.stamped(group, [name], from, counts)) {
			this.extra(reader, `observer ${o} on ${name} got the group ${group}`);
		}
		settle.owed[o].delete(group);
		settle.groups[o].set(group, ledger.clock);
		const keys = this.members(arch, group, { all: [name], none: [], any: [] }, reader);
		for (const key of keys) settle.told[o].set(key, ledger.clock);
		this.met("an archetype report");
		this.body(o, ctx, "onSet", "onSet");
	}

	entityReader(name) {
		return `onSet with entity grain${isSparse(name) ? " on a sparse component" : ""}`;
	}

	onSetEntity(o, id, ctx) {
		this.enterSettle();
		const { ledger, settle, state } = this;
		const { name } = this.spec.observers[o];
		const reader = this.entityReader(name);
		settle.drains[name] ??= ledger.now();
		ledger.now();
		const key = this.keyOf.get(id);
		const e = ledger.live.get(key);
		const what = `observer ${o} on ${name} got ${this.name(key)}`;
		if (settle.ended) this.differ(`${reader} after the last flush`, what);
		if (e === undefined || e.off || !e.held.has(name)) {
			this.differ(`${reader} got an entity that a query hides`, what);
		} else if (settle.told[o].has(key)) this.differ(`${reader} got an entity twice`, what);
		else {
			const since = state.drains[name] ?? 0;
			const news = (e.records[name] ?? []).some((r) => r.t > since) || e.ghosts?.[name]?.t > since;
			if (!news) this.extra(reader, what);
		}
		settle.owed[o].delete(key);
		settle.told[o].set(key, ledger.clock);
		this.met("an entity report");
		this.body(o, ctx, "onSet", "onSet");
	}

	/** All `onSet` observers ran. What they queued lands now, and it is news for the next
	 * update. */
	endSettle() {
		this.enterSettle();
		const { settle, spec, state } = this;
		if (settle.ended) return;
		settle.ended = true;
		this.dispatch++;
		spec.observers.forEach(({ name, grain }, o) => {
			const entity = grain === "entity";
			const reader = entity ? this.entityReader(name) : "onSet with archetype grain";
			for (const [spot, { key, whys }] of settle.owed[o]) {
				const what = `${entity ? "" : `the group ${spot} with `}${this.name(key)}`;
				this.missed(reader, whys, `observer ${o} on ${name} got no call for ${what}`);
			}
			const { groups, told } = settle;
			Object.assign(state.observers[o], { from: settle.t, groups: groups[o], told: told[o] });
		});
		for (const { name, grain } of spec.observers) {
			if (grain === "entity") state.drains[name] = settle.drains[name] ?? settle.t;
		}
		if (this.waiting.length > 0) this.met("a command that onSet left for the last flush");
	}

	finishSettle(threw) {
		this.endSettle();
		const { settle, state } = this;
		if (threw) {
			if (this.faulted) this.finishRound();
			this.catchUp();
			this.settle = null;
			return;
		}
		this.finishFlush();
		if (!this.rolledBack) this.checkViews();
		for (const view of state.views)
			Object.assign(view, { from: settle.t, loose: false, caught: null });
		this.settle = null;
	}

	observe(spec, o) {
		const { def, ecs } = this;
		const list = (names) => names.map((n) => def[n]);
		const access = { exclusive: true, reads: list(spec.reads), writes: list(spec.writes) };
		const config = { access };
		for (const hook of spec.hooks) config[hook] = (id, ctx) => this.structural(o, hook, id, ctx);
		if (spec.grain === "entity") {
			config.granularity = "entity";
			config.onSet = (id, ctx) => this.onSetEntity(o, id, ctx);
		} else if (spec.grain === "archetype") {
			config.onSet = (arch, ctx) => this.onSetGroup(o, arch, ctx);
		}
		ecs.observe(def[spec.name], config);
	}

	// ── Solid ───────────────────────────────────────────────────────────────
	addView({ name, grain }, v) {
		const { createRoot, createEffect } = this.lib.reactive;
		const project = (row) => {
			this.project(v, row.eid);
			return row.field("x");
		};
		this.views ??= [];
		this.views[v] = this.ecs.solid.component(this.def[name], project, { granularity: grain });
		this.state.views[v] = { from: this.ledger.now(), shown: this.shown(v) };
		createRoot((end) => {
			(this.unroot ??= []).push(end);
			createEffect(() => {
				const view = this.views[v];
				for (const id of view.keys()) view.cell(id)();
				this.effect(v);
			});
		});
	}

	effect(v) {
		const ops = this.spec.views[v].ops[this.frame?.id];
		const state = this.state.views[v];
		if (this.settle === null || ops === undefined || state.acted === this.frame.id) return;
		state.acted = this.frame.id;
		// A write in an effect comes after the publish, so the next one shows it.
		if (this.ledger.trail === null) {
			this.ledger.trail = [];
			this.settle.shut = this.ledger.clock;
			this.settle.before = new Map([...this.ledger.live].map(([k, e]) => [k, { ...e.values }]));
		}
		this.ledger.by = `effect ${v}`;
		this.met("a write in an effect");
		for (const op of ops) this.perform(op, "effect");
	}

	project(v, id) {
		if (!this.inUpdate || this.rolledBack) return;
		this.endSettle();
		this.finishFlush();
		const { ledger } = this;
		const { name, grain } = this.spec.views[v];
		const { from, loose } = this.state.views[v];
		const key = this.keyOf.get(id);
		const e = ledger.live.get(key);
		const news =
			e !== undefined &&
			(grain === "archetype"
				? ledger.stamped(ledger.group(e), [name], from)
				: this.told(e, name, from));
		if (news || loose) return;
		this.extra(`a Solid view with ${grain} grain`, `view ${v} on ${name} got ${this.name(key)}`);
	}

	/** Whether a view with entity grain must publish the entity. */
	told(e, name, from, to = Infinity) {
		return (
			(e.records[name] ?? []).some((r) => r.t > from && r.t <= to) ||
			(e.changes[name] ?? []).some(
				(c) => c.t > from && c.t <= to && VIEW_REASONS.includes(c.why)
			) ||
			e.ghosts?.[name]?.t > from
		);
	}

	shown(v) {
		const view = this.views[v];
		return new Map(view.keys().map((id) => [this.keyOf.get(id), view.cell(id)()]));
	}

	/** No rule says whether a view publishes in an update that threw. A value that it shows
	 * already is told, and it owes each other one to the next update. */
	catchUp() {
		const { ledger } = this;
		this.spec.views.forEach(({ name }, v) => {
			const state = this.state.views[v];
			const caught = new Map(state.caught);
			for (const [key, value] of this.shown(v)) {
				if (ledger.live.get(key)?.values[name] === value)
					caught.set(key, { t: ledger.clock, value });
			}
			Object.assign(state, { caught, loose: true });
		});
	}

	/** A view shows what the world has when the update ends. */
	checkViews() {
		const { ledger, settle } = this;
		this.spec.views.forEach(({ name, grain }, v) => {
			const reader = `a Solid view with ${grain} grain`;
			const state = this.state.views[v];
			const shown = this.shown(v);
			for (const [key, e] of ledger.live) {
				if (e.off || !e.held.has(name)) continue;
				const got = shown.get(key);
				const allowed = [e.values[name]];
				if (settle.before !== null) allowed.push(settle.before.get(key)?.[name]);
				for (const [who, n, value] of ledger.trail ?? [])
					if (who === e && n === name) allowed.push(value);
				const held = state.caught?.get(key) ?? { t: state.from, value: state.shown.get(key) };
				if (grain === "entity" && !this.told(e, name, held.t, settle.shut))
					allowed.push(held.value);
				if (allowed.includes(got)) continue;
				const last = (e.changes[name] ?? []).at(-1);
				const by = (last?.by ?? "nobody")
					.replace(/ \d+$/, "")
					.replace("onSet", "an onSet observer");
				const message = `view ${v} on ${name} shows ${got} for ${this.name(key)}, want ${e.values[name]}`;
				this.missed(`${reader}, with a last write by ${by},`, [last?.why], message);
			}
			for (const key of shown.keys()) {
				const e = ledger.live.get(key);
				if (e !== undefined && !e.off && e.held.has(name)) continue;
				this.differ(`${reader} kept an entity`, `view ${v} on ${name} shows ${this.name(key)}`);
			}
			state.shown = shown;
		});
		ledger.trail = null;
	}

	/** After a load or a rollback, no value of the lost time stays in a view. */
	checkResync(what, isLoad) {
		this.spec.views.forEach(({ name, grain }, v) => {
			const state = this.state.views[v];
			const shown = this.shown(v);
			for (const [key, e] of this.ledger.live) {
				if (e.off || !e.held.has(name)) continue;
				const got = shown.get(key);
				if (got === e.values[name] || (!isLoad && got === state.shown.get(key))) continue;
				const message = `view ${v} on ${name} shows ${got} for ${this.name(key)}, want ${e.values[name]}`;
				this.differ(`a Solid view with ${grain} grain after ${what}`, message);
			}
			state.shown = shown;
			// The view can publish once more what the load or the lost frame told it.
			Object.assign(state, { loose: true, caught: null });
			if (isLoad) state.from = this.ledger.clock;
		});
	}

	// ── a reader ────────────────────────────────────────────────────────────
	/** The keys of the rows that a reader gets, compared with the whole group. */
	members(arch, group, query, reader) {
		const { live } = this.ledger;
		const got = [];
		for (let i = 0; i < arch.entityCount; i++) got.push(this.keyOf.get(arch.entityIds[i]));
		const want = [...live.keys()].filter((k) => {
			const e = live.get(k);
			return this.ledger.group(e) === group && matches(query, e);
		});
		if (got.length !== want.length || want.some((k) => !got.includes(k))) {
			this.differ(`the rows of ${reader}`, `the group ${group} gave ${got}, want ${want}`);
		}
		return got;
	}

	/** Gives the number of the groups or the entities that the reader got. */
	look({ walk, at, names }, base, where, ctx) {
		const { ledger, def, spec } = this;
		const query = spec.queries[at];
		const q = this.queries[at];
		this.stats.looks++;
		if (walk === "sparseChanged") {
			const got = [...ledger.live.keys()].filter(
				(k) => !ledger.live.get(k).off && ctx.sparseChanged(def.S, this.ids.get(k))
			);
			const want = ledger.rows({ all: ["S"], none: [], any: [] }, "S", base);
			return this.compareRows(`ctx.sparseChanged in ${where}`, got, want, "S");
		}
		if (walk === "rows" || walk === "changed rows") {
			const [name] = names;
			const got = [];
			(walk === "rows" ? q : q.changed(def[name])).forEachColumns((cols, count) => {
				const ticks = cols.ticksRead(def[name]);
				for (let i = 0; i < count; i++) {
					if (ticks[i] > cols.since) got.push(this.keyOf.get(cols.arch.entityIds[i]));
				}
			});
			const reader = `the row ticks${walk === "rows" ? "" : " behind changed()"} in ${where}`;
			return this.compareRows(reader, got, ledger.rows(query, name, base), name);
		}
		const got = new Set();
		const reader = `changed() in ${where}`;
		const call = `${showQuery(query)}.changed(${names.join(", ")})`;
		const see = (arch) => {
			if (arch.entityCount === 0) {
				this.differ(`an empty visit of ${reader}`, `${call} gave an archetype with no rows`);
				return;
			}
			const e = ledger.live.get(this.keyOf.get(arch.entityIds[0]));
			const group = e === undefined ? "?" : ledger.group(e);
			this.members(arch, group, query, reader);
			got.add(group);
		};
		const changed = q.changed(...names.map((n) => def[n]));
		if (walk === "forEachArchetype") changed.forEachArchetype(see);
		else {
			changed.forEachColumns((cols, count) => {
				if (cols.arch.entityCount !== count)
					this.differ(`the count of ${reader}`, `${call}: ${count}`);
				see(cols.arch);
			});
		}
		const { must, may } = ledger.groups(query, at, names, base);
		for (const [group, news] of must) {
			if (got.has(group)) continue;
			const whys = news.flatMap((n) => n.whys);
			const what = `${call} left out the group ${group} with ${this.name(news[0].key)}`;
			this.missed(reader, whys, what);
		}
		for (const group of got)
			if (!may.has(group)) this.extra(reader, `${call} gave the group ${group}`);
		return got.size;
	}

	compareRows(reader, got, { must, may }, name) {
		for (const [key, whys] of must) {
			if (!got.includes(key)) this.missed(reader, whys, `no ${name} of ${this.name(key)}`);
		}
		for (const key of got)
			if (!may.has(key)) this.extra(reader, `it gave ${name} of ${this.name(key)}`);
		return got.length;
	}

	// ── a writer ────────────────────────────────────────────────────────────
	pending() {
		return [...this.waiting, ...this.queued];
	}

	busy(key) {
		return this.pending().some((w) => w.key === key && w.op !== "set");
	}

	/** A write to a component that a waiting command brings is refused. */
	comes(key, name) {
		return this.pending().some((w) => w.key === key && w.names?.includes(name));
	}

	/** An add that brings a component back before its earlier write was reported. It has a
	 * family of its own. */
	returns(e, name) {
		const since = this.state.drains[name] ?? 0;
		return e.ghosts?.[name]?.t > since || (e.held.has(name) && e.records[name]?.at(-1)?.t > since);
	}

	choose(op, fits) {
		const { live } = this.ledger;
		const keys = [...live.keys()].filter((k) => fits(live.get(k), k)).sort((a, b) => a - b);
		return keys.length === 0 ? null : keys[op.key % keys.length];
	}

	perform(op, who, ctx) {
		const { ledger } = this;
		this.stats.ops++;
		this.log?.(`${ledger.by}: ${JSON.stringify(op)}`);
		if (who === "observer" || who === "onSet") this.met("a write in an observer");
		if (op.op === "set") {
			const key = this.choose(op, (e, k) => e.held.has(op.name) && !this.comes(k, op.name));
			if (key !== null) this.write(key, op.name, op.how, who, ctx);
		} else if (op.op === "sweep") {
			const keys = ledger.holders(op.name).filter((k) => !this.comes(k, op.name));
			keys.forEach((k, i) => i % op.step === 0 && this.write(k, op.name, op.how, who, ctx));
			if (keys.length > 64 * op.step) this.met("a long list of entities");
		} else if (op.op === "mut") this.mut(op, ctx);
		else if (op.op === "mark") {
			const key = this.choose(op, (e) => e.held.has(op.name));
			if (key === null) return;
			ctx.markChanged(this.ids.get(key), this.def[op.name]);
			ledger.mark(key, op.name);
		} else if (op.op === "flush") {
			const { by } = ledger;
			const { reader, structurals } = this;
			const start = ledger.clock;
			const foreign = this.waiting.some(({ from }) => from !== reader?.by);
			this.nested++;
			(ctx ?? this.ecs).flush();
			this.nested--;
			this.flushed = true;
			this.finishFlush();
			if (reader !== null && (foreign || this.structurals > structurals)) {
				reader.heard ??= start;
				this.met("the work of others in the flush of a reader");
			}
			ledger.by = by;
		} else if (op.op === "spawn") this.spawn(op, ctx);
		else if (op.op.startsWith("batch")) this.batch(op);
		else this.structure(op, ctx);
	}

	write(key, name, how, who, ctx) {
		const { ledger } = this;
		const def = this.def[name];
		const id = this.ids.get(key);
		const on = ctx ?? this.ecs;
		const value = ++ledger.value;
		if (ledger.live.get(key).off) this.met("a write to a disabled entity");
		if (how === "queue" && who === "host") {
			this.queue.setField(id, def, "x", value);
			this.queued.push({ op: "set", key, name, value });
			return;
		}
		if (how === "ref" && (ctx === undefined || isSparse(name))) how = "cursor";
		if (how === "updateField") on.updateField(id, def, "x", () => value);
		else if (how === "cursor") on.cursor(def).at(id).x = value;
		else if (how === "ref") on.ref(def, id).x = value;
		else on.setField(id, def, "x", value);
		ledger.write(key, name, how === "cursor" ? "a cursor" : how, { value });
	}

	mut({ name, mode: wanted, step, flushFor }, ctx) {
		const { ledger, spec } = this;
		const def = this.def[name];
		let mode = wanted;
		if (mode === "mark" && ctx === undefined) mode = "ticks";
		if (!spec.tracked.includes(name)) {
			mode = { ticks: "raw", mark: "raw", idleTicks: "idle" }[mode] ?? mode;
		}
		const idle = mode.startsWith("idle");
		const why = mode === "ticks" || mode === "idleTicks" ? "ticksMut" : "cols.mut";
		const groups = [];
		const rows = [];
		this.all[name].forEachColumns((cols, count) => {
			if (flushFor !== undefined && groups.length === 0) this.flushInLoop(name, flushFor, ctx);
			const ticks = why === "ticksMut" ? cols.ticksMut(def) : null;
			const x = mode === "idleTicks" ? null : cols.mut(def).x;
			groups.push(ledger.group(ledger.live.get(this.keyOf.get(cols.arch.entityIds[0]))));
			for (let i = 0; !idle && i < count; i += step) {
				if (this.comes(this.keyOf.get(cols.arch.entityIds[i]), name)) continue;
				const value = ++ledger.value;
				x[i] = value;
				if (ticks !== null) ticks[i] = cols.tick;
				rows.push([this.keyOf.get(cols.arch.entityIds[i]), value]);
			}
		});
		ledger.touch(groups, name, why);
		for (const [key, value] of rows) {
			if (mode === "mark") ctx.markChanged(this.ids.get(key), def);
			ledger.write(key, name, why, { value, record: mode !== "raw" });
		}
	}

	/** Moves an entity that the loop does not walk, so observers run before the loop takes
	 * its columns. */
	flushInLoop(name, near, ctx) {
		if (this.waiting.length > 0) return;
		const tag = name === "T" ? "D" : "T";
		const op = near % 2 === 0 ? "drop" : "add";
		this.perform({ op, key: near, names: [tag], how: "commands", apart: name }, "system", ctx);
		if (this.waiting.length === 0) return;
		this.perform({ op: "flush" }, "system", ctx);
		this.met("a flush in a loop");
	}

	values(names) {
		return names.map((n) => (VALUED.includes(n) ? ++this.ledger.value : undefined));
	}

	items(names, values) {
		return names.map((n, i) => (VALUED.includes(n) ? this.def[n]({ x: values[i] }) : this.def[n]));
	}

	entries(names, values) {
		const fields = (n, i) => (VALUED.includes(n) ? { x: values[i] } : {});
		return names.map((n, i) => this.lib.spawnEntry(this.def[n], fields(n, i)));
	}

	born(key, id) {
		this.ids.set(key, id);
		this.keyOf.set(id, key);
	}

	spawn({ keys, names, how }, ctx) {
		const { ecs, ledger } = this;
		if (keys.some((k) => ledger.used.has(k))) return;
		const values = this.values(names);
		const items = this.items(names, values);
		for (const key of keys) ledger.used.add(key);
		if (how === "commands" || how === "queue") {
			for (const key of keys) {
				const list = how === "queue" ? this.queued : this.waiting;
				list.push({ op: "spawn", key, names, values, from: ledger.by });
				const named = (id) => this.born(key, id);
				if (how === "queue") this.queue.spawn(this.entries(names, values), named);
				else named(ctx.commands.spawn(...items));
			}
			return;
		}
		if (how === "now") this.born(keys[0], ecs.spawnBundle(...items));
		else {
			const template = ecs.template(...items);
			const made = how === "many" ? ecs.spawnMany(template, keys.length) : [ecs.spawn(template)];
			made.forEach((id, i) => this.born(keys[i], id));
		}
		for (const key of keys) ledger.spawn(key, names, values);
	}

	batch({ op, key: salt, name }) {
		const { ecs, ledger, spec } = this;
		const { live } = ledger;
		const adds = op === "batchAdd";
		const groupOf = (k) => ledger.group(live.get(k));
		const inGroup = (group) => [...live.keys()].filter((k) => groupOf(k) === group);
		const key = this.choose({ key: salt }, (e) => {
			if (e.held.has(name) === adds || !COLUMNS.some((n) => e.held.has(n))) return false;
			const group = ledger.group(e);
			const target = DENSE.filter((n) => (n === name ? adds : group.includes(n))).join("");
			// A batch call refuses a group with a disabled entity.
			if (inGroup(target).some((k) => live.get(k).off)) return false;
			return inGroup(group).every((k) => {
				const other = live.get(k);
				return !other.off && !this.busy(k) && (spec.returns || !adds || !this.returns(other, name));
			});
		});
		if (key === null) return;
		const keys = inGroup(groupOf(key));
		const id = this.ids.get(key);
		const column = COLUMNS.find((n) => live.get(key).held.has(n));
		let arch = null;
		this.all[column].forEachArchetype((a) => {
			for (let i = 0; i < a.entityCount; i++) if (a.entityIds[i] === id) arch = a.id;
		});
		const values = this.values([name]);
		if (adds) {
			const fields = VALUED.includes(name) ? [{ x: values[0] }] : [];
			ecs.batchAddComponent(arch, this.def[name], ...fields);
			for (const k of keys) ledger.add(k, [name], values, "batchAddComponent", false);
		} else {
			ecs.batchRemoveComponent(arch, this.def[name]);
			for (const k of keys) ledger.drop(k, [name], false);
		}
	}

	/** A call that changes one entity, at once or through the commands or the queue. */
	structure(op, ctx) {
		const { ecs, ledger, def, spec, ids } = this;
		let { names = op.name === undefined ? [] : [op.name] } = op;
		const set = (k, n) => this.queued.some((w) => w.op === "set" && w.key === k && w.name === n);
		const old = (e, n, k) => !spec.returns && (this.returns(e, n) || set(k, n));
		const fits = {
			add: (e, k) => names.every((n) => !e.held.has(n) && !old(e, n, k)),
			over: (e, k) =>
				names.some((n) => e.held.has(n) && VALUED.includes(n)) &&
				!names.some((n) => !e.held.has(n) && old(e, n, k)),
			renew: (e, k) => e.held.has(op.name) && !old(e, op.name, k),
			drop: (e) => names.some((n) => e.held.has(n)),
			on: (e) => e.off !== (op.idle === true),
			off: () => true,
			kill: () => true
		}[op.op];
		const key = this.choose(
			op,
			(e, k) => fits(e, k) && !this.busy(k) && !(op.apart !== undefined && e.held.has(op.apart))
		);
		if (key === null) return;
		const id = ids.get(key);
		const { held } = ledger.live.get(key);
		if (op.idle) this.met("an enable of an enabled entity");
		if (op.op === "over") {
			this.met("an overwrite");
			// The docs say that a view does not hear of a host move. It hears of a write.
			if (op.how === "now" && spec.views.length > 0) names = names.filter((n) => held.has(n));
		}
		if (op.op === "renew") {
			if (op.written) this.write(key, op.name, "setField", "system", ctx);
			this.met("a removal and an add");
		}
		const values = this.values(names);
		const made = this.items(names, values);
		if (op.how === "addSparse") {
			names.forEach((n, i) => ctx.addSparse(id, def[n], { x: values[i] }));
			ledger.add(key, names, values, "addSparse", false);
			return;
		}
		if (op.how === "now") {
			if (op.op === "drop" || op.op === "renew") {
				if (names.length > 1) ecs.removeComponents(id, ...names.map((n) => def[n]));
				else ecs.removeComponent(id, def[names[0]]);
				ledger.drop(key, names, false);
			}
			if (["add", "over", "renew"].includes(op.op)) {
				if (made.length > 1) ecs.addComponents(id, ...made);
				else ecs.addComponent(id, made[0]);
				const call = made.length > 1 ? "addComponents" : "addComponent";
				ledger.add(key, names, values, call, false);
			} else if (op.op === "kill") {
				ecs.despawn(id);
				ledger.kill(key);
			} else if (op.op === "off" || op.op === "on") {
				if (op.op === "off") ecs.disable(id);
				else ecs.enable(id);
				this.toggle(key, op.op === "off");
			}
			return;
		}
		const queue = op.how === "queue";
		const on = queue ? this.queue : ctx.commands;
		const from = this.ledger.by;
		(queue ? this.queued : this.waiting).push({ op: op.op, key, names, values, from });
		if (["drop", "renew"].includes(op.op)) for (const n of names) on.remove(id, def[n]);
		if (["add", "over", "renew"].includes(op.op)) {
			if (queue) for (const e of this.entries(names, values)) on.add(id, e.def, e.values);
			else on.add(id, ...made);
		}
		if (op.op === "kill") on.despawn(id);
		if (op.op === "off") on.disable(id);
		if (op.op === "on") on.enable(id);
	}

	// ── the host ────────────────────────────────────────────────────────────
	hostLooks(looks) {
		for (const look of looks) this.look(look, this.state.host[0], "the host", null);
		if (looks.length > 0) this.met("a look by the host");
	}

	keep() {
		const { ids, keyOf, waiting, queued, state } = this;
		return structuredClone({ ledger: this.ledger.keep(), ids, keyOf, waiting, queued, state });
	}

	putBack({ ledger, ...rest }) {
		this.ledger.putBack(ledger);
		Object.assign(this, rest);
	}

	/** Save the world, or load a state that was saved some frames before. */
	aside(kind) {
		const { ecs, ledger, state } = this;
		if (this.pending().length > 0) return;
		if (kind === "save") {
			this.saved = { bytes: ecs.snapshots.capture(), model: this.keep() };
			return;
		}
		if (this.saved === undefined) return;
		const { bytes, model } = this.saved;
		ecs.snapshots.restore(bytes);
		const { ids, keyOf } = structuredClone(model);
		Object.assign(this, { ids, keyOf });
		ledger.load(model.ledger);
		// The docs say that an `onSet` observer skips a load.
		const t = ledger.clock;
		for (const o of state.observers)
			Object.assign(o, { from: t, groups: new Map(), told: new Map() });
		for (const name of NAMES) state.drains[name] = t;
		this.met("a load");
		this.checkResync("a load", true);
	}

	run(frame) {
		const { ecs, ledger } = this;
		this.frame = frame;
		this.log?.(`── frame ${frame.id}`);
		ledger.by = "the host";
		if (frame.aside !== null) this.aside(frame.aside);
		if (frame.fill !== undefined) fillTable(ecs, this.fill, frame.fill);
		let layout = layoutOf(ecs);
		for (const op of frame.ops) this.perform(op, "host");
		movesOf(layout, layoutOf(ecs), "an immediate call").forEach((what) => this.met(what));
		layout = layoutOf(ecs);
		this.hostLooks(frame.before);
		const kept = frame.transact ? this.keep() : null;
		const mark = this.waiting.length;
		Object.assign(this, { phase: null, flushed: false, faulted: false, thrown: false });
		this.reader = null;
		this.nested = 0;
		this.rolledBack = false;
		this.inUpdate = true;
		let threw = false;
		try {
			if (frame.transact) ecs.transact(frame.dt);
			else ecs.update(frame.dt);
		} catch (error) {
			if (error !== STOP) throw error;
			threw = true;
		}
		this.inUpdate = false;
		movesOf(layout, layoutOf(ecs), "a frame").forEach((what) => this.met(what));
		if (!threw) this.finishSettle(false);
		else {
			this.met("a frame that throws");
			if (this.settle !== null) this.finishSettle(true);
			else if (this.faulted) this.finishRound();
			this.waiting = this.faulted || this.flushed ? [] : this.waiting.slice(0, mark);
			this.round = null;
		}
		if (!threw && this.phase !== null) this.checkSets();
		// An update that threw did not end, so the last one that ended is the one before it.
		const { host } = this.state;
		this.state.host = [host[1], threw ? host[1] : this.base()];
		if (threw && kept !== null) {
			this.putBack(kept);
			this.met("a rollback");
			this.checkResync("a rollback", false);
		}
		this.phase = null;
		ledger.now();
		ledger.by = "the host";
		this.checkWorld();
		this.hostLooks(frame.after);
	}

	checkWorld() {
		const { ecs, ledger, ids, def } = this;
		// A deferred spawn makes its entity at once, and the components come at the flush.
		const want = ledger.live.size + this.waiting.filter((w) => w.op === "spawn").length;
		if (ecs.entityCount !== want)
			this.differ("entityCount", `it is ${ecs.entityCount}, want ${want}`);
		for (const [key, e] of ledger.live) {
			const id = ids.get(key);
			if (!ecs.isAlive(id)) {
				this.differ("the world lost an entity", `${this.name(key)} is dead`);
				continue;
			}
			if (ecs.isDisabled(id) !== e.off) this.differ("isDisabled", this.name(key));
			for (const name of VALUED) {
				const got = ecs.tryGetField(id, def[name], "x");
				if (got === e.values[name]) continue;
				this.differ("a value", `${name}.x of ${this.name(key)} is ${got}, want ${e.values[name]}`);
			}
			for (const name of DENSE) {
				if (ecs.hasComponent(id, def[name]) === e.held.has(name)) continue;
				this.differ("the presence of a component", `${name} of ${this.name(key)}`);
			}
		}
	}
}
