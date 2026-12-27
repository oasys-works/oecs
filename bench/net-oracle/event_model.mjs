/**
 * The model of the random events, and their generator. `events.mjs` runs the engine beside it.
 *
 * This file imports nothing from the engine. It follows the page of the event rule. Each event
 * knows how many whole updates and whole steps ran since its emission, and each reader knows
 * where its previous run ended. A read owes a reader what came after that and still waits, and
 * what an observer sent in a flush of that run after the last read of the channel there. The
 * state is one plain object, so a copy of it is a save, and `transact` takes the copy back.
 */
import { rng } from "./spec.mjs";
import { pick } from "./entity_model.mjs";

/** What the page says about one event and one read: the read gives it, or it does not. */
export const MUST = "must";
export const PAST = "past";

const placeFor = () => ({ start: 0, at: 0, run: null, read: false });

export class EventModel {
	constructor(channels) {
		this.s = {
			t: 0,
			begin: 0,
			gap: 0,
			update: 0,
			stage: "setup",
			dt: null,
			step: null,
			events: Array.from({ length: channels }, () => []),
			readers: {}
		};
		this.addHost();
	}

	addHost() {
		this.addReader("host", "host");
		this.s.readers.host.places = this.s.events.map(placeFor);
	}

	*living() {
		for (const list of this.s.events) for (const e of list) if (e.why === null) yield e;
	}

	// ── the time ────────────────────────────────────────────────────────────
	emit(ch, more) {
		const { s } = this;
		const { stage, gap, update } = s;
		const e = { t: ++s.t, ch, stage, gap, update, whole: 0, steps: 0, ...more };
		for (const r of Object.values(s.readers)) if (r.flushes) r.heard.push([e.t, ch]);
		const paused = stage === "update" && s.dt === 0;
		Object.assign(e, { paused, gone: false, goneFixed: false, why: null });
		Object.assign(e, {
			ghost: false,
			ghostFixed: false,
			woken: false,
			pauses: 0,
			survived: false,
			had: 0
		});
		s.events[ch].push(e);
		return e;
	}

	startUpdate(dt, hasFixed) {
		const { s } = this;
		for (const e of this.living()) {
			const between = e.stage === "gap" && e.gap === s.gap && s.update > 0;
			if (dt === 0 && between && s.dt === 0) e.paused = true;
			if (dt === 0 && between && s.dropped) e.dropped = true;
			if (dt === 0) e.pauses++;
			if (e.whole > 0) e.gone = true;
			if (dt > 0 && e.paused && !e.gone) Object.assign(e, { paused: false, woken: true });
			// After a whole step, the next step ends the wait anyway, so nobody can get it.
			if (e.gone && !hasFixed && s.failed && !e.goneFixed && e.steps === 0) e.unfixed = true;
			if (e.gone && (e.paused || !hasFixed || e.steps > 0)) e.goneFixed = true;
		}
		s.dropped = false;
		Object.assign(s, { stage: "update", dt, begin: s.t, step: null, gap: s.gap + 1 });
		s.update++;
	}

	startStep() {
		this.closeStep();
		for (const e of this.living()) {
			if (e.paused || e.steps === 0 || e.goneFixed) continue;
			Object.assign(e, { goneFixed: true, endedIn: this.s.update });
		}
		this.s.step = this.s.t;
	}

	closeStep() {
		const { s } = this;
		if (s.step === null) return;
		for (const e of this.living()) if (e.t <= s.step) e.steps++;
		s.step = null;
	}

	endUpdate() {
		const { s } = this;
		this.closeStep();
		for (const e of this.living()) if (e.t <= s.begin) e.whole++;
		Object.assign(s, { stage: "gap", gap: s.gap + 1, failed: false });
	}

	failUpdate() {
		const { s } = this;
		const run = this.hostRun();
		for (const p of s.readers.host.places) p.broke = p.run === run;
		this.dropNew();
		Object.assign(s, { stage: "gap", step: null, gap: s.gap + 1, failed: true });
	}

	dropNew() {
		const { s } = this;
		for (const e of this.living()) {
			if (e.t > s.begin) e.why = "threw";
			else e.survived = true;
		}
	}

	/** A phase or a hook of `startup()`. */
	startUnit(name) {
		Object.assign(this.s, { stage: "startup", begin: this.s.t, unit: name });
	}

	endStartup() {
		Object.assign(this.s, { stage: "gap", gap: this.s.gap + 1 });
	}

	failStartup() {
		const { s } = this;
		this.dropNew();
		for (const r of Object.values(s.readers)) r.again = r.unit === s.unit && !r.failed;
		s.stage = "setup";
	}

	// ── the readers ─────────────────────────────────────────────────────────
	addReader(key, kind, fixed = false) {
		const r = { key, kind, fixed, start: 0, end: 0, run: null, active: false, failed: false };
		Object.assign(r, { ran: false, skipped: false, loaded: false });
		Object.assign(r, { flushes: false, heard: [], owed: [], next: [] });
		this.s.readers[key] = Object.assign(r, { born: this.s.t, seen: {}, redo: 0 });
	}

	removeReader(key) {
		delete this.s.readers[key];
	}

	begin(key, run) {
		const r = this.s.readers[key];
		r.active = true;
		if (r.run === run) return;
		const unit = this.s.stage === "startup" ? this.s.unit : null;
		Object.assign(r, { run, start: r.end, failed: false, unit, heard: [], owed: r.next });
	}

	finish(key, ok) {
		const r = this.s.readers[key];
		r.active = false;
		if (!ok) r.redo = this.s.t;
		if (!ok || r.failed) Object.assign(r, { failed: true, end: r.start });
		else {
			Object.assign(r, { end: this.s.t, ran: true, skipped: false, loaded: false, again: false });
			r.next = r.heard.filter(([t, ch]) => t > (r.seen[ch] ?? 0)).map(([t]) => t);
		}
	}

	/** The run of `key` flushes in `call`. */
	flushing(key, call) {
		const r = this.s.readers[key];
		r.flushes = true;
		try {
			call();
		} finally {
			r.flushes = false;
		}
	}

	skip(key) {
		this.s.readers[key].skipped = true;
	}

	hostRun() {
		const { stage, update, gap } = this.s;
		if (stage === "update") return `update ${update}`;
		return update === 0 ? "first" : `gap ${gap}`;
	}

	/** The host comes to a channel. A new stretch begins at its last read. */
	hostTurn(ch) {
		const p = this.s.readers.host.places[ch];
		const run = this.hostRun();
		if (p.run !== run) Object.assign(p, { run, start: p.at });
		return p;
	}

	/** Where the reader stands: a read owes it nothing up to `lo`. */
	placeOf(ch, key) {
		const r = this.s.readers[key];
		if (r.kind === "host") {
			const p = this.hostTurn(ch);
			return { r, lo: p.start, fixed: false };
		}
		const fixed = r.kind === "system" ? r.fixed : this.s.step !== null;
		return { r, lo: r.active ? r.start : r.end, fixed };
	}

	/** What a read of `ch` owes the reader now: `[event, verdict]` for each event. */
	claims(ch, key) {
		const { r, lo, fixed } = this.placeOf(ch, key);
		const owed = new Set(r.active ? r.owed : r.next);
		return this.s.events[ch].map((e) => {
			const waits = e.why === null && !(fixed ? e.goneFixed : e.gone);
			return [e, waits && (e.t > lo || owed.has(e.t)) ? MUST : PAST];
		});
	}

	took(ch, key) {
		const { s } = this;
		const r = s.readers[key];
		const marks = { stage: s.stage, loaded: false, back: false, broke: false };
		if (r.kind === "host") Object.assign(r.places[ch], { at: s.t, read: true, ...marks });
		else r.seen[ch] = s.t;
	}

	/** Whether a read of `ch` must give a warning now. A read in a condition gives none. */
	warning(ch, key) {
		const { r, lo, fixed } = this.placeOf(ch, key);
		if (r.kind === "observer") return false;
		// The host counts from its previous read, also in one stretch.
		const from = r.kind === "host" ? r.places[ch].at : lo;
		if (r.kind === "host" ? !r.places[ch].read : !r.active || !r.ran || !r.skipped) return false;
		const lost = (e) => (fixed ? e.goneFixed && !e.paused && !e.ghostFixed : e.gone && !e.ghost);
		return this.s.events[ch].some((e) => e.t > from && e.why === null && lost(e));
	}

	// ── going back ──────────────────────────────────────────────────────────
	save() {
		return structuredClone(this.s);
	}

	/** Go back to a copy. The time goes on, so no two events share a number. */
	put(saved) {
		this.s = Object.assign(structuredClone(saved), { t: this.s.t });
	}

	/** The world loaded a save of its own systems. `found` gives the key in the save of each
	 * observer here, or null for one that counts as new. */
	load(saved, found) {
		this.put(saved);
		const { s } = this;
		const { readers } = s;
		s.readers = {};
		for (const [key, r] of Object.entries(readers)) if (r.kind !== "observer") s.readers[key] = r;
		for (const [key, from] of found) {
			if (from === null) this.addReader(key, "observer");
			else s.readers[key] = { ...structuredClone(readers[from]), key };
		}
		for (const list of s.events)
			for (const e of list) {
				Object.assign(e, { ghost: e.gone, ghostFixed: e.goneFixed });
			}
		for (const r of Object.values(s.readers)) r.loaded = true;
		for (const p of readers.host.places) p.loaded = true;
	}

	/** The world loaded a save of other systems, or one with no events. */
	loadNothing() {
		for (const e of this.living()) e.why = "before";
		for (const r of Object.values(this.s.readers)) r.loaded = true;
		for (const p of this.s.readers.host.places) p.loaded = true;
		Object.assign(this.s, { dt: null, dropped: true });
	}
}

// ── the histories ───────────────────────────────────────────────────────────
const PLAIN = ["x", "y", "amount", "target", "id"];
const ODD = [
	"constructor",
	"toString",
	"hasOwnProperty",
	"valueOf",
	"0",
	"1",
	"",
	"a b",
	"size",
	"then",
	"push",
	"Length",
	"π"
];
/** The start of each name in a world: nothing, a byte order mark, and half of a pair. A save
 * writes names as UTF-8, which has no such half. */
export const MARKS = ["", "\uFEFF", "\uD800"];
const HOWS = ["a literal", "getters", "an instance", "more fields"];
export const REFUSALS = {
	unknown: {
		both: true,
		code: "EVENT_NOT_REGISTERED",
		text: "an emit on a key that nobody registered"
	},
	read: {
		both: true,
		code: "EVENT_NOT_REGISTERED",
		text: "a read of a key that nobody registered"
	},
	twice: { both: true, code: "EVENT_ALREADY_REGISTERED", text: "a second register of a key" },
	throws: { both: true, text: "an emit whose getter throws" },
	missing: { both: false, code: "FIELD_NOT_REGISTERED", text: "an emit with a missing field" },
	bare: { both: false, code: "FIELD_NOT_REGISTERED", text: "an emit with no values" },
	nested: {
		both: false,
		code: "STRUCTURAL_DURING_ITERATION",
		text: "an emit whose getter emits on the same channel"
	}
};

/** What a caller does with its list of names after the register. */
export const CHANGES = {
	"another order": (names) => names.reverse(),
	"a name more": (names) => names.push("extra"),
	"a name less": (names) => names.pop(),
	"another name": (names) => (names[0] = "renamed")
};

/**
 * `rules` says what a history can hold. `phases` is where the readers stand, and `emitters` is
 * where the systems that emit stand. `dts` are the lengths of the updates.
 *
 *   - `host` lets the host emit, `asks` lets it read, and `inner` lets it read inside an update,
 *   - `early` emits before and in `startup()`, and `restart` lets a `startup()` throw,
 *   - `births` spawns and kills entities whose callbacks emit, `sets` does it from `onSet`, and
 *     `glows` from a Solid effect,
 *   - `watch` gives observers that read, and `yields` lets the host and the systems make them
 *     with `yieldExisting`,
 *   - `gates` is the chance of a system with `runIf`, `long` lets it sleep for many updates,
 *     `peeks` lets the condition read events, and `group` gives systems a condition of their set,
 *   - `late` adds and removes systems and observers between the updates,
 *   - `throws` and `transact` are the chances of a frame that throws and of its `transact`,
 *   - `loads` holds the kinds of worlds that load a save,
 *   - `odd` chooses the field names, `barred` is a name that a register refuses, `changes` lets
 *     the caller change a list of names after its register, and `refuse` makes wrong calls,
 *   - `flushes` lets each system flush in its run, and
 *   - `twice` lets a reader read two times in one run, and `silent` lets a run read nothing.
 */
export function historyOf(seed, rules) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x41c64e6d) >>> 0);
	const chance = (p) => rand() < (p === true ? 0.5 : (p ?? 0));
	const below = (n) => Math.floor(rand() * n);
	const channels = [];
	const total = 2 + below(2);
	for (let i = 0; i < total; i++) {
		const pool = [...(rules.odd ? ODD : PLAIN)];
		const fields = [];
		const n = i === 1 && !rules.odd ? 0 : 1 + below(3);
		while (fields.length < n) fields.push(...pool.splice(below(pool.length), 1));
		const refused = rules.barred !== undefined && chance(0.5);
		const barred = refused ? { name: rules.barred, at: below(n + 1) } : null;
		const change = rules.changes === true && n > 0 ? pick(rand, Object.keys(CHANGES)) : null;
		channels.push({ fields, barred, change });
	}
	const channel = () => below(total);
	const readsOf = () => {
		const reads = channels.map((_, i) => i).filter(() => chance(0.7));
		return reads.length > 0 ? reads : [channel()];
	};
	const systems = [];
	// The order of this list is the order of the systems in one phase.
	const make = (phase, kind, late = false) => {
		const reader = kind === "reader";
		const spec = { phase, reads: reader ? readsOf() : [], late, hook: null };
		spec.twice = reader && chance(rules.twice && 0.3);
		spec.beside = reader && chance(rules.inner && 0.4);
		spec.gated = reader && chance(rules.gates);
		spec.peek = spec.gated && chance(rules.peeks) ? pick(rand, spec.reads) : null;
		spec.when = spec.peek !== null && chance(0.6);
		spec.member = reader && rules.group === true && phase === "PRE_UPDATE";
		systems.push(spec);
	};
	const kinds = rules.readersFirst ? ["reader", "emitter"] : ["emitter", "reader"];
	for (const kind of rules.shuffled && chance(0.5) ? kinds.reverse() : kinds) {
		const phases = kind === "reader" ? rules.phases : rules.emitters;
		const n = kind === "reader" ? 2 + below(2) : phases.length > 0 ? 1 + below(2) : 0;
		for (let i = 0; i < n; i++) make(pick(rand, phases), kind);
	}
	if (rules.late) for (let i = 0; i < 3; i++) make(pick(rand, rules.phases), "reader", true);
	if (rules.early) {
		make("PRE_STARTUP", "emitter");
		make("STARTUP", "emitter");
		make("STARTUP", "reader");
		make("POST_STARTUP", "reader");
		if (rules.restart) make("POST_STARTUP", "reader");
		for (const spec of systems) if (!spec.late && chance(0.25)) spec.hook = channel();
	}
	const observers = [];
	if (rules.watch) {
		for (let i = 0; i < 4; i++) {
			const on = rules.sets && (!rules.births || chance(0.5)) ? "Pet" : "Born";
			const born = [["onAdd"], ["onRemove"], ["onAdd", "onRemove"]];
			const hooks =
				on === "Pet" ? (rules.yields ? ["onAdd", "onSet"] : ["onSet"]) : pick(rand, born);
			const name = pick(rand, ["oa", "ob"]);
			observers.push({
				on,
				hooks,
				name,
				reads: readsOf(),
				late: rules.yields === true ? i > 0 : i > 1 && chance(rules.late),
				chatty: chance(0.3),
				yields: rules.yields === true && hooks.includes("onAdd") && chance(0.8),
				// Not on Born, because the flush spawns one, and the observer would run inside its own run.
				flushes: rules.yields === true && rules.flushes === true && on === "Pet" && chance(0.5)
			});
		}
	}
	const keysOf = (test) => systems.map((_, key) => key).filter((key) => test(systems[key]));
	const starts = keysOf(({ phase }) => phase.endsWith("STARTUP"));
	const inUpdate = keysOf(({ reads, phase }) => reads.length === 0 && !phase.endsWith("STARTUP"));
	const inFrame = keysOf(({ phase }) => !phase.endsWith("STARTUP"));
	const emit = () => ({ op: "emit", ch: channel(), n: 1 + below(3), how: pick(rand, HOWS) });
	const refuse = () => ({
		op: "refuse",
		what: pick(rand, rules.wrong ?? Object.keys(REFUSALS)),
		ch: channel(),
		made: chance(0.5)
	});
	const birth = (depth) => ({
		op: "birth",
		ch: chance(0.8) ? channel() : null,
		end: chance(0.6) ? channel() : null,
		child: depth === 0 && chance(0.35) ? birth(1) : null
	});
	const acts = (among) => {
		const out = [];
		for (const key of among) {
			if (!chance(0.6)) continue;
			const ops = [];
			if (chance(0.85)) ops.push(emit());
			if (chance(0.3)) ops.push(emit());
			if (chance(rules.host && 0.15)) ops.push({ ...emit(), host: true });
			if (chance(rules.births && 0.6)) ops.push(birth(0));
			if (chance(rules.births && 0.3)) ops.push({ op: "kill" });
			if (chance(rules.sets && 0.6)) ops.push({ op: "write", ch: chance(0.7) ? channel() : null });
			if (chance(rules.glows && 0.6)) ops.push({ op: "glow", ch: channel() });
			if (chance(rules.inner && 0.5)) ops.push({ op: "read", ch: channel() });
			if (rules.refuse && chance(0.6)) ops.splice(below(3), 0, refuse());
			if (rules.yields && chance(0.25)) ops.push({ op: "watch", key: below(observers.length) });
			if (rules.flushes && chance(0.7)) {
				ops.push({ op: "flush", again: chance(0.4) });
				if (chance(0.3)) ops.push(emit());
			}
			out.push({ key, run: chance(0.7) ? 1 : 2, ops });
		}
		return out;
	};
	const script = [];
	const hostOps = (p) => {
		if (rules.host && chance(p)) script.push(emit());
		if (rules.refuse && chance(0.3)) script.push(refuse());
		if (rules.asks && chance(0.4)) {
			const read = { op: "read", ch: channel() };
			script.push(read);
			if (rules.host && chance(0.3)) script.push({ ...emit(), ch: read.ch });
			if (chance(0.3)) script.push({ ...read });
		}
	};
	if (rules.early) hostOps(0.8);
	const among = keysOf(({ phase, reads }) => phase.endsWith("STARTUP") && reads.length === 0);
	if (chance(rules.restart && 0.7)) {
		const hooks = keysOf(({ hook }) => hook !== null);
		const throws =
			hooks.length > 0 && chance(0.4) ? `h${pick(rand, hooks)}` : `r${pick(rand, starts)}`;
		script.push({ op: "startup", acts: acts(among), throws });
		hostOps(0.4);
	}
	script.push({ op: "startup", acts: acts(among) });
	const later = keysOf(({ late }) => late);
	const gated = keysOf((spec) => spec.gated && spec.phase !== "STARTUP");
	const asleep = new Map();
	let dt = pick(rand, rules.dts);
	let saved = false;
	for (let i = 0; i < (rules.updates ?? 10); i++) {
		hostOps(0.6);
		const calm = (length) => ({ op: "frame", dt: length, acts: [], skips: [], silent: [] });
		if (chance(rules.calm)) {
			script.push(calm(1), calm(0), calm(0), { op: "save" });
			script.push({ op: "load", into: pick(rand, ["same", "new"]) }, emit());
			script.push(calm(0), calm(0), calm(1));
			saved = true;
		}
		if (chance(rules.torn)) {
			script.push(calm(1), emit(), { ...calm(1), throws: `r${pick(rand, inUpdate)}` });
			script.push({ op: "save" }, { op: "load", into: pick(rand, ["same", "new"]) }, calm(1));
			saved = true;
		}
		const steppers = keysOf(({ phase, reads }) => phase === "FIXED_UPDATE" && reads.length > 0);
		if (steppers.length > 0 && chance(rules.unfixed)) {
			const key = pick(rand, steppers);
			const ch = pick(rand, systems[key].reads);
			script.push({ op: "join", key }, calm(1), calm(1), { ...emit(), ch }, calm(0.25));
			script.push({ ...calm(0.25), throws: `r${pick(rand, inUpdate)}` });
			for (const k of steppers) script.push({ op: "leave", key: k });
			script.push(calm(0), { op: "join", key }, calm(1));
		}
		if (chance(rules.spent)) {
			script.push(calm(1), calm(1), emit(), calm(0.25));
			if (chance(0.5)) script.push({ ...calm(1), throws: `r${pick(rand, inUpdate)}` }, calm(0));
			else script.push(calm(3));
			script.push({ op: "save" });
			script.push({ op: "load", into: pick(rand, rules.loads) });
			saved = true;
		}
		if (rules.late) {
			if (chance(0.3)) script.push({ op: "join", key: pick(rand, later) });
			if (chance(0.15))
				script.push({
					op: "leave",
					key: pick(
						rand,
						keysOf((x) => x.reads.length > 0)
					)
				});
			const some = observers.length > 0 ? below(observers.length) : -1;
			if (some >= 0 && chance(0.25)) script.push({ op: "watch", key: some });
			if (some >= 0 && chance(0.12)) script.push({ op: "unwatch", key: some });
		}
		if (rules.loads !== undefined) {
			if (chance(0.3)) {
				script.push({ op: "save" });
				saved = true;
				hostOps(0.6);
			} else if (saved && chance(0.45)) {
				script.push({ op: "load", into: pick(rand, rules.loads) });
				hostOps(0.6);
			}
		}
		// The lengths stay the same for a while, so a pause and a run of short updates are long.
		if (chance(rules.steady ? 0.5 : 1)) dt = pick(rand, rules.dts);
		const frame = {
			op: "frame",
			dt,
			acts: acts(rules.flushes ? inFrame : inUpdate),
			skips: [],
			silent: []
		};
		for (const key of gated) {
			if (!asleep.has(key) && chance(0.45)) asleep.set(key, chance(rules.long) ? 2 + below(4) : 1);
			if (!asleep.has(key)) continue;
			const step = systems[key].phase === "FIXED_UPDATE" && chance(0.4) ? 1 + below(2) : null;
			frame.skips.push({ key, step });
			const left = asleep.get(key) - 1;
			if (left === 0) asleep.delete(key);
			else asleep.set(key, left);
		}
		if (rules.silent) frame.silent = systems.map((_, key) => key).filter(() => chance(0.12));
		if (chance(rules.throws)) {
			const observer = observers.length > 0 && chance(0.4);
			frame.throws = observer ? `o${below(observers.length)}` : `r${below(systems.length)}`;
			frame.transact = chance(rules.transact);
			frame.retry = chance(0.4);
		}
		script.push(frame);
	}
	hostOps(0.5);
	const last = chance(0.5);
	return { channels, systems, observers, script, last, mark: rules.marks ? pick(rand, MARKS) : "" };
}
