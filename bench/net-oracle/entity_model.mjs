/**
 * The model of the random entity layer, and its generators. `entities.mjs` compares the
 * engine with it.
 *
 * This file imports nothing from the engine. An entity is a plain object: the components it
 * holds, the value of each field, its links, and whether it is disabled. It has no rows and
 * no slots, so nothing that an engine does with a row can be right here by accident.
 */
export const SHAPES = {
	A: { fields: { x: "i32", y: "i32" } },
	B: { fields: { x: "i32", y: "i32" } },
	C: { fields: { x: "i16", y: "i16" } },
	D: { fields: { x: "i32", y: "i32", to: "entity" } },
	T: { fields: {} },
	U: { fields: {} },
	S: { fields: { x: "i32", y: "i32" }, sparse: true },
	R: { fields: { x: "i32", to: "entity" }, sparse: true },
	Q: { fields: {}, sparse: true }
};
export const NAMES = Object.keys(SHAPES);
export const DENSE = NAMES.filter((n) => !SHAPES[n].sparse);
export const fieldsOf = (name) => Object.keys(SHAPES[name].fields);
const sameFields = (a, b) => fieldsOf(a).join() === fieldsOf(b).join();
const VALUED = NAMES.filter((n) => fieldsOf(n).length > 0);

/** `Aim` names no policy, so it has the default one, which is `"clear"`. */
export const RELATIONS = {
	Tree: { multi: false, onDeleteTarget: "delete" },
	Hold: { multi: false, onDeleteTarget: "keep" },
	Aim: { multi: false },
	Link: { multi: true, onDeleteTarget: "clear" }
};

const STORE_AS = {
	i32: (v) => v | 0,
	i16: (v) => (v << 16) >> 16,
	f64: (v) => v,
	entity: (v) => v
};
/** A float world keeps `y` as `f64`. The other fields stay integers. */
export const typeOf = (name, field, float) =>
	float && field === "y" ? "f64" : SHAPES[name].fields[field];

// ── the world ───────────────────────────────────────────────────────────────
/**
 * The entities as plain data. A key is a number that the history gives to a spawn, and no
 * two spawns share one, so a link to a dead entity stays a link to that entity.
 *
 * A field of the kind `entity` holds `{ e: key }`, or `null` when nobody gave it a value.
 */
export class Facts {
	constructor({ rowless = true, float = false } = {}) {
		this.rowless = rowless;
		this.float = float;
		this.live = new Map();
	}

	copy() {
		const twin = new Facts(this);
		twin.live = structuredClone(this.live);
		return twin;
	}

	dense(key) {
		return DENSE.filter((n) => this.live.get(key).held.has(n));
	}

	/** The entities with the same dense components as `key`. */
	group(key) {
		const kind = this.dense(key).join();
		return [...this.live.keys()].filter((k) => this.dense(k).join() === kind);
	}

	holds(key, name) {
		return this.live.get(key)?.held.has(name) === true;
	}

	/** Whether `src` can give the values of `name`. The two must have the same fields. A view
	 * with more of them is the open finding SAFE-22, and one with fewer throws in both builds. */
	readable(src, name) {
		if (src === null || src.from === "plain") return true;
		return this.holds(src.key, src.name) && sameFields(src.name, name);
	}

	/** What `src` says about each field now. A field that it leaves out is `undefined`. */
	read(src) {
		if (src === null) return {};
		if (src.from === "plain") return { ...src.values };
		return { ...this.live.get(src.key).values[src.name] };
	}

	complete(name, given) {
		return Object.fromEntries(
			fieldsOf(name).map((f) => {
				const type = typeOf(name, f, this.float);
				const v = given[f] ?? (type === "entity" ? null : 0);
				return [f, STORE_AS[type](v)];
			})
		);
	}

	/** The values of each part of a call, all read before the call changes anything. */
	parts(parts) {
		const names = parts.map(([name]) => name);
		if (new Set(names).size < names.length) return null;
		if (!parts.every(([name, src]) => this.readable(src, name))) return null;
		return parts.map(([name, src]) => [name, this.complete(name, this.read(src))]);
	}

	_put(key, made) {
		const e = this.live.get(key);
		for (const [name, values] of made) {
			e.held.add(name);
			e.values[name] = { ...values };
		}
	}

	_spawn(key, made) {
		const links = Object.fromEntries(Object.keys(RELATIONS).map((r) => [r, new Set()]));
		this.live.set(key, { held: new Set(), values: {}, off: false, links });
		this._put(key, made);
	}

	/** Whether these removals leave a disabled entity with no dense component. */
	_strips(key, names) {
		return this.live.get(key).off && this.dense(key).every((n) => names.includes(n));
	}

	/**
	 * Apply one operation and give what the paths need to know of it, or give `null` for one
	 * that the docs forbid or that does nothing. The engine then skips it too, so a shorter
	 * script stays a valid script.
	 */
	apply(op) {
		if (op.op === "spawn" || op.op === "many") return this._create(op);
		const e = this.live.get(op.key);
		if (e === undefined) return null;
		switch (op.op) {
			case "despawn": {
				const dead = [op.key];
				for (const d of dead) {
					for (const [k, other] of this.live) {
						if (other.links.Tree.has(d) && !dead.includes(k)) dead.push(k);
					}
				}
				for (const d of dead) this.live.delete(d);
				for (const other of this.live.values()) {
					for (const d of dead) for (const r of ["Aim", "Link"]) other.links[r].delete(d);
				}
				return { dead };
			}
			case "add": {
				const made = this.parts(op.parts);
				if (made === null || made.length === 0) return null;
				this._put(op.key, made);
				return { made };
			}
			case "drop": {
				if (!op.names.some((n) => e.held.has(n))) return null;
				if (!this.rowless && this._strips(op.key, op.names)) return null;
				for (const n of op.names) {
					e.held.delete(n);
					delete e.values[n];
				}
				return {};
			}
			case "batchAdd":
			case "batchDrop":
				return this._batch(op);
			case "set": {
				if (!e.held.has(op.name)) return null;
				const now = e.values[op.name][op.field];
				const value = op.how === "update" ? now + op.value : op.value;
				const type = typeOf(op.name, op.field, this.float);
				e.values[op.name][op.field] = STORE_AS[type](value);
				return { value };
			}
			case "off":
				if (!this.rowless && this.dense(op.key).length === 0) return null;
				e.off = true;
				return {};
			case "on":
				e.off = false;
				return {};
			case "link": {
				if (!this.live.has(op.target) || op.target === op.key) return null;
				if (!RELATIONS[op.relation].multi) {
					for (let up = op.target; up !== undefined;) {
						if (up === op.key) return null;
						up = this.live.get(up)?.links[op.relation].values().next().value;
					}
					e.links[op.relation].clear();
				}
				e.links[op.relation].add(op.target);
				return {};
			}
			case "unlink": {
				const all = e.links[op.relation];
				const targets = op.target === undefined ? [...all] : [op.target];
				if (targets.length === 0 || !all.has(targets[0])) return null;
				for (const target of targets) all.delete(target);
				return { targets };
			}
			default:
				throw new Error(`the model has no operation ${op.op}`);
		}
	}

	_create(op) {
		const count = op.op === "spawn" ? 1 : op.count;
		const keys = Array.from({ length: count }, (_, i) => op.key + i);
		if (keys.some((k) => this.live.has(k))) return null;
		const made = this.parts(op.parts);
		if (made === null) return null;
		const over = op.over ?? null;
		if (over !== null) {
			// Two components with one field name make an override unclear, which the open
			// findings SAFE-24 and SAFE-94 cover.
			const fields = made.flatMap(([name]) => fieldsOf(name));
			const clear = fields.filter((f) => fields.indexOf(f) === fields.lastIndexOf(f));
			const given = this.read(over);
			if (!Object.keys(given).every((f) => clear.includes(f))) return null;
			for (const part of made) {
				const own = Object.entries(given).filter(([f]) => fieldsOf(part[0]).includes(f));
				part[1] = this.complete(part[0], { ...part[1], ...Object.fromEntries(own) });
			}
		}
		for (const k of keys) this._spawn(k, made);
		return { keys, made };
	}

	/** A batch refuses a disabled entity on either side, and it ignores the values of a
	 * component that is there. Both are the open finding SAFE-95. */
	_batch({ op, key, name, src }) {
		const from = this.dense(key);
		const adds = op === "batchAdd";
		if (from.length === 0 || SHAPES[name].sparse || from.includes(name) === adds) return null;
		const members = this.group(key);
		const to = DENSE.filter((n) => (n === name ? adds : from.includes(n))).join();
		const touched = [...this.live.keys()].filter((k) => {
			const kind = this.dense(k).join();
			return kind === from.join() || (kind === to && to !== "");
		});
		if (touched.some((k) => this.live.get(k).off)) return null;
		if (!adds) {
			for (const k of members) {
				this.live.get(k).held.delete(name);
				delete this.live.get(k).values[name];
			}
			return { from, members };
		}
		const made = [[name, this.complete(name, this.read(src ?? null))]];
		for (const k of members) this._put(k, made);
		return { from, members, made };
	}

	/** The entities that hold each name in `all` and no name in `none`. */
	find(all, none, disabled) {
		return [...this.live.keys()].filter((k) => {
			const e = this.live.get(k);
			return (
				(disabled || !e.off) && all.every((n) => e.held.has(n)) && !none.some((n) => e.held.has(n))
			);
		});
	}

	describe(key) {
		const e = this.live.get(key);
		if (e === undefined) return `e${key} (dead)`;
		const parts = [...e.held].map((n) => {
			const values = Object.values(e.values[n]).map(showValue).join(" ");
			return values === "" ? n : `${n}(${values})`;
		});
		for (const [r, set] of Object.entries(e.links)) for (const t of set) parts.push(`${r}>e${t}`);
		if (e.off) parts.push("disabled");
		return `e${key} {${parts.join(" ")}}`;
	}
}

// ── how an operation reads in a report ──────────────────────────────────────
export const showValue = (v) => (v === null ? "none" : typeof v === "object" ? `e${v.e}` : `${v}`);

function showSource(src) {
	if (src === null) return "";
	if (src.from === "plain") {
		const fields = Object.entries(src.values).map(([f, v]) => `${f}: ${showValue(v)}`);
		return `{ ${fields.join(", ")} }`;
	}
	const call = { ref: "refRead", cursor: "cursorRead", mut: "cursor" }[src.from];
	return call === "refRead"
		? `refRead(${src.name}, e${src.key})`
		: `${call}(${src.name}).at(e${src.key})`;
}

const showPart = ([name, src]) => (src === null ? name : `${name}(${showSource(src)})`);

export function showOp(op) {
	const parts = (op.parts ?? []).map(showPart).join(", ");
	const over = op.over ? `, ${showSource(op.over)}` : "";
	switch (op.op) {
		case "spawn":
			return `e${op.key} = ${op.how === "template" ? `spawn(template(${parts})${over})` : `spawnBundle(${parts})`}`;
		case "many":
			return `e${op.key}.. = spawnMany(template(${parts}), ${op.count}${over})`;
		case "add":
			return `add(e${op.key}, ${parts})${op.now ? " at once" : ""}`;
		case "drop":
			return `remove(e${op.key}, ${op.names.join(", ")})${op.now ? " at once" : ""}`;
		case "batchAdd":
			return `batchAdd(the group of e${op.key}, ${showPart([op.name, op.src])})`;
		case "batchDrop":
			return `batchRemove(the group of e${op.key}, ${op.name})`;
		case "set":
			return `${{ set: "setField", update: "updateField by" }[op.how] ?? `write through a ${op.how}`}(e${op.key}, ${op.name}.${op.field}, ${showValue(op.value)})`;
		case "off":
			return `disable(e${op.key})`;
		case "on":
			return `enable(e${op.key})`;
		case "link":
			return `link(e${op.key}, ${op.relation}, e${op.target})`;
		case "unlink":
			return `unlink(e${op.key}, ${op.relation}${op.target === undefined ? "" : `, e${op.target}`})`;
		case "look":
			return "compare";
		case "forge":
			return "ids that nobody gave out";
		case "load":
			return `load the save of a world that ran [${op.ops.map(showOp).join("; ")}]`;
		case "fill":
			return op.left < 0
				? "make an archetype that finds no room for its descriptor, so the store moves"
				: `make an archetype that leaves about ${op.left} bytes for the descriptors of new ones`;
		case "touch":
			return `write ${op.value} to x of every row of A, through its columns`;
		case "outside":
			return `something else grows the memory by ${op.pages} pages`;
		case "away":
			return `save, [${op.ops.map(showOp).join("; ")}], load into ${op.into === "new" ? "a new world" : "the same world"}`;
		case "fail":
			return `transact [${op.ops.map(showOp).join("; ")}] that throws ${op.at === "flush" ? "after a flush" : "before its flush"}`;
		default:
			return `${op.op}(e${op.key})`;
	}
}

// ── the generators ──────────────────────────────────────────────────────────
export const pick = (rand, list) => list[Math.floor(rand() * list.length)];
/** Whether a source gives the same values at any time, and in any world. */
const isFixed = (src) =>
	src === null ||
	(src.from === "plain" && Object.values(src.values).every((v) => typeof v === "number"));
const some = (rand, list, chance) => list.filter(() => rand() < chance);

/**
 * Makes one history. `rules` says what it can hold:
 *   sources  the share of values that come from a ref or a cursor
 *   strips   how much it removes the last dense component of a disabled entity
 *   unset    leave entity fields out
 *   batches  the share of calls that move a whole group
 *   drops    the share of calls that take one dense component away, in the queue
 *   leaves   the share of calls that take A from an entity whose group without A has rows
 *   bundles  the share of spawns that name the components of a known kind in a new order
 */
export class Author {
	constructor(rand, world, rules) {
		this.rand = rand;
		this.rules = {
			sources: 0,
			strips: 0,
			unset: false,
			toggles: 0.12,
			batches: 0,
			bundles: 0,
			leaves: 0,
			drops: 0,
			...rules
		};
		this.facts = new Facts(world);
		this.next = 0;
		// The parts of templates that later spawns use again.
		this.kits = [];
		// Few kinds of entity, so an archetype has several rows and a removal moves one.
		this.kinds = Array.from({ length: 3 }, () => {
			const dense = some(rand, DENSE, 0.4);
			return [...(dense.length > 0 ? dense : ["A"]), ...some(rand, ["S", "R", "Q"], 0.35)];
		});
		if (this.rules.leaves > 0) {
			const rest = this.kinds[0].filter((name) => name !== "A");
			this.kinds[1] = rest.some((name) => DENSE.includes(name)) ? rest : ["B", ...rest];
			this.kinds[0] = ["A", ...this.kinds[1]];
		}
	}

	key() {
		return pick(this.rand, [...this.facts.live.keys()]);
	}

	value(name, field) {
		const { rand } = this;
		const type = typeOf(name, field, this.facts.float);
		if (type === "entity") return { e: this.key() };
		const v = Math.floor(rand() * 110000) - 40000;
		return type === "f64" ? v + 0.5 : v;
	}

	plain(name, { complete = false } = {}) {
		const values = {};
		for (const f of fieldsOf(name)) {
			const entity = SHAPES[name].fields[f] === "entity";
			const out = entity
				? this.facts.live.size === 0 || (this.rules.unset && this.rand() < 0.6)
				: this.rand() < 0.12;
			if (complete ? !(entity && this.facts.live.size === 0) : !out) {
				values[f] = this.value(name, f);
			}
		}
		return { from: "plain", values };
	}

	/** A ref or a cursor that can give `name`, of `own` as often as of another entity. */
	view(name, own) {
		const { rand, facts } = this;
		const all = [];
		for (const [key, e] of facts.live) {
			for (const held of e.held) if (sameFields(held, name)) all.push({ key, name: held });
		}
		const mine = all.filter(({ key }) => key === own);
		const group = own === undefined ? [] : facts.group(own);
		const near = all.filter(({ key }) => group.includes(key) && key !== own);
		const off = all.filter(({ key }) => facts.live.get(key).off);
		const list = pick(
			rand,
			[mine, mine, near, off, all].filter((l) => l.length > 0)
		);
		if (list === undefined) return null;
		const found = pick(rand, list);
		const sparse = SHAPES[found.name].sparse === true;
		return {
			from: pick(rand, sparse ? ["cursor", "mut"] : ["ref", "ref", "cursor", "mut"]),
			...found
		};
	}

	source(name, own) {
		if (fieldsOf(name).length === 0) return null;
		if (this.rand() < this.rules.sources) {
			const view = this.view(name, own);
			if (view !== null) return view;
		}
		if (this.rand() < 0.06 && (this.rules.unset || !fieldsOf(name).includes("to"))) return null;
		return this.plain(name);
	}

	spawn() {
		const { rand } = this;
		const kind = rand() < 0.75 ? pick(rand, this.kinds) : some(rand, NAMES, 0.35);
		const key = this.next;
		const roll = rand();
		const parts =
			roll >= 0.45 && this.kits.length > 0 && rand() < 0.4
				? structuredClone(pick(rand, this.kits))
				: kind.map((n) => [n, this.source(n)]);
		const names = parts.map(([n]) => n);
		if (roll >= 0.45 && this.kits.length < 4 && parts.every(([, src]) => isFixed(src))) {
			this.kits.push(structuredClone(parts));
		}
		if (roll < 0.45) return { op: "spawn", key, how: "bundle", parts };
		const op =
			roll < 0.8
				? { op: "spawn", key, how: "template", parts }
				: { op: "many", key, count: pick(rand, [0, 1, 2, 3, 5]), parts };
		if (rand() < 0.5) {
			const fields = names.flatMap(fieldsOf);
			const clear = fields.filter((f) => fields.indexOf(f) === fields.lastIndexOf(f));
			const owner = (f) => names.find((n) => fieldsOf(n).includes(f));
			const values = Object.fromEntries(
				clear
					.filter((f) => rand() < 0.5 && (f !== "to" || this.facts.live.size > 0))
					.map((f) => [f, this.value(owner(f), f)])
			);
			op.over = { from: "plain", values };
		}
		return op;
	}

	/** One operation that the facts accept, and that this applies to them. */
	step() {
		for (;;) {
			const op = this.draw();
			if (this.facts.apply(op) === null) continue;
			if (op.op === "spawn") this.next++;
			if (op.op === "many") this.next += op.count;
			return op;
		}
	}

	draw() {
		const { rand, facts, rules } = this;
		const size = facts.live.size;
		if (size < 4 || (size < 26 && rand() < 0.2)) return this.spawn();
		if (rules.strips > 0 && rand() < rules.strips) return this.strip();
		if (rules.bundles > 0 && rand() < rules.bundles) {
			const kind = [...pick(rand, this.kinds)].sort(() => rand() - 0.5);
			const parts = kind.map((name) => [name, this.source(name)]);
			return { op: "spawn", key: this.next, how: "bundle", parts };
		}
		const key = this.key();
		const held = [...facts.live.get(key).held];
		if (rules.leaves > 0 && held.includes("A") && rand() < rules.leaves) {
			if (rand() < 0.2) return { op: "batchDrop", key, name: "A" };
			return { op: "drop", key, names: ["A"], now: false };
		}
		const dense = held.filter((name) => DENSE.includes(name));
		if (rules.drops > 0 && dense.length > 0 && rand() < rules.drops) {
			return { op: "drop", key, names: [pick(rand, dense)], now: false };
		}
		if (rules.batches > 0 && rand() < rules.batches) return this.batch(key, held);
		const roll = rand();
		if (roll < 0.17) return { op: "despawn", key };
		if (roll < 0.47) {
			const names = rand() < 0.6 ? [pick(rand, NAMES)] : some(rand, NAMES, 0.3);
			const parts = names.map((n) => [n, this.source(n, key)]);
			return { op: "add", key, parts, now: rand() < 0.3 };
		}
		if (roll < 0.62) {
			const names = rand() < 0.6 ? [pick(rand, NAMES)] : some(rand, NAMES, 0.4);
			return { op: "drop", key, names, now: rand() < 0.3 };
		}
		if (roll < 0.66) return this.batch(key, held);
		if (roll < 0.78) {
			const name = pick(rand, VALUED);
			const field = pick(rand, fieldsOf(name));
			const hows = field === "to" ? ["set", "cursor"] : ["set", "update", "cursor", "ref"];
			return { op: "set", key, name, field, how: pick(rand, hows), value: this.value(name, field) };
		}
		if (roll < 0.78 + rules.toggles) return { op: rand() < 0.6 ? "off" : "on", key };
		const relation = pick(rand, Object.keys(RELATIONS));
		if (rand() < 0.75) return { op: "link", key, relation, target: this.key() };
		return { op: "unlink", key, relation };
	}

	batch(key, held) {
		const name = pick(this.rand, DENSE);
		if (held.includes(name)) return { op: "batchDrop", key, name };
		const tag = fieldsOf(name).length === 0;
		return { op: "batchAdd", key, name, src: tag ? null : this.plain(name, { complete: true }) };
	}

	/** Walk one entity to the end of its dense components while it is disabled, and on. */
	strip() {
		const { rand, facts } = this;
		const keys = [...facts.live.keys()];
		const bare = keys.filter((k) => facts.live.get(k).off && facts.dense(k).length === 0);
		if (bare.length > 0 && rand() < 0.6) {
			const key = pick(rand, bare);
			const roll = rand();
			if (roll < 0.2) return { op: "despawn", key };
			if (roll < 0.4) return { op: "on", key };
			const name = pick(rand, roll < 0.85 ? DENSE : ["S", "R", "Q"]);
			return { op: "add", key, parts: [[name, this.source(name, key)]] };
		}
		const off = keys.filter((k) => facts.live.get(k).off && facts.dense(k).length > 0);
		if (off.length > 0 && rand() < 0.7) {
			const key = off.reduce((a, b) => (facts.dense(b).length < facts.dense(a).length ? b : a));
			const dense = facts.dense(key);
			const all = rand() < 0.5;
			return { op: "drop", key, names: all ? dense : [pick(rand, dense)] };
		}
		return { op: "off", key: pick(rand, keys) };
	}

	/** Many entities of the first kind at once. */
	crowd(count) {
		const parts = this.kinds[0].map((name) => [name, this.plain(name)]);
		const op = { op: "many", key: this.next, count, parts };
		if (this.facts.apply(op) === null) return [];
		this.next += count;
		return [op, { op: "look" }];
	}

	/** Entities that get the same two dense components, one after the other. The archetype of the
	 * first one stays almost empty, and the archetype of both gets full. */
	line(count) {
		const [first, second] = [...DENSE].sort(() => this.rand() - 0.5);
		const script = [];
		const take = (op) => {
			if (this.facts.apply(op) === null) return;
			if (op.op === "spawn") this.next++;
			script.push(op, { op: "look" });
		};
		for (let i = 0; i < count; i++) {
			const key = this.next;
			take({ op: "spawn", key, how: "bundle", parts: [["S", this.plain("S")]] });
			const parts = [first, second].map((name) => [name, this.plain(name)]);
			take({ op: "add", key, parts, now: false });
		}
		return script;
	}

	/** Some operations, and a mark where the worlds get compared. */
	run(steps, most = 4) {
		const script = [];
		for (let i = 0; i < steps; i++) {
			for (let n = 1 + Math.floor(this.rand() * most); n > 0; n--) script.push(this.step());
			script.push({ op: "look" });
		}
		return script;
	}

	/** Operations that the world must forget again. */
	aside(steps, make = () => this.run(steps)) {
		const { facts } = this;
		this.facts = facts.copy();
		const ops = make();
		this.facts = facts;
		return ops;
	}
}
