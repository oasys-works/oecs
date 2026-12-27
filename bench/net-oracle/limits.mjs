/**
 * The random limits. A world gets little memory, on each backing that a caller can choose,
 * so the engine refuses calls all the time. The layer runs the random histories of
 * `entities.mjs` in such a world and holds these rules:
 *
 *   - a refused call throws `STORE_CAP_EXCEEDED` and changes nothing,
 *   - a refused flush lands its first commands, and no command in part,
 *   - the world goes on after it, like a world that never got the call,
 *   - `onSet` then reports the same entities as in that world, each one time,
 *   - no byte outside of the store base and the limit changes,
 *   - no byte changes in a page that something else added to the memory,
 *   - a store that moves as a whole in the middle of a step loses nothing,
 *   - no call is refused that has room behind the last column,
 *   - a history with the memory that it took without a limit is not refused,
 *   - a history takes the same bytes on WASM memory as on the heap,
 *   - a world that names no limit gets what the runtime gives, up to 2 GiB,
 *   - a world for a number of entities holds them under a limit that has room for their rows,
 *   - and under a smaller limit one archetype of it holds as many as in a world without a number,
 *   - a limit that no store can use is refused when the world is made.
 */
import { rng } from "./spec.mjs";
import { Divergence } from "./driver.mjs";
import {
	Difference,
	PATHS,
	World,
	asDifference,
	check,
	cuts,
	differ,
	print,
	runWithTwin,
	smaller
} from "./entities.mjs";
import { Author, DENSE, SHAPES, fieldsOf, pick, showOp, typeOf } from "./entity_model.mjs";
import {
	INDEX_MOVED,
	MOST_TABLE_BYTES,
	fillTable,
	layoutOf,
	movesOf,
	registerFill,
	tableRoom,
	wear
} from "./moving.mjs";
import {
	FIRST_FREE,
	MOST_BYTES,
	PAGE,
	PLACES,
	hasPlace,
	inRuntime,
	openPlace
} from "./backings.mjs";

const REFUSED = "STORE_CAP_EXCEEDED";
const REPORTED = "an onSet after a refused call";
const isSparse = (name) => SHAPES[name].sparse === true;
const upTo = (n, step) => Math.ceil(n / step) * step;
const downTo = (n, step) => Math.floor(n / step) * step;

const WIDTHS = { i16: 2, i32: 4, entity: 4, f64: 8 };
/** The bytes of one row with these components. */
const strideOf = (names, float) =>
	names
		.flatMap((name) => fieldsOf(name).map((field) => WIDTHS[typeOf(name, field, float)]))
		.reduce((sum, width) => sum + width, 0);
/** One row of each dense component, and the widest gap before each of its columns. */
const WIDEST = strideOf(DENSE, true) + 8 * DENSE.flatMap(fieldsOf).length;
/** The bytes of one slot in the slot index. */
const SLOT_BYTES = 12;

// ── the world with a limit ──────────────────────────────────────────────────
/** An operation as the calls that a deferred path makes of it, one for each command. So a
 * refusal in a flush names one of them. */
function split(op, facts, path) {
	if (op.op === "outside") return [op];
	const info = facts.copy().apply(op);
	if (info === null) return [];
	const plain = (made) =>
		made.map(([name, values]) => {
			const given = Object.entries(values).filter(([, v]) => v !== null);
			const tag = Object.keys(SHAPES[name].fields).length === 0;
			return [name, tag ? null : { from: "plain", values: Object.fromEntries(given) }];
		});
	switch (op.op) {
		case "spawn":
		case "many":
			return info.keys.map((key) => {
				return { op: "spawn", key, how: "bundle", parts: plain(info.made) };
			});
		case "add":
			if (path === "commands") return [op];
			return plain(info.made).map((part) => ({ op: "add", key: op.key, parts: [part] }));
		case "drop":
			return op.names.map((name) => {
				const now = path === "commands" && op.now === true && isSparse(name);
				return { op: "drop", key: op.key, names: [name], now };
			});
		case "batchAdd":
			return info.members.map((key) => ({ op: "add", key, parts: plain(info.made) }));
		case "batchDrop":
			return info.members.map((key) => ({ op: "drop", key, names: [op.name] }));
		default:
			return [op];
	}
}

const isImmediate = (op) =>
	["set", "link", "unlink"].includes(op.op) ||
	(op.now === true && (op.names ?? op.parts.map(([name]) => name)).every(isSparse));

/** A flush runs the adds first, then the removes, the despawns and the toggles. */
const LATER = { drop: 1, despawn: 2, off: 3, on: 3 };

export class Limited extends World {
	memory() {
		const { place, limit, base, extra, omitBase, first, capacity, entities, own } = this.spec;
		this.place = openPlace(this.lib, place, { limit, base, extra, omitBase, first, own });
		// A dead world must leave its memory alone too.
		(this.places ??= []).push(this.place);
		return { entities, columnCapacity: capacity, ...this.place.memory };
	}

	build() {
		super.build();
		const { ecs, lib, spec } = this;
		if (spec.moving) this.fill = registerFill(ecs);
		if (spec.moving && spec.worn) wear(lib, `limits ${spec.entities}`, ecs, spec.grown);
		this.layout = layoutOf(ecs);
		/** What this world took, one flush or one call after the other. */
		this.story = [];
		this.reported = [];
		if (spec.reports) {
			ecs.observe(this.def.A, {
				granularity: "entity",
				access: { reads: [] },
				onSet: (id) => void this.reported.push(id)
			});
		}
		this.start();
	}

	/** The entities that `onSet` reports since the last time. */
	reports() {
		this.reported.length = 0;
		this.ecs.update(1);
		return this.reported.sort((a, b) => a - b);
	}

	/** Write each row of A through its columns. Then the next drain looks at every row tick,
	 * and a remove must note the write of the row that it takes away. */
	touch({ value }) {
		const { A } = this.def;
		for (const key of this.facts.find(["A"], [], false)) {
			this.apply({ op: "set", key, name: "A", field: "x", how: "set", value });
		}
		this.ecs.query(A).forEachColumns((cols, count) => {
			const { x } = cols.mut(A);
			const ticks = cols.ticksMut(A);
			for (let i = 0; i < count; i++) [x[i], ticks[i]] = [value, cols.tick];
		});
		this.start();
	}

	/** Count the step when it moved the store as a whole. */
	moved(step) {
		const now = layoutOf(this.ecs);
		for (const what of movesOf(this.layout, now, step)) {
			this.stats.met[what] = (this.stats.met[what] ?? 0) + 1;
		}
		this.layout = now;
	}

	/** The state before the commands that wait, and those commands. */
	start() {
		this.base = this.facts.copy();
		this.log = [];
		this.freeAtStart = freeSlots(this.ecs);
	}

	/** A shorter script can name an entity that nobody made. */
	named(op) {
		const keys = JSON.stringify(op).matchAll(/"e":(\d+)/g);
		return [...keys].every(([, key]) => this.ids.has(+key));
	}

	apply(op) {
		if (!this.named(op)) return null;
		const info = super.apply(op);
		if (info !== null) this.log?.push(op);
		return info;
	}

	/** Slots can also run out. Then the refusal has the code of the slots. */
	isRefusal(err) {
		return err?.category === REFUSED || (this.spec.worn === true && err?.category === FULL);
	}

	inside() {
		for (const place of this.places) place.check(place === this.place ? this.ecs : null);
	}

	/** `ops` are the operations that the world had to take. The world is as before them. */
	refused(what, ops = null) {
		this.stats.refusals++;
		this.stats.met[what] = (this.stats.met[what] ?? 0) + 1;
		if (this.place.taken) this.stats.met["a refusal beside them"]++;
		if (ops === null) return;
		const room = this.place.room(this.ecs);
		const [need, steps] = this.mostBytes(ops);
		// A store that has to move as a whole needs one free piece for all of it.
		if (tableRoom(this.ecs) < steps * MOST_TABLE_BYTES) return;
		if (need > room) return;
		differ(
			"a refusal with room",
			`a refused ${what} had ${room} free bytes behind the last column, and it can need no more than ${need}`
		);
	}

	/** The most bytes that these operations can take. Each component that comes or goes can
	 * need new columns, and those have at most twice the rows that are in use. New entities can
	 * need a slot index of twice the size. */
	mostBytes(ops) {
		const { archetypes } = this.ecs.columnStore;
		let rows = Math.max(this.spec.capacity, this.facts.live.size);
		for (const { rowCapacity } of archetypes.values()) rows = Math.max(rows, rowCapacity);
		let steps = 0;
		let born = 0;
		for (const op of ops) {
			if (op.op === "spawn" || op.op === "many") born += op.count ?? 1;
			rows += op.count ?? 1;
			steps += Math.max(1, op.parts?.length ?? 0, op.names?.length ?? 0);
		}
		const { generations } = this.ecs._store._entityAllocator;
		// A refused spawn gives its slot back, so there can be more of them now than before it.
		const free = Math.min(this.freeAtStart, freeSlots(this.ecs));
		const index = born > free ? 2 * generations.length * SLOT_BYTES + 32 : 0;
		return [steps * 2 * rows * WIDEST + index, steps];
	}

	/** Something else than the world adds pages to its memory. */
	outside({ pages }) {
		if (this.place.take(pages, this.ecs)) this.stats.met["pages that something else added"]++;
	}

	/** Load the save of a world that went on with all the memory it wants. */
	load({ ops }) {
		const { ecs, lib, spec, stats } = this;
		this.settle();
		const roomy = { ...spec, place: "heap", limit: 64 * 2 ** 20 };
		const far = new Limited(lib, roomy, "host", { ...stats, met: { ...stats.met } });
		far.ecs.snapshots.restore(ecs.snapshots.capture());
		far.facts = this.facts.copy();
		[far.ids, far.given] = [new Map(this.ids), new Map(this.given)];
		far.run(ops);
		const bytes = far.ecs.snapshots.capture();
		const took = this.guarded("load", () => {
			ecs.snapshots.restore(bytes);
			this.facts = far.facts;
			[this.ids, this.given] = [far.ids, far.given];
		});
		if (took) stats.met["a load that had room"]++;
		far.ecs.dispose();
		check(this);
		this.start();
		return took;
	}

	command(op, ctx) {
		if (op.op === "outside") this.outside(op);
		else super.command(op, ctx);
	}

	/** Run a call that the engine can refuse. A refused one must change nothing. `ops` are
	 * what it does, when that is known. */
	guarded(what, call, ops) {
		const back = this.keep();
		const room = roomOf(this.ecs);
		const snapshots = this.spec.float ? null : this.ecs.snapshots;
		const [hash, bytes] = snapshots ? [snapshots.stateHash(), snapshots.capture()] : [];
		try {
			call();
			if (this.place.taken) this.stats.met["a call that worked beside them"]++;
			return true;
		} catch (err) {
			if (!this.isRefusal(err)) throw err;
		}
		back();
		this.lost.clear();
		this.refused(what, ops);
		sameRoom(`a refused ${what}`, roomOf(this.ecs), room);
		if (snapshots) {
			this.sameHash(`stateHash after a refused ${what}`, hash);
			const exact = this.spec.exact === true || this.spec.exact === what;
			if (exact && !Buffer.from(bytes).equals(Buffer.from(snapshots.capture()))) {
				differ("a refused call", `a refused ${what} changed the save of the world`);
			}
		}
		check(this);
		return false;
	}

	/** Whether the world took the operation. */
	do(op) {
		if (op.op === "outside" && this.path !== "commands") {
			this.outside(op);
			this.inside();
			return true;
		}
		if (op.op === "settle") {
			this.settle();
			return true;
		}
		if (op.op === "fill") {
			this.settle();
			const { times } = this.fill;
			const fill = () => fillTable(this.ecs, this.fill, op.left);
			if (!this.spec.still && this.guarded("template", fill)) this.story.push({ ...op, times });
			this.moved("a template");
			check(this);
			this.inside();
			return true;
		}
		if (op.op === "touch") {
			this.touch(op);
			this.inside();
			return true;
		}
		if (op.op === "load") {
			const took = this.load(op);
			if (took) this.story.push(op);
			this.inside();
			return took;
		}
		let took = true;
		if (this.path === "host" && !["away", "fail", "look"].includes(op.op)) {
			// The template is a call of its own, so its archetype stays when the spawn is refused.
			const template = op.op === "many" || (op.op === "spawn" && op.how !== "bundle");
			const made = !template || this.guarded("template", () => this.template(op.parts), [op]);
			took = made && this.guarded(op.op, () => super.do(op), [op]);
			this.moved("an immediate call");
			this.start();
		} else super.do(op);
		this.inside();
		return took;
	}

	// ── a flush ─────────────────────────────────────────────────────────────
	settle() {
		if (this.waiting.length > 0) {
			const ops = this.waiting;
			this.waiting = [];
			this.start();
			let error = null;
			try {
				this.frame((ctx) => {
					for (const op of ops) {
						for (const one of split(op, this.facts, "commands")) this.command(one, ctx);
					}
				});
			} catch (err) {
				if (!this.isRefusal(err)) throw err;
				error = err;
			}
			this.moved("a flush");
			if (error !== null) this.partOfFlush("flush");
			this.flushed();
			this.inside();
		}
		if (this.queue.pendingCount > 0) this.drain();
	}

	/** What waits for the flush, one entry for each component, in the order of the flush.
	 * An add and a remove of one component leave the later one. */
	deferred() {
		const parts = this.log.flatMap((op) => {
			if (isImmediate(op)) return [];
			const names = op.names ?? op.parts?.map(([name]) => name);
			const stage = LATER[op.op] ?? 0;
			return names?.map((name) => ({ op, stage, name })) ?? [{ op, stage }];
		});
		const last = new Map();
		for (const { op, name, stage } of parts) last.set(`${op.key} ${name}`, stage);
		return parts
			.filter(({ op, name, stage }) => !name || last.get(`${op.key} ${name}`) === stage)
			.sort((a, b) => a.stage - b.stage);
	}

	/** The commands that land when the flush refuses the one at `parts[count]`, each with the
	 * components that no later command takes back. An immediate call has landed already, and a
	 * spawn has made its entity. */
	landed(parts, count) {
		const done = parts.slice(0, count);
		return this.log.flatMap((op) => {
			if (isImmediate(op)) return [op];
			const own = new Set(done.filter((part) => part.op === op).map(({ name }) => name));
			if (own.size === 0 && op.op !== "spawn") return [];
			if (op.parts === undefined) return [op];
			return [{ ...op, parts: op.parts.filter(([name]) => own.has(name)) }];
		});
	}

	/** The entities of this flush that go again. The spawn of `refused` did not land. The engine
	 * can also take back the ones of `unfinished`: a later add of them did not land, or they have
	 * no component. */
	taken(parts, count) {
		const spawns = this.log.filter(({ op }) => op === "spawn");
		const early = (parts[count]?.stage ?? 0) === 0;
		const rest = early ? parts.slice(count).filter(({ stage }) => stage === 0) : [];
		const spot = ({ op, name }) => `${op.key} ${name}`;
		const done = new Set(parts.slice(0, count).map(spot));
		const waiting = new Set(rest.filter((part) => !done.has(spot(part))).map(({ op }) => op.key));
		const refused = spawns.filter((op) => rest.some((part) => part.op === op));
		const unfinished = spawns.filter(
			(op) => early && !refused.includes(op) && (waiting.has(op.key) || op.parts.length === 0)
		);
		return [refused, unfinished].map((ops) => ops.map(({ key }) => key));
	}

	/** The commands before `parts[count]` are in the world, and nothing else is. Gives what landed
	 * and which entities went again. */
	stopped(parts, count) {
		const ops = this.landed(parts, count);
		const [refused, unfinished] = this.taken(parts, count);
		let error = null;
		for (const back of unfinished.length > 0 ? [[...refused, ...unfinished], refused] : [refused]) {
			this.facts = this.base.copy();
			for (const op of ops) this.facts.apply(op);
			for (const key of back) this.facts.apply({ op: "despawn", key });
			try {
				check(this);
				return { ops, back };
			} catch (err) {
				if (!(err instanceof Difference)) throw err;
				error ??= err;
			}
		}
		throw error;
	}

	/** The commands before the refused one stay, and nothing else does. No command lands in part,
	 * so the flush stopped before one of them. */
	partOfFlush(what) {
		this.refused(what, this.log);
		const parts = this.deferred();
		const starts = (i) => i === 0 || parts[i - 1].op !== parts[i].op;
		const places = [...parts.keys()].reverse();
		let last = null;
		let room = null;
		for (const count of parts.length > 0 ? places.filter(starts) : [0]) {
			let found = null;
			try {
				found = this.stopped(parts, count);
			} catch (err) {
				if (!(err instanceof Difference)) throw err;
				last ??= err;
				continue;
			}
			// Refusals at two commands can leave the same entities, and not the same archetypes.
			try {
				if (this.spec.exact === true) this.sameRoom(found);
				[this.log, this.back] = [found.ops, found.back];
				this.countRefused(parts[count]);
				return;
			} catch (err) {
				if (!(err instanceof Difference)) throw err;
				room ??= err;
			}
		}
		if (room !== null) throw room;
		for (const count of places.filter((i) => !starts(i))) {
			try {
				this.stopped(parts, count);
			} catch {
				continue;
			}
			const { op, name } = parts[count];
			differ(
				"a command that landed in part",
				`a refused flush kept a part of one command, and it has no room for ${name}: ${showOp(op)}`
			);
		}
		differ(
			"a refused flush",
			`a refused flush left a world that no first part of its commands gives. With all but the last command, ${last?.message}`
		);
	}

	/** Count what the flush refused. */
	countRefused(part) {
		if (part === undefined) return;
		const { op } = part;
		const dense = op.parts?.filter(([name]) => !isSparse(name)).length ?? 0;
		const what = op.op === "add" && dense > 1 ? "add of many components" : op.op;
		const name = `a refused ${what} in a flush`;
		this.stats.met[name] = (this.stats.met[name] ?? 0) + 1;
	}

	/** A flush ends. The next command starts a new one. */
	flushed() {
		super.flushed();
		this.story.push({ ops: this.log, back: this.back ?? [] });
		this.back = [];
		this.start();
	}

	/** A refused command leaves no archetype and no room behind. A world with all the memory it
	 * wants takes what this world took, and must have the same archetypes with the same room. */
	sameRoom(last) {
		const roomy = { ...this.spec, exact: false, place: "heap", limit: 64 * 2 ** 20 };
		const far = new Limited(this.lib, roomy, this.path, newStats(true));
		// A value can name an entity whose spawn was refused, and the far world never makes it.
		for (const key of this.ids.keys()) far.ids.set(key, NO_ID);
		for (const step of [...this.story, last]) far.again(step);
		const [got, want] = [this, far].map(({ ecs }) => roomOf(ecs));
		far.ecs.dispose();
		// A spawn takes its slot at the call, and a refused one gives it back worn.
		if (this.spec.worn === true) Object.assign(want, { bytes: got.bytes, slots: got.slots });
		sameRoom("a refused flush", got, want);
	}

	/** Run one step of the story of another world. */
	again(step) {
		if (step.op !== undefined) {
			if (step.op === "fill") this.fill.times = step.times;
			this.do(step);
			return;
		}
		if (this.path === "queue") {
			for (const op of step.ops) this.enqueue(op);
			this.settle();
		} else {
			this.waiting = step.ops;
			this.settle();
		}
		for (const key of step.back) {
			this.ecs.despawn(this.ids.get(key));
			this.facts.apply({ op: "despawn", key });
		}
		this.start();
	}

	// ── the host queue ──────────────────────────────────────────────────────
	enqueue(op) {
		if (this.queue.pendingCount === 0) this.start();
		for (const one of split(op, this.facts, "queue")) super.enqueue(one);
	}

	/** The queue sends all its commands before the flush, so a refused flush is the same
	 * here as in a system. */
	drain() {
		try {
			this.ecs.update(1);
		} catch (err) {
			if (!this.isRefusal(err)) throw err;
			const { pendingCount } = this.queue;
			if (pendingCount > 0) {
				differ("the host queue", `a refused flush left ${pendingCount} commands in the queue`);
			}
			this.partOfFlush("host command");
		}
		this.moved("a flush");
		this.flushed();
		if (this.unnamed.size > 0) differ("onSpawned", `the queue gave no id to e${[...this.unnamed]}`);
		this.inside();
	}

	// ── a frame that throws in `transact` ───────────────────────────────────
	expects(err) {
		if (!this.isRefusal(err)) return false;
		this.refused("transact");
		return true;
	}

	fail(op) {
		super.fail(op);
		this.moved("a frame that threw");
		this.start();
	}

	restored() {
		this.moved("a load");
	}

	away(op) {
		super.away(op);
		this.start();
	}
}

/** The entity slots that no live entity has and that are not worn out. */
function freeSlots({ _store: store }) {
	const { generations, highWater, _freeIndices } = store._entityAllocator;
	return _freeIndices.length + generations.length - highWater;
}

/** The room of each archetype in rows, the end of the last column, and the entity slots. */
function roomOf({ columnStore, _store: store }) {
	const rows = [...columnStore.archetypes.values()]
		.map(({ componentMask, columnsInOrder, rowCapacity }) =>
			[componentMask.join("."), columnsInOrder.length === 0 ? "no" : rowCapacity].join(" with ")
		)
		.sort();
	return {
		rows,
		bytes: columnStore.header.capacity,
		slots: store._entityAllocator.generations.length
	};
}

function sameRoom(what, got, want) {
	const kind = "the room after a refusal";
	if (got.rows.length !== want.rows.length) {
		differ(kind, `after ${what} there are ${got.rows.length} archetypes, want ${want.rows.length}`);
	}
	const odd = got.rows.findIndex((row, i) => row !== want.rows[i]);
	if (odd >= 0) {
		differ(kind, `after ${what} an archetype has ${got.rows[odd]} rows, want ${want.rows[odd]}`);
	}
	if (got.slots !== want.slots) {
		differ(kind, `after ${what} there are ${got.slots} entity slots, want ${want.slots}`);
	}
	if (got.bytes !== want.bytes) {
		differ(kind, `after ${what} the columns end at ${got.bytes}, want ${want.bytes}`);
	}
}

/** Run a script beside a twin that has all the memory it wants, and that gets only the
 * operations that this world took. */
function runBeside(lib, world, script, stats, w) {
	const twin = new Limited(
		lib,
		{ ...world, still: true, place: "heap", limit: 64 * 2 ** 20 },
		"host",
		{
			...stats,
			met: { ...stats.met }
		}
	);
	let refusals = stats.refusals;
	const compareReports = () => {
		if (!world.reports) return;
		const [got, want] = [w, twin].map((x) => x.reports());
		if (got.length > 0 && stats.refusals > refusals) stats.met[REPORTED]++;
		refusals = stats.refusals;
		if (got.join() === want.join()) return;
		const odd = got.find((id, i) => id === got[i - 1] || !want.includes(id));
		const what = odd === undefined ? "left out an entity" : `told of ${w.name(odd)} too often`;
		differ(
			"the reports of onSet",
			`after the refused calls onSet of A ${what}: ${got}, want ${want}`
		);
	};
	for (const op of script) {
		if (op.op !== "look") {
			const aside = ["away", "fail"].includes(op.op);
			if (aside) compareReports();
			const took = w.do(op);
			// A load tells the readers of changes in its own way, and other families hold that.
			if (aside && world.reports) for (const x of [w, twin]) x.reports();
			if (took && !["away", "fail"].includes(op.op)) twin.do(op);
			continue;
		}
		check(w);
		compareReports();
		for (const key of w.facts.live.keys()) {
			const [a, b] = [w.ids.get(key), twin.ids.get(key)];
			if (a === b) continue;
			differ(
				"the id beside a twin",
				`e${key} has the id ${a}, and ${b} in a world without a limit`
			);
		}
		if (world.float) continue;
		const [a, b] = [w, twin].map((x) => x.ecs.snapshots.stateHash());
		if (a !== b) differ("stateHash beside a twin", `stateHash is ${a}, and ${b} without a limit`);
	}
	twin.ecs.dispose();
}

/** A world whose store moves, beside a twin whose store never does. */
function runMoved(lib, { world, script }, stats) {
	if (!hasPlace(lib, world.place)) return;
	const spec = { ...world, limit: limitOf(lib, world) };
	const quiet = { ...stats, met: { ...stats.met } };
	for (const path of world.paths) {
		const w = new Limited(lib, spec, path, stats);
		const still = { ...spec, still: true, place: "heap", limit: 64 * 2 ** 20 };
		try {
			runWithTwin(w, new Limited(lib, still, path, quiet), script, stats);
			w.ecs.dispose();
			for (const place of w.places) place.check(null);
		} catch (err) {
			if (err instanceof Difference) {
				err.message = `on ${world.place}, on the ${path} path, ${err.message}`;
			}
			throw err;
		}
	}
	stats.met[world.place] = (stats.met[world.place] ?? 0) + 1;
}

/** Fill the table before some of the steps, so that one of the next ones moves the store. */
export function fillBefore(rand, script, share) {
	for (let i = script.length; i >= 0; i--) {
		if (rand() < share) script.splice(i, 0, { op: "fill", left: Math.floor(rand() ** 2 * 900) });
	}
}

/** Write the columns before most of the removes, and before some of the other calls. */
function touchBefore(rand, script) {
	for (let i = script.length; i >= 0; i--) {
		const drops = ["drop", "batchDrop"].includes(script[i]?.op);
		if (rand() > (drops ? 0.6 : 0.1)) continue;
		script.splice(i, 0, { op: "touch", value: Math.floor(rand() * 1e6) });
	}
}

/** What a save has more than the world that loads it: rows in the archetypes that both have,
 * and one more archetype, which takes the rest of the table. */
const later = (rand, author) => [
	...author.run(2),
	...author.crowd(5 + Math.floor(rand() * 20)),
	{ op: "fill", left: Math.floor(rand() * 300) }
];

/** One flush where several commands for one entity move the store, and the single ones behind them
 * go to an archetype that is there already. */
function moveInFlush(rand, author) {
	const names = [...DENSE].sort(() => rand() - 0.5);
	const [kind, more] = [names.slice(0, 2), names[2]];
	const adds = rand() < 0.5;
	const parts = (list) => list.map((name) => [name, author.plain(name)]);
	const one = (key) =>
		adds
			? { op: "add", key, parts: parts([more]), now: false }
			: { op: "drop", key, names: [kind[0]], now: false };
	const key = author.next;
	const all = [kind, names.slice(0, 5)].map((list, i) => {
		const op = { op: "many", key: author.next, count: i === 0 ? 4 : 1, parts: parts(list) };
		author.next += op.count;
		return op;
	});
	const many = pick(rand, [1, 3]);
	const wide = adds
		? { op: "add", key, parts: parts(names.slice(3, 3 + many)), now: false }
		: { op: "drop", key: key + 4, names: names.slice(1, 1 + many), now: false };
	const look = { op: "look" };
	const fill = { op: "fill", left: -1 - Math.floor(rand() * 40) };
	const script = [...all, one(key + 1), look, fill, wide, one(key + 2), one(key + 3), look];
	return script.filter((op) => ["look", "fill"].includes(op.op) || author.facts.apply(op) !== null);
}

function movedCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x2545f491) >>> 0);
	const names = [...ENGINE_PLACES, ...GIVEN_PLACES];
	const place = names[(seed - 1) % names.length];
	const world = {
		paths: [pick(rand, PATHS)],
		moving: true,
		worn: rand() < 0.6,
		grown: seed % 2 === 0,
		place,
		rowless: false,
		float: false,
		observed: rand() < 0.3,
		capacity: pick(rand, [2, 4, 16]),
		entities: pick(rand, [64, 2048]),
		close: false,
		// Far more than the history takes, so a refusal is a difference too.
		room: PLACES[place].pages ? 80 : 5 * 2 ** 20,
		omitBase: PLACES[place].needs === undefined,
		base: FIRST_FREE,
		extra: 0,
		// With many first pages the store grows over bytes that its caller has used before.
		first: pick(rand, [1, 64]),
		odd: 0
	};
	const author = new Author(rand, world, { sources: 0.2, drops: 0.25 });
	const script = [];
	for (let i = 0; i < 8; i++) {
		script.push(...author.run(1, 6));
		if (rand() < 0.2) script.push(...moveInFlush(rand, author));
		if (rand() > 0.4) continue;
		const into = pick(rand, ["same", "new", "later", "later"]);
		script.push(
			rand() < 0.4
				? { op: "fail", ops: author.aside(2), at: pick(rand, ["flush", "end"]) }
				: into === "later"
					? { op: "load", ops: later(rand, author) }
					: { op: "away", ops: author.aside(2), into }
		);
	}
	for (const { op, ops } of script) if (op === "away") fillBefore(rand, ops, 0.15);
	fillBefore(rand, script, 0.15);
	// The table is too small for some of these archetypes, so the store moves and no row changes.
	for (const op of script) if (op.op === "fill" && rand() < 0.3) op.left = -1 - op.left;
	return { world, script };
}

/** A store base that leaves `snug` bytes between the least store and the end of its page. */
function snugBase(lib, world) {
	const end = world.base + leastBytes(lib, world);
	return world.base + downTo(Math.max(0, upTo(end, PAGE) - end - world.snug), 16);
}

function runLimited(lib, { world, script }, stats) {
	if (!hasPlace(lib, world.place)) return;
	if (world.snug !== null && !world.omitBase) world = { ...world, base: snugBase(lib, world) };
	const [path] = world.paths;
	const where = `on ${world.place} with a limit of ${limitOf(lib, world)} bytes`;
	let w = null;
	try {
		w = open(lib, world, path, stats);
		if (w === null) return;
		w.inside();
		if (path === "host") runBeside(lib, w.spec, script, stats, w);
		else w.run(script);
		w.ecs.dispose();
		for (const place of w.places) place.check(null);
	} catch (err) {
		if (err instanceof Difference) err.message = `${where}, on the ${path} path, ${err.message}`;
		throw err;
	}
	stats.met[world.place] = (stats.met[world.place] ?? 0) + 1;
}

/** Memory that has more bytes than the limit from the start can be refused. */
function open(lib, world, path, stats) {
	const spec = { ...world, limit: limitOf(lib, world) };
	try {
		return new Limited(lib, spec, path, stats);
	} catch (err) {
		if (!(world.extra > 0) || err.category === undefined) throw err;
		stats.met["memory that is larger than the limit, refused"] =
			(stats.met["memory that is larger than the limit, refused"] ?? 0) + 1;
		return null;
	}
}

// ── the least memory that a world needs ─────────────────────────────────────
const LEAST = new WeakMap();

/** The least limit with which the engine makes this empty world, in bytes from the store
 * base. The engine says it, by a search over the limits. */
function leastBytes(lib, { capacity, entities, observed, float }) {
	const known = LEAST.get(lib) ?? new Map();
	LEAST.set(lib, known);
	const key = [capacity, entities, observed, float].join();
	if (known.has(key)) return known.get(key);
	const fits = (limit) => {
		try {
			const spec = { capacity, entities, observed, float, place: "heap", limit };
			new Limited(lib, spec, "host", newStats(true)).ecs.dispose();
			return true;
		} catch {
			return false;
		}
	};
	let [no, yes] = [16, 4 * 2 ** 20];
	if (!fits(yes)) throw new Error(`the engine makes no world with ${yes} bytes`);
	while (yes - no > 1) {
		const middle = (no + yes) >> 1;
		if (fits(middle)) yes = middle;
		else no = middle;
	}
	known.set(key, yes);
	return yes;
}

/** The limit in bytes from byte 0. `room` is what the world has past its start, in pages on
 * a wasm memory. A `close` limit counts it in bytes there too. */
export function limitOf(lib, world) {
	const { place, room, omitBase, base, close = false } = world;
	const { pages, base: own } = PLACES[place];
	const from = omitBase ? own : base;
	const least = from + leastBytes(lib, world);
	return pages && !close ? upTo(least, PAGE) + room * PAGE + (world.odd ?? 0) : least + room;
}

// ── a call that has room is not refused ─────────────────────────────────────
/** Measure the bytes that a history takes, and run it with three limits. With all of those
 * bytes no call is refused. With one step less the world can use its memory in another way,
 * but never past the limit. With less than its rows need, a call must be refused. */
function runFits(lib, { world, script }, stats) {
	const { place } = world;
	if (!hasPlace(lib, place)) return;
	const step = PLACES[place].pages && !PLACES[place].given ? PAGE : 1;
	const spec = { ...world, room: 0 };
	const least = limitOf(lib, spec);
	const start = (world.omitBase ? PLACES[place].base : world.base) + leastBytes(lib, world);
	const roomy = { ...spec, limit: 64 * 2 ** 20, place: METERS[place] ?? place };
	const free = new Limited(lib, roomy, "host", newStats(stats.dev));
	let most = 0;
	let rows = 0;
	const measure = () => {
		const { facts } = free;
		const live = [...facts.live.keys()].map((key) => strideOf(facts.dense(key), world.float));
		most = Math.max(most, free.ecs.columnStore.buffer.byteLength);
		rows = Math.max(
			rows,
			live.reduce((sum, bytes) => sum + bytes, 0)
		);
	};
	measure();
	for (const op of script) {
		if (op.op === "look") continue;
		free.do(op);
		measure();
	}
	free.ecs.dispose();
	const run = (limit) => {
		const w = new Limited(lib, { ...spec, limit }, "host", stats);
		let refused = 0;
		for (const op of script) if (op.op !== "look" && !w.do(op)) refused++;
		check(w);
		w.ecs.dispose();
		return refused;
	};
	const what = `on ${place}, a history that takes ${most} bytes`;
	if (run(most) > 0) differ("a refusal with room", `${what} was refused with a limit of ${most}`);
	stats.met["a limit that fits"]++;
	if (most - step >= least) {
		run(most - step);
		stats.met["a limit that is one step too small"]++;
	}
	const few = downTo(start + rows - 1, step);
	if (few < least || few >= most) return;
	if (run(few) === 0) {
		const full = `whose rows and start need ${start + rows}`;
		differ("a limit that is not held", `${what}, ${full}, was not refused with a limit of ${few}`);
	}
	stats.met["a limit that no layout can hold"]++;
}

/** The heap and a fixed buffer have all their bytes from the start, so they show no use.
 * The same history takes the same bytes on the shared backing. */
const METERS = {
	heap: "shared",
	fixedSabAllocator: "shared",
	"own allocator": "shared",
	"fixedSabAllocator with maxBytes": "shared"
};

/** Run a history with a limit that is one byte less than one of its calls needs. So each
 * case refuses a call at a chosen place, also a call that a random limit hardly ever meets. */
function runAimed(lib, { world, script, aim }, stats) {
	const { place } = world;
	const [path] = world.paths;
	const meter = { ...world, still: false, place: "shared", limit: 64 * 2 ** 20 };
	const free = new Limited(lib, meter, path, newStats(stats.dev));
	const bytes = () => free.ecs.columnStore.buffer.byteLength;
	const slots = () => free.ecs._store._entityAllocator.generations.length;
	const steps = [];
	for (const op of script) {
		const [before, had] = [bytes(), slots()];
		free.do(op.op === "look" ? { op: "settle" } : op);
		if (op.op === "fill" || bytes() === before) continue;
		const what = path === "host" ? (op.how === "bundle" ? "bundle" : op.op) : "flush";
		steps.push({ what, from: before, limit: bytes() - 1, slots: slots() > had });
	}
	free.ecs.dispose();
	if (steps.length === 0) return;
	// The rare calls get as many cases as the common ones. The rarest one needs entity slots.
	const slotted = steps.filter((step) => step.slots);
	const near = slotted.length > 0 && aim[2] < 0.5 ? slotted : steps;
	const whats = [...new Set(near.map(({ what }) => what))];
	const what = whats[Math.floor(aim[0] * whats.length)];
	const same = near.filter((step) => step.what === what);
	const { from: least, limit: most, slots: needsSlots } = same[Math.floor(aim[1] * same.length)];
	// A flush grows the store many times, and each of its commands must be refused in some case.
	const limit =
		path === "host" || aim[2] < 0.5 ? most : least + Math.floor(aim[3] * (most - least));
	const w = new Limited(lib, { ...world, limit }, path, stats);
	const { refusals } = stats;
	try {
		if (path === "host") runBeside(lib, w.spec, script, stats, w);
		else w.run(script);
		w.ecs.dispose();
		for (const one of w.places) one.check(null);
	} catch (err) {
		if (err instanceof Difference) {
			err.message = `on ${place} with a limit of ${limit} bytes, aimed at a ${what}, on the ${path} path, ${err.message}`;
		}
		throw err;
	}
	if (stats.refusals === refusals) return;
	stats.met[`a limit aimed at a ${what}`]++;
	if (needsSlots) stats.met[NEEDS_SLOTS]++;
}

const NEEDS_SLOTS = "a limit aimed at a call that needs entity slots";
const AIMS = ["spawn", "bundle", "many", "add", "drop", "batchAdd", "batchDrop", "load", "flush"];

function aimedCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x4cf5ad43) >>> 0);
	const moving = rand() < 0.4;
	const path = rand() < 0.6 ? "host" : rand() < 0.7 ? "commands" : "queue";
	const world = {
		paths: [path],
		place: pick(rand, ["heap", "shared", "fixedSabAllocator", "growableSabAllocator"]),
		moving,
		// A queue meets a worn slot between two of its commands, and nothing says what stays then.
		worn: moving && path !== "queue" && rand() < 0.5,
		grown: seed % 4 === 0,
		exact: true,
		rowless: false,
		float: false,
		observed: true,
		capacity: pick(rand, [2, 2, 4]),
		entities: 64,
		close: false,
		omitBase: true,
		base: 0,
		extra: 0,
		first: 1,
		odd: 0
	};
	world.reports = world.paths[0] === "host";
	const author = new Author(rand, world, { batches: 0.12, bundles: 0.12, leaves: 0.15 });
	const script = [];
	for (let i = 0; i < 10; i++) {
		script.push(...author.run(1, 5));
		if (rand() > 0.15) continue;
		const ops = moving ? later(rand, author) : author.run(3);
		script.push({ op: "load", ops }, { op: "look" });
	}
	script.forEach(rand() < 0.3 ? mix : unmix);
	if (world.reports) touchBefore(rand, script);
	if (moving) fillBefore(rand, script, 0.08);
	const aim = [rand(), rand(), rand(), rand()];
	if (path !== "host" && rand() < 0.4) {
		script.push(...author.line(3 + Math.floor(rand() * 8)));
		// Aim at one of the last calls that grow the store.
		aim[1] = 1 - aim[1] / 4;
	}
	return { world, script, aim };
}

// ── a wasm memory takes the bytes that the heap takes ───────────────────────
const LIKE_THE_HEAP = "a history that takes the same bytes on both";
const BESIDE_PAGES = "a store that grew behind pages that something else added";

function alikeCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x7f4a7c15) >>> 0);
	const names = ["growableSabAllocator", ...GROWING_PLACES];
	const place = names[(seed - 1) % names.length];
	const outside = PLACES[place].pages === true && rand() < 0.5;
	const world = {
		paths: [pick(rand, ["host", ...PATHS])],
		place,
		rowless: false,
		float: false,
		observed: rand() < 0.3,
		capacity: pick(rand, [2, 16, 1024]),
		entities: pick(rand, [64, 2048]),
		close: false,
		omitBase: PLACES[place].given !== true || rand() < 0.5,
		base: 16 * (1 + Math.floor(rand() * 9000)),
		extra: 0,
		first: pick(rand, [1, 3, 32]),
		odd: 0,
		moving: !outside && rand() < 0.3
	};
	if (PLACES[place].needs !== undefined) world.omitBase = false;
	const author = new Author(rand, world, { batches: 0.1 });
	const script = [];
	for (let i = 0; i < 8; i++) {
		script.push(...author.run(1));
		if (outside && rand() < 0.4) script.push({ op: "outside", pages: pick(rand, [1, 2, 5]) });
		if (outside || rand() > 0.2) continue;
		script.push(
			pick(rand, [
				{ op: "load", ops: author.aside(3) },
				{ op: "away", ops: author.aside(3), into: pick(rand, ["same", "new"]) },
				{ op: "fail", ops: author.aside(2), at: "flush" }
			])
		);
	}
	script.forEach(unmix);
	if (world.moving) fillBefore(rand, script, 0.1);
	return { world, script };
}

/** The end of the last column, counted from the store base. */
const endOf = ({ columnStore }) => columnStore.header.capacity;

/** Run a history on this place and on the heap. The shared backing takes the same bytes as the
 * heap, and its length shows how many. The two may differ only by the store base, by
 * the end of the last page, and by the pages that something else added. A step can leave the room
 * before such pages free, when what it needs is larger. */
function runAlike(lib, { world, script }, stats) {
	const { place } = world;
	if (!hasPlace(lib, place)) return;
	const [path] = world.paths;
	const { pages, base: own } = PLACES[place];
	const base = world.omitBase ? own : world.base;
	const where = `on ${place} with a store base of ${base}, on the ${path} path`;
	const roomy = { ...world, limit: base + 64 * 2 ** 20 };
	const heap = new Limited(
		lib,
		{ ...roomy, place: "shared", omitBase: true },
		path,
		newStats(true)
	);
	const w = new Limited(lib, roomy, path, stats);
	let ecs = null;
	let high = 0;
	let widest = 0;
	let most = 0;
	const compare = (what) => {
		const end = endOf(heap.ecs);
		// A new world starts in a new memory.
		const now = heap.ecs.columnStore.buffer.byteLength;
		widest = ecs === w.ecs ? Math.max(widest, now - high) : now;
		ecs = w.ecs;
		high = now;
		most = Math.max(most, high);
		const { foreign } = w.place;
		const others = foreign.reduce((sum, [from, to]) => sum + to - from, 0);
		const more = others + foreign.length * widest;
		const got = endOf(ecs);
		if (got > end + more) {
			const beside = foreign.length > 0 ? ` beside ${others} bytes of something else` : "";
			differ(
				"the bytes of a store",
				`${where}, after ${what} the store takes ${got} bytes${beside}, and ${end} on the heap`
			);
		}
		const { byteLength } = ecs.columnStore.buffer;
		const first = pages ? world.first * PAGE + others : 0;
		const need = base + high + more;
		const last = Math.max(first, pages ? upTo(need, PAGE) : need);
		if (byteLength > last) {
			differ(
				"the size of the memory",
				`${where}, after ${what} the memory has ${byteLength} bytes, and the world needs ${last}`
			);
		}
		if (foreign.some(([, to]) => to < base + got)) stats.met[BESIDE_PAGES]++;
	};
	compare("the start");
	for (const op of script) {
		if (op.op === "look") {
			for (const x of [w, heap]) x.do({ op: "settle" });
			check(w);
		} else for (const x of [w, heap]) x.do(op);
		compare(op.op === "look" ? "a flush" : showOp(op));
	}
	for (const x of [w, heap]) x.ecs.dispose();
	for (const one of w.places) one.check(null);
	// The bytes that a world had before a load into a new one are not in `most`.
	if (script.some(({ op, into }) => op === "outside" || into === "new")) return;
	const limit = base + most;
	const tight = new Limited(lib, { ...world, limit }, path, stats);
	const { refusals } = stats;
	for (const op of script) tight.do(op.op === "look" ? { op: "settle" } : op);
	tight.ecs.dispose();
	if (stats.refusals > refusals) {
		differ(
			"a refusal with room",
			`${where}, a history that takes ${most} bytes on the heap was refused with a limit of ${limit}`
		);
	}
	stats.met[LIKE_THE_HEAP]++;
}

// ── many entities, and worn out slots ───────────────────────────────────────
const FULL = "EID_MAX_INDEX_OVERFLOW";
/** An id that no world of this layer gives out. */
const NO_ID = 2 ** 31 - 1;

function crowdCase(seed) {
	const rand = rng(Math.imul(seed, 0x9e3779b1) >>> 0);
	const steps = Array.from({ length: 14 }, () =>
		rand() < 0.65
			? { op: "many", count: 100 + Math.floor(rand() * 1900), tagged: rand() < 0.5 }
			: { op: "despawn", share: pick(rand, [0.1, 0.5, 1]) }
	);
	const place = pick(rand, ["heap", "shared", "fixedSabAllocator", "growableSabAllocator"]);
	return { place, room: 2000 + Math.floor(rand() * 70_000), steps };
}

/** A small world with one component, its model, and the reads that compare the two. */
function crowd(lib, { place, room }, stats) {
	const at = openPlace(lib, place, { limit: leastBytes(lib, CROWD_WORLD) + room });
	const ecs = lib.ECS.create({
		deterministic: true,
		memory: { entities: 64, columnCapacity: 4, ...at.memory },
		onWarn: () => {},
		plugins: [lib.snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const T = ecs.registerComponent({}, { name: "T" });
	ecs.startup();
	const live = new Map();
	const look = (what) => {
		stats.checks++;
		at.check(ecs);
		if (ecs.entityCount !== live.size) {
			differ("entityCount", `${what} entityCount is ${ecs.entityCount}, want ${live.size}`);
		}
		for (const [id, x] of live) {
			if (ecs.isAlive(id) && ecs.getField(id, P, "x") === x) continue;
			differ("a live entity", `${what} the entity ${id} lost its value ${x}`);
		}
	};
	/** Run a call that can be refused with one of `codes`. A refusal changes nothing. */
	const refusal = (what, codes, call) => {
		const before = ecs.snapshots.stateHash();
		try {
			call();
			return null;
		} catch (err) {
			if (!codes.includes(err.category)) throw err;
			stats.refusals++;
			if (ecs.snapshots.stateHash() !== before) {
				differ("a refused call", `a refused ${what} changed the world`);
			}
			return err.category;
		}
	};
	const end = () => {
		ecs.dispose();
		at.check(null);
	};
	return { ecs, P, T, live, look, refusal, end };
}

function runCrowd(lib, made, stats) {
	const { ecs, P, T, live, look, refusal, end } = crowd(lib, made, stats);
	const given = new Set();
	const most = ecs.memoryPlan.entityIndexCapacity;
	let next = 1;
	for (const { op, count, share, tagged } of made.steps) {
		if (op === "despawn") {
			for (const id of [...live.keys()].slice(0, Math.ceil(live.size * share))) {
				ecs.despawn(id);
				live.delete(id);
			}
			look("after a despawn");
			continue;
		}
		const x = next++;
		const full = live.size + count > most;
		let ids = [];
		const code = refusal(`spawnMany of ${count}`, full ? [REFUSED, FULL] : [REFUSED], () => {
			// The second group has room for its rows when the world has no slot left.
			ids = ecs.spawnMany(ecs.template(P({ x }), ...(tagged ? [T] : [])), count);
		});
		if (code === null && full) {
			differ("a full world", `spawnMany gave ${count} more to ${live.size} of ${most} entities`);
		}
		if (code !== null) {
			stats.met[code === FULL ? "a world with no slot left" : "a crowd that was refused"]++;
		}
		for (const id of ids) {
			if (given.has(id)) differ("a new id", `the id ${id} was given out twice`);
			given.add(id);
			live.set(id, x);
		}
		stats.ops++;
		look(`after spawnMany of ${count}, ${code === null ? "taken," : "refused,"}`);
	}
	end();
}

const wornCase = (seed) => ({
	place: ["heap", "shared", "fixedSabAllocator"][(seed - 1) % 3],
	room: 400 * seed
});

/** Each slot is used up at some point, and the index has no room to grow. */
function runWorn(lib, made, stats) {
	const { ecs, P, live, look, refusal, end } = crowd(lib, made, stats);
	const old = [];
	for (let x = 0; x < 5; x++) live.set(ecs.spawnBundle(P({ x })), x);
	const template = ecs.template(P({ x: 1 }));
	const most = 9_000_000;
	let spawns = 0;
	try {
		for (; spawns < most; spawns++) {
			const id = ecs.spawn(template);
			if (spawns % 4099 === 0) old.push(id);
			ecs.despawn(id);
		}
	} catch (err) {
		if (err.category !== FULL) throw err;
	}
	if (spawns === most) throw new Divergence("the worn limits [ecs]: no slot ran out");
	stats.met["a world with only worn slots"]++;
	const alive = old.find((id) => ecs.isAlive(id));
	if (alive !== undefined) differ("isAlive", `the dead entity ${alive} is alive again`);
	for (const what of ["spawn", "spawn again"]) {
		if (refusal(what, [FULL], () => ecs.spawn(template)) === null) {
			differ("a worn world", `a ${what} worked after ${spawns} spawns had used up the slots`);
		}
		look(`after a refused ${what}`);
	}
	const bytes = ecs.snapshots.capture();
	const [first] = live.keys();
	ecs.despawn(first);
	ecs.snapshots.restore(bytes);
	look("after a load");
	end();
}

const CROWD_WORLD = { capacity: 4, entities: 64, observed: false, float: false };

// ── a limit that no store can use ───────────────────────────────────────────
const GIB = 2 ** 30;

/** The seed walks the places, so a few seeds reach each of them. */
function hugeCase(seed) {
	const rand = rng(Math.imul(seed, 0x9e3779b1) >>> 0);
	const places = ["heap", "shared", "own allocator", "own wasm", "maximumPages"];
	const place = places[(seed - 1) % places.length];
	const wide = [MOST_BYTES + PAGE, 3 * GIB, 4 * GIB];
	if (place !== "maximumPages") wide.push(6 * GIB, 2 ** 40, Number.MAX_SAFE_INTEGER);
	return { place, limit: pick(rand, wide) };
}

/** The options of a world with a limit that is far larger than its use. */
function hugeMemory(place, limit) {
	switch (place) {
		case "heap":
			return { maxBytes: limit };
		case "shared":
			return { backing: "shared", maxBytes: limit };
		case "own allocator": {
			const store = new SharedArrayBuffer(4 * 2 ** 20);
			const allocator = Object.assign(() => store, { isInPlace: true, reservedAtCap: true });
			return { backing: { allocator }, maxBytes: limit };
		}
		case "own wasm": {
			const memory = new WebAssembly.Memory({ initial: 1, maximum: 256, shared: true });
			return { backing: { wasm: { memory } }, maxBytes: limit };
		}
		case "maximumPages":
			return { backing: { wasm: { initialPages: 1, maximumPages: limit / PAGE } } };
	}
}

function openHuge(lib, memory) {
	try {
		const ecs = lib.ECS.create({ memory: { columnCapacity: 4, entities: 64, ...memory } });
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		ecs.startup();
		const id = ecs.spawnBundle(P({ x: 7 }));
		if (ecs.getField(id, P, "x") !== 7) differ("a huge world", "a new entity lost its value");
		return { ecs, error: null };
	} catch (error) {
		if (error instanceof Difference) throw error;
		return { ecs: null, error };
	}
}

const said = (error) =>
	error === null ? "made the world" : `threw ${error.category ?? error.name}: ${error.message}`;

function runHuge(lib, { place, limit }, stats) {
	stats.checks++;
	const { ecs, error } = openHuge(lib, hugeMemory(place, limit));
	ecs?.dispose();
	const what = place === "maximumPages" ? `${limit / PAGE} maximumPages` : `a maxBytes of ${limit}`;
	if (error?.category !== "INVALID_MEMORY_OPTIONS") {
		const on = place === "maximumPages" ? "engine wasm" : place;
		differ(
			"a limit that no store can use",
			`${what} on ${on} ${said(error)}, want INVALID_MEMORY_OPTIONS`
		);
	}
	const unit = place === "maximumPages" ? PAGE : 1;
	const named = [...error.message.matchAll(/\d[\d_,]*/g)]
		.map(([text]) => Number(text.replace(/[_,]/g, "")) * unit)
		.filter((n) => n > MOST_BYTES / 2 && n !== limit);
	const works = named.find((n) => {
		const first = openHuge(lib, hugeMemory(place, n));
		first.ecs?.dispose();
		const second = openHuge(lib, hugeMemory(place, n + PAGE));
		second.ecs?.dispose();
		return first.error === null && second.error !== null;
	});
	if (works === undefined) {
		differ(
			"the largest limit",
			`the refusal of ${what} names no largest value that works: ${error.message}`
		);
	}
	stats.met["a huge limit that was refused"]++;
}

/** Fill a world with large columns until it refuses one. Nothing writes the rows, so the
 * pages stay with the system. */
function fill(ecs, kind, where, stats) {
	stats.checks++;
	const before = ecs.entityCount;
	const held = [];
	let refusal = null;
	for (let i = 0; refusal === null && i < 64; i++) {
		const def = ecs.registerComponent({ x: "i32" }, { name: `C${i}` });
		try {
			held.push([ecs.spawnBundle(def({ x: i })), def, i]);
		} catch (err) {
			refusal = err;
		}
	}
	if (refusal?.category !== REFUSED)
		differ(kind, `${where}, column ${held.length} ${said(refusal)}`);
	if (ecs.entityCount !== before + held.length) {
		differ(kind, `${where}, a refused spawn changed entityCount`);
	}
	for (const [id, def, x] of held) {
		if (ecs.getField(id, def, "x") !== x) differ(kind, `${where}, a live entity lost its value`);
	}
	return ecs.columnStore.buffer.byteLength;
}

function runBrink(lib, { place, limit, capacity }, stats) {
	const { ecs, error } = openHuge(lib, { ...hugeMemory(place, limit), columnCapacity: capacity });
	const where = `with a limit of ${limit} on ${place}`;
	if (error !== null) differ("a world near 2 GiB", `${where}, the engine ${said(error)}`);
	fill(ecs, "a world near 2 GiB", where, stats);
	stats.met["a world that reached its limit near 2 GiB"]++;
	ecs.dispose();
}

const COUNTED = "a world for a number of entities that took all of them";
const THIN = "a world for many entities that took many archetypes with one entity";
const MIDDLE = "a world for many entities that took many archetypes that outgrew their first rows";
const FIRST_ROWS = 1024;

/** `full` holds the number that it was made for. `thin` and `middle` hold less, in many more
 * archetypes than the engine expects, with one entity in each or just too many for the first rows. */
function countedCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x52dce729) >>> 0);
	const shape = pick(rand, ["full", "full", "thin", "middle"]);
	const between = (low, high) => Math.floor(2 ** (low + rand() * (high - low)));
	const entities = shape === "full" ? between(6, 15) : between(17, 20);
	const kinds = shape === "full" ? between(0, 6) : shape === "thin" ? between(7, 9) : between(6, 8);
	return {
		shape,
		memory: {
			entities,
			backing: pick(rand, ["heap", "shared"]),
			...(rand() < (shape === "middle" ? 0.8 : 0.4) ? { archetypes: between(0, 7) } : {})
		},
		/** The `f64` fields of each component. */
		widths: Array.from({ length: between(0, 2.6) }, () => between(0, shape === "middle" ? 3 : 5)),
		kinds,
		how: pick(rand, ["each", "many"])
	};
}

/** The number of entities gives rows for that many entities at most, before it rounds up to a
 * power of two, and it gives them to the archetypes that outgrow their first rows. */
function checkRows(ecs, shape, { entities, archetypes = 8 }, counts, what, kind) {
	const plain = (rows) => 2 ** Math.ceil(Math.log2(Math.max(rows, FIRST_ROWS)));
	const columns = [...ecs.columnStore.archetypes.values()].filter(
		(a) => a.columnsInOrder.length > 0
	);
	const kept = columns.reduce((n, a) => n + a.rowCapacity, 0);
	// A flush can leave empty archetypes on the way to the one it needs.
	const empty = (columns.length - counts.length) * FIRST_ROWS;
	const more = kept - empty - counts.reduce((n, count) => n + plain(count), 0);
	const most = 2 * (entities + archetypes);
	if (more > most)
		differ(kind, `${what} keeps ${more} rows that no entity needs, and ${most} is the most`);
	if (shape !== "middle") return;
	const share = entities / archetypes;
	const shared = columns.filter((a) => a.rowCapacity >= share).length;
	const due = share > 2 * FIRST_ROWS ? Math.min(archetypes, counts.length) : counts.length;
	if (shared !== due) differ(kind, `${what} gave ${shared} archetypes their share, and not ${due}`);
}

/** The caller says how many entities a world gets, and it must take them, however wide they are
 * and in however many archetypes. */
function runCounted(lib, { shape, memory, widths, kinds, how }, stats) {
	stats.checks++;
	const total =
		shape === "full" ? memory.entities : shape === "thin" ? kinds : kinds * (FIRST_ROWS + 1);
	const kind = "a world for a number of entities";
	const what = `a ${memory.backing} world for ${memory.entities} entities, with ${total} of them in ${kinds} archetypes,`;
	const ecs = lib.ECS.create({ memory });
	try {
		const { capBytes } = ecs.memoryPlan;
		if (capBytes !== MOST_BYTES) differ(kind, `${what} has a limit of ${capBytes} bytes`);
		const parts = widths.map((width, i) =>
			ecs.registerComponent(
				Object.fromEntries(Array.from({ length: width }, (_, f) => [`f${f}`, "f64"])),
				{ name: `W${i}` }
			)
		);
		const tags = Array.from({ length: 9 }, (_, i) => ecs.registerTag({ name: `T${i}` }));
		const bundleOf = (k) => [
			...parts.map((def) => def({ f0: k + 0.5 })),
			...tags.filter((_, i) => k & (1 << i))
		];
		const flushes = shape === "middle" && how === "many";
		const counts = Array.from(
			{ length: kinds },
			(_, k) => Math.floor(total / kinds) + (k < total % kinds ? 1 : 0)
		);
		for (let k = 0; k < kinds; k++) {
			const count = counts[k];
			const bundle = bundleOf(k);
			const together = shape === "middle" ? FIRST_ROWS : how === "many" ? count : 0;
			if (together > 0) ecs.spawnMany(ecs.template(...bundle), together);
			for (let i = together; i < count && !flushes; i++) ecs.spawnBundle(...bundle);
		}
		if (flushes) {
			// The largest first, because it passes through archetypes that are all full.
			const fn = (ctx) => {
				for (let k = kinds - 1; k >= 0; k--) ctx.commands.spawn(...bundleOf(k));
			};
			const system = { name: "spawner", reads: [], writes: [], exclusive: true, fn };
			ecs.addSystems(lib.SCHEDULE.UPDATE, ecs.registerSystem(system));
			ecs.startup();
			ecs.update(1 / 60);
		}
		const got = ecs.query(parts[0]).entityCount;
		if (got !== total) differ(kind, `${what} holds ${got} of them`);
		checkRows(ecs, shape, memory, counts, what, kind);
		stats.met[shape === "full" ? COUNTED : shape === "thin" ? THIN : MIDDLE]++;
	} catch (error) {
		if (error instanceof Difference) throw error;
		differ(kind, `${what} ${said(error)}`);
	} finally {
		ecs.dispose();
	}
}

const HOLDS = "a world for a number of entities that took them under a tight limit";
const SPARES = "a world for more entities than its limit can hold";

/** `holds` gets a limit with room for its rows, for the first rows that it outgrew and for a
 * little more. `spares` gets one that its rows can't fit in, and fills one archetype up to its
 * share. More archetypes can hold less there, because the first shares take the room. */
function tightCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x1b56c4e9) >>> 0);
	const shape = pick(rand, ["holds", "spares"]);
	const how = pick(rand, ["spawn", "spawn", "adds in a flush"]);
	return {
		shape,
		how,
		entities: Math.floor(2 ** (12 + rand() * 5)),
		archetypes: pick(rand, [1, 1, 2, 3]),
		fields: 1 + Math.floor(rand() * 8),
		backing: pick(rand, ["heap", "shared"]),
		part: 0.1 + rand() * 0.8,
		step: pick(rand, how === "spawn" ? [1, 1, 700, 4999] : [300, 700, 4999])
	};
}

function runTight(lib, made, stats) {
	const { shape, entities, archetypes, fields, backing, part, step, how } = made;
	stats.checks++;
	const kind = "a world for a number of entities under a tight limit";
	const rowBytes = fields * 8;
	const slots = (memory) => {
		const { entityIndexCapacity } = lib.ECS.create({ memory }).memoryPlan;
		return entityIndexCapacity * SLOT_BYTES;
	};
	/** How many entities a world takes, `step` at a time and in turn to each archetype. Each one
	 * gets no more than its share, because a column that outgrows that doubles. */
	const reach = (memory, total) => {
		const plain = memory.entities === undefined;
		let ecs = null;
		let P = null;
		let refusal = null;
		try {
			ecs = lib.ECS.create({ memory: { backing, ...memory } });
			P = ecs.registerComponent(
				Object.fromEntries(Array.from({ length: fields }, (_, f) => [`f${f}`, "f64"])),
				{ name: "P" }
			);
			const tags = [0, 1].map((i) => ecs.registerTag({ name: `T${i}` }));
			const bundles = Array.from({ length: used }, (_, k) => [
				P({ f0: k }),
				...tags.filter((_tag, i) => (k & (1 << i)) !== 0)
			]);
			const templates = bundles.map((bundle) => ecs.template(...bundle));
			let waiting = [];
			const fn = (ctx) => {
				for (const [id, bundle] of waiting) ctx.commands.add(id, ...bundle);
			};
			ecs.addSystems(
				lib.SCHEDULE.UPDATE,
				ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn })
			);
			ecs.startup();
			const held = templates.map(() => 0);
			// The first archetype comes last, because an add in a flush passes through it.
			for (let left = total, k = used - 1; left > 0; k = (k + used - 1) % used) {
				const count = Math.min(step, left, share - held[k]);
				held[k] += count;
				if (how !== "spawn") {
					waiting = Array.from({ length: count }, () => [ecs.spawn(), bundles[k]]);
					ecs.update(0);
				} else if (count === 1) ecs.spawn(templates[k]);
				else if (count > 0) ecs.spawnMany(templates[k], count);
				left -= count;
			}
		} catch (error) {
			// A world that names no number can have too few slots, or no room for its first rows.
			const small = plain && (P === null || error.category === "EID_MAX_INDEX_OVERFLOW");
			if (error.category !== REFUSED && !small) differ(kind, `a spawn ${said(error)}`);
			refusal = error;
		}
		const got = P === null ? 0 : ecs.query(P).entityCount;
		ecs?.dispose();
		return { got, refusal };
	};
	const expects = { entities, archetypes };
	const share = Math.ceil(entities / archetypes);
	const used = shape === "holds" ? archetypes : 1;
	const what = `${entities} entities of ${rowBytes} bytes in ${archetypes} archetypes, ${step} at a time by ${how},`;
	const least = slots(expects) + archetypes * (share + 2 * FIRST_ROWS) * rowBytes;
	if (shape === "holds") {
		// The rings and the header of a store take more than one page.
		const maxBytes = upTo(least, PAGE) + 2 * PAGE;
		const { got, refusal } = reach({ ...expects, maxBytes }, entities);
		if (got !== entities) differ(kind, `${what} under ${maxBytes} bytes: ${got}, ${said(refusal)}`);
		stats.met[HOLDS]++;
		return;
	}
	const first = archetypes * FIRST_ROWS;
	const limit = upTo(slots(expects) + (first + share * part) * rowBytes, PAGE) + PAGE;
	// The number also makes the slot index larger, so the other world gets a lower limit.
	const room = limit - slots(expects);
	let without = { maxBytes: limit };
	while (without.maxBytes - slots(without) > room) without = { maxBytes: without.maxBytes - PAGE };
	const plain = reach(without, share).got;
	const named = reach({ ...expects, maxBytes: limit }, share).got;
	if (named < plain) {
		differ(kind, `${what} under ${limit} bytes: ${named}, and ${plain} in a world with no number`);
	}
	if (named < share) stats.met[SPARES]++;
}

function brinkCase(seed) {
	const rand = rng(Math.imul(seed, 0x9e3779b1) >>> 0);
	return {
		place: pick(rand, ["heap", "shared"]),
		limit: MOST_BYTES - PAGE * pick(rand, [1, 2, 1000, 4000]),
		capacity: 2 ** pick(rand, [25, 26])
	};
}

// ── a world that names no limit ─────────────────────────────────────────────
/** The options with no limit, and with one of the caller. An allocator of the caller holds its
 * own limit, so the plan of the world can leave it out. */
const UNNAMED = {
	heap: { none: () => ({}), given: (lib, maxBytes) => ({ maxBytes }) },
	shared: {
		none: () => ({ backing: "shared" }),
		given: (lib, maxBytes) => ({ backing: "shared", maxBytes })
	},
	fixedSabAllocator: {
		own: true,
		none: (lib) => ({ backing: { allocator: lib.fixedSabAllocator() } }),
		given: (lib, bytes) => ({ backing: { allocator: lib.fixedSabAllocator(bytes) } })
	},
	growableSabAllocator: {
		own: true,
		none: (lib) => ({ backing: { allocator: lib.growableSabAllocator() } }),
		given: (lib, bytes) => ({ backing: { allocator: lib.growableSabAllocator(bytes) } })
	}
};
const FULL_LIMIT = "a world with the largest limit";
const LOWER_LIMIT = "a world with a lower limit, because the runtime gave less";
const KEPT_LIMIT = "a limit of the caller that stayed";
const NO_WORLD = "a limit of the caller that the runtime refused";
const STARVED = "a runtime with no room for a world";
/** The most tries that a world needs to find the size that its runtime gives. */
const FEW_TRIES = 1000;
/** A runtime that gives less than this has no room for a world. */
const LEAST_RUNTIME = 2 ** 26;

function defaultsCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x1b873593) >>> 0);
	const places = Object.keys(UNNAMED);
	const place = places[(seed - 1) % places.length];
	const some = () => Math.floor(2 ** (26 + rand() * 5));
	const kind = pick(rand, ["all", "all", "one", "one", "one", "together", "together", "nothing"]);
	return {
		place,
		/** The most bytes of one buffer, and of all the buffers that worlds hold. */
		most: kind === "one" ? some() : kind === "nothing" ? 1000 : Infinity,
		together: kind === "together" ? some() + some() : Infinity,
		worlds: kind === "together" ? 3 : 1,
		given: rand() < 0.3 ? some() : null,
		base: rand() < 0.3 ? 16 * Math.floor(rand() * 9000) : undefined,
		filled: rand() < 0.8,
		// A count of entities sets no limit in bytes.
		entities: rand() < 0.3 ? Math.floor(2 ** (rand() * 20)) : undefined
	};
}

function runDefaults(lib, { place, most, together, worlds, given, base, filled, entities }, stats) {
	const held = [];
	let left = together;
	try {
		for (let i = 0; i < worlds; i++) {
			const gives = Math.min(most, left);
			if (worlds > 1 && gives < LEAST_RUNTIME) break;
			stats.checks++;
			inRuntime(gives, (refused) => {
				const ecs = openDefault(
					lib,
					{ place, gives, given, base, filled, entities },
					refused,
					stats
				);
				if (ecs === null) return;
				held.push(ecs);
				left -= reservedBy(ecs);
			});
		}
	} finally {
		for (const ecs of held) ecs.dispose();
	}
}

const reservedBy = ({ columnStore: { buffer } }) => buffer.maxByteLength ?? buffer.byteLength;

/** Make one world, and fill it until it refuses a column. */
function openDefault(lib, { place, gives, given, base, filled, entities }, refused, stats) {
	const kind = "a world with no limit";
	const { own = false, none, given: withLimit } = UNNAMED[place];
	const runtime = gives === Infinity ? "" : `, in a runtime that gives ${gives} bytes at a time`;
	const where = `on ${place} with ${given === null ? "no limit" : `a limit of ${given}`}${runtime}`;
	const rows = 2 ** Math.floor(Math.log2(Math.min(gives, given ?? Infinity, MOST_BYTES) / 32));
	let ecs = null;
	let error = null;
	try {
		const memory = given === null ? none(lib) : withLimit(lib, given);
		if (base !== undefined) memory.storeBase = base;
		if (entities !== undefined) memory.entities = entities;
		if (filled) memory.columnCapacity = rows;
		ecs = lib.ECS.create(Object.keys(memory).length > 0 ? { memory } : undefined);
	} catch (err) {
		error = err;
	}
	if (refused() > FEW_TRIES)
		differ(kind, `${where}, the world asked for memory ${refused()} times`);
	const starved = gives < LEAST_RUNTIME;
	if (starved || given > gives) {
		if (error !== null) {
			stats.met[starved ? STARVED : NO_WORLD]++;
			return null;
		}
		const { capBytes } = ecs.memoryPlan;
		ecs.dispose();
		differ(kind, `${where}, the engine made a world with a limit of ${capBytes}, want an error`);
	}
	if (error !== null) differ(kind, `${where}, the engine ${said(error)}`);
	try {
		const { capBytes } = ecs.memoryPlan;
		const holds = reservedBy(ecs);
		if (capBytes === null && !own) differ(kind, `${where}, memoryPlan.capBytes is null`);
		if (capBytes !== null && capBytes > holds) {
			differ(kind, `${where}, capBytes is ${capBytes}, and its memory ends at ${holds}`);
		}
		const limit = capBytes ?? holds;
		const want = given ?? (gives >= MOST_BYTES ? MOST_BYTES : null);
		if (want !== null && limit !== want)
			differ(kind, `${where}, the limit is ${limit}, want ${want}`);
		if (limit > gives) differ(kind, `${where}, the limit is ${limit}`);
		if (want === null && limit < gives / 4) {
			differ(kind, `${where}, the limit is ${limit}, and the runtime gives four times as much`);
		}
		if (filled) fillTo(ecs, limit, 4 * rows, where, kind);
		stats.met[given !== null ? KEPT_LIMIT : want === null ? LOWER_LIMIT : FULL_LIMIT]++;
		return ecs;
	} catch (err) {
		ecs.dispose();
		throw err;
	}
}

/** Take columns of `bytes` until the world refuses one. It must have no room for that one. */
function fillTo(ecs, limit, bytes, where, kind) {
	const end = () => ecs.columnStore.storeBase + ecs.columnStore.header.capacity;
	for (let i = 0; ; i++) {
		const def = ecs.registerComponent({ x: "i32" }, { name: `C${i}` });
		const before = end();
		try {
			ecs.spawnBundle(def({ x: i }));
		} catch (err) {
			if (err?.category !== REFUSED) differ(kind, `${where}, column ${i} ${said(err)}`);
			if (before + bytes + 8 <= limit) {
				const room = limit - before;
				differ(
					kind,
					`${where}, a column of ${bytes} bytes was refused, and the limit leaves ${room}`
				);
			}
			return;
		}
		if (end() > limit)
			differ(kind, `${where}, the store ends at ${end()}, past its limit of ${limit}`);
	}
}

// ── byte 0 of a wasm memory ─────────────────────────────────────────────────
const ZERO_WAYS = {
	"wasmMemoryAllocator with no store base": {
		needs: "wasmMemoryAllocator",
		memory: (lib, store) => ({ backing: { allocator: lib.wasmMemoryAllocator(store) } })
	},
	"wasmMemoryAllocator with a store base of 0": {
		needs: "wasmMemoryAllocator",
		memory: (lib, store) => ({
			backing: { allocator: lib.wasmMemoryAllocator(store) },
			storeBase: 0
		})
	},
	"wasm.memory with no store base": {
		memory: (lib, store) => ({ backing: { wasm: { memory: store } } })
	},
	"wasm.memory with a store base of 0": {
		memory: (lib, store) => ({ backing: { wasm: { memory: store } }, storeBase: 0 })
	},
	"wasmMemoryAllocator with a store base": {
		needs: "wasmMemoryAllocator",
		base: FIRST_FREE,
		memory: (lib, store) => ({
			backing: { allocator: lib.wasmMemoryAllocator(store) },
			storeBase: FIRST_FREE
		})
	}
};

function zeroCase(seed) {
	const rand = rng(Math.imul(seed, 0x9e3779b1) >>> 0);
	const ways = Object.keys(ZERO_WAYS);
	return {
		way: ways[(seed - 1) % ways.length],
		initial: pick(rand, [1, 4, 40]),
		spawns: 1 + Math.floor(rand() * 60),
		capacity: pick(rand, [2, 4, 16])
	};
}

/** No world may start at byte 0 of a `WebAssembly.Memory`. A module holds a null pointer,
 * its static data and its stack there. */
function runZero(lib, { way, initial, spawns, capacity }, stats) {
	const { needs, memory, base = 1 } = ZERO_WAYS[way];
	stats.checks++;
	if (needs !== undefined && lib[needs] === undefined) return;
	const store = new WebAssembly.Memory({ initial, maximum: 512, shared: true });
	const bytes = () => new Uint8Array(store.buffer, 0, base);
	bytes().fill(0xa5);
	let ecs = null;
	try {
		ecs = lib.ECS.create({
			memory: { entities: 64, columnCapacity: capacity, ...memory(lib, store) }
		});
	} catch (err) {
		if (err.category === undefined) throw err;
		stats.met["a store base that was refused"]++;
		return;
	}
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	ecs.startup();
	for (let i = 0; i < spawns; i++) ecs.spawnBundle(P({ x: i }));
	const at = bytes().findIndex((b) => b !== 0xa5);
	ecs.dispose();
	if (at < 0) {
		stats.met["a world that left byte 0 alone"]++;
		return;
	}
	differ(
		"byte 0 of a wasm memory",
		`${way} put the world at byte 0 of the memory, and it changed byte ${at} with no error`
	);
}

// ── the families ────────────────────────────────────────────────────────────
const ENGINE_PLACES = Object.keys(PLACES).filter((name) => !PLACES[name].given);
const GIVEN_PLACES = Object.keys(PLACES).filter((name) => PLACES[name].given);
/** The places on a `WebAssembly.Memory`. A module that gets it can grow it. */
const GROWING_PLACES = [
	"own wasm with no maxBytes",
	"engine wasm",
	"own wasm",
	"wasmMemoryAllocator"
];

/** Only the `mixed` family removes dense and sparse components in one call. */
function mix(op) {
	for (const inner of op.ops ?? []) mix(inner);
	if (op.op === "drop") op.names = [...new Set([...op.names, "S", "R", "Q"])];
}

export function unmix(op) {
	for (const inner of op.ops ?? []) unmix(inner);
	if (op.op !== "drop" || op.names.every(isSparse)) return;
	op.names = op.names.filter((name) => !isSparse(name));
}

function limitedCase(family, seed) {
	const salt = Math.imul(Object.keys(LIMIT_FAMILIES).indexOf(family) + 1, 0x85ebca6b);
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ salt) >>> 0);
	const grown = family === "grown";
	const given = grown || family === "given";
	const names =
		family === "fits"
			? [...ENGINE_PLACES, ...GIVEN_PLACES]
			: grown
				? GROWING_PLACES
				: given
					? GIVEN_PLACES
					: ENGINE_PLACES;
	const place = names[(seed - 1) % names.length];
	const { pages } = PLACES[place];
	const path = ["fits", "exact", "mixed", "loads"].includes(family)
		? "host"
		: pick(rand, ["host", ...PATHS]);
	const snug = grown && rand() < 0.5 ? Math.floor(rand() * 800) : null;
	const capacity = pick(rand, snug !== null ? [2, 4] : grown ? [16, 256, 1024] : [2, 4, 16]);
	// Only `maxBytes` can end a wasm memory inside a page.
	const close = pages === true && PLACES[place].given === true && rand() < 0.4;
	const world = {
		paths: [path],
		place,
		rowless: false,
		float: !["fits", "exact", "loads"].includes(family) && rand() < 0.15,
		observed: rand() < 0.3,
		capacity,
		entities: pick(rand, [64, 1000, 2048]),
		close,
		room:
			pages && !close
				? pick(rand, grown ? [0, 1, 2, 8, 30] : [0, 1, 2, 4, 8, 14])
				: Math.floor(rand() ** 2 * 6000),
		omitBase: !given || (PLACES[place].needs === undefined && rand() < 0.5),
		base: 16 * (1 + Math.floor(rand() * 9000)),
		extra: given && rand() < 0.3 ? 1 + Math.floor(rand() * 4) : 0,
		first: pick(rand, [1, 3, 64]),
		moving: grown && capacity <= 16 && rand() < 0.3,
		odd: given && rand() < 0.5 ? Math.floor(rand() * PAGE) : 0,
		/** With `snug` the store base leaves this many bytes in the first pages. */
		snug,
		/** The calls whose refusal must leave the bytes of the save alone. */
		exact: family === "exact" || (family === "loads" && "load")
	};
	const author = new Author(rand, world, family === "exact" ? { batches: 0.25 } : {});
	const script = [];
	for (let i = 0; i < (family === "fits" ? 6 : 14); i++) {
		script.push(...author.run(1));
		if (family === "loads") {
			if (rand() < 0.4) script.push({ op: "load", ops: author.aside(2 + Math.floor(rand() * 8)) });
			continue;
		}
		if (family === "fits" || rand() > 0.25) continue;
		script.push(
			!world.float && rand() < 0.6
				? { op: "away", ops: author.aside(3), into: pick(rand, ["same", "new"]) }
				: { op: "fail", ops: author.aside(2), at: pick(rand, ["flush", "end"]) }
		);
	}
	if (world.float) {
		for (let i = script.length - 1; i >= 0; i--) if (script[i].op === "fail") script.splice(i, 1);
	}
	script.forEach(family === "mixed" ? mix : unmix);
	if (path === "host" && ["refused", "mixed", "given"].includes(family) && rand() < 0.5) {
		world.reports = world.observed = true;
		touchBefore(rand, script);
	}
	if (grown) {
		// A frame that grows the columns and rolls back, after the pages came.
		for (let n = world.float ? 2 : 0; n < 2; n++) {
			const ops = author.aside(0, () => author.crowd(80));
			script.push(...author.crowd(10 + Math.floor(rand() * 40)));
			script.push({ op: "fail", ops, at: "flush" }, { op: "look" });
		}
		const lists = [
			script,
			script,
			...script.flatMap(({ ops }) => (ops === undefined ? [] : [ops]))
		];
		for (const list of lists) {
			if (rand() < 0.2) continue;
			const at = Math.floor(rand() * (list.length + 1));
			// The larger number takes most of the memory that is left.
			list.splice(at, 0, { op: "outside", pages: pick(rand, [1, 2, 3, 64]) });
		}
		// The next columns are then behind the pages, with a small rest of room before them.
		if (snug !== null) script.unshift({ op: "outside", pages: pick(rand, [1, 2, 3]) });
		if (world.moving) {
			// A new world lays out the save in its own way, and that can take more room.
			for (const op of script) if (op.op === "away") op.into = "same";
			fillBefore(rand, script, 0.15);
		}
	}
	return { world, script };
}

const REFUSALS = ["spawn", "many", "add", "drop", "batchAdd", "flush", "host command", "transact"];

export const LIMIT_FAMILIES = {
	refused: {
		seeds: 400,
		needs: [...REFUSALS, REPORTED, ...ENGINE_PLACES],
		make: (seed) => limitedCase("refused", seed),
		run: runLimited
	},
	exact: {
		seeds: 100,
		needs: ["spawn", "add"],
		make: (seed) => limitedCase("exact", seed),
		run: runLimited
	},
	loads: {
		seeds: 80,
		needs: ["load", "a load that had room"],
		make: (seed) => limitedCase("loads", seed),
		run: runLimited
	},
	mixed: {
		seeds: 100,
		needs: ["drop", REPORTED],
		make: (seed) => limitedCase("mixed", seed),
		run: runLimited
	},
	given: {
		seeds: 300,
		needs: ["spawn", "add", ...GIVEN_PLACES.filter((name) => PLACES[name].needs === undefined)],
		make: (seed) => limitedCase("given", seed),
		run: runLimited
	},
	grown: {
		seeds: 200,
		needs: [
			"pages that something else added",
			"a call that worked beside them",
			"a refusal beside them",
			"a store that moved in an immediate call",
			"own wasm",
			"own wasm with no maxBytes",
			"engine wasm"
		],
		make: (seed) => limitedCase("grown", seed),
		run: runLimited
	},
	fits: {
		seeds: 80,
		needs: [
			"a limit that fits",
			"a limit that is one step too small",
			"a limit that no layout can hold"
		],
		make: (seed) => limitedCase("fits", seed),
		run: runFits
	},
	crowd: {
		seeds: 150,
		needs: ["a crowd that was refused", "a world with no slot left"],
		make: crowdCase,
		run: runCrowd
	},
	worn: {
		seeds: 2,
		needs: ["a world with only worn slots"],
		make: wornCase,
		run: runWorn
	},
	huge: {
		seeds: 25,
		needs: ["a huge limit that was refused"],
		make: hugeCase,
		run: runHuge
	},
	counted: {
		seeds: 120,
		needs: [COUNTED, THIN, MIDDLE],
		make: countedCase,
		run: runCounted
	},
	tight: {
		seeds: 80,
		needs: [HOLDS, SPARES],
		make: tightCase,
		run: runTight
	},
	defaults: {
		seeds: 160,
		needs: [FULL_LIMIT, LOWER_LIMIT, KEPT_LIMIT, NO_WORLD, STARVED],
		make: defaultsCase,
		run: runDefaults
	},
	brink: {
		seeds: 6,
		needs: ["a world that reached its limit near 2 GiB"],
		make: brinkCase,
		run: runBrink
	},
	zero: {
		seeds: 20,
		needs: ["a store base that was refused", "a world that left byte 0 alone"],
		make: zeroCase,
		run: runZero
	},
	aimed: {
		seeds: 240,
		needs: [
			...AIMS.map((what) => `a limit aimed at a ${what}`),
			NEEDS_SLOTS,
			REPORTED,
			...["spawn", "add", "add of many components", "drop"].map(
				(what) => `a refused ${what} in a flush`
			)
		],
		make: aimedCase,
		run: runAimed
	},
	alike: {
		seeds: 120,
		needs: [LIKE_THE_HEAP, BESIDE_PAGES],
		make: alikeCase,
		run: runAlike
	},
	moved: {
		seeds: 240,
		needs: [
			"a store that moved in a flush",
			"a store that moved in an immediate call",
			"a store that moved in a template",
			"a store that moved in a load",
			"a store that moved in a frame that threw",
			INDEX_MOVED,
			...ENGINE_PLACES,
			...GIVEN_PLACES.filter((name) => PLACES[name].needs === undefined)
		],
		make: movedCase,
		run: runMoved
	}
};

const newStats = (dev) => ({
	dev,
	cases: 0,
	checks: 0,
	ops: 0,
	refusals: 0,
	met: Object.fromEntries(
		[
			"a view of the same entity",
			"a view of another entity",
			"a sparse view",
			"a view of a disabled entity",
			"a load into the same world",
			"a load into a new world",
			"a rollback",
			"a disabled entity with no row",
			...Object.values(LIMIT_FAMILIES).flatMap(({ needs }) => needs)
		].map((name) => [name, 0])
	)
});

function attempt(lib, family, made, stats) {
	try {
		LIMIT_FAMILIES[family].run(lib, made, stats);
		return null;
	} catch (err) {
		return asDifference(err);
	}
}

/** The cuts of a history, and more memory with fewer oddities. */
function* limitCuts(made) {
	if (made.script === undefined) return;
	const { world } = made;
	yield* cuts(made);
	if (world.extra > 0) yield () => (world.extra = 0);
	if (world.odd > 0) yield () => (world.odd = 0);
	if (!world.omitBase && PLACES[world.place].needs === undefined) {
		yield () => (world.omitBase = true);
	}
	for (const room of [0, 1, world.room >> 1]) {
		if (room < world.room) yield () => (world.room = room);
	}
}

function assertFloors(family, stats) {
	const unmet = LIMIT_FAMILIES[family].needs.filter((name) => !(stats.met[name] > 0));
	if (unmet.length > 0) {
		throw new Divergence(`the ${family} limits [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/** Run the families, each to its first difference. The options are those of
 * `entityArms`. */
export function limitArms(lib, options = {}) {
	const { families = Object.keys(LIMIT_FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, dev = true, onFamily = () => {} } = options;
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, make } = LIMIT_FAMILIES[family];
		const count = Math.ceil(seeds * (soak ? 10 : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = newStats(dev);
		const start = performance.now();
		let failure = null;
		for (const s of list) {
			const made = make(s);
			const error = attempt(lib, family, structuredClone(made), stats);
			stats.cases++;
			if (error === null) continue;
			failure = { family, seed: s, error, small: null };
			if (!quick && made.script !== undefined) {
				const again = (copy) => attempt(lib, family, copy, newStats(dev));
				const small = smaller(made, error, again, { ...options, cutsOf: limitCuts });
				failure.small = [`room ${small.made.world.room}`, ...print(small.made)];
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

export function describeLimitFailure({ family, seed, error, small, smallError }, { prod } = {}) {
	const lines = [`${family} limits, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	const flags = `--limits --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}
