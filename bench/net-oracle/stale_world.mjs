/**
 * The world of the stale layer: the world of `entities.mjs` with more ways to write, and with a
 * path for each operation instead of one for each case.
 *
 * A `loud` world is hashed after every step. A `mute` one makes the same calls and is hashed at
 * its end alone. A `quiet` one makes only the calls that stay: no save that comes back, and no
 * frame that throws. What an engine keeps between two looks can be old in the first world, and
 * never in the last one.
 */
import { World, check, differ } from "./entities.mjs";
import { DENSE, NAMES, RELATIONS, SHAPES, fieldsOf, pick, showOp } from "./entity_model.mjs";
import { chance, partsOf, times, upTo } from "./layer.mjs";

const STOP = new Error("the frame threw on purpose");
const VALUED = DENSE.filter((name) => fieldsOf(name).length > 0);
const BURNT = "a burst";
/** The smallest `memory.entities`, and the entities that such a world holds. */
export const LEAST = 1;
export const LIMIT = 4096;
/** The saves of worlds with old slots, for each bundle. */
const WORN = new Map();
export const PATHS = ["host", "commands", "queue"];

export class Mixed extends World {
	constructor(lib, spec, stats, role = "loud") {
		super(lib, spec, "host", stats);
		this.role = role;
		this.seen = [];
		this.mirror = null;
	}

	memory() {
		const { entities = 4096, capacity, shared, pages = 256 } = this.spec;
		const backing = shared ? "shared" : "heap";
		return { entities, columnCapacity: capacity, maxBytes: pages * 65536, backing };
	}

	plugins() {
		const { float, news, observed } = this.spec;
		const { events, observers, snapshots } = this.lib;
		return [events(), ...(float ? [snapshots()] : []), ...(news && !observed ? [observers()] : [])];
	}

	/** The late reader loses events, and the engine warns of it. */
	options() {
		return { onWarn: () => {} };
	}

	/** A condition that writes, in the tick in which the update began. */
	first() {
		const { ecs, lib } = this;
		const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn() {} });
		const evaluate = () => {
			const early = this.early ?? [];
			this.early = null;
			for (const op of early) this.do(op);
			return false;
		};
		ecs.addSystems(lib.SCHEDULE.PRE_UPDATE, { system, runIf: [{ reads: [], evaluate }] });
	}

	schedule() {
		const { ecs, lib, def } = this;
		this.poke = null;
		this.news = [];
		this.heard = [];
		this.Note = lib.resourceKey("note");
		ecs.resources.register(this.Note, 0);
		this.Ping = lib.eventKey("ping");
		ecs.events.register(this.Ping, ["v"]);
		this.columns = Object.fromEntries(VALUED.map((name) => [name, ecs.query(def[name])]));
		ecs.attachBackend({ setLayout() {}, run: (i) => this.straight(VALUED[i]) });
		VALUED.forEach((name, i) => {
			const system = ecs.registerSystem({ backendHandle: i, reads: [], writes: [def[name]] });
			const runIf = { reads: [], evaluate: () => this.poke?.name === name };
			ecs.addSystems(lib.SCHEDULE.UPDATE, { system, runIf: [runIf] });
		});
		const S = ecs.registerSystem({ backendHandle: VALUED.length, reads: [], writes: [def.S] });
		const marked = { reads: [], evaluate: () => this.marks };
		ecs.addSystems(lib.SCHEDULE.UPDATE, { system: S, runIf: [marked] });
		this.marks = false;
		this.wakes = false;
		if (this.spec.news) {
			this.addReader();
			this.addReader([{ reads: [], evaluate: () => this.wakes }]);
		}
		this.breaks = false;
		const last = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				if (!this.breaks) return;
				this.breaks = false;
				throw STOP;
			}
		});
		ecs.addSystems(lib.SCHEDULE.POST_UPDATE, last);
	}

	/** A reader of every kind of change. Two worlds with one history hear the same. One with a
	 * condition also hears what it missed. */
	addReader(runIf = []) {
		const { ecs, lib, def } = this;
		const often = runIf.length === 0;
		for (const name of ["A", "S"]) ecs.trackRows(def[name]);
		const changed = VALUED.map((name) => ecs.query(def[name]).changed(def[name]));
		const members = ecs.query(def.S);
		if (often) {
			ecs.observe(def.B, {
				granularity: "entity",
				access: { reads: [] },
				onSet: (id) => void this.heard.push(id)
			});
		}
		const system = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const all = changed.map((query) => {
					const groups = [];
					query.forEachColumns((cols, n) => void groups.push(cols.arch.entityIds.slice(0, n)));
					return groups.join(" + ");
				});
				const rows = [];
				changed[0].forEachColumns((cols, count) => {
					const ticks = cols.ticksRead(def.A);
					const { entityIds } = cols.arch;
					for (let i = 0; i < count; i++) if (ticks[i] > cols.since) rows.push(entityIds[i]);
				});
				const sparse = idsOf(members).filter((id) => ctx.sparseChanged(def.S, id));
				const events = ctx.readEvents(this.Ping);
				const pings = times(events.length, (i) => events.v[i]);
				const heard = often ? this.heard.splice(0) : "late";
				this.news.push([...all, rows, sparse, pings, heard].join(" / "));
			}
		});
		ecs.addSystems(lib.SCHEDULE.POST_UPDATE, { system, runIf });
	}

	/** A shorter script can name an entity that nobody made. */
	named(op) {
		return [...JSON.stringify(op).matchAll(/"e":(\d+)/g)].every(([, key]) => this.ids.has(+key));
	}

	apply(op) {
		return this.named(op) ? super.apply(op) : null;
	}

	hash() {
		return this.ecs.snapshots.stateHash();
	}

	// ── one operation ───────────────────────────────────────────────────────
	do(op) {
		const via = op.via ?? "host";
		if (via !== this.path) this.settle();
		this.path = via;
		switch (op.op) {
			case "touch":
				this.settle();
				return this.touch(op);
			case "emit":
				return void this.ecs.events.emit(this.Ping, { v: op.value });
			case "note":
				return void this.ecs.resources.set(this.Note, op.value);
			case "idle":
				this.settle();
				return void this.ecs.update(1);
			case "wake":
				this.settle();
				this.wakes = true;
				this.ecs.update(1);
				this.wakes = false;
				return;
			case "mark":
				return this.mark(op);
			case "keep":
				this.settle();
				if (this.role !== "quiet" && !this.spec.float) this.old = this.ecs.snapshots.capture();
				return;
			case "marks":
				this.settle();
				this.marks = true;
				this.ecs.update(1);
				this.marks = false;
				return;
			case "burst":
				this.settle();
				return this.burst(op);
			case "compact":
				this.settle();
				return void this.ecs.relations.compact();
			case "late":
				this.settle();
				return this.late(op);
			case "sparse":
				return this.sparse(op);
			case "commit":
				return this.commit(op);
			default:
				return super.do(op);
		}
	}

	run(ops) {
		for (const op of ops) {
			if (op.op === "look") this.look();
			else this.do(op);
		}
		this.settle();
	}

	look() {
		this.settle();
		if (this.role === "loud" && !this.spec.float) this.listen();
	}

	/** Hash the world. The hash must move when a user can read a change, and a world that has
	 * this state from a load must have it too. */
	listen() {
		const now = this.glance();
		if (this.hash() !== now.hash) differ("two hashes in a row", "a second stateHash() differs");
		if (this.mirror !== null) {
			this.mirror.ecs.snapshots.restore(this.ecs.snapshots.capture());
			const hash = this.mirror.hash();
			if (hash !== now.hash)
				differ("a hash that is old", `${now.hash}, and ${hash} in a world that loads this one`);
		}
	}

	/** Hash the world, also inside a frame. None of the last states with other content has this
	 * hash, and one of them can be of a frame that threw. */
	glance() {
		const now = { hash: this.hash(), text: photo(this, false) };
		this.stats.checks++;
		for (const { hash, text } of this.seen) {
			if (hash !== now.hash || text === now.text) continue;
			const what = firstChange(text, now.text);
			differ("a hash that missed a change", `stateHash() gave ${now.hash} again, and ${what}`);
		}
		this.seen = [...this.seen.slice(-3), now];
		return now;
	}

	noteTouch({ name, field, value }) {
		const keys = this.facts.find([name], [], false);
		for (const key of keys) this.apply({ op: "set", key, name, field, how: "set", value });
		return keys.length > 0;
	}

	touch(op, ctx = null) {
		const { name, field, value, how } = op;
		if (!this.noteTouch(op)) return;
		this.stats.saw(how === "backend" ? "a backend that wrote columns" : "a write of whole columns");
		if (how === "backend" && ctx === null) {
			this.poke = op;
			this.ecs.update(1);
			this.poke = null;
			return;
		}
		const def = this.def[name];
		const tracked = this.spec.news && name === "A";
		this.columns[name].forEachColumns((cols, count) => {
			cols.mut(def)[field].fill(value, 0, count);
			if (tracked) cols.ticksMut(def).fill(cols.tick, 0, count);
		});
	}

	/** Say that a sparse value changed, and leave the value as it is. */
	mark({ key }) {
		this.settle();
		if (!this.facts.holds(key, "S")) return;
		this.job = (ctx) => ctx.markChanged(this.ids.get(key), this.def.S);
		this.ecs.update(1);
	}

	/** What a compiled module does: it writes the columns, and tells nobody. */
	straight(name) {
		if (name === undefined) return;
		const { field, value } = this.poke;
		this.columns[name].forEachArchetype((arch) => {
			arch.getColumnRead(this.def[name], field).fill(value, 0, arch.entityCount);
		});
	}

	/** Entities that come and go, so the slots get old and their order changes. */
	burst({ count, back }) {
		const ids = this.ecs.spawnMany(this.ecs.template(), count);
		this.buried(ids);
		for (const id of back ? [...ids].reverse() : ids) this.ecs.despawn(id);
		return ids;
	}

	/** Give a world with no entity yet slots that had `rounds` entities each. */
	wear(rounds) {
		if (rounds === 0) return;
		const known = WORN.get(this.lib) ?? new Map();
		WORN.set(this.lib, known);
		if (!known.has(rounds)) {
			const { ecs } = this;
			const bare = ecs.template();
			for (let i = 0; i < rounds; i++) for (const id of ecs.spawnMany(bare, LIMIT)) ecs.despawn(id);
			known.set(rounds, ecs.snapshots.capture());
		}
		this.ecs.snapshots.restore(known.get(rounds));
	}

	buried(ids) {
		for (const id of ids) {
			if (this.given.has(id)) differ("a new id", `a burst got the id ${id} for the second time`);
			this.given.set(id, BURNT);
		}
	}

	/** A write through a ref or a cursor that the caller got before the last hash. */
	late(op) {
		if (!this.facts.live.has(op.key)) return;
		if (op.inside) this.frame((ctx) => this.writeLate(op, ctx));
		else this.writeLate(op, this.ecs);
	}

	writeLate({ key, writes }, from) {
		const { held } = this.facts.live.get(key);
		const id = this.ids.get(key);
		const views = writes.map(({ name, how }) => {
			if (!held.has(name)) return null;
			const def = this.def[name];
			return how === "ref" ? from.ref(def, id) : from.cursor(def).at(id);
		});
		writes.forEach(({ name, field, value }, i) => {
			if (views[i] === null) return;
			if (this.role === "loud") this.listen();
			this.apply({ op: "set", key, name, field, how: "set", value });
			views[i][field] = value;
			this.stats.saw("a view that is older than the hash");
		});
	}

	/** Changes of the sparse data and the links, and the way back through `restoreSparse`. */
	sparse({ ops }) {
		this.settle();
		const { snapshots } = this.ecs;
		// This load also puts the members of a sparse component into the order of their slots.
		if (this.role === "quiet") return void snapshots.restoreSparse(snapshots.captureSparse());
		const before = { text: photo(this, false), hash: this.role === "loud" ? this.hash() : 0 };
		const back = this.keep();
		const bytes = snapshots.captureSparse();
		this.run(ops);
		back();
		snapshots.restoreSparse(bytes);
		this.stats.saw("a load of the sparse data alone");
		if (this.role === "loud" && this.hash() !== before.hash) {
			differ("the hash after restoreSparse", `${this.hash()}, and it was ${before.hash}`);
		}
		same("restoreSparse", before.text, photo(this, false));
	}

	/** An operation inside the frame of a system. */
	inner(op, ctx) {
		switch (op.op) {
			case "look":
				ctx.flush();
				this.flushed();
				if (this.role === "loud" && !this.spec.float) this.glance();
				return;
			case "touch":
				ctx.flush();
				this.flushed();
				return this.touch(op, ctx);
			case "emit":
				return void ctx.emit(this.Ping, { v: op.value });
			case "note":
				return void ctx.setResource(this.Note, op.value);
			case "burst": {
				ctx.flush();
				this.flushed();
				const ids = times(op.count, () => ctx.commands.spawn());
				this.buried(ids);
				ctx.flush();
				for (const id of op.back ? ids.reverse() : ids) ctx.commands.despawn(id);
				return void ctx.flush();
			}
			case "idle":
			case "compact":
			case "sparse":
			case "wake":
			case "marks":
			case "keep":
				return;
			case "mark":
				if (this.facts.holds(op.key, "S")) ctx.markChanged(this.ids.get(op.key), this.def.S);
				return;
			case "reload":
				if (this.old === undefined) return;
				ctx.flush();
				this.stats.saw("a load in a frame that throws");
				return this.ecs.snapshots.restore(this.old);
			default:
				return this.command(op, ctx);
		}
	}

	/** A frame of `transact` that stays. */
	commit({ ops, early }) {
		this.settle();
		if (early !== undefined) {
			this.path = "host";
			// A dev build refuses such a write.
			if (this.stats.dev) this.run(early);
			else this.early = early;
			this.stats.saw("a run condition that writes");
		}
		this.job = (ctx) => ops.forEach((op) => this.inner(op, ctx));
		if (this.role === "quiet") this.ecs.update(1);
		else this.ecs.transact(1);
		this.flushed();
		this.stats.saw("a transact that stays");
	}

	fail({ ops, at, unheard = false, wakes = false }) {
		this.settle();
		if (this.role === "quiet") return;

		const hashed = this.role === "loud" && !this.spec.float;
		const before = { text: photo(this), hash: hashed ? this.hash() : 0 };
		const back = this.keep();
		const mark = this.news.length;
		const heard = [...this.heard];
		const note = this.ecs.resources.get(this.Note);
		this.job = (ctx) => {
			ops.forEach((op) => this.inner(op, ctx));
			if (at === "flush") ctx.flush();
			this.breaks = at === "end";
			if (!this.breaks) throw STOP;
		};
		let thrown = null;
		this.wakes = wakes;
		try {
			this.ecs.transact(1);
		} catch (err) {
			thrown = err;
		}
		this.wakes = false;
		if (thrown !== STOP) throw thrown ?? new Error("transact did not throw");
		back();
		this.flushed();
		this.news.length = mark;
		this.heard = heard;
		this.stats.saw("a transact that throws");
		if (hashed && !unheard && this.hash() !== before.hash) {
			differ("the hash after a rollback", `${this.hash()} after a rollback, ${before.hash} before`);
		}
		same("a rollback", before.text, photo(this));
		same("a resource after a rollback", `${note}`, `${this.ecs.resources.get(this.Note)}`);
	}

	away({ ops, into }) {
		this.settle();
		if (this.role === "quiet") return;
		const hashed = this.role === "loud";
		const before = { text: photo(this), hash: hashed ? this.hash() : 0 };
		const back = this.keep();
		const bytes = this.ecs.snapshots.capture();
		this.run(ops);
		back();
		if (into === "new") {
			this.ecs.dispose();
			this.build();
		}
		this.ecs.snapshots.restore(bytes);
		this.flushed();
		this.stats.saw(into === "new" ? "a load into a new world" : "a load into the same world");
		if (hashed && this.hash() !== before.hash) {
			differ("the hash after a load", `${this.hash()} after a load, ${before.hash} before`);
		}
		same("a load", before.text, photo(this));
	}
}

// ── what a user can read ────────────────────────────────────────────────────
export function idsOf(query) {
	const ids = [];
	query.forEachEntity((id) => void ids.push(id));
	return ids;
}

const inOrder = (ids) => [...ids].sort((a, b) => a - b);

/** All that a user can read of the world, one line for each entity, walk and list. Without
 * `ordered`, a walk is a set. */
export function photo(w, ordered = true) {
	const walked = ordered ? idsOf : (query) => inOrder(idsOf(query));
	const { ecs, def, relation } = w;
	const lines = [];
	for (const id of w.ids.values()) {
		if (!ecs.isAlive(id)) continue;
		const parts = [];
		for (const name of NAMES) {
			const held = SHAPES[name].sparse
				? ecs.hasSparse(id, def[name])
				: ecs.hasComponent(id, def[name]);
			if (!held) continue;
			const values = fieldsOf(name).map((f) => ecs.getField(id, def[name], w.fieldName(f)));
			parts.push(`${name}(${values.join(" ")})`);
		}
		for (const name of Object.keys(RELATIONS)) {
			const targets = [...ecs.relations.targetsOf(id, relation[name])];
			const sources = [];
			ecs.relations.forEachSource(id, relation[name], (source) => void sources.push(source));
			if (targets.length > 0) parts.push(`${name}>${ordered ? targets : inOrder(targets)}`);
			if (sources.length > 0) parts.push(`${name}<${ordered ? sources : inOrder(sources)}`);
		}
		lines.push(`${id}: ${parts.join(" ")}${ecs.isDisabled(id) ? " disabled" : ""}`);
	}
	w.queries.forEach((query, i) => {
		lines.push(`walk ${i}: ${walked(query)}`);
		lines.push(`whole walk ${i}: ${walked(query.includeDisabled())}`);
	});
	lines.push(`count: ${ecs.entityCount}`);
	return lines.join("\n");
}

function firstChange(a, b) {
	const [one, two] = [a.split("\n"), b.split("\n")];
	const at = one.findIndex((line, i) => line !== two[i]);
	return at < 0 ? `"${two[one.length]}" is new` : `"${one[at]}" became "${two[at] ?? "nothing"}"`;
}

export function same(what, want, got) {
	if (want !== got) differ(what, `${what}: ${firstChange(want, got)}`);
}

/** The next ids of each world. It spawns, so it comes last. */
export function sameNextIds(what, worlds, count) {
	const [first, ...others] = worlds.map(({ ecs }) => times(count, () => ecs.spawn()).join());
	for (const ids of others)
		if (ids !== first) differ("the next ids", `${what}: ${first} and ${ids}`);
}

export { check };

// ── the generators ──────────────────────────────────────────────────────────
const DO_MORE = ["touch", "touch", "touch", "burst", "emit", "note", "idle", "compact"];
const DO_NEWS = [...DO_MORE, "wake", "wake", "mark", "marks"];
const LOOK = { op: "look" };
const ENDINGS = { flush: "after a flush", before: "before its flush", end: "in the last system" };

/** One operation with a path of its own. */
export function step(rand, author, more = 0.25) {
	if (!chance(rand, more)) return { ...author.step(), via: pick(rand, PATHS) };
	const kind = pick(rand, author.news ? DO_NEWS : DO_MORE);
	switch (kind) {
		case "touch": {
			const name = pick(rand, VALUED);
			const field = pick(rand, ["x", "y"]);
			const value = author.value(name, field);
			for (const key of author.facts.find([name], [], false)) {
				author.facts.apply({ op: "set", key, name, field, how: "set", value });
			}
			return { op: "touch", name, field, value, how: pick(rand, ["columns", "backend"]) };
		}
		case "burst":
			return { op: "burst", count: 1 + upTo(rand, 4), back: chance(rand, 0.5) };
		case "emit":
			return { op: "emit", value: upTo(rand, 100) };
		case "note":
			return { op: "note", value: upTo(rand, 100) };
		case "compact":
			return { op: "compact" };
		case "mark":
			return { op: "mark", key: author.key() };
		case "wake":
		case "marks":
			return { op: kind };
		default:
			return { op: "idle" };
	}
}

const isSparse = (name) => SHAPES[name].sparse === true;

/** The one kind of state that an operation changes, or `null` when it changes several. */
function kindOf(op, facts) {
	const e = facts.live.get(op.key);
	const names = op.names ?? op.parts?.map(([name]) => name) ?? [];
	switch (op.op) {
		case "set":
			return isSparse(op.name) ? "set sparse" : "set";
		case "add": {
			if (names.every(isSparse)) return "add sparse";
			return names.some(isSparse) ? null : "add";
		}
		case "drop": {
			const held = names.filter((name) => e?.held.has(name));
			if (held.length === 0) return null;
			if (held.every(isSparse)) return "drop sparse";
			if (held.some(isSparse)) return null;
			return facts.dense(op.key).every((name) => held.includes(name)) ? "drop the last" : "drop";
		}
		case "off":
		case "on":
			return e?.off === (op.op === "on") ? op.op : null;
		case "link":
			return e?.links[op.relation].size > 0 ? `link again ${op.relation}` : `link ${op.relation}`;
		default:
			return op.op;
	}
}
const LOOSE = [
	"set sparse",
	"add sparse",
	"drop sparse",
	"link Tree",
	"link Link",
	"link again Aim",
	"link again Link",
	"unlink",
	"cut"
];
const KINDS = [
	...LOOSE,
	"set",
	"add",
	"drop",
	"drop the last",
	"off",
	"on",
	"bare",
	"bereave",
	"dress",
	"despawn",
	"spawn",
	"many",
	"batchAdd"
];

/** The last write again, with another value. */
function rewrite(author) {
	const { last } = author;
	if (last?.op !== "set") return null;
	const again = { ...last, value: author.value(last.name, last.field) };
	return author.facts.apply(again) === null ? null : again;
}

/** Cut one link of an entity that has several. */
function cut(rand, { facts }) {
	const rich = [...facts.live].filter(([, { links }]) => links.Link.size > 1);
	const [key, e] = pick(rand, rich) ?? [];
	const relation = "Link";
	return e && { op: "unlink", key, relation, target: pick(rand, [...e.links.Link]) };
}

/** Despawn one of the targets of an entity that has several. */
function bereave(rand, author) {
	const op = cut(rand, author);
	return op && { op: "despawn", key: op.target };
}

/** Disable or enable an entity with no dense component, or make one. */
function bare(rand, { facts, next }) {
	const keys = [...facts.live.keys()].filter((key) => facts.dense(key).length === 0);
	if (keys.length === 0) return { op: "spawn", key: next, how: "bundle", parts: [] };
	const key = pick(rand, keys);
	return { op: facts.live.get(key).off ? "on" : "off", key };
}
/** Give a disabled entity its first dense component. */
function dress(rand, author) {
	const { live } = author.facts;
	const keys = [...live.keys()].filter(
		(key) => live.get(key).off && author.facts.dense(key).length === 0
	);
	if (keys.length === 0) return bare(rand, author);
	const name = pick(rand, DENSE);
	const parts = [[name, author.plain(name)]];
	return { op: "add", key: pick(rand, keys), parts, now: false };
}
const OWN = { cut, bare, bereave, dress };

/** One change of one kind, so nothing else tells the engine of it. A write often comes again at
 * once, with another value and in the same tick. */
function small(rand, author, kinds = KINDS) {
	const again = kinds === KINDS && chance(rand, 0.5) ? rewrite(author) : null;
	if (again !== null) return again;
	const kind = pick(rand, kinds);
	for (let tries = 0; tries < 60; tries++) {
		const own = OWN[kind]?.(rand, author);
		const op = own ?? author.draw();
		if (own === undefined && kindOf(op, author.facts) !== kind) continue;
		if (author.facts.apply(op) === null) continue;
		author.next += op.op === "spawn" ? 1 : op.op === "many" ? op.count : 0;
		author.last = { ...op, via: pick(rand, PATHS) };
		return author.last;
	}
	return null;
}

/** A frame that throws, and then the same frame with another value, so both have the same ticks. */
function retry(rand, author) {
	const write = small(rand, author, ["set", "set sparse"]);
	if (write === null) return [];
	const { last } = author;
	const first = author.aside(0, () => rewrite(author));
	author.last = last;
	const second = first === null ? null : rewrite(author);
	if (second === null) return [write];
	const at = pick(rand, ["flush", "end"]);
	const again = [
		write,
		{ op: "fail", ops: [first, LOOK], at, unheard: chance(rand, 0.7) },
		{ op: "commit", ops: [second, LOOK] }
	];
	return chance(rand, 0.5) ? again : [write, again[1], second, LOOK];
}

/** The engine hears that a value changed, and the frame before the reader throws. */
function marked(rand, author) {
	const holders = author.facts.find(["S"], [], false);
	if (holders.length === 0) return [];
	const news = pick(rand, [{ op: "marks" }, { op: "mark", key: pick(rand, holders) }]);
	const fail = { op: "fail", ops: [], at: "end", unheard: true };
	return [{ op: "wake" }, { op: "commit", ops: [] }, news, fail, { op: "wake" }];
}

/** A run condition writes in the tick of the last write, and a later frame throws. */
function early(rand, author) {
	const write = small(rand, author, ["set", "set sparse"]);
	const again = write === null ? null : rewrite(author);
	if (again === null) return [];
	const fail = { op: "fail", ops: [], at: "end", unheard: true };
	const commit = { op: "commit", ops: [], early: [{ ...again, via: "host" }] };
	return [{ ...write, via: "host" }, commit, fail];
}

/** Links to one target, in an order that is not the one of the slots. */
function fan(rand, author) {
	const target = author.key();
	const relation = pick(rand, ["Link", "Link", "Aim"]);
	return times(4, () => ({ op: "link", key: author.key(), relation, target }))
		.filter((op) => op.key !== undefined && author.facts.apply(op) !== null)
		.map((op) => ({ ...op, via: pick(rand, PATHS) }));
}

/** Changes of the sparse data and the links alone. */
const loose = (rand, author) =>
	times(3, () => small(rand, author, LOOSE)).flatMap((op) => (op === null ? [] : [op, LOOK]));

/** One entity, and writes through views of it with a hash between the view and the write. */
export function lateStep(rand, author) {
	const key = author.key();
	if (key === undefined) return step(rand, author);
	const held = [...author.facts.live.get(key).held].filter((name) => fieldsOf(name).length > 0);
	if (held.length === 0) return step(rand, author);
	const inside = chance(rand, 0.5);
	const writes = times(1 + upTo(rand, 3), () => {
		const name = pick(rand, held);
		const value = author.value(name, "x");
		const how = !inside || SHAPES[name].sparse ? "cursor" : pick(rand, ["ref", "cursor"]);
		author.facts.apply({ op: "set", key, name, field: "x", how: "set", value });
		return { name, field: "x", value, how };
	});
	return { op: "late", key, writes, inside };
}

/** Steps with a look behind each. `ways` gives the share of the steps that go into a frame
 * which stays, into one that throws, and into a time that a load takes back. */
export function story(rand, author, steps, ways, depth = 0) {
	const script = [];
	const one = () => (chance(rand, 0.7) ? small(rand, author) : null) ?? step(rand, author);
	const some = (most) => times(chance(rand, 0.6) ? 1 : 1 + upTo(rand, most), one);
	const withLooks = (ops) => ops.flatMap((op) => (chance(rand, 0.3) ? [op, LOOK] : [op]));
	if (depth === 0) script.push(...times(4 + upTo(rand, 8), () => step(rand, author, 0)), LOOK);
	for (let i = 0; i < steps; i++) {
		const roll = rand();
		const { commit = 0, fail = 0, away = 0, sparse = 0, late = 0 } = ways;
		if (roll < commit) script.push({ op: "commit", ops: withLooks(some(3)) });
		else if (roll < commit + fail) {
			const { last } = author;
			const ping = () => (chance(rand, 0.3) ? [{ op: "emit", value: upTo(rand, 100) }] : []);
			script.push(...ping());
			const ops = author.aside(0, () => {
				const again = chance(rand, 0.4) ? rewrite(author) : null;
				return withLooks([...(again === null ? [] : [again]), ...ping(), ...some(4)]);
			});
			author.last = last;
			const at = pick(rand, ["flush", "before", "end"]);
			const fail = { op: "fail", ops, at, unheard: chance(rand, 0.3) };
			if (author.news) {
				fail.wakes = chance(rand, 0.3);
				if (chance(rand, 0.2)) script.splice(upTo(rand, script.length + 1), 0, { op: "keep" });
				if (chance(rand, 0.2)) ops.push({ op: "reload" });
				if (chance(rand, 0.2)) script.push(...marked(rand, author));
			}
			script.push(fail);
			if (chance(rand, 0.2)) script.push(...early(rand, author));
			if (chance(rand, 0.4)) script.push(...retry(rand, author));
		} else if (roll < commit + fail + away && depth === 0) {
			const ops = author.aside(0, () => story(rand, author, upTo(rand, 4), ways, 1));
			script.push({ op: "away", ops, into: pick(rand, ["new", "same", "same"]) });
		} else if (rand() < sparse) {
			script.push({ op: "sparse", ops: author.aside(0, () => loose(rand, author)) });
		} else if (rand() < late) script.push(lateStep(rand, author));
		else if (chance(rand, 0.1)) script.push(...fan(rand, author));
		else script.push(...some(3));
		if (chance(rand, 0.9)) script.push(LOOK);
	}
	return script;
}

/** Every list of `value` that can lose a part. A part of a bundle is a pair, and stays one. */
function* listsOf(value, pair = false) {
	if (typeof value !== "object" || value === null) return;
	if (Array.isArray(value) && !pair) yield value;
	for (const [name, one] of Object.entries(value)) {
		if (Array.isArray(one) && name === "parts") {
			yield one;
			for (const two of one) yield* listsOf(two, true);
		} else yield* listsOf(one);
	}
}

export function* cutsOf(made) {
	for (const list of listsOf(made)) yield* partsOf(list);
}

export function show(op) {
	const via = op.via === undefined ? "" : `${op.via}: `;
	const inside = () => op.ops.map(show).join("; ");
	switch (op.op) {
		case "touch":
			return `write ${op.value} to ${op.name}.${op.field} of every row, ${op.how === "backend" ? "in a backend" : "through its columns"}`;
		case "burst":
			return `spawn ${op.count} and despawn them, ${op.back ? "the last" : "the first"} one first`;
		case "emit":
			return `emit ${op.value}`;
		case "note":
			return `set the resource to ${op.value}`;
		case "idle":
			return "an update with no work";
		case "compact":
			return "relations.compact()";
		case "wake":
			return "an update where the late reader runs";
		case "mark":
			return `markChanged(e${op.key}, S)`;
		case "marks":
			return "a backend that says it wrote S";
		case "keep":
			return "keep a save";
		case "reload":
			return "load the save that was kept";
		case "sparse":
			return `captureSparse, [${inside()}], restoreSparse`;
		case "late":
			return `${op.inside ? "in a system, " : ""}take views of e${op.key}, and after each hash write one: ${op.writes.map(({ how, name, value }) => `${how} ${name}.x = ${value}`).join(", ")}`;
		case "look":
			return "look";
		case "commit":
			return `transact [${inside()}]${op.early === undefined ? "" : ` where a run condition does [${op.early.map(show).join("; ")}]`}`;
		case "fail":
			return `transact [${inside()}] that throws ${ENDINGS[op.at]}`;
		case "away":
			return `save, [${inside()}], load into ${op.into === "new" ? "a new world" : "the same world"}`;
		default:
			return via + showOp(op);
	}
}
