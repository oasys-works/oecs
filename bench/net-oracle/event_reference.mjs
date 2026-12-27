/**
 * The event rule in plain code, put around an engine. It is slow and it says no more than the
 * page, so the events layer has something to agree with that is no engine.
 *
 * It keeps two logs of the same events: `all` for each reader, and `fixed` for the readers in a
 * step. Each entry has a stamp, the number of whole updates or whole steps when it was new. An
 * entry leaves its log when a later one of them ended and the next one starts.
 *
 * `faults` holds names of rules that the reference breaks on purpose, for the test of the layer.
 */

/** Each broken rule: its place on the page, the family that sees it, and what the family says. */
export const FAULTS = {
	"an-end-at-the-start": [1, "before", /from before the end of its previous run/],
	"a-flush-that-owes-nothing": [1, "flushes", /(misses|wait for it)/],
	"a-flush-that-owes-too-much": [1, "flushes", /previous run|wait for it/],
	"each-call-is-a-run": [1, "watchers", /observer .* misses|wait for it/],
	"everything-stays": [6, "frames", /which is gone, because \d+ whole updates|no warning says/],
	"gone-too-early": [6, "frames", /misses event|wait for it/],
	"steps-that-count-as-nothing": [7, "steps", /FIXED_UPDATE .*(gone|wait for it|lost events)/],
	"an-observer-that-knows-no-step": [7, "watchers", /observer .*(misses|gone|wait for it)/],
	"a-host-that-follows-the-steps": [6, "steps", /the host reads .*(misses|gone|wait for it)/],
	"no-pause": [8, "pauses", /FIXED_UPDATE .*(gone|wait for it)/],
	"a-pause-that-never-ends": [8, "pauses", /FIXED_UPDATE .*(misses|wait for it)/],
	"a-startup-that-forgets-all": [9, "restarts", /(misses|wait for it)/],
	"a-skip-that-moves-the-position": [10, "skips", /(misses|wait for it|lost events)/],
	"a-broken-update-that-keeps-its-events": [13, "throws", /(that call threw|wait for it)/],
	"a-broken-update-that-counts": [13, "throws", /(misses|wait for it|that call threw)/],
	"a-broken-run-that-counts": [14, "throws", /(misses|wait for it)/],
	"a-transact-that-goes-on": [15, "throws", /(misses|wait for it|took back)/],
	"a-load-that-loses-the-positions": [16, "saves", /(previous run|wait for it|it did not)/],
	"a-load-that-forgets-the-pause": [16, "saves", /FIXED_UPDATE .*(gone|wait for it)/],
	"a-load-that-keeps-the-old-events": [
		16,
		"saves",
		/(before the load|wait for it|two times in one read)/
	],
	"an-observer-that-takes-any-place": [17, "worlds", /observer .*(misses|wait for it)/],
	"no-warning": [19, "skips", /no warning says/],
	"a-warning-each-time": [19, "skips", /for the second time/],
	"a-warning-from-a-condition": [19, "peeks", /lost events of c\d, and it did not/],
	"a-warning-from-before-the-load": [19, "saves", /lost events of c\d, and it did not/],
	"a-load-without-events-that-keeps-the-pause": [17, "worlds", /(misses|wait for it)/],
	"a-warning-without-a-skip": [19, "skips", /lost events of c\d, and it did not/],
	"a-yield-that-gets-no-old-event": [4, "yields", /observer .*(misses|wait for it)/],
	"a-yield-that-is-no-run": [4, "yields", /observer .*(previous run|wait for it)/],
	"a-yield-that-its-system-does-not-hear": [1, "yields", /reader r.*(misses|wait for it)/]
};

const HOST = "the host";
const saves = new WeakMap();

class Rule {
	constructor(faults, onWarn) {
		Object.assign(this, { faults, onWarn, fields: new Map(), channels: [], said: new Set() });
		Object.assign(this, { systems: [], observers: [], now: null, inUpdate: false, inStep: false });
		Object.assign(this, { fixedCount: 0, round: 0, rounds: 0, phases: 0, flushing: [] });
		this.s = {
			clock: 0,
			updates: 0,
			steps: 0,
			paused: [],
			dt: null,
			stretch: 0,
			all: [],
			fixed: [],
			lost: { all: [], fixed: [] },
			ends: new Map(),
			owed: new Map(),
			skipped: new Set(),
			reads: new Map()
		};
	}

	breaks(name) {
		return this.faults.includes(name);
	}

	// ── the logs ────────────────────────────────────────────────────────────
	push(channel, row) {
		const { s } = this;
		const e = { n: ++s.clock, channel, row };
		for (const run of this.flushing) run.heard.push(e);
		s.all.push({ ...e, stamp: s.updates + (this.inUpdate ? 1 : 0) });
		const paused = this.inUpdate && s.dt === 0;
		if (paused || (!this.inUpdate && s.dt === 0)) s.paused.push(e.n);
		s.fixed.push({ ...e, stamp: s.steps + (this.inStep ? 1 : 0) });
	}

	drop(log, gone, note = () => true) {
		const { s } = this;
		const [out, kept] = [[], []];
		for (const e of s[log]) (gone(e) ? out : kept).push(e);
		s[log] = kept;
		s.lost[log].push(...out.filter(note));
	}

	startUpdate(dt) {
		const { s } = this;
		if (!this.breaks("everything-stays")) {
			const limit = this.breaks("gone-too-early") ? 1 : 0;
			this.drop("all", (e) => s.updates > e.stamp - limit);
		}
		const waits = new Set(s.all.map((e) => e.n));
		const paused = new Set(this.breaks("no-pause") ? [] : s.paused);
		// After a whole step, the next step ends the wait anyway, so nobody can get it.
		const spent = (e) => this.fixedCount === 0 || s.steps > e.stamp;
		if (!this.breaks("steps-that-count-as-nothing")) {
			this.drop("fixed", (e) => !waits.has(e.n) && !paused.has(e.n) && spent(e));
		}
		this.drop(
			"fixed",
			(e) => paused.has(e.n) && !waits.has(e.n),
			() => false
		);
		if (dt > 0 && !this.breaks("a-pause-that-never-ends")) s.paused = [];
		s.dt = dt;
		s.stretch++;
		this.from = s.clock;
		this.inUpdate = true;
	}

	startStep() {
		const { s } = this;
		if (this.inStep) s.steps++;
		this.inStep = true;
		if (this.breaks("steps-that-count-as-nothing")) return;
		this.drop("fixed", (e) => s.steps > e.stamp && !s.paused.includes(e.n));
	}

	endSteps() {
		if (this.inStep) this.s.steps++;
		this.inStep = false;
	}

	endUpdate(whole) {
		const { s } = this;
		if (whole) this.endSteps();
		this.inStep = false;
		if (whole || this.breaks("a-broken-update-that-counts")) s.updates++;
		else this.forget(this.from);
		this.inUpdate = false;
		s.stretch++;
	}

	forget(from) {
		const { s } = this;
		if (this.breaks("a-broken-update-that-keeps-its-events")) return;
		for (const log of ["all", "fixed"]) s[log] = s[log].filter((e) => e.n <= from);
	}

	// ── the reads ───────────────────────────────────────────────────────────
	list(channel, log, from, owed = []) {
		return this.s[log].filter((e) => e.channel === channel && (e.n > from || owed.includes(e.n)));
	}

	read(channel) {
		const { now, s } = this;
		const { reader, kind, fixed, from } = now;
		const inStep = this.inStep && !this.breaks("an-observer-that-knows-no-step");
		const log = (kind === "observer" ? inStep : fixed) ? "fixed" : "all";
		const lost = s.lost[log].some((e) => e.channel === channel && e.n > from);
		const quiet = now.asks && !this.breaks("a-warning-from-a-condition");
		const skipped = s.skipped.has(reader) || this.breaks("a-warning-without-a-skip");
		if (kind === "system" && lost && skipped && !quiet) this.warn(reader, channel);
		now.reads?.set(channel, s.clock);
		return this.shape(channel, this.list(channel, log, from, now.owed));
	}

	hostRead(channel) {
		const { s } = this;
		const spot = s.reads.get(channel) ?? { at: 0, from: 0, stretch: null, read: false };
		if (spot.stretch !== s.stretch) Object.assign(spot, { from: spot.at, stretch: s.stretch });
		const lost = s.lost.all.some((e) => e.channel === channel && e.n > spot.at);
		if (lost && spot.read) this.warn(HOST, channel);
		s.reads.set(channel, Object.assign(spot, { at: s.clock, read: true }));
		const log = this.inStep && this.breaks("a-host-that-follows-the-steps") ? "fixed" : "all";
		return this.shape(channel, this.list(channel, log, spot.from));
	}

	shape(channel, list) {
		const out = { length: list.length };
		this.fields.get(channel).forEach((name, i) => {
			const value = list.map((e) => e.row[i]);
			Object.defineProperty(out, name, { value, enumerable: true });
		});
		return out;
	}

	warn(reader, channel) {
		const once = `${reader}/${channel}`;
		if (this.breaks("no-warning") || (this.said.has(once) && !this.breaks("a-warning-each-time")))
			return;
		this.said.add(once);
		this.onWarn(
			`${reader === HOST ? HOST : `system '${reader}'`} lost events of '${channel}'. Run in every update and test the condition in the body`
		);
	}

	// ── the runs ────────────────────────────────────────────────────────────
	run(reader, kind, fixed, call) {
		const { s } = this;
		const before = this.now;
		const from = s.ends.get(reader) ?? 0;
		const now = {
			reader,
			kind,
			fixed,
			from,
			owed: s.owed.get(reader),
			heard: [],
			reads: new Map()
		};
		this.now = now;
		let ok = false;
		try {
			call();
			ok = true;
		} finally {
			this.now = before;
			if (ok || this.breaks("a-broken-run-that-counts")) {
				s.ends.set(reader, this.breaks("an-end-at-the-start") ? this.startOf : s.clock);
				s.skipped.delete(reader);
				this.owe(reader, now);
			}
		}
	}

	/** The next run of `reader` gets what others sent in this one and it did not read. */
	owe(reader, { heard, reads }) {
		const all = this.breaks("a-flush-that-owes-too-much");
		const late = (e) => all || e.n > (reads.get(e.channel) ?? 0);
		const owed = this.breaks("a-flush-that-owes-nothing") ? [] : heard.filter(late);
		this.s.owed.set(
			reader,
			owed.map((e) => e.n)
		);
	}

	/** The running reader flushes, or it makes an observer that starts with calls. Others then send
	 * events that it did not send. */
	flush(call) {
		const { now, round } = this;
		if (now?.heard === undefined) return call();
		this.flushing.push(now);
		try {
			return call();
		} finally {
			this.flushing.pop();
			// The round that called it goes on.
			this.round = round;
		}
	}

	nextRound() {
		this.round = ++this.rounds;
	}

	/** One round of an observer has several calls, and a call that throws spoils it. */
	call(entry, fn) {
		const { s } = this;
		const before = this.now;
		if (entry.round !== this.round || this.breaks("each-call-is-a-run")) {
			Object.assign(entry, { round: this.round, from: s.ends.get(entry) ?? 0, broken: false });
			Object.assign(entry, { owed: s.owed.get(entry), heard: [], reads: new Map() });
		}
		const { from, owed, heard, reads } = entry;
		this.now = { reader: entry, kind: "observer", from, owed, heard, reads };
		try {
			fn();
		} catch (error) {
			entry.broken = true;
			s.ends.set(entry, entry.from);
			throw error;
		} finally {
			this.now = before;
		}
		if (entry.broken) return;
		s.ends.set(entry, s.clock);
		this.owe(entry, entry);
	}

	/** Ask a condition as the system `reader`. */
	as(reader, fixed, test) {
		const before = this.now;
		this.now = { reader, kind: "system", asks: true, fixed, from: this.s.ends.get(reader) ?? 0 };
		this.now.owed = this.s.owed.get(reader);
		try {
			return test();
		} finally {
			this.now = before;
		}
	}

	ask(reader, fixed, test) {
		if (this.as(reader, fixed, test)) return true;
		if (this.s.ends.has(reader)) this.s.skipped.add(reader);
		if (this.breaks("a-skip-that-moves-the-position")) this.s.ends.set(reader, this.s.clock);
		return false;
	}

	// ── going back ──────────────────────────────────────────────────────────
	copy() {
		const { s } = this;
		const lost = { all: [...s.lost.all], fixed: [...s.lost.fixed] };
		const reads = new Map([...s.reads].map(([channel, spot]) => [channel, { ...spot }]));
		const lists = { all: [...s.all], fixed: [...s.fixed], paused: [...s.paused], lost, reads };
		return {
			...s,
			...lists,
			ends: new Map(s.ends),
			owed: new Map(s.owed),
			skipped: new Set(s.skipped)
		};
	}

	back(copy) {
		const { clock } = this.s;
		this.s = Object.assign(copy, { clock });
	}

	groups() {
		const out = new Map();
		for (const entry of this.observers) {
			const at = out.get(entry.group) ?? [];
			out.set(entry.group, [...at, entry]);
		}
		return out;
	}

	signature() {
		const channels = this.channels.map((c) => `${c}(${this.fields.get(c).join()})`);
		return JSON.stringify([this.systems, channels]);
	}

	save() {
		return { copy: this.copy(), groups: this.groups(), signature: this.signature() };
	}

	load(save) {
		if (save === undefined || save.signature !== this.signature()) {
			const some = save !== undefined && save.copy.all.length + save.copy.fixed.length > 0;
			const logs = this.breaks("a-load-that-keeps-the-old-events") ? [] : ["all", "fixed"];
			for (const log of logs) Object.assign(this.s, { [log]: [], lost: { all: [], fixed: [] } });
			if (!this.breaks("a-load-without-events-that-keeps-the-pause")) {
				Object.assign(this.s, { paused: [], dt: null });
			}
			if (some && !this.breaks("no-warning"))
				this.onWarn("restore: the events of the save are dropped");
			return;
		}
		const from = save.copy.ends;
		const clock = Math.max(save.copy.clock, this.s.clock);
		const systems = (map) => new Map([...map].filter(([key]) => typeof key === "string"));
		const [ends, owed] = [systems(from), systems(save.copy.owed)];
		for (const [group, here] of this.groups()) {
			const there = save.groups.get(group) ?? [];
			const any = this.breaks("an-observer-that-takes-any-place");
			if (there.length !== here.length && !any) continue;
			here.forEach((entry, i) => {
				if (!from.has(there[i])) return;
				ends.set(entry, from.get(there[i]));
				owed.set(entry, save.copy.owed.get(there[i]));
			});
		}
		const keep = new Rule([], null);
		keep.s = save.copy;
		const { all } = this.s;
		this.s = Object.assign(keep.copy(), { clock, ends, owed });
		if (!this.breaks("a-warning-from-before-the-load")) this.s.lost = { all: [], fixed: [] };
		if (this.breaks("a-load-that-keeps-the-old-events")) this.s.all.push(...all);
		if (this.breaks("a-load-that-forgets-the-pause"))
			Object.assign(this.s, { paused: [], dt: null });
		if (this.breaks("a-load-that-loses-the-positions")) this.s.ends = new Map();
	}
}

function plugin(lib, rule) {
	const real = lib.events();
	return {
		...real,
		install(host) {
			const made = real.install(host);
			// These come before the observers, because the events plugin is the first one.
			host.changes.addStructuralHook(() => rule.nextRound());
			host.onSettle(() => {
				rule.nextRound();
				rule.endSteps();
			});
			return made;
		}
	};
}

function attach(lib, ecs, rule) {
	const { events } = ecs;
	const ctx = ecs._ctx;
	const real = {
		emit: events.emit.bind(events),
		read: events.read.bind(events),
		register: events.register.bind(events),
		signal: events.registerSignal.bind(events),
		update: ecs.update.bind(ecs),
		transact: ecs.transact.bind(ecs),
		startup: ecs.startup.bind(ecs),
		add: ecs.addSystems.bind(ecs),
		system: ecs.registerSystem.bind(ecs),
		remove: ecs.removeSystem.bind(ecs),
		observe: ecs.observe?.bind(ecs),
		configure: ecs.configureSet.bind(ecs),
		capture: ecs.snapshots.capture?.bind(ecs.snapshots),
		restore: ecs.snapshots.restore?.bind(ecs.snapshots)
	};
	const names = new Map();
	const define = (key, fields) => {
		const name = key.description ?? key.name ?? String(key);
		names.set(key, name);
		rule.fields.set(name, fields);
		rule.channels.push(name);
	};
	events.register = (key, fields) => {
		const copy = [...fields];
		real.register(key, fields);
		define(key, copy);
	};
	events.registerSignal = (key) => {
		real.signal(key);
		define(key, []);
	};
	const emit = (...args) => {
		real.emit(...args);
		const got = real.read(args[0]);
		const name = names.get(args[0]);
		const row = rule.fields.get(name).map((field) => got[field].at(-1));
		ecs._store.events.clear();
		rule.push(name, row);
	};
	events.emit = emit;
	ctx.emit = emit;
	const flush = ctx.flush.bind(ctx);
	ctx.flush = () => rule.flush(flush);
	events.read = (key) => (names.has(key) ? rule.hostRead(names.get(key)) : real.read(key));
	ctx.readEvents = (key) => {
		if (!names.has(key)) return real.read(key);
		return rule.now === null ? rule.hostRead(names.get(key)) : rule.read(names.get(key));
	};

	const conditions = new Map();
	ecs.configureSet = (set, { runIf, ...rest }) => {
		if (runIf !== undefined)
			conditions.set(set, [...(conditions.get(set) ?? []), ...listOf(runIf)]);
		return real.configure(set, rest);
	};
	const specs = new Map();
	const members = new Map();
	const looks = new Map();
	/** A set looks one time in a phase, for all of its members there. */
	const look = (set, spec, c) => {
		if (looks.get(set)?.phase !== rule.phases) {
			const answers = new Map();
			looks.set(set, { phase: rule.phases, answers });
			for (const one of members.get(set)) {
				if (one.phase !== spec.phase) continue;
				const test = () => (conditions.get(set) ?? []).every((each) => each.evaluate(c));
				answers.set(one, rule.as(one.name, one.fixed, test));
			}
		}
		return looks.get(set).answers.get(spec);
	};
	const wrap = (spec, fn) =>
		function (...args) {
			if (spec.startup && rule.unit !== spec.startup) {
				rule.unit = spec.startup;
				rule.from = rule.s.clock;
			}
			rule.startOf = rule.s.clock;
			rule.run(spec.name, "system", spec.fixed, () => fn.apply(this, args));
		};
	ecs.registerSystem = (config, ...more) => {
		const spec = { name: config.name || `system ${specs.size}`, fixed: false };
		let own = config;
		if (typeof config === "function") own = wrap(spec, config);
		else {
			own = { ...config };
			if (config.fn !== undefined) own.fn = wrap(spec, config.fn);
			if (config.onAdded !== undefined) {
				own.onAdded = function (c) {
					rule.from = rule.s.clock;
					config.onAdded.call(this, c);
				};
			}
		}
		const handle = real.system(own, ...more);
		specs.set(handle, spec);
		return handle;
	};
	const listOf = (value) => (value === undefined ? [] : [value].flat());
	ecs.addSystems = (phase, ...entries) => {
		for (const entry of entries) {
			const { system = entry, runIf, set, ...rest } = entry;
			const spec = specs.get(system);
			const inPhase = (name) => phase === lib.SCHEDULE[name];
			spec.fixed = inPhase("FIXED_UPDATE");
			spec.phase = phase;
			for (const one of listOf(set)) members.set(one, [...(members.get(one) ?? []), spec]);
			spec.startup = ["PRE_STARTUP", "STARTUP", "POST_STARTUP"].find(inPhase);
			rule.systems.push(spec.name);
			if (spec.fixed) rule.fixedCount++;
			if (runIf === undefined && set === undefined) {
				real.add(phase, entry);
				continue;
			}
			// A set can get its condition later.
			const tests = () => [
				...listOf(runIf),
				...listOf(set).flatMap((one) => conditions.get(one) ?? [])
			];
			const all = (member) => tests().flatMap((test) => test[member] ?? []);
			const asked = {
				name: "asked",
				get reads() {
					return all("reads");
				},
				get resourceReads() {
					return all("resourceReads");
				},
				get domainReads() {
					return all("domainReads");
				},
				evaluate: (c) =>
					rule.ask(
						spec.name,
						spec.fixed,
						() =>
							listOf(runIf).every((test) => test.evaluate(c)) &&
							listOf(set).every((one) => look(one, spec, c))
					)
			};
			real.add(phase, { ...rest, ...(set === undefined ? {} : { set }), system, runIf: asked });
		}
		return ecs;
	};
	ecs.removeSystem = (system) => {
		const spec = specs.get(system);
		const { name, fixed } = spec;
		real.remove(system);
		for (const [set, list] of members)
			members.set(
				set,
				list.filter((one) => one !== spec)
			);
		rule.systems.splice(rule.systems.indexOf(name), 1);
		if (fixed) rule.fixedCount--;
		rule.s.ends.delete(name);
		rule.s.owed.delete(name);
		rule.s.skipped.delete(name);
		for (const once of rule.said) if (once.startsWith(`${name}/`)) rule.said.delete(once);
		return ecs;
	};
	const observe = (def, config) => {
		const entry = { group: `${def.id} ${config.name}`, round: null };
		const own = { ...config };
		for (const hook of ["onAdd", "onRemove", "onDisable", "onEnable", "onSet"]) {
			if (config[hook] === undefined) continue;
			own[hook] = (...args) => rule.call(entry, () => config[hook].apply(config, args));
		}
		// The calls of yieldExisting are a round of their own, also in the round of another observer.
		const { round } = rule;
		rule.nextRound();
		if (rule.breaks("a-yield-that-gets-no-old-event")) rule.s.ends.set(entry, rule.s.clock);
		const make = () => real.observe(def, own);
		const alone = rule.breaks("a-yield-that-its-system-does-not-hear");
		const handle = alone ? make() : rule.flush(make);
		if (rule.breaks("a-yield-that-is-no-run")) rule.s.ends.delete(entry);
		rule.round = round;
		rule.observers.push(entry);
		return {
			dispose() {
				handle.dispose();
				const at = rule.observers.indexOf(entry);
				if (at >= 0) rule.observers.splice(at, 1);
			}
		};
	};

	if (real.observe !== undefined) ecs.observe = observe;
	const schedule = ecs._schedule;
	const { runFixedUpdate, runUpdate, _runPhase } = schedule;
	schedule._runPhase = (...args) => {
		rule.phases++;
		return _runPhase.apply(schedule, args);
	};
	schedule.runFixedUpdate = (...args) => {
		rule.startStep();
		return runFixedUpdate.apply(schedule, args);
	};
	schedule.runUpdate = (...args) => {
		rule.endSteps();
		return runUpdate.apply(schedule, args);
	};

	let driving = false;
	const drive = (call, dt) => {
		if (driving) return call();
		driving = true;
		rule.startUpdate(dt);
		let whole = false;
		try {
			call();
			whole = true;
		} finally {
			driving = false;
			rule.endUpdate(whole);
		}
	};
	ecs.update = (dt) => drive(() => real.update(dt), dt);
	ecs.transact = (dt) => {
		const copy = rule.copy();
		try {
			drive(() => real.transact(dt), dt);
		} catch (error) {
			if (!rule.breaks("a-transact-that-goes-on")) rule.back(copy);
			throw error;
		}
	};
	ecs.startup = () => {
		rule.unit = null;
		rule.from = rule.s.clock;
		try {
			real.startup();
		} catch (error) {
			rule.forget(rule.breaks("a-startup-that-forgets-all") ? 0 : rule.from);
			throw error;
		}
	};
	if (real.capture === undefined) return ecs;
	ecs.snapshots.capture = () => {
		const bytes = real.capture();
		saves.set(bytes, rule.save());
		return bytes;
	};
	ecs.snapshots.restore = (bytes) => {
		real.restore(bytes);
		rule.load(saves.get(bytes));
	};
	return ecs;
}

/** The engine `lib` with the event rule around it. */
export function withEventRule(lib, { faults = [], dev = true } = {}) {
	const waiting = [];
	const events = () => {
		const rule = new Rule(faults, null);
		waiting.push(rule);
		return plugin(lib, rule);
	};
	const create = (options) => {
		const ecs = lib.ECS.create(options);
		const rule = waiting.pop();
		if (rule === undefined) return bare(ecs, options);
		rule.onWarn = (dev && options?.onWarn) || (() => {});
		return attach(lib, ecs, rule);
	};
	const bare = (ecs, { onWarn = () => {} } = {}) => {
		const restore = ecs.snapshots?.restore?.bind(ecs.snapshots);
		if (restore === undefined) return ecs;
		ecs.snapshots.restore = (bytes) => {
			restore(bytes);
			const save = saves.get(bytes);
			if (dev && save !== undefined && save.copy.all.length + save.copy.fixed.length > 0) {
				onWarn("restore: the events of the save are dropped, this world has no events plugin");
			}
		};
		return ecs;
	};
	return { ...lib, events, ECS: { create } };
}
