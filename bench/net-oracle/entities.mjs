/**
 * The random entity layer. It runs long random histories of the calls that change an
 * entity, on up to three paths, and compares each world with `entity_model.mjs`.
 *
 * Each family runs alone too, because one fault can hide another.
 */
import { rng } from "./spec.mjs";
import { countsOf } from "./moving.mjs";
import { Divergence } from "./driver.mjs";
import {
	Author,
	Facts,
	NAMES,
	RELATIONS,
	SHAPES,
	fieldsOf,
	pick,
	showOp,
	typeOf
} from "./entity_model.mjs";

const STOP = new Error("the frame threw on purpose");
const isSparse = (name) => SHAPES[name].sparse === true;

/** A difference. `kind` names the read, so a smaller case must fail in the same way. */
export class Difference extends Error {
	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

export function differ(kind, message) {
	throw new Difference(kind, message);
}

/** Names that a plain object or an instance has without a value of its own. */
const INHERITED = ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"];
/** What each case gives a field that nobody set. */
class Instance {}

const QUERIES = [
	[["A"], []],
	[["T"], []],
	[["D"], ["A"]],
	[["A", "B"], ["T"]],
	[["S"], []],
	[["A", "S"], []],
	[["C"], ["Q"]]
];

// ── the world of the engine ─────────────────────────────────────────────────
export class World {
	constructor(lib, spec, path, stats) {
		this.lib = lib;
		this.spec = spec;
		this.path = path;
		this.stats = stats;
		this.facts = new Facts(spec);
		this.ids = new Map();
		// Every id that this world gave out, and the key that got it.
		this.given = new Map();
		// The ids of a time that a load or a rollback took back.
		this.lost = new Set();
		this.waiting = [];
		this.unnamed = new Set();
		this.written = new Set();
		this.read = new Set();
		this.fresh = new Set();
		this.build();
	}

	memory() {
		const { capacity, shared } = this.spec;
		const backing = shared ? "shared" : "heap";
		return { entities: 4096, columnCapacity: capacity, maxBytes: 16 << 20, backing };
	}

	plugins() {
		return [];
	}

	/** More systems, for a world that has them. */
	schedule() {}

	options() {
		return {};
	}

	/** Add what must run before the queue of the host. */
	first() {}

	build() {
		const { lib, spec } = this;
		const ecs = lib.ECS.create({
			deterministic: !spec.float,
			memory: this.memory(),
			...this.options(),
			plugins: [
				lib.relations(),
				...(spec.float ? [] : [lib.snapshots()]),
				...(spec.observed ? [lib.observers()] : []),
				...this.plugins()
			]
		});
		this.ecs = ecs;
		this.def = {};
		for (const name of NAMES) {
			const schema = Object.fromEntries(
				fieldsOf(name).map((f) => {
					const type = typeOf(name, f, spec.float);
					return [this.fieldName(f), type === "entity" ? "i32" : type];
				})
			);
			const options = isSparse(name) ? { name, storage: "sparse" } : { name };
			this.def[name] = ecs.registerComponent(schema, options);
		}
		this.relation = {};
		for (const [name, { multi, onDeleteTarget }] of Object.entries(RELATIONS)) {
			const policy = onDeleteTarget === undefined ? {} : { onDeleteTarget };
			this.relation[name] = ecs.relations.register(multi ? { multi, ...policy } : policy);
		}
		if (spec.observed) {
			for (const name of ["A", "T"]) {
				ecs.observe(this.def[name], {
					onAdd: () => {},
					onRemove: () => {},
					onDisable: () => {},
					onEnable: () => {},
					access: { reads: [] }
				});
			}
		}
		this.templates = new Map();
		this.queries = QUERIES.map(([all, none]) => {
			const q = ecs.query(...all.map((n) => this.def[n]));
			return none.length > 0 ? q.not(...none.map((n) => this.def[n])) : q;
		});
		this.first();
		this.queue = lib.installHostCommands(ecs);
		this.job = null;
		const system = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const { job } = this;
				this.job = null;
				job?.(ctx);
			}
		});
		ecs.addSystems(lib.SCHEDULE.UPDATE, system);
		this.schedule();
		ecs.startup();
	}

	/** Run `job` inside a system. */
	frame(job) {
		this.job = job;
		this.ecs.update(1);
	}

	born(key, id) {
		const before = this.given.get(id);
		if (before !== undefined) differ("a new id", `e${key} got the id ${id}, and e${before} had it`);
		this.given.set(id, key);
		this.lost.delete(id);
		this.ids.set(key, id);
		this.unnamed.delete(key);
	}

	name(id) {
		return this.given.has(id) ? this.facts.describe(this.given.get(id)) : `the id ${id}`;
	}

	// ── values ──────────────────────────────────────────────────────────────
	/** The fields as the engine takes them. An entity that nobody named is left out, and a
	 * host command, which wants each field, gets the 0 that its docs name. */
	plain(values, complete = false) {
		const out = this.spec.instances ? new Instance() : {};
		// An assignment to `__proto__` sets no field.
		const set = (f, value) => {
			if (this.spec.names === undefined) out[f] = value;
			else
				Object.defineProperty(out, this.fieldName(f), { value, enumerable: true, writable: true });
		};
		for (const [f, v] of Object.entries(values)) {
			if (v === null) {
				if (complete) set(f, 0);
			} else set(f, typeof v === "object" ? this.ids.get(v.e) : v);
		}
		return out;
	}

	/** The name that the engine knows a field by. */
	fieldName(field) {
		return this.spec.names?.[field] ?? field;
	}

	/** `from` is the world, or the `ctx` of a system. Both have the same three calls. */
	values(src, from) {
		if (src === null) return undefined;
		if (src.from === "plain") return this.plain(src.values);
		const def = this.def[src.name];
		const id = this.ids.get(src.key);
		if (src.from === "ref") return from.refRead(def, id);
		return (src.from === "mut" ? from.cursor(def) : from.cursorRead(def)).at(id);
	}

	bundles(parts, from) {
		return parts.map(([name, src]) => {
			const values = this.values(src, from);
			return values === undefined ? this.def[name] : this.def[name](values);
		});
	}

	made(made) {
		return made.map(([name, values]) =>
			fieldsOf(name).length === 0 ? this.def[name] : this.def[name](this.plain(values))
		);
	}

	template(parts) {
		const plain = parts.every(([, src]) => src === null || src.from === "plain");
		const name = plain ? JSON.stringify(parts) : null;
		if (this.templates.has(name)) return this.templates.get(name);
		const template = this.ecs.template(...this.bundles(parts, this.ecs));
		if (name !== null) this.templates.set(name, template);
		return template;
	}

	// ── one operation ───────────────────────────────────────────────────────
	do(op) {
		if (op.op === "forge") {
			this.settle();
			checkForged(this, op.salt);
		} else if (op.op === "away") this.away(op);
		else if (op.op === "fail") this.fail(op);
		else if (this.path === "commands") this.waiting.push(op);
		else if (this.path === "queue") this.enqueue(op);
		else this.host(op);
	}

	settle() {
		if (this.waiting.length > 0) {
			const ops = this.waiting;
			this.waiting = [];
			this.frame((ctx) => ops.forEach((op) => this.command(op, ctx)));
			this.flushed();
		}
		if (this.queue.pendingCount > 0) this.drain();
	}

	drain() {
		this.ecs.update(1);
		this.flushed();
		if (this.unnamed.size > 0) differ("onSpawned", `the queue gave no id to e${[...this.unnamed]}`);
	}

	flushed() {
		this.written.clear();
		this.read.clear();
		this.fresh.clear();
	}

	note(op, info) {
		const { stats, facts } = this;
		for (const [, src] of op.parts ?? []) {
			if (src === null || src.from === "plain") continue;
			stats.met[src.key === op.key ? "a view of the same entity" : "a view of another entity"]++;
			if (isSparse(src.name)) stats.met["a sparse view"]++;
			if (facts.live.get(src.key)?.off) stats.met["a view of a disabled entity"]++;
		}
		if (["drop", "batchDrop"].includes(op.op) && facts.live.get(op.key).off) {
			if (facts.dense(op.key).length === 0) stats.met["a disabled entity with no row"]++;
		}
		stats.ops++;
		return info;
	}

	apply(op) {
		const info = this.facts.apply(op);
		return info === null ? null : this.note(op, info);
	}

	/** The archetype of a group. The batch calls take its id. */
	archetype(names) {
		const others = NAMES.filter((n) => !isSparse(n) && !names.includes(n));
		let id = null;
		const held = names.map((n) => this.def[n]);
		const query = this.ecs.query(...held).not(...others.map((n) => this.def[n]));
		query.forEachArchetype((arch) => (id = arch.id));
		return id;
	}

	host(op) {
		const { ecs, def, ids, facts } = this;
		// A view must exist before the call, and the facts change with `apply`.
		const alive = facts.live.has(op.key);
		const id = ids.get(op.key);
		const from = op.op.startsWith("batch") && alive ? facts.dense(op.key) : [];
		const info = this.apply(op);
		if (info === null) return;
		switch (op.op) {
			case "spawn":
				if (op.parts.length === 0 && op.over === undefined) this.born(op.key, ecs.spawn());
				else if (op.how === "bundle") {
					this.born(op.key, ecs.spawnBundle(...this.bundles(op.parts, ecs)));
				} else {
					const template = this.template(op.parts);
					const over = op.over && this.values(op.over, ecs);
					this.born(op.key, over ? ecs.spawn(template, over) : ecs.spawn(template));
				}
				break;
			case "many": {
				const template = this.template(op.parts);
				const over = op.over && this.values(op.over, ecs);
				const made = over
					? ecs.spawnMany(template, op.count, over)
					: ecs.spawnMany(template, op.count);
				if (made.length !== op.count) {
					differ("spawnMany", `spawnMany gave ${made.length} ids, want ${op.count}`);
				}
				made.forEach((e, i) => this.born(op.key + i, e));
				break;
			}
			case "despawn":
				ecs.despawn(id);
				break;
			case "add": {
				const items = this.bundles(op.parts, ecs);
				if (items.length > 1) ecs.addComponents(id, ...items);
				else if (op.now && typeof items[0] !== "function") {
					ecs.addComponent(id, items[0].def, items[0].values);
				} else ecs.addComponent(id, items[0]);
				break;
			}
			case "drop":
				if (op.names.length > 1) ecs.removeComponents(id, ...op.names.map((n) => def[n]));
				else ecs.removeComponent(id, def[op.names[0]]);
				break;
			case "batchAdd": {
				const values = this.values(op.src, ecs);
				const args = values === undefined ? [] : [values];
				ecs.batchAddComponent(this.archetype(from), def[op.name], ...args);
				break;
			}
			case "batchDrop":
				ecs.batchRemoveComponent(this.archetype(from), def[op.name]);
				break;
			case "set":
				this.write(op, ecs, id);
				break;
			case "off":
				ecs.disable(id);
				break;
			case "on":
				ecs.enable(id);
				break;
			case "link":
				ecs.relations.add(id, this.relation[op.relation], ids.get(op.target));
				break;
			case "unlink":
				ecs.relations.remove(id, this.relation[op.relation], ...this.cut(op));
				break;
		}
	}

	/** The target of an `unlink` that cuts one link, or nothing for all of them. */
	cut({ target }) {
		return target === undefined ? [] : [this.ids.get(target)];
	}

	write({ name, field: plain, how, value }, from, id) {
		const def = this.def[name];
		const field = this.fieldName(plain);
		const v = this.plain({ v: value }).v;
		if (how === "update") from.updateField(id, def, field, (now) => now + v);
		else if (how === "cursor") from.cursor(def).at(id)[field] = v;
		else if (how === "ref" && from.ref !== undefined && !isSparse(name)) {
			from.ref(def, id)[field] = v;
		} else from.setField(id, def, field, v);
	}

	/** Whether `op` must see a change that still waits for a flush. An immediate write must
	 * also wait for a command that reads the field, because the docs do not say which of
	 * the two values that command takes. */
	mustFlush(op, now) {
		const { written, read, fresh } = this;
		const stale = ([, src]) =>
			src !== null &&
			src.from !== "plain" &&
			(fresh.has(src.key) || written.has(`${src.key} ${src.name}`));
		if (op.parts?.some(stale)) return true;
		const names = op.op === "set" ? [op.name] : now ? (op.names ?? op.parts.map(([n]) => n)) : [];
		const spots = names.map((n) => `${op.key} ${n}`);
		return (
			names.length > 0 && (fresh.has(op.key) || spots.some((s) => written.has(s) || read.has(s)))
		);
	}

	/** Note what waits for the flush. */
	wait(op, info) {
		const keys = info.keys ?? info.members ?? [op.key];
		const names = op.names ?? info.made?.map(([n]) => n) ?? (op.name ? [op.name] : []);
		for (const k of keys) for (const n of names) this.written.add(`${k} ${n}`);
		if (info.keys !== undefined) for (const k of keys) this.fresh.add(k);
		for (const [, src] of op.parts ?? []) {
			if (src !== null && src.from !== "plain") this.read.add(`${src.key} ${src.name}`);
		}
	}

	command(op, ctx) {
		const { def, ids } = this;
		const { commands } = ctx;
		const names = op.names ?? (op.op === "add" ? op.parts.map(([n]) => n) : []);
		const now = op.now === true && names.length > 0 && names.every(isSparse);
		if (this.mustFlush(op, now)) {
			ctx.flush();
			this.flushed();
		}
		const id = ids.get(op.key);
		const info = this.apply(op);
		if (info === null) return;
		if (op.op !== "set" && !now) this.wait(op, info);
		switch (op.op) {
			case "spawn":
			case "many": {
				const direct = op.over === undefined && op.op === "spawn";
				for (const key of info.keys) {
					const items = direct ? this.bundles(op.parts, ctx) : this.made(info.made);
					this.born(key, commands.spawn(...items));
				}
				break;
			}
			case "despawn":
				commands.despawn(id);
				break;
			case "add":
				if (now) {
					for (const [name, src] of op.parts) {
						const values = this.values(src, ctx) ?? {};
						if (fieldsOf(name).length === 0) ctx.addSparse(id, def[name]);
						else ctx.addSparse(id, def[name], values);
					}
				} else commands.add(id, ...this.bundles(op.parts, ctx));
				break;
			case "drop":
				for (const n of op.names) {
					if (now) ctx.removeSparse(id, def[n]);
					else commands.remove(id, def[n]);
				}
				break;
			case "batchAdd":
				for (const k of info.members) commands.add(ids.get(k), ...this.made(info.made));
				break;
			case "batchDrop":
				for (const k of info.members) commands.remove(ids.get(k), def[op.name]);
				break;
			case "set":
				this.write(op, ctx, id);
				break;
			case "off":
				commands.disable(id);
				break;
			case "on":
				commands.enable(id);
				break;
			case "link":
				ctx.addRelation(id, this.relation[op.relation], ids.get(op.target));
				break;
			case "unlink":
				ctx.removeRelation(id, this.relation[op.relation], ...this.cut(op));
				break;
		}
	}

	/** A host command is plain data, so each value goes in as a number. */
	enqueue(op) {
		const { queue, def, ids, lib } = this;
		const named = JSON.stringify(op).matchAll(/"(?:e|key|target)":(\d+)/g);
		const batch = op.op.startsWith("batch") && this.unnamed.size > 0;
		const unnamed = [...named].some(([, k]) => this.unnamed.has(+k));
		if (batch || unnamed || this.mustFlush(op, false)) this.drain();
		const info = this.apply(op);
		if (info === null) return;
		if (op.op !== "set") this.wait(op, info);
		const id = ids.get(op.key);
		const lent = [];
		const lend = (values) => {
			lent.push(this.plain(values, true));
			return lent[lent.length - 1];
		};
		switch (op.op) {
			case "spawn":
			case "many":
				for (const key of info.keys) {
					this.unnamed.add(key);
					const entries = info.made.map(([n, v]) => lib.spawnEntry(def[n], lend(v)));
					queue.spawn(entries, (e) => this.born(key, e));
				}
				break;
			case "despawn":
				queue.despawn(id);
				break;
			case "add":
				for (const [n, v] of info.made) queue.add(id, def[n], lend(v));
				break;
			case "drop":
				for (const n of op.names) queue.remove(id, def[n]);
				break;
			case "batchAdd":
				for (const k of info.members) {
					for (const [n, v] of info.made) queue.add(ids.get(k), def[n], lend(v));
				}
				break;
			case "batchDrop":
				for (const k of info.members) queue.remove(ids.get(k), def[op.name]);
				break;
			case "set":
				queue.setField(id, def[op.name], this.fieldName(op.field), this.plain({ v: info.value }).v);
				break;
			case "off":
				queue.disable(id);
				break;
			case "on":
				queue.enable(id);
				break;
			case "link":
			case "unlink":
				for (const target of info.targets ?? [op.target]) {
					const kind = op.op === "link" ? "add_relation" : "remove_relation";
					const relation = this.relation[op.relation];
					queue.push({ kind, eid: id, relation, target: ids.get(target) });
				}
				break;
		}
		// The caller can use its objects again as soon as the call returns.
		for (const values of lent) for (const f in values) values[f] = -7;
	}

	// ── a state that comes back ─────────────────────────────────────────────
	keep() {
		const { facts, ids, given } = this;
		const saved = { facts: facts.copy(), ids: new Map(ids), given: new Map(given) };
		return () => {
			for (const id of this.given.keys()) if (!saved.given.has(id)) this.lost.add(id);
			this.facts = saved.facts;
			this.ids = saved.ids;
			this.given = saved.given;
		};
	}

	sameHash(what, before) {
		const after = this.ecs.snapshots.stateHash();
		if (after !== before) differ(what, `${what} is ${after}, and it was ${before}`);
	}

	/** After a load, before the look at the world. */
	restored() {}

	/** Save, run on, and load. A load gives the ids after the save out again. */
	away({ ops, into }) {
		this.settle();
		check(this);
		const hash = this.ecs.snapshots.stateHash();
		const back = this.keep();
		const bytes = this.ecs.snapshots.capture();
		this.run(ops);
		back();
		if (into === "new") {
			this.ecs.dispose();
			this.build();
		}
		this.ecs.snapshots.restore(bytes);
		this.restored();
		this.sameHash("stateHash after a load", hash);
		check(this);
		this.stats.met[into === "new" ? "a load into a new world" : "a load into the same world"]++;
	}

	/** Whether an error of the engine is a right answer of this world. */
	expects() {
		return false;
	}

	/** A frame that throws in `transact`, so nothing of it stays. */
	fail({ ops, at }) {
		this.settle();
		const hash = this.ecs.snapshots.stateHash();
		const back = this.keep();
		this.job = (ctx) => {
			for (const op of ops) if (op.op !== "look") this.command(op, ctx);
			if (at === "flush") ctx.flush();
			throw STOP;
		};
		let thrown = null;
		try {
			this.ecs.transact(1);
		} catch (err) {
			thrown = err;
		}
		if (thrown !== STOP && !this.expects(thrown)) {
			throw thrown ?? new Error("transact did not throw");
		}
		back();
		this.flushed();
		this.sameHash("stateHash after a rollback", hash);
		check(this);
		this.stats.met["a rollback"]++;
	}

	run(ops) {
		for (const op of ops) {
			if (op.op !== "look") this.do(op);
			else {
				this.settle();
				check(this);
			}
		}
		this.settle();
	}
}

// ── the comparison ──────────────────────────────────────────────────────────
const sorted = (list) => [...list].sort((a, b) => a - b);
const put = (map, key) => map.set(key, []).get(key);

export function check(w) {
	const { ecs, facts, def, ids, stats, spec } = w;
	stats.checks++;
	const same = (kind, key, got, want) => {
		if (Object.is(got, want) || (got === 0 && want === 0)) return;
		differ(kind, `${kind} of ${facts.describe(key)} gave ${got}, want ${want}`);
	};
	for (const [id, key] of w.given) {
		if (facts.live.has(key)) continue;
		same("isAlive", key, ecs.isAlive(id), false);
		same("hasComponent", key, ecs.hasComponent(id, def.A), false);
		same("tryGetField", key, ecs.tryGetField(id, def.A, w.fieldName("x")), undefined);
	}
	if (spec.unborn) {
		for (const id of w.lost) {
			if (!ecs.isAlive(id)) continue;
			differ(
				"the id of an entity that never was",
				`isAlive(${id}) gave true, and a load or a rollback took that entity back`
			);
		}
	}
	const sources = {};
	for (const [key, e] of facts.live) {
		for (const [r, targets] of Object.entries(e.links)) {
			for (const target of targets)
				((sources[r] ??= new Map()).get(target) ?? put(sources[r], target)).push(ids.get(key));
		}
	}
	for (const [key, e] of facts.live) {
		const id = ids.get(key);
		same("isAlive", key, ecs.isAlive(id), true);
		same("isDisabled", key, ecs.isDisabled(id), e.off);
		for (const name of NAMES) {
			const held = isSparse(name) ? ecs.hasSparse(id, def[name]) : ecs.hasComponent(id, def[name]);
			same(`the presence of ${name}`, key, held, e.held.has(name));
			for (const field of fieldsOf(name)) {
				const got = ecs.tryGetField(id, def[name], w.fieldName(field));
				const label = `${name}.${field}`;
				if (!held) {
					same(label, key, got, undefined);
					continue;
				}
				const want = e.values[name][field];
				if (want === null) {
					// The docs give a field that nobody set no value for "no entity". The promise is
					// only that it names none.
					if (spec.strict && ecs.isAlive(got)) {
						differ(
							"an entity field that nobody set",
							`${label} of ${facts.describe(key)} was left out, and it names ${w.name(got)}`
						);
					}
				} else if (typeof want === "object") {
					same(label, key, got, ids.get(want.e));
					same("isAlive on a stored id", key, ecs.isAlive(got), facts.live.has(want.e));
				} else same(label, key, got, want);
				same(`getField of ${label}`, key, ecs.getField(id, def[name], w.fieldName(field)), got);
			}
		}
		for (const [r, targets] of Object.entries(e.links)) {
			const relation = w.relation[r];
			const want = sorted([...targets].map((t) => ids.get(t))).join();
			same(`targetsOf ${r}`, key, sorted(ecs.relations.targetsOf(id, relation)).join(), want);
			same(`has ${r}`, key, ecs.relations.has(id, relation), targets.size > 0);
			const got = sorted(ecs.relations.sourcesOf(id, relation)).join();
			same(`sourcesOf ${r}`, key, got, sorted(sources[r]?.get(key) ?? []).join());
		}
	}
	const bare = [...facts.live.keys()].find((k) => facts.dense(k).length === 0);
	if (bare !== undefined && !w.spec.float) checkHashOfToggle(w, ids.get(bare));
	if (ecs.entityCount !== facts.live.size) {
		differ("entityCount", `entityCount is ${ecs.entityCount}, want ${facts.live.size}`);
	}
	checkCounts(w);
	QUERIES.forEach(([all, none], i) => {
		for (const disabled of [false, true]) {
			const got = [];
			const q = disabled ? w.queries[i].includeDisabled() : w.queries[i];
			q.forEachEntity((id) => got.push(id));
			const want = facts.find(all, none, disabled).map((k) => ids.get(k));
			if (sorted(got).join() === sorted(want).join()) continue;
			const not = none.length > 0 ? `.not(${none})` : "";
			const name = `query(${all})${not}${disabled ? ".includeDisabled()" : ""}`;
			const odd = want.find((id) => !got.includes(id)) ?? got.find((id) => !want.includes(id));
			const what = want.includes(odd) ? "missed" : "gave";
			const more = odd === undefined ? "gave an entity twice" : `${what} ${w.name(odd)}`;
			differ(name, `${name} ${more}`);
		}
	});
}

/** A compiled module goes over as many rows of each archetype as the store tells it. */
function checkCounts({ ecs, facts }) {
	const groups = new Map();
	for (const [key, { off }] of facts.live) {
		const names = facts.dense(key);
		if (names.flatMap(fieldsOf).length === 0) continue;
		const group = groups.get(names.join()) ?? [0, 0];
		groups.set(names.join(), [group[0] + 1, group[1] + (off ? 0 : 1)]);
	}
	const want = [...groups.values()].map((counts) => counts.join(" "));
	ecs.publishRowCounts();
	const [got, model] = [countsOf(ecs), want].map((all) => all.sort().join(", ") || "none");
	if (got !== model) {
		const text = `a compiled module reads the rows and enabled rows ${got}, want ${model}`;
		differ("the row counts of the store", text);
	}
}

/** Equal worlds have equal hashes even when the hash misses a part of the state, so
 * this changes that part. An entity with no row takes no other row along. */
function checkHashOfToggle(w, id) {
	const { ecs } = w;
	const hash = () => ecs.snapshots.stateHash();
	const flip = () => (ecs.isDisabled(id) ? ecs.enable(id) : ecs.disable(id));
	const before = hash();
	flip();
	const toggled = hash();
	flip();
	if (toggled === before) differ("stateHash", `stateHash does not see a toggle of ${w.name(id)}`);
	if (hash() !== before) differ("stateHash", `two toggles of ${w.name(id)} changed stateHash`);
}

// ── ids that nobody gave out ────────────────────────────────────────────────
/** Values that name no entity. The first ones reach a call by accident: a hole in an
 * array, a field that a message left out, and arithmetic on it. A whole number in the
 * range of the ids is for the `unborn` family, because the engine may give it out later. */
function forgeries(w, rand) {
	const { unborn } = w.spec;
	const out = unborn
		? [2 ** 31 - 1]
		: [undefined, null, NaN, "", [], {}, false, true, -1, 0.5, -0.5];
	if (!unborn) out.push(Infinity, -Infinity, 2 ** 31, 2 ** 32, Number.MAX_SAFE_INTEGER, 1e21);
	const live = [...w.facts.live.keys()].map((k) => w.ids.get(k));
	for (let i = 0; i < 4 && live.length > 0; i++) {
		const id = pick(rand, live);
		if (unborn) out.push(id + 1, id + 1024, id ^ (1 << Math.floor(rand() * 30)));
		else {
			out.push(id + 0.5, id + 1e-9 * (id + 1), -id, ~id, String(id), [id], id + 2 ** 31);
			out.push(id + 2 ** 32, id - 2 ** 32);
		}
	}
	return out.filter((id) => !w.given.has(id));
}

const showId = (id) =>
	typeof id === "number" || id === undefined ? String(id) : JSON.stringify(id);

/** Development names a value that can be no id. `isAlive` and `tryGetField` answer for
 * each value, and so does production. */
const looksLikeAnId = (id) => Number.isInteger(id) && id >= 0 && id < 2 ** 31;

/** The calls that change an entity, with an id that names none. */
const HOST_CALLS = {
	despawn: (w, id) => w.ecs.despawn(id),
	disable: (w, id) => w.ecs.disable(id),
	enable: (w, id) => w.ecs.enable(id),
	"addComponent of a tag": (w, id) => w.ecs.addComponent(id, w.def.T),
	addComponent: (w, id) => w.ecs.addComponent(id, w.def.A({ x: 5 })),
	"addComponent of a sparse component": (w, id) => w.ecs.addComponent(id, w.def.S({ x: 5 })),
	addComponents: (w, id) => w.ecs.addComponents(id, w.def.B({ x: 5 }), w.def.Q),
	removeComponent: (w, id) => w.ecs.removeComponent(id, w.def.A),
	"removeComponent of a sparse component": (w, id) => w.ecs.removeComponent(id, w.def.S),
	removeComponents: (w, id) => w.ecs.removeComponents(id, w.def.A, w.def.T, w.def.S)
};
/** Both builds refuse a bad id here. `on` is the world, or the context of a system. */
const FIELD_CALLS = {
	getField: (w, on, id) => on.getField(id, w.def.A, "x"),
	setField: (w, on, id) => on.setField(id, w.def.A, "x", 5),
	updateField: (w, on, id) => on.updateField(id, w.def.A, "x", (v) => v + 5),
	"getField of a sparse component": (w, on, id) => on.getField(id, w.def.S, "x"),
	"setField of a sparse component": (w, on, id) => on.setField(id, w.def.S, "x", 5),
	"updateField of a sparse component": (w, on, id) => on.updateField(id, w.def.S, "x", (v) => v + 5)
};
/** Production does not check the id of these, which the closed finding SAFE-10 accepts. */
const UNCHECKED = {
	refRead: (w, id) => w.ecs.refRead(w.def.A, id),
	cursor: (w, id) => w.ecs.cursor(w.def.A).at(id),
	"cursor of a sparse component": (w, id) => w.ecs.cursor(w.def.S).at(id),
	isDisabled: (w, id) => w.ecs.isDisabled(id),
	"relations.add": (w, id) => w.ecs.relations.add(id, w.relation.Link, w.someone),
	"relations.add of a target": (w, id) => w.ecs.relations.add(w.someone, w.relation.Link, id)
};
const COMMANDS = {
	"commands.despawn": (w, id, ctx) => ctx.commands.despawn(id),
	"commands.disable": (w, id, ctx) => ctx.commands.disable(id),
	"commands.enable": (w, id, ctx) => ctx.commands.enable(id),
	"commands.add": (w, id, ctx) => ctx.commands.add(id, w.def.T),
	"commands.remove": (w, id, ctx) => ctx.commands.remove(id, w.def.A)
};
/** The docs of the queue say that a command for a dead entity does nothing. A value that
 * can be no id is refused in development. */
const QUEUED = {
	"queue.despawn": (w, id) => w.queue.despawn(id),
	"queue.disable": (w, id) => w.queue.disable(id),
	"queue.enable": (w, id) => w.queue.enable(id),
	"queue.add": (w, id) => w.queue.add(id, w.def.T, {}),
	"queue.remove": (w, id) => w.queue.remove(id, w.def.A),
	"queue.setField": (w, id) => w.queue.setField(id, w.def.A, "x", 5)
};

function checkForged(w, salt) {
	const { ecs, def, stats, facts } = w;
	const rand = rng(salt);
	check(w);
	const bad = forgeries(w, rand);
	const zero = [undefined, null, NaN, false, ""];
	const refused = (call, id, run) => {
		let error = null;
		try {
			run();
		} catch (err) {
			error = err;
		}
		if (error?.category === "ENTITY_NOT_ALIVE") return;
		const got = error === null ? "did not throw" : `threw ${error.name}: ${error.message}`;
		const build = stats.dev ? "development" : "production";
		differ("a bad id", `${call} of ${showId(id)} ${got} in ${build}`);
	};
	const refuseFields = (on, prefix) => {
		for (const id of ids) {
			for (const [name, call] of Object.entries(FIELD_CALLS)) {
				refused(`${prefix}.${name}`, id, () => call(w, on, id));
				stats.met["a field call that refused a bad id"]++;
			}
		}
	};
	for (const id of bad) {
		const answers = {
			isAlive: [() => ecs.isAlive(id), false],
			tryGetField: [() => ecs.tryGetField(id, def.A, "x"), undefined],
			"tryGetField of a sparse component": [() => ecs.tryGetField(id, def.S, "x"), undefined]
		};
		const strict = {
			hasComponent: [() => ecs.hasComponent(id, def.A), false],
			hasSparse: [() => ecs.hasSparse(id, def.S), false],
			"relations.has": [() => ecs.relations.has(id, w.relation.Link), false]
		};
		if (stats.dev && !looksLikeAnId(id)) {
			for (const [call, [run]] of Object.entries(strict)) refused(call, id, run);
		} else Object.assign(answers, strict);
		for (const [call, [run, want]] of Object.entries(answers)) {
			const got = run();
			if (got === want) continue;
			const what = zero.includes(id) ? showId(id) : `${showId(id)}, which nobody gave out,`;
			differ("an id that nobody gave out", `${call} of ${what} gave ${got}, want ${want}`);
		}
	}
	const dead = [...w.given].filter(([, key]) => !facts.live.has(key)).map(([id]) => id);
	const ids = [...bad, ...dead.slice(-6)];
	w.someone = w.ids.get([...facts.live.keys()][0]);
	const dev = stats.dev;
	const attempt = (call, name, id, ctx) => {
		if (name.startsWith("relations") && w.someone === undefined) return;
		let error = null;
		try {
			call(w, id, ctx);
		} catch (err) {
			error = err;
		}
		stats.met[error === null ? "a call that ignored a bad id" : "a call that refused a bad id"]++;
		if (!dev) return;
		const what = `${name} with the id ${showId(id)}`;
		if (error === null) differ("a call with a bad id", `${what} did not throw in development`);
		if (error.category === undefined) {
			differ("a call with a bad id", `${what} threw ${error.name}: ${error.message}`);
		}
	};
	const direct = dev ? { ...HOST_CALLS, ...UNCHECKED } : HOST_CALLS;
	for (const id of ids) {
		const name = pick(rand, Object.keys(direct));
		attempt(direct[name], name, id);
	}
	refuseFields(ecs, "ecs");
	check(w);
	w.frame((ctx) => refuseFields(ctx, "ctx"));
	check(w);
	if (dev) {
		w.frame((ctx) => {
			for (const id of ids) {
				const name = pick(rand, Object.keys(COMMANDS));
				attempt(COMMANDS[name], name, id, ctx);
			}
		});
	}
	for (const id of ids) {
		const name = pick(rand, Object.keys(QUEUED));
		const run = () => QUEUED[name](w, id);
		if (dev && !looksLikeAnId(id)) refused(name, id, run);
		else run();
	}
	ecs.update(1);
	check(w);
}

// ── a history on its paths ──────────────────────────────────────────────────
function runHistory(lib, { world, script }, stats) {
	for (const path of world.paths) {
		let w = null;
		try {
			w = new World(lib, world, path, stats);
			if (world.twin) {
				const quiet = { ...stats, met: { ...stats.met } };
				const other = { ...world, shared: !world.shared };
				runWithTwin(w, new World(lib, other, path, quiet), script, stats);
			} else w.run(script);
		} catch (err) {
			if (err instanceof Difference) err.message = `on the ${path} path, ${err.message}`;
			throw err;
		}
		w.ecs.dispose();
	}
}

/** The twin runs none of the loads and rollbacks. Its content is the same at each
 * comparison, so its ids and its hash must be the same. */
export function runWithTwin(w, twin, script, stats) {
	for (const op of script) {
		if (op.op !== "look") {
			w.do(op);
			if (!["away", "fail"].includes(op.op)) twin.do(op);
			else twin.settle();
			continue;
		}
		w.settle();
		twin.settle();
		check(w);
		for (const key of w.facts.live.keys()) {
			const [a, b] = [w.ids.get(key), twin.ids.get(key)];
			if (a !== b) differ("the id beside a twin", `e${key} has the id ${a}, and ${b} in its twin`);
		}
		const [a, b] = [w, twin].map((x) => x.ecs.snapshots.stateHash());
		if (a !== b) differ("stateHash beside a twin", `stateHash is ${a}, and ${b} in its twin`);
		stats.met["a hash beside a twin"]++;
	}
	twin.ecs.dispose();
}

// ── a long life in a small world ────────────────────────────────────────────
const LIFE_LIVE = 24;

function lifeCase(seed, { soak }) {
	return { life: true, seed, spawns: soak ? 40_000_000 : 9_000_000, commands: seed % 2 === 0 };
}

/** Few entities live at a time, and far more are spawned than the world has room for. */
function runLife(lib, { seed, spawns, commands }, stats) {
	const rand = rng(seed);
	const make = () => {
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { entities: 64, maxBytes: 16 << 20, backing: seed % 3 === 0 ? "shared" : "heap" },
			plugins: [lib.snapshots()]
		});
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
		const w = { ecs, P, S, job: null, bullet: ecs.template(P({ x: 1 })) };
		const fn = (ctx) => w.job?.(ctx);
		ecs.addSystems(
			lib.SCHEDULE.UPDATE,
			ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn })
		);
		ecs.startup();
		return w;
	};
	let w = make();
	const ids = new Float64Array(spawns + 4096);
	let n = 0;
	const live = new Map();
	const put = (value) => {
		const id = w.ecs.spawnBundle(w.P({ x: value }), w.S({ x: -value }));
		ids[n++] = id;
		live.set(id, value);
	};
	const look = () => {
		const { ecs, P, S } = w;
		stats.checks++;
		if (ecs.entityCount !== live.size) {
			differ(
				"entityCount",
				`after ${n} spawns entityCount is ${ecs.entityCount}, want ${live.size}`
			);
		}
		for (const [id, value] of live) {
			const got = [ecs.isAlive(id), ecs.tryGetField(id, P, "x"), ecs.tryGetField(id, S, "x")];
			if (got.join() !== [true, value, -value].join()) {
				differ("a live entity", `after ${n} spawns an entity with ${value} gave ${got}`);
			}
		}
		for (let i = 0; i < 64; i++) {
			const id = ids[Math.floor(rand() * n)];
			if (!live.has(id) && ecs.isAlive(id)) {
				differ("isAlive", `after ${n} spawns the id ${id} of a dead entity is alive`);
			}
		}
	};
	for (let i = 0; i < LIFE_LIVE; i++) put(i);
	const pass = 1 << 16;
	const burst = 16;
	const rounds = pass / burst;
	const made = new Array(burst);
	const spawnDirect = () => {
		const { ecs, bullet } = w;
		for (let i = 0; i < rounds; i++) {
			for (let k = 0; k < burst; k++) ids[n++] = made[k] = ecs.spawn(bullet);
			for (let k = 0; k < burst; k++) ecs.despawn(made[k]);
		}
	};
	const spawnDeferred = () => {
		w.job = (ctx) => {
			const bundle = w.P({ x: 1 });
			for (let i = 0; i < rounds; i++) {
				for (let k = 0; k < burst; k++) ids[n++] = made[k] = ctx.commands.spawn(bundle);
				for (let k = 0; k < burst; k++) ctx.commands.despawn(made[k]);
				ctx.flush();
			}
		};
		w.ecs.update(1);
		w.job = null;
	};
	const load = (into) => {
		const { snapshots } = w.ecs;
		const [bytes, hash] = [snapshots.capture(), snapshots.stateHash()];
		if (into === "new") {
			w.ecs.dispose();
			w = make();
		}
		w.ecs.snapshots.restore(bytes);
		const got = w.ecs.snapshots.stateHash();
		if (got !== hash) differ("stateHash after a load", `after ${n} spawns ${got}, want ${hash}`);
		stats.met[into === "new" ? "a load into a new world" : "a load into the same world"]++;
	};
	const passes = Math.ceil(spawns / pass);
	for (let p = 0; p < passes && n + pass + 64 < ids.length; p++) {
		try {
			(commands ? spawnDeferred : spawnDirect)();
			const [old] = live.keys();
			live.delete(old);
			w.ecs.despawn(old);
			put(p + LIFE_LIVE);
			if (p === passes - 24) load("same");
			if (p === passes - 16) load("new");
		} catch (err) {
			if (err instanceof Difference) throw err;
			const what = `threw ${err.category ?? err.name}`;
			differ(
				what,
				`with ${LIFE_LIVE} live entities a spawn ${what} after ${n} spawns: ${err.message}`
			);
		}
		look();
	}
	stats.spawns += n;
	const all = ids.subarray(0, n).sort();
	for (let i = 1; i < n; i++) {
		if (all[i] === all[i - 1]) differ("a new id", `the id ${all[i]} was given out twice`);
	}
	w.ecs.dispose();
}

// ── the families ────────────────────────────────────────────────────────────
export const PATHS = ["host", "commands", "queue"];
const VIEWS = [
	"a view of the same entity",
	"a view of another entity",
	"a sparse view",
	"a view of a disabled entity"
];
const BACK = [
	"a load into the same world",
	"a load into a new world",
	"a rollback",
	"a hash beside a twin"
];

/** `rowless` lets a disabled entity lose its last dense component, and `strict` compares
 * the entity fields that nobody set. Both reach one finding, so few families have them. */
const FAMILIES_OF_HISTORIES = {
	plain: { seeds: 60, paths: PATHS, rowless: false, needs: [] },
	moves: { seeds: 90, paths: ["host"], rowless: false, rules: { sources: 0.7 }, needs: VIEWS },
	deferred: {
		seeds: 90,
		paths: ["commands"],
		rowless: false,
		rules: { sources: 0.7 },
		needs: VIEWS
	},
	states: {
		seeds: 90,
		paths: PATHS,
		rules: { strips: 0.45 },
		needs: ["a disabled entity with no row"]
	},
	unset: {
		seeds: 60,
		paths: PATHS,
		rowless: false,
		strict: true,
		rules: { unset: true },
		needs: []
	},
	forged: { seeds: 60, paths: ["host"], rowless: false, forge: 0.6, needs: [] },
	unborn: {
		seeds: 60,
		paths: "one",
		rowless: false,
		unborn: true,
		twin: true,
		aside: 0.4,
		forge: 0.3,
		needs: BACK
	},
	saves: { seeds: 60, paths: "one", rowless: false, twin: true, aside: 0.4, needs: BACK },
	mixed: {
		seeds: 90,
		paths: "one",
		strict: true,
		twin: true,
		aside: 0.25,
		forge: 0.1,
		rules: { sources: 0.4, strips: 0.25, unset: true },
		needs: [...VIEWS, ...BACK, "a disabled entity with no row"]
	},
	names: {
		seeds: 90,
		paths: "one",
		rowless: false,
		twin: true,
		aside: 0.2,
		inherited: true,
		rules: { sources: 0.4 },
		needs: VIEWS
	}
};

function historyCase(family, seed) {
	const names = Object.keys(FAMILIES_OF_HISTORIES);
	const salt = Math.imul(names.indexOf(family) + 1, 0x85ebca6b);
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ salt) >>> 0);
	const settings = FAMILIES_OF_HISTORIES[family];
	const { paths, rowless = true, strict = false, unborn = false, rules = {} } = settings;
	// An integer column stores a wrong value that is no number as 0, and only a float one shows it.
	const float = settings.inherited === true && rand() < 0.5;
	const twin = settings.twin === true && !float;
	const world = {
		paths: paths === "one" ? [pick(rand, PATHS)] : [...paths],
		rowless,
		strict,
		unborn,
		twin,
		float: float || (!twin && rand() < 0.25),
		shared: rand() < 0.3,
		observed: rand() < 0.3,
		capacity: pick(rand, [2, 4, 16])
	};
	if (settings.inherited) {
		const names = [...INHERITED].sort(() => rand() - 0.5);
		world.names = { x: names[0], y: names[1], to: names[2] };
		world.instances = rand() < 0.4;
	}
	const author = new Author(rand, world, rules);
	const script = [];
	for (let i = 0; i < 12; i++) {
		script.push(...author.run(1));
		if (rand() < (float ? 0 : (settings.aside ?? 0))) {
			script.push(
				rand() < 0.6
					? { op: "away", ops: author.aside(3), into: pick(rand, ["same", "new"]) }
					: { op: "fail", ops: author.aside(2), at: pick(rand, ["flush", "end"]) }
			);
		}
		if (rand() < (settings.forge ?? 0)) {
			script.push({ op: "forge", salt: Math.floor(rand() * 1e9) }, { op: "look" });
		}
	}
	return { world, script };
}

export const ENTITY_FAMILIES = {
	...Object.fromEntries(
		Object.entries(FAMILIES_OF_HISTORIES).map(([name, { seeds, needs }]) => [
			name,
			{ seeds, needs, make: (seed) => historyCase(name, seed), run: runHistory }
		])
	),
	life: { seeds: 2, needs: BACK.slice(0, 2), make: lifeCase, run: runLife, big: true }
};

const newStats = (dev) => ({
	dev,
	cases: 0,
	checks: 0,
	ops: 0,
	spawns: 0,
	met: Object.fromEntries(
		[
			...VIEWS,
			...BACK,
			"a disabled entity with no row",
			"a call that ignored a bad id",
			"a call that refused a bad id",
			"a field call that refused a bad id"
		].map((name) => [name, 0])
	)
});

/** An error of the engine as a difference. */
export function asDifference(err) {
	if (err instanceof Difference) return err;
	const kind = `threw ${err.category ?? err.name}`;
	const from = err.stack?.split("\n").find((line) => line.trim().startsWith("at ")) ?? "";
	return new Difference(kind, `${kind}: ${err.message}${err.category ? "" : `, ${from.trim()}`}`);
}

function attempt(lib, family, made, stats) {
	try {
		ENTITY_FAMILIES[family].run(lib, made, stats);
		return null;
	} catch (err) {
		return asDifference(err);
	}
}

// ── a smaller case with the same difference ─────────────────────────────────
/** Each cut of `made` that makes it smaller, as a change to `made` itself. */
export function* cuts({ world, script }) {
	for (let i = 0; world.paths.length > 1 && i < world.paths.length; i++) {
		yield () => world.paths.splice(i, 1);
	}
	const lists = [script];
	for (const op of script) if (op.ops !== undefined) lists.push(op.ops);
	for (const list of lists) {
		for (let size = list.length; size >= 1; size = Math.floor(size / 2)) {
			for (let at = 0; at < list.length; at += size) yield () => list.splice(at, size);
		}
	}
	for (const name of ["float", "shared", "observed", "instances"]) {
		if (world[name]) yield () => (world[name] = false);
	}
	for (const list of lists) {
		for (const op of list) {
			for (let i = 0; i < (op.parts?.length ?? 0); i++) yield () => op.parts.splice(i, 1);
			for (let i = 0; op.names?.length > 1 && i < op.names.length; i++) {
				yield () => op.names.splice(i, 1);
			}
			if (op.over !== undefined) yield () => delete op.over;
			if (op.now) yield () => delete op.now;
			for (const [, src] of op.parts ?? []) {
				for (const f of Object.keys(src?.values ?? {})) {
					if (typeof src.values[f] === "number" && src.values[f] > 9) {
						yield () => (src.values[f] = (src.values[f] % 9) + 1);
					}
				}
			}
		}
	}
}

function shrink(lib, family, made, first, { shrinkMs, dev }) {
	return smaller(made, first, (copy) => attempt(lib, family, copy, newStats(dev)), { shrinkMs });
}

/** The smallest case that `again` still fails in the same way. */
export function smaller(made, first, again, { shrinkMs = 6000, cutsOf = cuts } = {}) {
	let best = made;
	let error = first;
	const end = performance.now() + shrinkMs;
	for (let progress = true; progress;) {
		progress = false;
		for (let i = 0; performance.now() < end;) {
			const copy = structuredClone(best);
			const cut = [...cutsOf(copy)][i];
			if (cut === undefined) break;
			cut();
			const found = again(copy);
			if (found !== null && found.kind === error.kind) {
				best = copy;
				error = found;
				progress = true;
			} else i++;
		}
	}
	return { made: best, error };
}

export function print({ world, script }) {
	const facts = new Facts(world);
	const traits = ["float", "shared", "observed", "worn", "instances"].filter((name) => world[name]);
	for (const [field, name] of Object.entries(world.names ?? {}))
		traits.push(`the field ${field} has the name ${name}`);
	const lines = [
		`the ${world.paths.join(", ")} path, columnCapacity ${world.capacity}${traits.map((t) => `, ${t}`).join("")}`
	];
	for (const op of script) {
		if (
			["look", "away", "fail", "forge", "outside", "load", "fill", "touch"].includes(op.op) ||
			facts.apply(op) !== null
		) {
			lines.push(showOp(op));
		}
	}
	return lines;
}

// ── the arms ────────────────────────────────────────────────────────────────
function assertFloors(family, stats) {
	const unmet = ENTITY_FAMILIES[family].needs.filter((name) => stats.met[name] === 0);
	if (family === "forged" && stats.met["a call that refused a bad id"] === 0 && stats.dev) {
		unmet.push("a call that refused a bad id");
	}
	if (family === "forged" && stats.met["a field call that refused a bad id"] === 0) {
		unmet.push("a field call that refused a bad id");
	}
	if (unmet.length > 0) {
		throw new Divergence(`the ${family} histories [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/**
 * Run the families, each to its first difference. `seed` runs one seed alone. `quick`
 * stops at the first difference of all and makes no smaller case.
 */
export function entityArms(lib, options = {}) {
	const { families = Object.keys(ENTITY_FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, dev = true, onFamily = () => {} } = options;
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, make, big } = ENTITY_FAMILIES[family];
		const count = Math.ceil(seeds * (soak ? (big ? 2 : 20) : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = newStats(dev);
		const start = performance.now();
		let failure = null;
		for (const s of list) {
			const made = make(s, { soak });
			const error = attempt(lib, family, structuredClone(made), stats);
			stats.cases++;
			if (error === null) continue;
			failure = { family, seed: s, soak, error, small: null };
			if (!quick && !made.life) {
				const small = shrink(lib, family, made, error, { ...options, dev });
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

export function describeEntityFailure(
	{ family, seed, soak, error, small, smallError },
	{ prod } = {}
) {
	const lines = [`${family} histories, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	const long = soak && family === "life" ? " --soak" : "";
	const flags = `--entities --family=${family} --seed=${seed}${long}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}
