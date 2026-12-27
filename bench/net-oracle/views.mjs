/**
 * The random lives of Solid views. A view comes with an owner or without one, and it ends by
 * its own `dispose()`, with its owner, or when an effect or a memo runs again. A model holds the
 * entities and the owners. The layer holds these rules:
 *
 *   - a view shows each enabled entity that holds its component, with the values of the world,
 *     also when the component is a tag, and `singleton` and `fields` can name no field,
 *   - a view lives as long as its owner, and a view with no owner lives until `dispose()`. A
 *     `dispose()` of a view that ended does nothing,
 *   - after a view ended, its projection never runs, and what it showed stays,
 *   - a view that ends in the middle of a publish, by a projection or an `eq`, takes nothing from
 *     the others. The same history with that end after the update gives each other view the same
 *     calls,
 *   - the same holds in the publish after a restore of a save,
 *   - a projection or an `eq` that throws keeps its own row as it was, and nothing else. The
 *     first error comes out of the call that published, and the next publish tries the row again,
 *   - a view whose first projection throws does not exist,
 *   - after the last view of a component, no write of it is recorded.
 *
 * The change layer holds which changes a view must report.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { rng } from "./spec.mjs";

const SALT = 0x2d99e3b7;
const chance = (rand, p) => rand() < p;
const upTo = (rand, n) => Math.floor(rand() * n);
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const kindOf = ({ kind, comp, grain }) =>
	`${kind} view of a ${comp === "T" ? "tag" : "component"}${kind === "singleton" ? "" : `, ${grain} grain`}`;
const FIRST = "a tag that comes before its view";
const LATER = "a tag that comes after its view";
const OWNED = "a view that ends with a root";
const RERUN = { effect: "an effect that runs again", memo: "a memo that runs again" };
const UNOWNED = "a view with no owner inside an owner";
const TWICE = "a dispose of a view that ended";
const REST = "a component whose last view ended, and a write of it";
const MIDDLE = "a view that ends in a publish, with views after it";
const SELF = "a view that ends in its own projection, with rows to come";
const OTHER = "a view that a projection of another view ends";
const EARLIER = "a view that ends after its publish, in the same round";
const IN_EQ = "a view that ends in an eq";
const IN_MEMO = "a memo that runs again in a publish";
const LOADED = "a view that ends in the publish after a restore";
const THROWN = {
	project: "a projection that throws, with rows or views after it",
	eq: "an eq that throws",
	load: "a projection that throws in a restore",
	seed: "a view whose first projection throws",
	twice: "two rows that throw in one publish",
	gone: "a row that threw and that is gone in the next publish"
};

const FIELDS = { H: ["hp", "mp"], K: ["v"], T: [] };
const COMPS = ["H", "K", "T"];

/** The entities as plain data. `H` and `K` hold values, and `T` is a tag. */
class Facts {
	constructor() {
		this.all = [];
	}

	copy() {
		return structuredClone(this.all);
	}

	shown(comp) {
		return this.all.flatMap((e, key) => (e.alive && !e.off && e[comp] !== null ? [key] : []));
	}

	value(key, { comp, kind, fields }) {
		const e = this.all[key];
		if (kind === "component") return comp === "T" ? `entity ${key}` : e[comp][FIELDS[comp][0]];
		return JSON.stringify(Object.fromEntries(fields.map((f) => [f, e[comp][f]])));
	}
}

/** What a projection or an `eq` of a history throws. */
class Planned extends Error {}

/** Solid runs a memo again when somebody reads it, and an effect after the publish. */
const runsAtOnce = ({ kind, kids }) => kind === "memo" && kids.every(runsAtOnce);

class ViewRun {
	/** `later` holds the ends of another run, by round. This run makes them after the round. */
	constructor(lib, made, stats, later = null) {
		Object.assign(this, { lib, stats, later, ...made });
		this.facts = new Facts();
		this.ids = [];
		this.keys = new Map();
		this.views = [];
		this.roots = [];
		this.log = [];
		this.update = 0;
		this.publishing = false;
		this.ends = [];
		this.fired = new Map();
		this.todo = [];
		this.saves = [];
		/** The first error of a history in the call that runs. */
		this.fault = null;
		/** The host wrote, and no update came yet. */
		this.behind = false;
	}

	build() {
		const { lib } = this;
		const ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20 },
			deterministic: true,
			onWarn: () => {},
			plugins: [lib.snapshots(), lib.solid()]
		});
		this.ecs = ecs;
		this.def = {
			H: ecs.registerComponent({ hp: "i32", mp: "i32" }, { name: "H" }),
			K: ecs.registerComponent({ v: "i32" }, { name: "K" }),
			T: ecs.registerTag({ name: "T" })
		};
		const fn = (ctx) => {
			for (const op of this.todo) this.change(op, ctx);
		};
		const writes = Object.values(this.def);
		ecs.addSystems(
			lib.SCHEDULE.UPDATE,
			ecs.registerSystem({ reads: writes, writes, fn, spawns: [], exclusive: true })
		);
		ecs.startup();
	}

	// ── the changes of the world ────────────────────────────────────────────
	bundle(comp, values) {
		return comp === "T" ? this.def.T() : this.def[comp](values);
	}

	/** The entity of an op, or null when the op has nothing to do. */
	target(op) {
		const alive = this.facts.all.flatMap((e, key) => (e.alive && !e.busy ? [key] : []));
		return alive.length === 0 ? null : alive[op.at % alive.length];
	}

	change(op, ctx) {
		const { ecs, facts, ids, stats } = this;
		stats.ops++;
		if (op.op === "spawn") {
			const id = ctx.commands.spawn();
			const e = { alive: true, off: false, busy: true, H: null, K: null, T: null };
			for (const comp of op.comps) {
				const values = Object.fromEntries(FIELDS[comp].map((f, i) => [f, op.value + i]));
				ctx.commands.add(id, this.bundle(comp, values));
				e[comp] = values;
				this.sawTag(comp);
			}
			this.keys.set(id, ids.length);
			ids.push(id);
			facts.all.push(e);
			return;
		}
		const key = this.target(op);
		if (key === null) return;
		const e = facts.all[key];
		const { comp } = op;
		switch (op.op) {
			case "despawn":
				ctx.commands.despawn(ids[key]);
				e.alive = false;
				return;
			case "toggle":
				if (e.off) ctx.commands.enable(ids[key]);
				else ctx.commands.disable(ids[key]);
				e.off = !e.off;
				e.busy = true;
				return;
			case "swap":
				e.busy = true;
				if (e[comp] === null) {
					e[comp] = Object.fromEntries(FIELDS[comp].map((f, i) => [f, op.value + i]));
					ctx.commands.add(ids[key], this.bundle(comp, e[comp]));
					this.sawTag(comp);
				} else {
					ctx.commands.remove(ids[key], this.def[comp]);
					e[comp] = null;
				}
				return;
			case "write": {
				if (comp === "T" || e[comp] === null) return;
				const field = FIELDS[comp][op.value % FIELDS[comp].length];
				(ctx ?? ecs).setField(ids[key], this.def[comp], field, op.value);
				e[comp][field] = op.value;
				if (this.views.some((v) => v.comp === comp) && !this.live().some((v) => v.comp === comp))
					stats.saw(REST);
				return;
			}
			default:
				throw new Error(`no change ${op.op}`);
		}
	}

	sawTag(comp) {
		if (comp === "T" && this.live().some((v) => v.comp === "T")) this.stats.saw(LATER);
	}

	// ── the views ───────────────────────────────────────────────────────────
	live() {
		return this.views.filter(({ ended }) => !ended);
	}

	/** Make a view of `spec`, and note its owner. */
	addView(spec, owner) {
		const { ecs, lib, facts, stats } = this;
		const { comp, kind, grain, fields } = spec;
		const def = this.def[comp];
		const v = this.views.length;
		const entry = { ...spec, v, owner: spec.free ? null : owner, ended: false, born: this.update };
		// The entities whose call threw in the last publish, and the rows after the publish before.
		Object.assign(entry, { failed: new Set(), shows: new Map() });
		this.views.push(entry);
		if (comp === "T" && facts.shown("T").length > 0) stats.saw(FIRST);
		if (spec.free && owner !== null) stats.saw(UNOWNED);
		stats.saw(kindOf(spec));
		const project = (row) => this.project(entry, row);
		const eq = (a, b) => {
			this.middle(entry, "eq");
			return a === b;
		};
		const sees = (a, b) => {
			this.middle(entry, "eq");
			return fields.every((f) => a[f] === b[f]);
		};
		const make = () => {
			if (kind === "singleton") {
				const at = facts.all.length === 0 ? null : spec.at % facts.all.length;
				entry.key = at;
				// An id of nobody is as good as one of an entity that is gone.
				return ecs.solid.singleton(def, at === null ? 0 : this.ids[at], fields);
			}
			if (kind === "fields") {
				const options = { granularity: grain };
				if (spec.eq) options.eq = sees;
				return ecs.solid.fields(def, fields, options);
			}
			return ecs.solid.component(def, project, { granularity: grain, ...(spec.eq ? { eq } : {}) });
		};
		this.seeds = spec.bad;
		try {
			entry.view = spec.free ? lib.reactive.runWithOwner(null, make) : make();
		} catch (error) {
			if (!(error instanceof Planned)) throw error;
			stats.saw(THROWN.seed);
			Object.assign(entry, { ended: true, why: "a throw in its first projection", frozen: "" });
			this.fault = null;
		}
		this.seeds = undefined;
		return entry;
	}

	/** Throw in the call of a projection or an `eq` for one row. */
	fail(entry, text) {
		const error = new Planned(`${text} of ${this.name(entry)}`);
		this.fault ??= error;
		entry.failed.add(entry.now);
		throw error;
	}

	project(entry, row) {
		const { comp } = entry;
		const key = this.keys.get(row.eid);
		if (entry.ended) {
			const why = entry.why ?? "its dispose()";
			differ("a view that runs after its end", `${this.name(entry)} ran after ${why}`);
		}
		const value = comp === "T" ? `entity ${key}` : row.field(FIELDS[comp][0]);
		this.log.push([this.update, entry.v, key, value]);
		entry.now = row.eid;
		if (this.seeds !== undefined && --this.seeds === 0) this.fail(entry, "a first projection");
		this.middle(entry, "project");
		entry.failed.delete(entry.now);
		// The row shows this value, if no `eq` throws after it.
		entry.old = entry.shows.get(entry.now);
		entry.shows.set(entry.now, value);
		return value;
	}

	name({ v, ...spec }) {
		return `view ${v} (${kindOf(spec)})`;
	}

	/** The ends that the history plans for this call of a projection or an `eq`. */
	middle(entry, site) {
		// A memo that runs again seeds its views, and that is no call of the publish.
		if (!this.publishing || this.ending) return;
		this.turns[site]++;
		for (const end of this.ends) {
			if (end.done || end.site !== site || end.turn !== this.turns[site]) continue;
			end.done = true;
			if (end.op === "throw") {
				const { stats } = this;
				if (this.fault !== null) stats.saw(THROWN.twice);
				if (site === "eq") stats.saw(THROWN.eq);
				else stats.saw(this.loading ? THROWN.load : THROWN.project);
				if (site === "eq") entry.shows.set(entry.now, entry.old);
				this.fail(entry, site === "eq" ? "an eq" : "a projection");
			}
			this.fired.set(this.update, [...(this.fired.get(this.update) ?? []), end]);
			const before = this.live();
			this.ending = true;
			this.running = entry;
			this.end(end);
			this.running = null;
			this.ending = false;
			this.sawMiddle(entry, before, site, end);
		}
	}

	sawMiddle(entry, before, site, end) {
		const { stats } = this;
		const gone = before.filter(({ ended }) => ended);
		if (gone.length === 0) return;
		const last = before.at(-1).v;
		if (gone.some(({ v }) => v < last)) stats.saw(MIDDLE);
		if (gone.includes(entry) && site === "project") stats.saw(SELF);
		if (gone.some((one) => one !== entry)) stats.saw(OTHER);
		if (gone.some(({ v }) => v < entry.v)) stats.saw(EARLIER);
		if (site === "eq") stats.saw(IN_EQ);
		if (end.op === "poke") stats.saw(IN_MEMO);
		if (this.loading) stats.saw(LOADED);
	}

	// ── the owners ──────────────────────────────────────────────────────────
	/** Make what `spec` holds inside the owner `node`. */
	fill(node, spec) {
		const { reactive } = this.lib;
		for (const view of spec.views) this.addView(view, node);
		for (const kid of spec.kids ?? []) {
			const child = { kids: [], runs: 0, atOnce: runsAtOnce(kid) };
			node.kids.push(child);
			const [read, write] = reactive.createSignal(0);
			child.poke = () => {
				this.stats.saw(RERUN[kid.kind]);
				write(read.last + 1);
				if (kid.kind === "memo") child.read();
			};
			const body = () => {
				read.last = read();
				this.clear(child, RERUN[kid.kind]);
				child.runs++;
				this.fill(child, kid);
				return child.runs;
			};
			if (kid.kind === "effect") reactive.createEffect(body);
			else child.read = reactive.createMemo(body);
		}
	}

	/** Every view and every owner below `node` is over. */
	clear(node, why) {
		for (const kid of node.kids) {
			this.clear(kid, why);
		}
		node.kids = [];
		for (const entry of this.views) if (entry.owner === node && !entry.ended) this.over(entry, why);
	}

	over(entry, why) {
		Object.assign(entry, { ended: true, why, over: this.update });
		// A view that ends in its own call can still write the row of that call.
		entry.frozen = entry === this.running ? null : this.look(entry);
	}

	nodes() {
		const out = [];
		const visit = (node) => {
			for (const kid of node.kids) {
				out.push(kid);
				visit(kid);
			}
		};
		this.roots.forEach(visit);
		return out;
	}

	end(op) {
		const { roots, stats } = this;
		if (op.op === "end") {
			const root = roots[op.root % Math.max(1, roots.length)];
			if (root === undefined || root.ended) return;
			root.ended = true;
			if (this.live().some(({ owner }) => owner !== null)) stats.saw(OWNED);
			this.clear(root, "the end of its root");
			root.dispose();
			return;
		}
		if (op.op === "poke") {
			const nodes = this.nodes().filter(({ atOnce }) => op.site === undefined || atOnce);
			nodes[op.node % Math.max(1, nodes.length)]?.poke();
			return;
		}
		const entry = this.views[op.view % Math.max(1, this.views.length)];
		if (entry?.view === undefined) return;
		if (entry.ended) stats.saw(TWICE);
		else this.over(entry, "its dispose()");
		entry.view.dispose();
	}

	// ── one step of the history ─────────────────────────────────────────────
	step(op) {
		const { lib, ecs, facts } = this;
		switch (op.op) {
			case "root": {
				const root = { kids: [], ended: false };
				this.roots.push(root);
				lib.reactive.createRoot((dispose) => {
					root.dispose = dispose;
					this.fill(root, op);
				});
				return;
			}
			case "view":
				this.addView(op.view, null);
				return;
			case "update":
				this.publish(op, () => {
					this.todo = op.changes;
					ecs.update(0);
				});
				for (const e of facts.all) e.busy = false;
				return;
			case "host":
				for (const change of op.changes) this.change(change, null);
				return;
			case "save":
				this.saves.push({
					bytes: ecs.snapshots.capture(),
					facts: facts.copy(),
					ids: [...this.ids]
				});
				return;
			case "load": {
				const save = this.saves[op.save % Math.max(1, this.saves.length)];
				if (save === undefined) return;
				facts.all = structuredClone(save.facts);
				this.ids = [...save.ids];
				this.keys = new Map(this.ids.map((id, key) => [id, key]));
				this.loading = true;
				this.publish(op, () => ecs.snapshots.restore(save.bytes));
				this.loading = false;
				return;
			}
			default:
				this.end(op);
		}
	}

	/** Run `call`, in which the views publish. */
	publish({ ends = [] }, call) {
		const { ecs } = this;
		this.update++;
		this.turns = { project: 0, eq: 0 };
		this.ends = this.later === null ? structuredClone(ends) : [];
		this.publishing = true;
		this.fault = null;
		const again = this.live().flatMap(({ failed }) => [...failed]);
		for (const { failed } of this.live()) failed.clear();
		let thrown = null;
		try {
			call();
		} catch (error) {
			if (!(error instanceof Planned)) throw error;
			thrown = error;
		} finally {
			this.publishing = false;
			this.todo = [];
		}
		if (again.some((id) => !ecs.isAlive(id))) this.stats.saw(THROWN.gone);
		if (thrown !== this.fault) {
			const [got, want] = [thrown, this.fault].map((e) => e?.message ?? "nothing");
			differ("the error of a projection", `the call threw ${got}, not ${want}`);
		}
		this.behind = false;
		for (const end of this.later?.get(this.update) ?? []) this.end(end);
		for (const entry of this.views) if (entry.frozen === null) entry.frozen = this.look(entry);
	}

	// ── the comparison ──────────────────────────────────────────────────────
	/** What a view shows, as text. */
	look({ kind, view, comp, ended }) {
		if (view === undefined) return "";
		if (kind === "singleton") return JSON.stringify(view.value);
		const text = (value) => (kind === "fields" ? JSON.stringify(value) : value);
		// A load gives an id of an ended view to nobody, or to another entity.
		const name = (id) => (ended ? id : this.keys.get(id));
		const shown = view.keys().map((id) => [name(id), text(view.cell(id)())]);
		if (!ended) this.checkGone(view, comp);
		return `${comp} ${JSON.stringify(shown.sort(([a], [b]) => a - b))}`;
	}

	/** The cell of a row that a view doesn't have is empty. */
	checkGone(view, comp) {
		const has = new Set(view.keys());
		for (const [id, name] of this.keys) {
			const value = has.has(id) ? undefined : view.cell(id)();
			if (value === undefined) continue;
			differ(
				"the cell of a row that is gone",
				`${comp} shows ${JSON.stringify(value)} for ${name}`
			);
		}
	}

	should(entry) {
		const { facts } = this;
		const { comp, kind, fields, key } = entry;
		const shown = facts.shown(comp);
		if (kind === "singleton") {
			const there = key !== null && shown.includes(key);
			if (there) return facts.value(key, entry);
			return JSON.stringify(Object.fromEntries(fields.map((f) => [f, 0])));
		}
		const rows = shown.map((at) => {
			const id = this.ids[at];
			return [at, entry.failed.has(id) ? entry.shows.get(id) : facts.value(at, entry)];
		});
		return `${comp} ${JSON.stringify(rows.filter(([, value]) => value !== undefined))}`;
	}

	compare() {
		const { stats, ecs, def } = this;
		for (const entry of this.views) {
			if (this.behind && !entry.ended) continue;
			stats.checks++;
			const got = this.look(entry);
			const want = entry.ended ? entry.frozen : this.should(entry);
			if (got === want) {
				if (!entry.ended && entry.kind === "component")
					entry.shows = new Map(entry.view.keys().map((id) => [id, entry.view.cell(id)()]));
				continue;
			}
			const kind = entry.ended ? "a view that moves after its end" : "what a view shows";
			differ(kind, `${this.name(entry)} shows ${got}, not ${want}`);
		}
		const store = ecs._store;
		const live = this.live();
		for (const comp of COMPS) {
			const { id } = def[comp];
			const { obsAdd, obsRem, obsDisable, obsEnable, trackDirty } = store._componentMetas[id];
			const watched = live.some((view) => view.comp === comp);
			const rows = live.some((view) => view.comp === comp && view.wants);
			const flags = [obsAdd, obsRem, obsDisable, obsEnable, trackDirty].map(Boolean).join();
			const want = [watched, watched, watched, watched, rows].join();
			if (flags !== want)
				differ("the price of a write", `${comp} is watched as ${flags}, not ${want}`);
		}
	}

	play() {
		this.build();
		for (const op of this.ops) {
			this.step(op);
			// The world changes at once, and the views follow at the next update.
			if (op.op === "host") this.behind = true;
			this.compare();
		}
		this.ecs.dispose();
		for (const root of this.roots) root.dispose();
	}
}

/** The two runs give each view that lives through a round the same calls in it. */
function matched(now, later) {
	const rounds = (run) => {
		const out = new Map();
		for (const [update, v, key, value] of run.log) {
			// The rules leave open how often a view publishes in the round that makes it.
			const { ended, over, born } = now.views[v];
			if ((ended && over <= update) || born === update) continue;
			const at = `${update} ${v}`;
			out.set(at, [...(out.get(at) ?? []), `entity ${key} = ${value}`]);
		}
		return out;
	};
	const [a, b] = [rounds(now), rounds(later)];
	for (const at of new Set([...a.keys(), ...b.keys()])) {
		const [x, y] = [a, b].map((all) => (all.get(at) ?? []).join(", ") || "nothing");
		if (x === y) continue;
		const [update, v] = at.split(" ");
		const text = `in round ${update}, ${now.name(now.views[v])} got ${x}, and ${y} without the end`;
		differ("the calls of another view", text);
	}
}

// ── the histories ───────────────────────────────────────────────────────────
function viewSpec(rand, { tags, eqs, throws }) {
	const comp = pick(rand, tags ? ["T", "T", "H", "K"] : ["H", "H", "K"]);
	const kind = pick(rand, ["component", "component", "fields", "singleton"]);
	const grain = chance(rand, 0.6) || kind === "singleton" ? "entity" : "archetype";
	const fields = FIELDS[comp].filter(() => chance(rand, 0.7));
	const eq = eqs && (throws ? kind === "component" : kind !== "singleton") && chance(rand, 0.7);
	return {
		...(throws && kind === "component" && chance(rand, 0.15) ? { bad: 1 + upTo(rand, 3) } : {}),
		comp,
		kind,
		grain,
		fields,
		eq,
		at: upTo(rand, 6),
		wants: grain === "entity",
		free: false
	};
}

function changeSpec(rand, tags) {
	const comp = pick(rand, tags ? ["T", "T", "H", "K"] : ["H", "K"]);
	const comps = [...(tags ? ["T"] : []), "H", "K"].filter(() => chance(rand, 0.6));
	const op = pick(rand, [
		"spawn",
		"write",
		"write",
		"write",
		"write",
		"swap",
		"swap",
		"toggle",
		"despawn"
	]);
	return { op, at: upTo(rand, 40), comp, comps, value: 1 + upTo(rand, 90) };
}

const lives = (options) => (seed) => {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ SALT) >>> 0);
	const { owners = [], middles = [], loads = false, tags = false } = options;
	const views = (least) => times(least + upTo(rand, 3), () => viewSpec(rand, options));
	const owned = (depth) => ({
		views: views(depth === 0 ? 1 : 0).map((v) => ({ ...v, free: chance(rand, 0.1) })),
		kids: times(depth < 2 && owners.length > 1 ? 1 + upTo(rand, 2) : 0, () => ({
			kind: pick(rand, owners.slice(1)),
			...owned(depth + 1)
		}))
	});
	const end = () => {
		if (options.throws) return { op: "throw" };
		const ops = [{ op: "drop", view: upTo(rand, 12) }];
		if (owners.length > 0) ops.push({ op: "end", root: upTo(rand, 4) });
		if (owners.includes("memo")) ops.push({ op: "poke", node: upTo(rand, 5) });
		return pick(rand, ops);
	};
	const planned = () =>
		times(chance(rand, 0.6) ? 1 + upTo(rand, 2) : 0, () => ({
			...end(),
			site: pick(rand, middles),
			turn: 1 + upTo(rand, 8)
		}));
	const update = () => ({
		op: "update",
		changes: times(upTo(rand, 7), () => changeSpec(rand, tags)),
		ends: middles.length > 0 && !options.onlyLoads ? planned() : []
	});
	const spawns = times(3, () => ({ ...changeSpec(rand, tags), op: "spawn" }));
	const first = { op: "update", changes: spawns, ends: [] };
	const step = () => {
		const roll = rand();
		if (roll < 0.45) return update();
		if (roll < 0.55) {
			const changes = times(1 + upTo(rand, 3), () => ({ ...changeSpec(rand, false), op: "write" }));
			return { op: "host", changes };
		}
		if (roll < 0.62) return { op: "drop", view: upTo(rand, 12) };
		if (loads && roll < 0.68) return { op: "save" };
		if (loads && roll < 0.78)
			return { op: "load", save: upTo(rand, 5), ends: middles.length > 0 ? planned() : [] };
		if (owners.length > 0) {
			if (roll < 0.84) return { op: "root", ...owned(0) };
			if (roll < 0.9) return { op: "end", root: upTo(rand, 4) };
			if (owners.length > 1 && roll < 0.97) return { op: "poke", node: upTo(rand, 6) };
		}
		return { op: "view", view: viewSpec(rand, options) };
	};
	const head = [
		...(chance(rand, 0.3) ? [] : [first]),
		...times(1 + upTo(rand, 3), () => ({ op: "view", view: viewSpec(rand, options) })),
		...(owners.length > 0 ? [{ op: "root", ...owned(0) }] : [])
	];
	return { ops: [...head, ...times(6 + upTo(rand, 14), step), update()] };
};

const kinds = (tag) =>
	["component", "fields"]
		.flatMap((kind) => ["entity", "archetype"].map((grain) => ({ kind, grain })))
		.concat({ kind: "singleton" })
		.map((spec) => kindOf({ ...spec, comp: tag ? "T" : "H" }));

export const VIEW_FAMILIES = {
	plain: { seeds: 300, make: lives({}), needs: [...kinds(false), TWICE, REST] },
	tags: { seeds: 300, make: lives({ tags: true }), needs: [...kinds(true), FIRST, LATER] },
	loads: { seeds: 200, make: lives({ loads: true }), needs: [TWICE] },
	owners: { seeds: 300, make: lives({ owners: ["root"] }), needs: [OWNED, UNOWNED, TWICE, REST] },
	reruns: {
		seeds: 300,
		make: lives({ owners: ["root", "effect", "memo"] }),
		needs: [OWNED, UNOWNED, RERUN.effect, RERUN.memo]
	},
	middles: {
		seeds: 400,
		make: lives({ eqs: true, middles: ["project", "project", "eq"] }),
		needs: [MIDDLE, SELF, OTHER, EARLIER, IN_EQ]
	},
	"middle-loads": {
		seeds: 300,
		make: lives({ loads: true, onlyLoads: true, middles: ["project"] }),
		needs: [LOADED]
	},
	throws: {
		seeds: 500,
		make: lives({ loads: true, eqs: true, throws: true, middles: ["project", "project", "eq"] }),
		needs: Object.values(THROWN)
	},
	mixed: {
		seeds: 500,
		make: lives({
			tags: true,
			loads: true,
			eqs: true,
			owners: ["root", "effect", "memo"],
			middles: ["project", "project", "eq"]
		}),
		needs: [MIDDLE, SELF, OTHER, EARLIER, IN_EQ, IN_MEMO, LOADED, OWNED, REST]
	}
};

function attempt(lib, made, stats) {
	const now = new ViewRun(lib, structuredClone(made), stats);
	now.play();
	if (now.fired.size === 0) return;
	const quiet = { saw() {}, ops: 0, checks: 0 };
	const later = new ViewRun(lib, structuredClone(made), quiet, now.fired);
	later.play();
	matched(now, later);
}

function* cutsOf({ ops }) {
	yield* partsOf(ops);
	const visit = function* ({ views = [], kids = [], changes = [], ends = [] }) {
		yield* partsOf(views);
		yield* partsOf(kids);
		yield* partsOf(changes);
		yield* partsOf(ends);
		for (const kid of kids) yield* visit(kid);
	};
	for (const op of ops) yield* visit(op);
}

const showView = (spec) => {
	const { fields, kind, comp, eq, free, at } = spec;
	const more = [
		kind === "component" ? "" : `, fields [${fields}]`,
		kind === "singleton" ? `, entity ${at} of the ones there are` : "",
		eq ? ", with an eq" : "",
		free ? ", with no owner" : "",
		spec.bad === undefined ? "" : `, that throws in its first call ${spec.bad}`
	];
	return `a ${kindOf(spec)} ${comp}${more.join("")}`;
};
const showOwned = ({ views, kids = [] }) =>
	[...views.map(showView), ...kids.map((kid) => `${kid.kind} { ${showOwned(kid)} }`)].join("; ");
const showChange = ({ op, comp, comps, at, value }) =>
	op === "spawn"
		? `spawn with ${comps.join(", ") || "nothing"} from ${value}`
		: `${op}${op === "despawn" || op === "toggle" ? "" : ` ${comp} ${value}`} of living entity ${at}`;

function showOp(op) {
	const call = op.site === "eq" ? "eq" : "projection";
	const when = op.turn === undefined ? "" : ` in ${call} call ${op.turn}`;
	const ends = (op.ends ?? []).map((end) => `; ${showOp(end)}`).join("");
	switch (op.op) {
		case "root":
			return `root { ${showOwned(op)} }`;
		case "view":
			return showView(op.view);
		case "update":
			return `an update: ${op.changes.map(showChange).join(", ") || "nothing"}${ends}`;
		case "host":
			return `the host: ${op.changes.map(showChange).join(", ")}`;
		case "load":
			return `restore save ${op.save}${ends}`;
		case "drop":
			return `dispose view ${op.view}${when}`;
		case "throw":
			return `a throw${when}`;
		case "end":
			return `end root ${op.root}${when}`;
		case "poke":
			return `run owner ${op.node} again${when}`;
		default:
			return op.op;
	}
}

const LAYER = {
	flag: "views",
	title: (family) => `the ${family} views`,
	families: VIEW_FAMILIES,
	attempt,
	cutsOf,
	show: ({ ops }) => ops.map(showOp)
};

export const viewArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeViewFailure = (failure, options) => describeLayer(LAYER, failure, options);
