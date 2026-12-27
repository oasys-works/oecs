/**
 * The model of the change layer, and its generators. `changes.mjs` compares the engine
 * with it.
 *
 * This file imports nothing from the engine. It has no tick and no row. A clock counts the
 * steps of the history, and the ledger notes three things at each step:
 *
 *   - a change: the value or the visibility of a component of one entity changed. Each
 *     reader that sees whole archetypes must hear of it.
 *   - a record: a call named one entity. Each reader that sees single entities must hear
 *     of it, and of nothing else.
 *   - a stamp: something touched a component in one group of entities. Only a stamp allows
 *     a report of that group, so a report with no stamp is wrong.
 */
export const SHAPES = {
	A: { valued: true },
	B: { valued: true },
	T: {},
	D: {},
	S: { valued: true, sparse: true }
};
export const NAMES = Object.keys(SHAPES);
export const DENSE = NAMES.filter((n) => !SHAPES[n].sparse);
export const COLUMNS = DENSE.filter((n) => SHAPES[n].valued);
export const VALUED = NAMES.filter((n) => SHAPES[n].valued);
export const isSparse = (name) => SHAPES[name].sparse === true;

export const pick = (rand, list) => list[Math.floor(rand() * list.length)];

/** Whether an entity matches a query. `disabled` stands for `includeDisabled()`. */
export function matches(query, e) {
	if (e.off && !query.disabled) return false;
	return (
		query.all.every((n) => e.held.has(n)) &&
		!query.none.some((n) => e.held.has(n)) &&
		(query.any.length === 0 || query.any.some((n) => e.held.has(n)))
	);
}

export const showQuery = ({ all, none, any, disabled }) =>
	[
		`query(${all.join(", ")})`,
		none.length > 0 ? `.not(${none.join(", ")})` : "",
		any.length > 0 ? `.or(${any.join(", ")})` : "",
		disabled ? ".includeDisabled()" : ""
	].join("");

/** A reader that has not looked yet. */
export const NEVER = { t: 0, seen: null };

const BY_COLUMN = ["ticksMut", "a worker pass", "a backend pass"];

// ── the ledger ──────────────────────────────────────────────────────────────
export class Ledger {
	constructor({ tracked }) {
		this.tracked = new Set(tracked);
		this.clock = 0;
		this.value = 100;
		// Who acts now. An archetype observer never hears of what it wrote itself.
		this.by = "the host";
		// Who queued the command that lands now.
		this.from = null;
		// The writes of an effect, while a view can still hold an older value.
		this.trail = null;
		this.live = new Map();
		this.stamps = new Map();
		this.used = new Set();
	}

	/** The clock never goes back, so a state that comes back keeps its old order. */
	keep() {
		const { live, stamps, used } = this;
		return structuredClone({ live, stamps, used });
	}

	putBack(kept) {
		Object.assign(this, structuredClone(kept));
	}

	now() {
		return ++this.clock;
	}

	/** The dense components of an entity. The engine keeps each such set in one archetype. */
	group(e) {
		return DENSE.filter((n) => e.held.has(n)).join("");
	}

	stamp(group, name, why) {
		if (isSparse(name)) return;
		const spot = `${group} ${name}`;
		if (!this.stamps.has(spot)) this.stamps.set(spot, []);
		this.stamps.get(spot).push({ t: this.clock, why, by: this.by, from: this.from });
	}

	change(e, name, why) {
		(e.changes[name] ??= []).push({ t: this.clock, why, by: this.by, from: this.from });
		this.trail?.push([e, name, e.values[name]]);
		this.stamp(this.group(e), name, why);
	}

	record(e, name, why) {
		if (this.tracked.has(name)) {
			(e.records[name] ??= []).push({ t: this.clock, why, by: this.by, from: this.from });
		}
	}

	/** An entity came to a group, so each component of that group has a new row. */
	arrive(e, why) {
		const group = this.group(e);
		for (const name of e.held) this.stamp(group, name, why);
	}

	holders(name, { off = true } = {}) {
		return [...this.live.keys()].filter((k) => {
			const e = this.live.get(k);
			return e.held.has(name) && (off || !e.off);
		});
	}

	// ── what a call does ────────────────────────────────────────────────────
	write(key, name, why, { record = true, value = ++this.value } = {}) {
		const e = this.live.get(key);
		this.now();
		e.values[name] = value;
		this.change(e, name, why);
		if (record) this.record(e, name, why);
		return value;
	}

	mark(key, name) {
		const e = this.live.get(key);
		this.now();
		const why = isSparse(name) ? "markChanged on a sparse component" : "markChanged";
		if (isSparse(name) && !this.tracked.has(name)) return;
		this.change(e, name, why);
		this.record(e, name, why);
	}

	/** `cols.mut` counts as a write of the archetype, whether or not a value changes. */
	touch(groups, name, why) {
		this.now();
		for (const group of groups) this.stamp(group, name, why);
	}

	/** A component that is new on the entity. `onAdd` reports it, so it makes no record. */
	_join(e, name, value) {
		e.held.add(name);
		e.values[name] = value;
		e.changes[name] = [{ t: this.clock, why: "a new component", by: this.by, from: this.from }];
		e.records[name] = [];
	}

	_replace(e, name, value, why) {
		e.values[name] = value;
		this.change(e, name, why);
		this.record(e, name, why);
	}

	/** `values` holds one value for each name. `stepwise` is a call that adds one component
	 * after the other, so the entity passes through a group for each of them. */
	add(key, names, values, how, stepwise) {
		const e = this.live.get(key);
		const added = names.filter((n) => !e.held.has(n));
		const why = `an overwrite by ${how}`;
		this.now();
		names.forEach((name, i) => {
			if (!added.includes(name)) {
				if (stepwise) this._replace(e, name, values[i], why);
				return;
			}
			this._join(e, name, values[i]);
			if (stepwise && !isSparse(name)) this.arrive(e, "a move");
		});
		if (stepwise) return added;
		if (added.some((n) => !isSparse(n))) this.arrive(e, "a move");
		names.forEach((name, i) => {
			if (!added.includes(name)) this._replace(e, name, values[i], why);
		});
		return added;
	}

	/** The entity lost the component. The report of an earlier write still waits, and it
	 * goes out when the component is back before the next report. That holds for a call that
	 * names the entity. The docs say nothing about a write through whole columns. */
	_leave(e, name) {
		for (const { t, why } of e.records[name] ?? []) {
			const ghost = ((e.ghosts ??= {})[name] ??= { t: 0, sure: 0 });
			ghost.t = t;
			if (!BY_COLUMN.includes(why)) ghost.sure = t;
		}
		e.records[name] = [];
	}

	/** A removal and an add of one component in one flush. */
	renew(key, name, value) {
		const e = this.live.get(key);
		this.now();
		this._leave(e, name);
		e.values[name] = value;
		this.change(e, name, "a removal and an add in one flush");
	}

	drop(key, names, stepwise) {
		const e = this.live.get(key);
		const gone = names.filter((n) => e.held.has(n));
		if (gone.length === 0) return gone;
		this.now();
		for (const name of gone) {
			e.held.delete(name);
			this._leave(e, name);
			delete e.values[name];
			delete e.changes[name];
			if (stepwise && !isSparse(name)) this.arrive(e, "a move");
		}
		if (!stepwise && gone.some((n) => !isSparse(n))) this.arrive(e, "a move");
		return gone;
	}

	spawn(key, names, values, stepwise = false) {
		this.used.add(key);
		this.now();
		const e = { held: new Set(), values: {}, off: false, changes: {}, records: {} };
		this.live.set(key, e);
		names.forEach((name, i) => {
			this._join(e, name, values[i]);
			if (stepwise) this.arrive(e, "a spawn");
		});
		if (!stepwise) this.arrive(e, "a spawn");
	}

	kill(key) {
		this.now();
		this.live.delete(key);
	}

	/** Gives `false` when the entity has that state already. */
	toggle(key, off) {
		const e = this.live.get(key);
		if (e.off === off) return false;
		this.now();
		e.off = off;
		if (off) return true;
		for (const name of e.held) {
			this.change(e, name, "an enable");
			this.record(e, name, "an enable");
		}
		return true;
	}

	/** One pass over many entities at a time, by a worker or a backend. */
	pass(keys, groups, names, why, step) {
		this.now();
		for (const name of names) {
			for (const group of groups) this.stamp(group, name, why);
			for (const key of keys) {
				const e = this.live.get(key);
				if (!e.held.has(name)) continue;
				if (step !== undefined && name === names[0]) e.values[name] += step;
				this.change(e, name, why);
				this.record(e, name, why);
			}
		}
	}

	/** Each loaded value is a change. */
	load(kept) {
		this.live = structuredClone(kept.live);
		this.now();
		for (const e of this.live.values()) {
			delete e.ghosts;
			for (const name of e.held) {
				e.changes[name] = [];
				e.records[name] = [];
				this.change(e, name, "a load");
				this.record(e, name, "a load");
			}
		}
	}

	// ── what a reader hears ─────────────────────────────────────────────────
	seen(queries) {
		return queries.map(
			(query) => new Set([...this.live].filter(([, e]) => matches(query, e)).map(([k]) => k))
		);
	}

	/** The baseline of a reader that looked just now. `heard` is the time of its first own flush
	 * that did the work of others, and `by` is its own name. */
	base(queries, { heard = null, by = null } = {}) {
		const t = this.clock;
		return { t, seen: this.seen(queries), heard, by };
	}

	/** Whether a reader must hear of a change. In its own flush it hears of the observers, and
	 * of the commands that others queued. */
	news({ t, by, from }, base) {
		if (t > base.t) return true;
		if (base.heard == null || t <= base.heard) return false;
		return by === "a command" ? from !== base.by : by.startsWith("observer") && by !== base.by;
	}

	stamped(group, names, from, counts = () => true) {
		return names.some((name) =>
			(this.stamps.get(`${group} ${name}`) ?? []).some((s) => s.t > from && counts(s))
		);
	}

	/** The groups that `changed(names)` must report, with the reasons, and those that it
	 * may. An entity that did not match at the last look is news to the reader. */
	groups(query, at, names, base) {
		const members = new Map();
		const must = new Map();
		for (const [key, e] of this.live) {
			if (!matches(query, e)) continue;
			const group = this.group(e);
			if (!members.has(group)) members.set(group, []);
			members.get(group).push(key);
			const whys = names.flatMap((n) =>
				(e.changes[n] ?? []).filter((c) => this.news(c, base)).map(({ why }) => why)
			);
			if (whys.length === 0 && base.seen !== null && !base.seen[at].has(key)) whys.push("a move");
			if (whys.length > 0) must.set(group, [...(must.get(group) ?? []), { key, whys }]);
		}
		const from = base.heard ?? base.t;
		const may = new Set([...members.keys()].filter((g) => this.stamped(g, names, from)));
		return { members, must, may };
	}

	/** The entities that the row ticks of `name` must report, and those that they may. */
	rows(query, name, base) {
		const must = new Map();
		const may = new Set();
		for (const [key, e] of this.live) {
			if (!matches(query, e) || !e.held.has(name)) continue;
			const records = e.records[name] ?? [];
			const whys = records.filter((c) => this.news(c, base)).map(({ why }) => why);
			if (whys.length > 0) must.set(key, whys);
			// No rule says whether the row tick of a component that left and came back
			// still holds a write from before.
			const from = base.heard ?? base.t;
			if (records.some(({ t }) => t > from) || e.ghosts?.[name]?.t > from) may.add(key);
		}
		return { must, may };
	}

	describe(key) {
		const e = this.live.get(key);
		if (e === undefined) return `e${key}, which is dead`;
		return `e${key} with ${[...e.held].join("") || "nothing"}${e.off ? ", disabled" : ""}`;
	}
}

/** The reason that says most about a miss. A miss with a plain write among its reasons is
 * about the reader, and not about the write that also needs a fix. */
const PLAIN = [
	"setField",
	"updateField",
	"ref",
	"a cursor",
	"queue.setField",
	"cols.mut",
	"ticksMut",
	"a worker pass",
	"a spawn",
	"a new component",
	"a move",
	"a load",
	"a removal and an add in one flush"
];
export function mainReason(whys) {
	const rank = (why) => {
		const i = PLAIN.indexOf(why);
		return i < 0 ? PLAIN.length : i;
	};
	const [first] = [...whys].sort((a, b) => rank(a) - rank(b));
	return rank(first) < PLAIN.indexOf("a worker pass") ? "a write" : first;
}

// ── the generators ──────────────────────────────────────────────────────────
export const PHASES = ["FIXED_UPDATE", "PRE_UPDATE", "UPDATE", "POST_UPDATE"];
const HOWS = ["setField", "setField", "updateField", "ref", "cursor"];

export function randomQuery(rand) {
	const all = [pick(rand, COLUMNS)];
	if (rand() < 0.3) all.push(all[0] === "A" ? "B" : "A");
	const rest = DENSE.filter((n) => !all.includes(n));
	const none = rand() < 0.3 ? [pick(rand, rest)] : [];
	const any = rand() < 0.15 ? rest.filter((n) => !none.includes(n)) : [];
	return { all, none, any, disabled: rand() < 0.12 };
}

/** Builds one case. `rules` turns on each kind of call and each kind of reader, so a family
 * can leave out what another finding breaks. */
export class Author {
	constructor(rand, rules) {
		this.rand = rand;
		this.rules = rules;
		this.keys = 0;
	}

	key() {
		return this.keys++;
	}

	any() {
		return Math.floor(this.rand() * 1e6);
	}

	names() {
		const { rand } = this;
		const names = [pick(rand, COLUMNS)];
		for (const n of NAMES) if (!names.includes(n) && rand() < 0.35) names.push(n);
		return names;
	}

	/** One call that writes, for the host, a system or a callback. */
	op(by) {
		const { rand, rules } = this;
		const host = by === "host";
		const inside = by === "observer";
		const roll = rand();
		const deferred = host
			? pick(rand, rules.solid ? ["queue"] : ["now", "now", "queue"])
			: "commands";
		const direct = () => (host && rand() < 0.25 ? "queue" : pick(rand, HOWS));
		if (inside && !(rules.cascade && rand() < 0.35)) {
			if (rand() < 0.25) return this.mut();
			return { op: "set", key: this.any(), name: pick(rand, VALUED), how: pick(rand, HOWS) };
		}
		if (rules.marks && !host && roll < 0.25) {
			return { op: "mark", key: this.any(), name: pick(rand, COLUMNS) };
		}
		if (rules.sparseMarks && !host && roll > 0.7) return { op: "mark", key: this.any(), name: "S" };
		if (rules.returns && rand() < 0.3) {
			const how = host ? "now" : "commands";
			return {
				op: "renew",
				key: this.any(),
				name: pick(rand, VALUED),
				how,
				written: rand() < 0.7
			};
		}
		if (rules.toggles && rand() < 0.35) {
			const op = rand() < 0.5 ? "off" : "on";
			return { op, key: this.any(), how: deferred, idle: op === "on" && rand() < 0.25 };
		}
		if (rules.disables && rand() < 0.08) return { op: "off", key: this.any(), how: deferred };
		if (rules.overwrites && rand() < 0.3) {
			const names = [pick(rand, VALUED)];
			for (const n of ["A", "B", "S", "T"]) {
				if (!names.includes(n) && rand() < 0.2) names.push(n);
			}
			const hows = host ? ["now", "queue"] : ["commands"];
			if (!host && names.every(isSparse)) hows.push("addSparse");
			return { op: "over", key: this.any(), names, how: pick(rand, hows) };
		}
		if (roll < 0.45) {
			return { op: "set", key: this.any(), name: pick(rand, VALUED), how: direct() };
		}
		if (roll < 0.6) return this.mut();
		if (roll < 0.72) {
			const name = pick(rand, ["T", "D", "B", "S", "A"]);
			const names = rand() < 0.2 ? [name, name === "T" ? "D" : "T"] : [name];
			return { op: rand() < 0.6 ? "add" : "drop", key: this.any(), names, how: deferred };
		}
		if (roll < 0.76 && !host) {
			return { op: "renew", key: this.any(), name: pick(rand, COLUMNS), how: "commands" };
		}
		if (roll < 0.76 && rand() < 0.4) return { op: "flush" };
		if (roll < 0.8 && host && !rules.solid) {
			return {
				op: pick(rand, ["batchAdd", "batchDrop"]),
				key: this.any(),
				name: pick(rand, ["T", "B"])
			};
		}
		if (roll < 0.92) {
			const how = deferred === "now" ? pick(rand, ["now", "template", "many"]) : deferred;
			const count = how === "many" ? 1 + Math.floor(rand() * 4) : 1;
			const keys = Array.from({ length: count }, () => this.key());
			return { op: "spawn", keys, names: this.names(), how };
		}
		return { op: "kill", key: this.any(), how: deferred };
	}

	plainSet() {
		return { op: "set", key: this.any(), name: pick(this.rand, VALUED), how: "setField" };
	}

	mut() {
		const { rand } = this;
		const modes = ["raw", "ticks", "mark", "idle", "idleTicks"];
		const step = pick(rand, [1, 1, 2, 3]);
		return { op: "mut", name: pick(rand, COLUMNS), mode: pick(rand, modes), step };
	}

	sweep() {
		const { rand } = this;
		return {
			op: "sweep",
			name: pick(rand, VALUED),
			how: pick(rand, HOWS),
			step: pick(rand, [1, 1, 2])
		};
	}

	ops(by, most, frames, share) {
		const { rand, rules } = this;
		const plan = {};
		for (const f of frames) {
			if (rand() >= share) continue;
			const list = Array.from({ length: 1 + Math.floor(rand() * most) }, () => this.op(by));
			if (rules.crowd && by !== "observer" && rand() < 0.4) list.push(this.sweep());
			plan[f] = list;
		}
		return plan;
	}

	look(queries, tracked, where) {
		const { rand } = this;
		const at = Math.floor(rand() * queries.length);
		const { all } = queries[at];
		const names = all.length > 1 && rand() < 0.4 ? all : [pick(rand, all)];
		const walks = ["forEachArchetype", "forEachColumns"];
		if (tracked.includes(names[0])) walks.push("rows", "changed rows");
		if (!["condition", "host"].includes(where) && tracked.includes("S") && rand() < 0.3) {
			return { walk: "sparseChanged", at: 0, names: ["S"] };
		}
		return { walk: pick(rand, walks), at, names };
	}

	looks(queries, tracked, where, most) {
		const count = 1 + Math.floor(this.rand() * most);
		return Array.from({ length: count }, () => this.look(queries, tracked, where));
	}
}
