/**
 * The random query layer. It composes queries at random from the public terms, runs them
 * on random worlds, and compares each answer with `query_model.mjs`.
 *
 * Each family runs alone too, because one fault can hide another.
 */
import { rng } from "./spec.mjs";
import { Divergence } from "./driver.mjs";
import {
	COLUMNS,
	DENSE,
	Facts,
	RELATIONS,
	SPARSE,
	TAGS,
	VALUED,
	expected,
	has,
	isDense,
	isLegal,
	pick,
	randomOp,
	randomQuery,
	randomWorld,
	required,
	show,
	showOp,
	termsThatMatter
} from "./query_model.mjs";

const KERNELS_URL = new URL("./kernels.mjs", import.meta.url).href;
const STOP = new Error("the callback of the walk threw");
const QUERY_IDS = 0x10000;

/** A difference. `kind` names the read, so a smaller case must fail in the same way. */
class Difference extends Error {
	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

// ── the world of the engine ─────────────────────────────────────────────────
class World {
	constructor(lib, { bare, pad }, { memory, plugins = [] } = {}) {
		this.lib = lib;
		this.facts = new Facts({ bare });
		this.ecs = lib.ECS.create({
			memory: { entities: 8192, columnCapacity: 16, maxBytes: 16 << 20, ...memory },
			plugins: [lib.relations(), ...plugins]
		});
		this.def = {};
		const column = (name, options) => {
			this.def[name] = this.ecs.registerComponent({ v: "i32" }, { name, ...options });
		};
		const tag = (name, options) => {
			this.def[name] = this.ecs.registerComponent({}, { name, ...options });
		};
		COLUMNS.slice(0, 2).forEach((name) => column(name));
		for (let i = 0; i < pad; i++) this.ecs.registerComponent({}, { name: `pad${i}` });
		COLUMNS.slice(2).forEach((name) => column(name));
		TAGS.forEach((name) => tag(name));
		column("S", { storage: "sparse" });
		column("R", { storage: "sparse" });
		tag("Q", { storage: "sparse" });
		this.relation = {};
		for (const [name, options] of Object.entries(RELATIONS)) {
			this.relation[name] = this.ecs.relations.register(options);
		}
		this.ids = [];
		this.keys = new Map();
		// Set for the families that leave the filter of `forEachRelatedTo` to the others.
		this.denseWhere = false;
	}

	id = (key) => this.ids[key];

	_add(id, name, v) {
		if (VALUED.includes(name)) this.ecs.addComponent(id, this.def[name], { v });
		else this.ecs.addComponent(id, this.def[name]);
	}

	_spawned(id) {
		this.keys.set(id, this.ids.length);
		this.ids.push(id);
	}

	apply(op) {
		const { ecs, facts } = this;
		if (!facts.apply(op)) return false;
		const [kind, key, name, value] = op;
		const id = this.ids[key];
		switch (kind) {
			case "spawn":
				this._spawned(ecs.spawn());
				for (const n of key) this._add(this.ids.at(-1), n, 0);
				break;
			case "many": {
				const parts = name.map((n) => (VALUED.includes(n) ? this.def[n]({ v: 0 }) : this.def[n]));
				ecs.spawnMany(ecs.template(...parts), key).forEach((e) => this._spawned(e));
				break;
			}
			case "sprinkle":
				for (const k of facts.touched) this._add(this.ids[k], key, 0);
				break;
			case "despawn":
				ecs.despawn(id);
				break;
			case "add":
				this._add(id, name, value);
				break;
			case "drop":
				ecs.removeComponent(id, this.def[name]);
				break;
			case "set":
				ecs.setField(id, this.def[name], "v", value);
				break;
			case "off":
				ecs.disable(id);
				break;
			case "on":
				ecs.enable(id);
				break;
			case "link":
				ecs.relations.add(id, this.relation[name], this.ids[value]);
				break;
			case "unlink":
				ecs.relations.remove(id, this.relation[name]);
				break;
		}
		return true;
	}

	/** An expression. With `memo` one expression gives one object, as the docs advise. */
	expr(expr, memo) {
		if (typeof expr === "string") return this.def[expr];
		const name = JSON.stringify(expr);
		if (memo?.has(name)) return memo.get(name);
		const [kind, ...parts] = expr;
		const made =
			kind === "custom"
				? { name, matches: (mask) => mask.has(this.def[parts[0]].id) }
				: this.lib[kind](...parts.map((p) => this.expr(p, memo)));
		memo?.set(name, made);
		return made;
	}

	build(query, memo) {
		let q = null;
		for (const term of query) q = this.extend(q, term, memo);
		return q;
	}

	extend(q, [verb, ...args], memo) {
		if (verb === "query") return this.ecs.query(...args.map((n) => this.def[n]));
		if (verb === "where")
			return q.where(
				typeof args[0] === "string" ? this.lib.and(this.def[args[0]]) : this.expr(args[0], memo)
			);
		if (verb === "hierarchy") return q.hierarchy(this.relation[args[0]], ...args.slice(1));
		if (verb === "andRelation" || verb === "notRelation") {
			return q[verb](...args.map((r) => this.relation[r]));
		}
		return q[verb](...args.map((n) => this.def[n]));
	}
}

// ── the reads ───────────────────────────────────────────────────────────────
function compare(w, kind, query, got, want, { ordered = false } = {}) {
	const g = ordered ? got : got.slice().sort((a, b) => a - b);
	const x = want.map(w.id);
	if (!ordered) x.sort((a, b) => a - b);
	if (g.length === x.length && g.every((id, i) => id === x[i])) return;
	const name = (id) => (w.keys.has(id) ? w.facts.describe(w.keys.get(id)) : `id ${id}`);
	const first = (label, list) =>
		list.length === 0 ? "" : `${list.length} ${label}, first ${name(list[0])}. `;
	const inGot = new Set(got);
	const inWant = new Set(x);
	const notes =
		first(
			"missing",
			x.filter((id) => !inGot.has(id))
		) +
		first(
			"too many",
			g.filter((id) => !inWant.has(id))
		);
	const same = inGot.size === got.length ? "The same entities in another order." : "";
	throw new Difference(
		kind,
		`${show(query)} through ${kind} gave ${got.length} entities, want ${x.length}. ` +
			(notes || (inGot.size < got.length ? "An entity came more than one time." : same))
	);
}

function equal(kind, query, got, want) {
	if (got !== want) throw new Difference(kind, `${show(query)}: ${kind} gave ${got}, want ${want}`);
}

/** The walks. Each one calls `hook` first in its callback, and a `true` from it stops the
 * walk where the walk can stop. A bound is read again after the hook, because a walk
 * inside it must not move it. */
const WALKS = {
	forEachEntity: (q, see, hook) =>
		q.forEachEntity((e) => {
			hook();
			see(e);
		}),
	forEachIds: (q, see, hook) =>
		q.forEachIds((ids, count) => {
			hook();
			for (let i = 0; i < count; i++) see(ids[i]);
		}),
	forEachArchetype: (q, see, hook) =>
		q.forEachArchetype((arch) => {
			hook();
			for (let i = 0; i < arch.entityCount; i++) see(arch.entityIds[i]);
		}),
	forEachColumns: (q, see, hook) =>
		q.forEachColumns((cols, count) => {
			hook();
			for (let i = 0; i < count; i++) see(cols.arch.entityIds[i]);
		}),
	"forEachColumns with cols.arch.entityCount": (q, see, hook) =>
		q.forEachColumns((cols) => {
			hook();
			for (let i = 0; i < cols.arch.entityCount; i++) see(cols.arch.entityIds[i]);
		}),
	some: (q, see, hook) =>
		q.some((arch) => {
			const stop = hook() === true;
			for (let i = 0; i < arch.entityCount; i++) see(arch.entityIds[i]);
			return stop;
		})
};
const walksOf = (query) => (isDense(query) ? Object.keys(WALKS) : ["forEachEntity", "forEachIds"]);

function collect(q, walk) {
	const got = [];
	WALKS[walk](
		q,
		(e) => got.push(e),
		() => false
	);
	return got;
}

/** Compare every read that the docs allow on this query. */
function checkQuery(w, query, q, stats) {
	const { facts } = w;
	const want = expected(facts, query, w.id);
	const ordered = has(query, "hierarchy");
	stats.checks++;
	if (want.length > 0 && want.length < facts.live.size) stats.partial++;

	const entities = collect(q, "forEachEntity");
	compare(w, "forEachEntity", query, entities, want, { ordered });
	for (const walk of walksOf(query).slice(1)) {
		const got = collect(q, walk);
		compare(w, walk, query, got, want, { ordered });
		if (walk === "forEachIds") {
			equal("the order of forEachIds", query, got.join(), entities.join());
		}
	}
	equal("firstEntity", query, q.firstEntity(), entities[0]);
	let single;
	try {
		single = q.singleEntity();
	} catch (err) {
		if (err.category !== w.lib.ECS_ERROR.QUERY_NOT_SINGLETON) throw err;
		single = "QUERY_NOT_SINGLETON";
	}
	equal("singleEntity", query, single, want.length === 1 ? entities[0] : "QUERY_NOT_SINGLETON");
	checkRelatedTo(w, query, q, want);
	if (isDense(query)) checkDense(w, query, q, want, stats);
}

function checkRelatedTo(w, query, q, want) {
	// A depth limit has no effect here, which is the open finding SAFE-28.
	if (query.some(isBounded)) return;
	if (w.denseWhere && has(query, "where")) return;
	const { facts } = w;
	const targets = new Set();
	for (const e of facts.live.values()) {
		for (const set of Object.values(e.links)) for (const t of set) targets.add(t);
	}
	for (const target of [...targets].filter((t) => facts.live.has(t)).slice(0, 3)) {
		const sources = want.filter((key) =>
			Object.values(facts.live.get(key).links).some((set) => set.has(target))
		);
		const got = [];
		q.forEachRelatedTo(w.id(target), (e) => got.push(e));
		sources.sort((a, b) => w.id(a) - w.id(b));
		compare(w, "forEachRelatedTo", query, got, sources, { ordered: true });
	}
}

function checkDense(w, query, q, want, stats) {
	const { facts, def } = w;
	equal("entityCount", query, q.entityCount, want.length);
	if (!has(query, "where")) {
		const got = [];
		for (const arch of q.archetypes) {
			for (let i = 0; i < arch.entityCount; i++) got.push(arch.entityIds[i]);
		}
		compare(w, "archetypes", query, got, want);
		equal("archetypeCount", query, q.archetypeCount, q.archetypes.length);
	}
	const columns = required(query).filter((n) => COLUMNS.includes(n));
	const optional = query
		.flatMap(([verb, ...args]) => (verb === "optional" ? args : []))
		.filter((n) => COLUMNS.includes(n));
	const value = (arch, i, name) => facts.live.get(w.keys.get(arch.entityIds[i])).values[name];
	q.forEachArchetype((arch) => {
		for (const name of columns) {
			const column = arch.getColumnRead(def[name], "v");
			for (let i = 0; i < arch.entityCount; i++) {
				equal(`the column ${name}`, query, column[i], value(arch, i, name));
			}
		}
		for (const name of optional) {
			const column = arch.getOptionalColumnRead(def[name], "v");
			for (let i = 0; i < arch.entityCount; i++) {
				const held = facts.live.get(w.keys.get(arch.entityIds[i])).held.has(name);
				equal(
					`the optional column ${name}`,
					query,
					column?.[i],
					held ? value(arch, i, name) : undefined
				);
			}
		}
	});
	// These worlds run no system, so everything is new to `changed()`.
	if (columns.length > 0 && !w.ran) {
		const term = ["changed", ...columns];
		const changed = w.extend(q, term);
		for (const walk of [
			"forEachArchetype",
			"forEachColumns",
			"forEachColumns with cols.arch.entityCount"
		]) {
			compare(w, `changed().${walk}`, [...query, term], collect(changed, walk), want);
		}
		stats.changed++;
	}
}

function noteTerms(stats, facts, query) {
	for (const verb of termsThatMatter(facts, query)) {
		stats.terms[verb] = (stats.terms[verb] ?? 0) + 1;
	}
}

// ── a family of queries on one world ────────────────────────────────────────
const SEED_SALT = { terms: 1, where: 2, nested: 3, mixed: 4, changed: 5, ids: 6, workers: 7 };
const randOf = (family, seed) =>
	rng((Math.imul(seed, 0x9e3779b1) ^ Math.imul(SEED_SALT[family], 0x85ebca6b)) >>> 0);

/** `where` on a query that a sparse or relation term drives is the `where` family. The
 * others keep it to dense queries, so one fault there does not turn each of them red. */
const denseWhere = (query) => !has(query, "where") || isDense(query);

function termsCase(family, seed) {
	const rand = randOf(family, seed);
	const { world, facts } = randomWorld(rand, { large: seed % 12 === 0 ? 1100 + seed : 0 });
	const accept = (query) => (family === "where") === has(query, "where");
	const queries = Array.from({ length: 8 }, () =>
		randomQuery(rand, facts, { where: family === "where", accept })
	);
	return { worlds: [world], queries };
}

function runTerms(lib, { worlds: [world], queries }, stats) {
	const w = new World(lib, world);
	const memo = new Map();
	const held = queries.map((query) => w.build(query, memo));
	const look = () => {
		queries.forEach((query, i) => {
			checkQuery(w, query, held[i], stats);
			checkQuery(w, query, w.build(query, null), stats);
			noteTerms(stats, w.facts, query);
		});
	};
	for (const op of world.script) {
		if (op[0] === "look") look();
		else w.apply(op);
	}
	look();
	w.ecs.dispose();
}

// ── a walk inside a walk ────────────────────────────────────────────────────
function nestedCase(family, seed) {
	const rand = randOf(family, seed);
	const made = [0, 1].map(() => randomWorld(rand, { size: 12, steps: 24, looks: 1 }));
	const accept = family === "nested" ? denseWhere : (query) => has(query, "where");
	const makeWalk = (depth) => {
		const world = rand() < 0.65 ? 0 : 1;
		const query = randomQuery(rand, made[world].facts, {
			where: true,
			dense: rand() < 0.4,
			accept
		});
		// Each side of a nesting reads the disabled entities about half of the time.
		if (!has(query, "includeDisabled") && rand() < 0.35) query.push(["includeDisabled"]);
		const walk = pick(rand, walksOf(query));
		const end = pick(rand, ["run", "run", "throw", walk === "some" ? "stop" : "run"]);
		const count = depth === 0 ? 0 : 1 + Math.floor(rand() * 2);
		const inner = Array.from({ length: count }, () => makeWalk(depth - 1));
		return { world, query, walk, at: pick(rand, [0, 0, 0, 1, 2]), end, inner };
	};
	const walks = Array.from({ length: 4 }, () => makeWalk(1 + Math.floor(rand() * 2)));
	return { worlds: made.map((m) => m.world), walks, narrow: family === "nested" };
}

/** The same query on the other side of `includeDisabled`. */
const twinOf = (query) =>
	has(query, "includeDisabled")
		? query.filter(([verb]) => verb !== "includeDisabled")
		: [...query, ["includeDisabled"]];

function runNested(lib, { worlds, walks, narrow }, stats) {
	const made = worlds.map((world) => {
		const w = new World(lib, world);
		w.denseWhere = narrow;
		for (const op of world.script) w.apply(op);
		return w;
	});
	const run = (spec, outer) => {
		const w = made[spec.world];
		const { query, walk, at, end } = spec;
		const path = `${outer}${spec.world === 0 ? "" : "in world 1, "}${show(query)}.${walk} > `;
		const q = w.build(query, null);
		const want = expected(w.facts, query, w.id);
		const ordered = has(query, "hierarchy");
		const got = [];
		let calls = 0;
		let ended = "run";
		const hook = () => {
			if (calls++ !== at) return false;
			for (const inner of spec.inner) run(inner, path);
			checkQuery(w, query, q, stats);
			const twin = twinOf(query);
			checkQuery(w, twin, w.build(twin, null), stats);
			stats.nested++;
			if (end === "throw") throw STOP;
			return end === "stop";
		};
		try {
			try {
				const stopped = WALKS[walk](q, (e) => got.push(e), hook);
				if (walk === "some") equal("some", query, stopped, end === "stop" && calls > at);
				if (stopped === true) ended = "stop";
			} catch (err) {
				if (err !== STOP) throw err;
				ended = "throw";
			}
			stats.ends[ended] = (stats.ends[ended] ?? 0) + 1;
			const reached = calls > at ? end : "run";
			equal("the end of the walk", query, ended, reached);
			if (ended === "run") compare(w, walk, query, got, want, { ordered });
			else {
				const part = want.filter((key) => got.includes(w.id(key)));
				compare(w, walk, query, got, part, { ordered });
			}
			checkQuery(w, query, q, stats);
		} catch (err) {
			if (err instanceof Difference && !err.nested) {
				err.message = `${path.slice(0, -3)}. ${err.message}`;
				err.nested = true;
			}
			throw err;
		}
		noteTerms(stats, w.facts, query);
	};
	for (const walk of walks) run(walk, "");
	for (const w of made) w.ecs.dispose();
}

// ── `changed()` in a system ─────────────────────────────────────────────────
function changedCase(family, seed) {
	const rand = randOf(family, seed);
	const { world, facts } = randomWorld(rand, { looks: 1, steps: 24 });
	const columns = (query) => required(query).filter((n) => COLUMNS.includes(n));
	const queries = Array.from({ length: 6 }, () => {
		const query = randomQuery(rand, facts, {
			dense: true,
			where: true,
			accept: (made) => columns(made).length > 0
		});
		const at = query.findLastIndex(([verb]) => !["and", "not", "or", "optional"].includes(verb));
		const cut = at + 1 + Math.floor(rand() * (query.length - at));
		const names = columns(query.slice(0, cut));
		if (names.length === 0) return [...query, ["changed", pick(rand, columns(query))]];
		return [...query.slice(0, cut), ["changed", ...names.slice(0, 2)], ...query.slice(cut)];
	});
	const frames = Array.from({ length: 14 }, () => {
		const ops = [];
		if (rand() < 0.4) {
			for (let i = 0; i < 3; i++) {
				const op = randomOp(rand, facts);
				if (facts.apply(op)) ops.push(op);
			}
		}
		for (let i = Math.floor(rand() * 3); i > 0; i--) {
			const op = ["set", pick(rand, [...facts.live.keys()]), pick(rand, COLUMNS), i];
			if (facts.apply(op)) ops.push(op);
		}
		return { ops, read: rand() < 0.75 };
	});
	return { worlds: [world], queries, frames };
}

function runChanged(lib, { worlds: [world], queries, frames }, stats) {
	const w = new World(lib, world);
	const { ecs, facts } = w;
	const built = queries.map((query) => w.build(query, new Map()));
	let read = false;
	let answers = null;
	const system = ecs.registerSystem({
		exclusive: true,
		reads: [],
		writes: [],
		fn: () => {
			answers = built.map((q) =>
				["forEachArchetype", "forEachColumns"].map((walk) => collect(q, walk))
			);
		}
	});
	const runIf = { name: "the frame reads", reads: [], evaluate: () => read };
	ecs.addSystems(lib.SCHEDULE.UPDATE, { system, runIf });
	ecs.startup();
	for (const op of world.script) w.apply(op);
	let written = new Set();
	let moved = true;
	for (const frame of frames) {
		for (const op of frame.ops) {
			if (!w.apply(op)) continue;
			if (op[0] === "set") written.add(`${op[1]} ${op[2]}`);
			else moved = true;
			// An enable is a change of each component of the entity.
			if (op[0] === "on") for (const name of COLUMNS) written.add(`${op[1]} ${name}`);
		}
		read = frame.read;
		answers = null;
		ecs.update(1);
		equal("a frame that does not read", [["query"]], answers === null, !read);
		if (!read) continue;
		const writes = [...written].map((s) => s.split(" ")).filter(([key]) => facts.live.has(+key));
		queries.forEach((query, i) => {
			const names = query.find(([verb]) => verb === "changed").slice(1);
			const want = expected(facts, query, w.id);
			const fresh = writes.filter(([, name]) => names.includes(name)).map(([key]) => +key);
			const archetypes = new Set(fresh.map((key) => facts.signature(key)));
			answers[i].forEach((got, n) => {
				const walk = `changed().${["forEachArchetype", "forEachColumns"][n]}`;
				if (!moved) {
					const exact = want.filter((key) => archetypes.has(facts.signature(key)));
					compare(w, walk, query, got, exact);
					if (exact.length > 0 && exact.length < want.length) stats.partial++;
					return;
				}
				// A move may report more than the writes, and nothing outside the query.
				const inGot = new Set(got);
				const sure = want.filter((key) => fresh.includes(key));
				compare(
					w,
					walk,
					query,
					got,
					want.filter((key) => inGot.has(w.id(key)) || sure.includes(key))
				);
			});
			stats.checks++;
			noteTerms(stats, facts, query);
		});
		written = new Set();
		moved = false;
	}
	ecs.dispose();
}

// ── the same queries, built again until the query ids wrap ──────────────────
const isBounded = ([verb, , depth]) => verb === "hierarchy" && depth !== undefined;
const mintsFrom = (query) => {
	const i = query.findIndex((term) => term[0] === "where" || isBounded(term));
	return i < 0 ? 0 : query.length - i;
};

function idsCase(family, seed, { laps }) {
	const rand = randOf(family, seed);
	const { world, facts } = randomWorld(rand, { looks: 1, steps: 24 });
	// A sparse term has its own key, with a check in a development build. The odd seeds
	// have no such term after the first new id, so the two paths each get a run.
	const quiet = (query) =>
		query
			.slice(-mintsFrom(query))
			.every(([verb, ...args], i) => i === 0 || isDense([[verb, ...args]]));
	const queries = Array.from({ length: 10 }, () => {
		const query = randomQuery(rand, facts, {
			where: true,
			accept: (made) => denseWhere(made) && (seed % 2 === 0 || quiet(made))
		});
		if (mintsFrom(query) > 1) return query;
		const from = query.filter(([verb]) => !["hierarchy", "where"].includes(verb));
		const sparse = [
			["not", pick(rand, SPARSE)],
			["andRelation", "Link"],
			["notRelation", "Hold"]
		];
		const tail = seed % 2 === 0 ? pick(rand, sparse) : ["not", pick(rand, DENSE)];
		return [...from, ["hierarchy", "Tree", Math.floor(rand() * 3)], tail];
	}).filter((query) => isLegal(query, facts));
	return { worlds: [world], queries, laps, order: seed };
}

function runIds(lib, { worlds: [world], queries, laps, order }, stats) {
	const w = new World(lib, world);
	w.denseWhere = true;
	for (const op of world.script) w.apply(op);
	const { facts } = w;
	const rand = rng(order);
	const sum = (ids) => ids.reduce((a, id) => (a + Math.imul(id + 1, 0x9e3779b1)) >>> 0, ids.length);
	const wants = queries.map((query) => sum(expected(facts, query).map(w.id)));
	const old = queries.map((query) => query.map((_, i) => w.build(query.slice(0, i + 1), null)));
	const mints = queries.reduce((a, query) => a + mintsFrom(query), 0);
	const frames = Math.ceil((laps * QUERY_IDS + 6000) / mints);
	for (let frame = 0; frame < frames; frame++) {
		const first = Math.floor(rand() * queries.length);
		for (let k = 0; k < queries.length; k++) {
			const i = (first + k) % queries.length;
			try {
				const got = collect(w.build(queries[i], null), "forEachEntity");
				if (sum(got) !== wants[i]) {
					compare(w, "forEachEntity", queries[i], got, expected(facts, queries[i]));
				}
			} catch (err) {
				err.message = `after ${frame} frames that each build ${queries.length} queries. ${err.message}`;
				throw err;
			}
		}
	}
	stats.minted += frames * mints;
	queries.forEach((query, i) => {
		for (let n = 1; n <= query.length; n++) {
			const prefix = query.slice(0, n);
			if (isLegal(prefix, facts)) checkQuery(w, prefix, old[i][n - 1], stats);
			for (const tail of [
				["not", "T"],
				["and", "B"],
				["optional", "C"],
				["or", "A", "U"]
			]) {
				if (facts.bare) break;
				checkQuery(w, [...prefix, tail], w.extend(old[i][n - 1], tail), stats);
			}
		}
		checkQuery(w, query, w.build(query, null), stats);
		noteTerms(stats, facts, query);
	});
	w.ecs.dispose();
}

// ── a parallel system ───────────────────────────────────────────────────────
const REFUSED = (query) => !isDense(query) || has(query, "includeDisabled") || has(query, "where");

function workersCase(family, seed) {
	const rand = randOf(family, seed);
	const { world, facts } = randomWorld(rand, { size: 40 });
	const queries = Array.from({ length: 10 }, (_, i) =>
		randomQuery(rand, facts, {
			where: true,
			dense: i % 5 !== 4,
			accept: (query) => required(query).includes("A") && denseWhere(query)
		})
	);
	return { worlds: [world], queries };
}

async function runWorkers(lib, { worlds: [world], queries }, stats, { workerUrl }) {
	const w = new World(lib, world, {
		memory: { backing: "shared" },
		plugins: [lib.workers()]
	});
	const { ecs, facts, def } = w;
	const A = def.A;
	let active = null;
	let unclear = null;
	const systems = [];
	for (const query of queries) {
		// `small` runs its `fn` below the threshold, and `pool` always goes to the workers.
		for (const [mode, minRows] of [
			["pool", 0],
			["small", 1 << 30],
			["edge", 12]
		]) {
			const system = { query, mode, minRows, runs: 0 };
			const q = w.build(query, new Map());
			const declared = [
				...new Set(
					query.flatMap(([verb, ...args]) =>
						["query", "and", "not", "or"].includes(verb) ? args : []
					)
				)
			];
			let handle;
			try {
				handle = ecs.registerSystem({
					name: `parallel ${mode}`,
					reads: declared.filter((n) => n !== "A" && !SPARSE.includes(n)).map((n) => def[n]),
					writes: [A],
					parallel: {
						kernel: { js: KERNELS_URL, export: "ageStepI32" },
						columns: [[A, "v"]],
						minRows,
						query: q
					},
					fn: (ctx, dt) => {
						system.runs++;
						q.forEachColumns((cols, count) => {
							const { v } = cols.mut(A);
							for (let i = 0; i < count; i++) v[i] += dt;
						});
					}
				});
			} catch (err) {
				const clear = err.category === lib.ECS_ERROR.PARALLEL_ACCESS;
				if (clear && REFUSED(query)) stats.refused++;
				else {
					const what = `${err.category ?? err.name}: ${err.message}`;
					const message = `${show(query)} in a parallel system threw ${what}`;
					unclear ??= new Difference("the registration", message);
				}
				break;
			}
			if (REFUSED(query)) {
				throw new Difference(
					"the registration",
					`${show(query)} in a parallel system was accepted, and the docs refuse it`
				);
			}
			const runIf = { name: mode, reads: [], evaluate: () => active === system };
			ecs.addSystems(lib.SCHEDULE.UPDATE, { system: handle, runIf });
			systems.push(system);
		}
	}
	ecs.startup();
	w.ran = true;
	await ecs.workers.attach({ count: 2, ...(workerUrl === undefined ? {} : { workerUrl }) });
	const look = () => {
		for (const system of systems) {
			const { query, mode } = system;
			active = system;
			system.runs = 0;
			const want = expected(facts, query);
			ecs.update(1);
			for (const key of want) facts.live.get(key).values.A += 1;
			const pooled = mode === "pool" || (mode === "edge" && want.length >= system.minRows);
			const kind = `a parallel system, ${mode}`;
			const holders = [...facts.live].filter(([, e]) => e.held.has("A"));
			for (const [key, e] of holders) {
				const got = ecs.getField(w.id(key), A, "v");
				if (got === e.values.A) continue;
				const wrong = want.includes(key) ? "left out" : "changed";
				throw new Difference(kind, `${show(query)} in ${kind} ${wrong} ${facts.describe(key)}`);
			}
			equal(`the runs of fn in ${kind}`, query, system.runs, pooled ? 0 : 1);
			stats.checks++;
			stats.passes[mode] = (stats.passes[mode] ?? 0) + 1;
			if (want.length > 0 && want.length < holders.length) stats.partial++;
			noteTerms(stats, facts, query);
		}
	};
	try {
		for (const op of world.script) {
			if (op[0] === "look") look();
			else w.apply(op);
		}
		look();
		if (unclear !== null) throw unclear;
	} finally {
		await ecs.workers.detach();
		ecs.dispose();
	}
}

// ── the families ────────────────────────────────────────────────────────────
const QUERY_VERBS = ["and", "not", "or", "includeDisabled"];
const WIDE_VERBS = ["and sparse", "not sparse", "andRelation", "notRelation", "hierarchy"];

export const FAMILIES = {
	terms: { seeds: 160, make: termsCase, run: runTerms, needs: [...QUERY_VERBS, ...WIDE_VERBS] },
	where: { seeds: 160, make: termsCase, run: runTerms, needs: ["where"] },
	nested: { seeds: 160, make: nestedCase, run: runNested, needs: [...QUERY_VERBS, "where"] },
	mixed: { seeds: 160, make: nestedCase, run: runNested, needs: ["where", ...WIDE_VERBS] },
	changed: { seeds: 100, make: changedCase, run: runChanged, needs: ["not", "or", "where"] },
	ids: { seeds: 4, make: idsCase, run: runIds, needs: ["hierarchy"], big: true },
	workers: { seeds: 4, make: workersCase, run: runWorkers, needs: ["not"], big: true }
};

const newStats = () => ({
	cases: 0,
	checks: 0,
	partial: 0,
	changed: 0,
	nested: 0,
	minted: 0,
	refused: 0,
	ends: {},
	passes: {},
	terms: {}
});

async function attempt(lib, family, made, stats, options) {
	try {
		await FAMILIES[family].run(lib, made, stats, options);
		return null;
	} catch (err) {
		if (err instanceof Difference) return err;
		const kind = `threw ${err.category ?? err.name}`;
		const from = err.stack?.split("\n").find((line) => line.trim().startsWith("at ")) ?? "";
		return new Difference(kind, `${kind}: ${err.message}${err.category ? "" : `, ${from.trim()}`}`);
	}
}

// ── a smaller case with the same difference ─────────────────────────────────
function queriesOf(made) {
	const out = [];
	const visit = (walk) => {
		out.push(walk);
		walk.inner.forEach(visit);
	};
	(made.walks ?? []).forEach(visit);
	return [...(made.queries ?? []), ...out.map((walk) => walk.query)];
}

function* cutList(list) {
	for (let size = list.length; size >= 1; size = Math.floor(size / 2)) {
		for (let at = 0; at < list.length; at += size) yield [at, size];
	}
}

function* cutExpr(expr, put) {
	if (typeof expr === "string") return;
	const [kind, ...parts] = expr;
	if (kind === "custom") return;
	for (const part of parts) yield () => put(part);
	for (let i = 1; i < expr.length; i++) {
		yield () => expr.splice(i, 1);
		yield* cutExpr(expr[i], (part) => (expr[i] = part));
	}
}

/** Each cut of `made` that makes it smaller, as a change to `made` itself. */
function* cuts(made) {
	const lists = [made.queries, made.frames, made.walks, ...made.worlds.map((w) => w.script)];
	const visit = (walk) => {
		lists.push(walk.inner);
		walk.inner.forEach(visit);
	};
	(made.walks ?? []).forEach(visit);
	(made.frames ?? []).forEach((frame) => lists.push(frame.ops));
	for (const list of lists.filter((l) => l !== undefined)) {
		for (const [at, size] of cutList(list)) yield () => list.splice(at, size);
		for (let i = 0; i < list.length; i++) {
			if (list[i].inner?.length > 0) yield () => list.splice(i, 1, ...list[i].inner);
		}
	}
	const visitAt = (walk) =>
		(walk.at > 0 ? [() => (walk.at = 0)] : []).concat(walk.inner.flatMap(visitAt));
	yield* (made.walks ?? []).flatMap(visitAt);
	for (const world of made.worlds) {
		if (world.pad > 0) yield () => (world.pad = 0);
		for (const op of world.script) {
			const names = op[0] === "spawn" ? op[1] : [];
			for (let i = 0; i < names.length; i++) yield () => names.splice(i, 1);
		}
	}
	for (const query of queriesOf(made)) {
		for (let i = 1; i < query.length; i++) yield () => query.splice(i, 1);
		for (const term of query) {
			for (let i = 1; i < term.length; i++) {
				if (term[0] === "where") yield* cutExpr(term[i], (expr) => (term[i] = expr));
				else yield () => term.splice(i, 1);
			}
		}
	}
}

const isWhole = (made) => {
	const facts = made.worlds.map((world) => new Facts(world));
	const legal = (query, world) => isLegal(query, facts[world]);
	const visit = (walk) =>
		legal(walk.query, walk.world) &&
		walksOf(walk.query).includes(walk.walk) &&
		walk.inner.every(visit);
	return (
		(made.queries ?? []).every((query) => legal(query, 0)) &&
		(made.walks ?? []).every(visit) &&
		(made.queries ?? []).length + (made.walks ?? []).length > 0
	);
};

async function shrink(lib, family, made, first, options) {
	let best = made;
	let error = first;
	const keep = {
		workers: (query) => required(query).includes("A") && denseWhere(query),
		changed: (query) => has(query, "changed"),
		ids: (query) => mintsFrom(query) > 1
	}[family];
	const end = performance.now() + (options.shrinkMs ?? 6000);
	for (let progress = true; progress;) {
		progress = false;
		for (let i = 0; performance.now() < end;) {
			const copy = structuredClone(best);
			const cut = [...cuts(copy)][i];
			if (cut === undefined) break;
			cut();
			const usable =
				isWhole(copy) && (keep === undefined || copy.queries.every((query) => keep(query)));
			const again = usable ? await attempt(lib, family, copy, newStats(), options) : null;
			if (again !== null && again.kind === error.kind) {
				best = copy;
				error = again;
				progress = true;
			} else i++;
		}
	}
	return { made: best, error };
}

function print(made) {
	const lines = [];
	made.worlds.forEach((world, i) => {
		if (world.script.length === 0) return;
		const facts = new Facts(world);
		const ops = world.script.map((op) => {
			const at = facts.spawned;
			if (op[0] !== "look") facts.apply(op);
			return op[0] === "spawn" ? `e${at} = spawn(${op[1].join(", ")})` : showOp(op);
		});
		lines.push(`world ${i}, ${world.pad} components between B and C: ${ops.join("; ")}`);
	});
	(made.frames ?? []).forEach((frame, i) => {
		lines.push(`frame ${i}${frame.read ? "" : ", no read"}: ${frame.ops.map(showOp).join("; ")}`);
	});
	(made.queries ?? []).forEach((query) => lines.push(`query: ${show(query)}`));
	const visit = (walk, indent) => {
		const how = `callback ${walk.at}, then ${walk.end}`;
		lines.push(`${indent}walk in world ${walk.world}: ${show(walk.query)}.${walk.walk}, ${how}`);
		walk.inner.forEach((inner) => visit(inner, `${indent}  `));
	};
	(made.walks ?? []).forEach((walk) => visit(walk, ""));
	return lines;
}

// ── the arms ────────────────────────────────────────────────────────────────
function assertFloors(family, stats) {
	const unmet = FAMILIES[family].needs.filter((verb) => !(stats.terms[verb] > 0));
	const share = { ids: 0, changed: 0.05 }[family] ?? 0.25;
	if (stats.partial < stats.checks * share) unmet.push("queries that pick a part");
	if (family === "ids" && stats.minted < QUERY_IDS) unmet.push("a wrap of the query ids");
	if (family === "workers" && !(stats.passes.pool > 0 && stats.passes.small > 0)) {
		unmet.push("a pass on each side of minRows");
	}
	if (["nested", "mixed"].includes(family) && !(stats.ends.throw > 0 && stats.ends.stop > 0)) {
		unmet.push("a walk that throws and a walk that stops");
	}
	if (unmet.length > 0) {
		throw new Divergence(`the ${family} queries [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/**
 * Run the families, each to its first difference. `seed` runs one seed alone. `quick`
 * stops at the first difference of all and makes no smaller case.
 */
export async function queryArms(lib, options = {}) {
	const { families = Object.keys(FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, onFamily = () => {} } = options;
	const context = { ...options, laps: soak ? 4 : 1 };
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, make, big } = FAMILIES[family];
		const count = Math.ceil(seeds * (soak ? (big ? 4 : 12) : big ? 1 : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = newStats();
		const start = performance.now();
		let failure = null;
		for (const s of list) {
			const made = make(family, s, context);
			const error = await attempt(lib, family, made, stats, context);
			stats.cases++;
			if (error === null) continue;
			failure = { family, seed: s, error, small: null };
			if (!quick) {
				const small = await shrink(lib, family, made, error, context);
				failure.small = print(small.made);
				failure.smallError = small.error;
			}
			break;
		}
		cases += stats.cases;
		if (failure === null && seed === null && scale >= 1) assertFloors(family, stats);
		onFamily(family, stats, failure, performance.now() - start);
		if (failure !== null) failures.push(failure);
		if (failure !== null && quick) break;
	}
	return { cases, failures };
}

export function describeFailure({ family, seed, error, small, smallError }, { prod = false } = {}) {
	const lines = [`${family} queries, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	const flags = `--queries --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}
