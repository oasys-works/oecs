/**
 * The model of the random query layer, and its generators. `queries.mjs` compares the
 * engine with it.
 *
 * This file imports nothing from the engine. An entity is plain sets, and each term of a
 * query is one direct question about those sets.
 */
export const COLUMNS = ["A", "B", "C", "D"];
export const TAGS = ["T", "U"];
export const DENSE = [...COLUMNS, ...TAGS];
export const SPARSE = ["S", "R", "Q"];
export const VALUED = [...COLUMNS, "S", "R"];
/** `Tree` and `Hold` take one target, so both can order a hierarchy. */
export const RELATIONS = {
	Tree: { multi: false, onDeleteTarget: "delete" },
	Hold: { multi: false, onDeleteTarget: "keep" },
	Link: { multi: true, onDeleteTarget: "clear" }
};

// ── the world ───────────────────────────────────────────────────────────────
/** The entities as plain sets. A key is the number of the spawn, which is never used
 * again, so a link to a dead entity stays a link to that entity. */
export class Facts {
	constructor({ bare = false } = {}) {
		this.bare = bare;
		this.live = new Map();
		this.spawned = 0;
	}

	/** Apply one operation, or give `false` for one that the docs forbid or that does
	 * nothing. The engine then skips it too, so a shorter script stays a valid script. */
	apply([op, key, name, value]) {
		if (op === "spawn" || op === "many") {
			const names = op === "spawn" ? key : name;
			if (!this.bare && !names.some((n) => DENSE.includes(n))) return false;
			for (let i = 0; i < (op === "spawn" ? 1 : key); i++) {
				const held = new Set(names);
				const values = Object.fromEntries(names.map((n) => [n, 0]));
				const links = { Tree: new Set(), Hold: new Set(), Link: new Set() };
				this.live.set(this.spawned++, { held, values, off: false, links });
			}
			return true;
		}
		if (op === "sprinkle") {
			this.touched = [...this.live.keys()].filter(
				(k) => k % name === 0 && !this.live.get(k).held.has(key)
			);
			for (const k of this.touched) {
				this.live.get(k).held.add(key);
				this.live.get(k).values[key] = 0;
			}
			return true;
		}
		const e = this.live.get(key);
		if (e === undefined) return false;
		const dense = DENSE.filter((n) => e.held.has(n));
		switch (op) {
			case "despawn": {
				const dead = [key];
				for (const d of dead) {
					for (const [k, other] of this.live) {
						if (other.links.Tree.has(d) && !dead.includes(k)) dead.push(k);
					}
				}
				for (const d of dead) this.live.delete(d);
				for (const other of this.live.values()) for (const d of dead) other.links.Link.delete(d);
				return true;
			}
			case "add":
				if (e.held.has(name)) return false;
				e.held.add(name);
				e.values[name] = value;
				return true;
			case "drop":
				if (!e.held.has(name)) return false;
				if (dense.length === 1 && dense[0] === name && (e.off || !this.bare)) return false;
				return e.held.delete(name);
			case "set":
				if (!e.held.has(name) || !VALUED.includes(name)) return false;
				e.values[name] = value;
				return true;
			case "off":
				if (e.off || dense.length === 0) return false;
				return (e.off = true);
			case "on":
				if (!e.off) return false;
				e.off = false;
				return true;
			case "link": {
				if (!this.live.has(value) || value === key) return false;
				if (!RELATIONS[name].multi) {
					for (let up = value; up !== undefined; up = this.parent(up, name)) {
						if (up === key) return false;
					}
					e.links[name].clear();
				}
				e.links[name].add(value);
				return true;
			}
			case "unlink":
				if (e.links[name].size === 0) return false;
				e.links[name].clear();
				return true;
			default:
				throw new Error(`the model has no operation ${op}`);
		}
	}

	parent(key, relation) {
		return [...(this.live.get(key)?.links[relation] ?? [])].find((t) => this.live.has(t));
	}

	depth(key, relation) {
		let n = 0;
		for (let up = this.parent(key, relation); up !== undefined; up = this.parent(up, relation)) n++;
		return n;
	}

	/** The entities that have the same dense components share an archetype. */
	signature(key) {
		return DENSE.filter((n) => this.live.get(key).held.has(n)).join("");
	}

	describe(key) {
		const e = this.live.get(key);
		if (e === undefined) return `e${key} (dead)`;
		const links = Object.entries(e.links).flatMap(([r, set]) => [...set].map((t) => `${r}>e${t}`));
		return `e${key} {${[...e.held, ...links, ...(e.off ? ["disabled"] : [])].join(" ")}}`;
	}
}

// ── the terms ───────────────────────────────────────────────────────────────
function exprHolds(e, expr) {
	if (typeof expr === "string") return e.held.has(expr);
	const [kind, ...parts] = expr;
	if (kind === "custom") return e.held.has(parts[0]);
	const hits = parts.filter((p) => exprHolds(e, p)).length;
	if (kind === "and") return hits === parts.length;
	return kind === "or" ? hits > 0 : hits === 0;
}

function termHolds(facts, key, [verb, ...args], query) {
	const e = facts.live.get(key);
	switch (verb) {
		case "query":
		case "and":
			return args.every((n) => e.held.has(n));
		case "not":
			return !args.some((n) => e.held.has(n));
		// Every `or` of a chain joins one set, so each of them asks for that whole set.
		case "or":
			return query.some(([v, ...names]) => v === "or" && names.some((n) => e.held.has(n)));
		case "where":
			return exprHolds(e, args[0]);
		case "andRelation":
			return args.every((r) => e.links[r].size > 0);
		case "notRelation":
			return args.every((r) => e.links[r].size === 0);
		case "hierarchy":
			return facts.depth(key, args[0]) <= (args[1] ?? Infinity);
		default:
			return true;
	}
}

/** The entities of a query. A hierarchy also fixes their order, which `idOf` decides
 * inside one depth. */
export function expected(facts, query, idOf = (key) => key) {
	const all = query.some(([verb]) => verb === "includeDisabled");
	const keys = [...facts.live.keys()].filter(
		(key) =>
			(all || !facts.live.get(key).off) && query.every((term) => termHolds(facts, key, term, query))
	);
	const order = query.find(([verb]) => verb === "hierarchy");
	if (order === undefined) return keys;
	return keys
		.map((key) => [facts.depth(key, order[1]), idOf(key) & 0xfffff, key])
		.sort((x, y) => x[0] - y[0] || x[1] - y[1])
		.map((row) => row[2]);
}

// ── the shape of a query ────────────────────────────────────────────────────
export const required = (query) =>
	query.flatMap(([verb, ...args]) => (verb === "query" || verb === "and" ? args : []));

export const isDense = (query) =>
	!query.some(
		([verb, ...args]) =>
			["andRelation", "notRelation", "hierarchy"].includes(verb) ||
			(["query", "and", "not"].includes(verb) && args.some((n) => SPARSE.includes(n)))
	);

export const has = (query, verb) => query.some(([v]) => v === verb);

/** `query()` skips an entity with no dense component, which is the open finding SMALL-4.
 * So a world with such entities gets queries that require something. */
const needsSomething = (query) =>
	required(query).length === 0 && !has(query, "or") && !has(query, "andRelation");

export function isLegal(query, facts) {
	if (facts.bare && needsSomething(query)) return false;
	return query.every(([verb, ...args], i) => {
		if (verb === "query" || verb === "includeDisabled") return true;
		if (args.length === 0) return false;
		if (verb !== "changed") return true;
		return (
			isDense(query) &&
			args.every((n) => required(query.slice(0, i)).includes(n)) &&
			query.slice(i + 1).every(([v]) => ["and", "not", "or", "optional"].includes(v))
		);
	});
}

function showExpr(expr) {
	if (!Array.isArray(expr)) return String(expr);
	const [kind, ...parts] = expr;
	return `${kind}(${parts.map(showExpr).join(", ")})`;
}

export const show = (query) =>
	query.map(([verb, ...args]) => `${verb}(${args.map(showExpr).join(", ")})`).join(".");

export const showOp = ([op, ...args]) =>
	`${op}(${args.map((a, i) => (typeof a === "number" && (i === 0 || op === "link") && op !== "many" ? `e${a}` : a)).join(", ")})`;

// ── the generators ──────────────────────────────────────────────────────────
export const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const some = (rand, list, chance) => list.filter(() => rand() < chance);
const few = (rand, list, most) => [
	...new Set(Array.from({ length: 1 + Math.floor(rand() * most) }, () => pick(rand, list)))
];

export function randomOp(rand, facts) {
	const keys = [...facts.live.keys()];
	const key = pick(rand, keys);
	const roll = rand();
	if (keys.length === 0 || roll < 0.16) {
		const names = [...some(rand, DENSE, 0.45), ...some(rand, SPARSE, 0.4)];
		return ["spawn", names];
	}
	if (roll < 0.22) return ["despawn", key];
	if (roll < 0.36) return ["add", key, pick(rand, [...DENSE, ...SPARSE]), Math.floor(rand() * 99)];
	if (roll < 0.5) return ["drop", key, pick(rand, [...DENSE, ...SPARSE])];
	if (roll < 0.68) return [facts.live.get(key).off ? "on" : "off", key];
	if (roll < 0.94) return ["link", key, pick(rand, Object.keys(RELATIONS)), pick(rand, keys)];
	return ["unlink", key, pick(rand, Object.keys(RELATIONS))];
}

/** A script and the world that it ends in. `look` marks the points that get compared. */
export function randomWorld(rand, { size = 16, steps = 40, looks = 2, large = 0 } = {}) {
	const bare = rand() < 0.3;
	const facts = new Facts({ bare });
	const script = [];
	const run = (op) => {
		if (facts.apply(op)) script.push(op);
	};
	if (large > 0) {
		run(["many", large, few(rand, DENSE, 3)]);
		run(["many", large >> 1, few(rand, DENSE, 3)]);
		run(["sprinkle", "S", 1]);
		run(["sprinkle", "R", 2]);
		run(["sprinkle", "Q", 7]);
	}
	for (let i = 0; i < size; i++) {
		run(["spawn", [...some(rand, DENSE, 0.45), ...some(rand, SPARSE, 0.4)]]);
	}
	for (let look = 0; look < looks; look++) {
		for (let i = 0; i < steps / looks; i++) run(randomOp(rand, facts));
		if (look < looks - 1) script.push(["look"]);
	}
	// Fillers move the later components into another word of the mask.
	return { world: { bare, pad: pick(rand, [0, 0, 29, 61, 100]), script }, facts };
}

function randomExpr(rand, depth) {
	if (depth === 0 || rand() < 0.35) {
		return rand() < 0.12 ? ["custom", pick(rand, DENSE)] : pick(rand, DENSE);
	}
	const count = rand() < 0.06 ? 0 : 1 + Math.floor(rand() * 3);
	const parts = Array.from({ length: count }, () => randomExpr(rand, depth - 1));
	return [pick(rand, ["and", "or", "not"]), ...parts];
}

function randomTerm(rand, { dense, where }) {
	const any = dense ? DENSE : [...DENSE, ...SPARSE];
	const verbs = ["and", "not", "not", "or", "optional", "includeDisabled"];
	if (where) verbs.push("where", "where", "where");
	if (!dense) verbs.push("andRelation", "notRelation", "hierarchy", "hierarchy");
	const verb = pick(rand, verbs);
	switch (verb) {
		case "and":
		case "not":
			return [verb, ...few(rand, any, 2)];
		case "or":
			return [verb, ...few(rand, DENSE, 3)];
		case "optional":
			return [verb, ...few(rand, DENSE, 2)];
		case "where":
			return [verb, randomExpr(rand, 3)];
		case "andRelation":
		case "notRelation":
			return [verb, ...few(rand, Object.keys(RELATIONS), 2)];
		case "hierarchy": {
			const relation = pick(rand, ["Tree", "Hold"]);
			return rand() < 0.5 ? [verb, relation] : [verb, relation, Math.floor(rand() * 3)];
		}
		default:
			return [verb];
	}
}

/** A legal query. It prefers one that picks some of the entities and not all of them,
 * because an answer of nothing hides most faults. */
export function randomQuery(rand, facts, allow = {}) {
	const { dense = false, where = false, accept = () => true } = allow;
	let last = null;
	for (let i = 0; i < 200; i++) {
		const onlyDense = dense || rand() < 0.3;
		const names = onlyDense ? DENSE : [...DENSE, ...SPARSE];
		const query = [["query", ...(rand() < 0.15 ? [] : few(rand, names, 2))]];
		const count = Math.floor(rand() * 5);
		for (let t = 0; t < count; t++) {
			const term = randomTerm(rand, { dense: onlyDense, where });
			if (["hierarchy", "includeDisabled"].includes(term[0]) && has(query, term[0])) continue;
			query.push(term);
		}
		if (!isLegal(query, facts) || !accept(query)) continue;
		last = query;
		const n = expected(facts, query).length;
		if ((n > 0 && n < facts.live.size) || rand() < 0.05) break;
	}
	if (last === null) throw new Error("the generator found no legal query");
	return last;
}

/** The verbs that change the answer of this query, and `sparse` or `relation` when one
 * of those terms narrows it. The floors read this. */
export function termsThatMatter(facts, query) {
	const full = expected(facts, query).join();
	return query
		.slice(1)
		.filter(
			(term) =>
				expected(
					facts,
					query.filter((t) => t !== term)
				).join() !== full
		)
		.map(([verb, ...args]) =>
			["and", "not"].includes(verb) && args.some((n) => SPARSE.includes(n))
				? `${verb} sparse`
				: verb
		);
}
