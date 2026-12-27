/**
 * The random walks whose callback changes the world, and the layout listeners that end in their
 * own call. The layer holds these rules:
 *
 *   - in dev, a walk refuses a callback that takes a row out of an archetype that the walk is
 *     on, or a member out of the sparse component or the relation that it goes over. A host call
 *     and a flush are refused alike. A refused host call changes nothing, and neither does a
 *     refused flush of despawns,
 *   - a callback may add entities and rows, change entities of other archetypes, and queue
 *     commands without a flush. The walk then goes on, and it visits each entity once,
 *   - after a walk that threw, the same call is no longer refused,
 *   - a hierarchy and `forEachRelatedTo` collect their entities before the first callback, so
 *     they refuse nothing. A hierarchy then gives each of them, also a dead one. The other walk
 *     leaves out an entity that no longer fits the query at its turn,
 *   - a layout listener that unsubscribes in its own call takes nothing from the next one.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";
import { errorOf } from "./watchers.mjs";

const SALT = 0x19e7b3c5;
const MID_WALK = "STRUCTURAL_DURING_ITERATION";
const chunk = (q, verb, cb) =>
	q[verb]((a) => cb([...(a.arch ?? a).entityIds.subarray(0, (a.arch ?? a).entityCount)]));

/** Each walk gives its callback the entities of one step. */
const WALKS = {
	forEachColumns: (w, cb) => chunk(w.dense, "forEachColumns", cb),
	forEachArchetype: (w, cb) => chunk(w.dense, "forEachArchetype", cb),
	"changed().forEachColumns": (w, cb) => chunk(w.dense.changed(w.P), "forEachColumns", cb),
	"changed().forEachArchetype": (w, cb) => chunk(w.dense.changed(w.P), "forEachArchetype", cb),
	forEachEntity: (w, cb) => w.dense.forEachEntity((e) => cb([e])),
	forEachIds: (w, cb) => w.dense.forEachIds((ids, n) => cb([...ids.subarray(0, n)])),
	"a sparse forEachEntity": (w, cb) => w.sparse.forEachEntity((e) => cb([e])),
	"a sparse forEachIds": (w, cb) => w.sparse.forEachIds((ids, n) => cb([...ids.subarray(0, n)])),
	"a relation forEachEntity": (w, cb) => w.linked.forEachEntity((e) => cb([e])),
	forEachRelatedTo: (w, cb) => w.dense.forEachRelatedTo(w.hub, (e) => cb([e])),
	"a hierarchy forEachEntity": (w, cb) => w.tree.forEachEntity((e) => cb([e])),
	"a hierarchy forEachIds": (w, cb) => w.tree.forEachIds((ids) => cb([...ids]))
};
const DENSE = Object.keys(WALKS).slice(0, 6);
const RELATED = "forEachRelatedTo";
const isSettled = (walk) => walk === RELATED || walk.startsWith("a hierarchy");
const LINKED = "a relation forEachEntity";
const overSparse = (walk) => walk.startsWith("a sparse");

/** `host` makes the change at once, and `queue` puts it in the command buffer. */
const TAKES = {
	despawn: { host: (w, e) => w.ecs.despawn(e), queue: (w, e, c) => c.despawn(e) },
	"a despawn that takes a source along": {
		host: (w, e) => w.ecs.despawn(w.bossOf(e)),
		queue: (w, e, c) => c.despawn(w.bossOf(e))
	},
	"a despawn after others": { queue: (w, e, c) => c.despawn(w.spare).despawn(e) },
	disable: { host: (w, e) => w.ecs.disable(e), queue: (w, e, c) => c.disable(e), dense: true },
	"a remove": {
		host: (w, e) => w.ecs.removeComponent(e, w.P),
		queue: (w, e, c) => c.remove(e, w.P),
		dense: true
	},
	"an add": {
		host: (w, e) => w.ecs.addComponent(e, w.N),
		queue: (w, e, c) => c.add(e, w.N),
		dense: true
	},
	batchAddComponent: { host: (w, _e, at) => w.ecs.batchAddComponent(at, w.N), dense: true },
	batchRemoveComponent: { host: (w, _e, at) => w.ecs.batchRemoveComponent(at, w.P), dense: true },
	"a sparse remove": {
		host: (w, e) => w.ecs.removeComponent(e, w.S),
		queue: (w, e, c) => c.remove(e, w.S),
		sparse: true
	},
	"a removal of a link": { host: (w, e) => w.ecs.relations.remove(e, w.R), linked: true }
};
const REUSED = "a despawn whose slot a new entity takes";
const SETTLED_TAKES = {
	...TAKES,
	[REUSED]: {
		host: (w, e) => {
			w.ecs.despawn(e);
			w.ecs.addComponent(w.ecs.spawn(), w.P, { x: 9 });
		}
	}
};
const GIVES = {
	spawn: {
		host: (w) => void w.ecs.addComponent(w.ecs.spawn(), w.P, { x: 9 }),
		queue: (w, _e, c) => void c.spawn(w.P({ x: 9 }))
	},
	"a change of another archetype": {
		host: (w) => w.ecs.addComponent(w.other(), w.N),
		queue: (w, _e, c) => c.add(w.other(), w.N)
	},
	"a despawn in another archetype": {
		host: (w) => w.ecs.despawn(w.other()),
		queue: (w, _e, c) => c.despawn(w.other())
	},
	"a write": {
		host: (w, e) => w.ecs.setField(e, w.P, "x", 5),
		queue: (w, e) => w.ecs.setField(e, w.P, "x", 5)
	}
};

const WHERE = { host: "a host call", flush: "a flush", queue: "a command without a flush" };

class WalkWorld {
	constructor(lib) {
		const ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20, columnCapacity: 4 },
			onWarn: () => {},
			plugins: [lib.relations(), lib.observers()]
		});
		this.ecs = ecs;
		this.P = ecs.registerComponent({ x: "f64" }, { name: "P" });
		for (const name of ["Q", "N", "O"]) this[name] = ecs.registerTag({ name });
		this.S = ecs.registerComponent({ v: "f64" }, { name: "S", storage: "sparse" });
		this.R = ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });
		this.B = ecs.relations.register({ exclusive: true, onDeleteTarget: "delete" });
		this.hub = ecs.spawn();
		ecs.addComponent(this.hub, this.O);
		// In no archetype with columns, so no guard of a row stands before its despawn.
		this.spare = ecs.spawn();
		this.bosses = new Map();
		this.rows = times(5, (i) => {
			const e = ecs.spawn();
			ecs.addComponent(e, this.P, { x: i });
			if (i > 2) ecs.addComponent(e, this.Q);
			ecs.addComponent(e, this.S, { v: i });
			ecs.relations.add(e, this.R, this.hub);
			const boss = ecs.spawn();
			ecs.relations.add(e, this.B, boss);
			this.bosses.set(e, boss);
			return e;
		});
		this.others = times(8, () => {
			const e = ecs.spawn();
			ecs.addComponent(e, this.O);
			return e;
		});
		this.dense = ecs.query(this.P);
		this.sparse = ecs.query(this.P, this.S);
		this.linked = this.dense.andRelation(this.R);
		this.tree = this.dense.hierarchy(this.R);
	}

	other() {
		return this.others.pop();
	}

	bossOf(e) {
		return this.bosses.get(e);
	}

	/** The id of the archetype of `e`, as the batch calls take it. */
	archetypeOf(e) {
		let found = null;
		this.dense.forEachArchetype((arch) => {
			if ([...arch.entityIds.subarray(0, arch.entityCount)].includes(e)) found = arch.id;
		});
		return found;
	}

	fits(e) {
		return this.ecs.isAlive(e) && !this.ecs.isDisabled(e) && this.ecs.hasComponent(e, this.P);
	}

	whole(e) {
		const { ecs, P, S, R } = this;
		return (
			ecs.isAlive(e) &&
			!ecs.isDisabled(e) &&
			ecs.hasComponent(e, P) &&
			ecs.hasSparse(e, S) &&
			ecs.relations.has(e, R) &&
			ecs.isAlive(this.bossOf(e)) &&
			ecs.isAlive(this.spare)
		);
	}
}

/** Whether a rule says that `walk` refuses `take`. */
const mustRefuse = (walk, { dense, sparse, linked }) =>
	!isSettled(walk) &&
	(dense ? DENSE.includes(walk) : sparse ? overSparse(walk) : linked ? walk === LINKED : true);

/** The step of a walk at which its callback makes the change. */
const stepOf = (walk, at) => {
	if (walk === "a hierarchy forEachIds") return 0;
	return at % (walk.includes("forEachEntity") || walk === RELATED ? 5 : 2);
};

/** A walk that settles first gets a change of any of its entities, and not only of this one. */
function playSettled(w, { walk, op, by, at, victim }, ctx, stats) {
	const { host, queue } = SETTLED_TAKES[op] ?? GIVES[op];
	const before = [...w.rows];
	const e = before[victim];
	const place = w.archetypeOf(e);
	const got = [];
	let want = before;
	const change = () => {
		if (by === "host") host(w, e, place);
		else queue(w, e, ctx.commands);
		if (by === "flush") ctx.flush();
		if (walk !== RELATED) return;
		want = before.filter((one, i) => i < got.length || w.fits(one));
	};
	let step = 0;
	const error = errorOf(() =>
		WALKS[walk](w, (ids) => {
			got.push(...ids);
			if (step++ === stepOf(walk, at)) change();
		})
	);
	stats.checks++;
	const call = `${op} by ${WHERE[by]} in ${walk}`;
	if (error !== null)
		differ("a change that a walk refuses", `${call} threw ${error.category}: ${error.message}`);
	if (got.join() !== want.join())
		differ("the entities of a walk that settles first", `${call}: ${got} and not ${want}`);
	stats.saw(`${walk} that settles first`);
	stats.saw(`${op} in a walk that settles first`);
	if (want.length < before.length) stats.saw("an entity that no longer fits at its turn");
	if (op === REUSED && !want.includes(e))
		stats.saw("a new entity in the slot of one whose turn comes");
}

function playWalk(lib, made, stats) {
	const { walk, op, by, inside, at } = made;
	const w = new WalkWorld(lib);
	const { ecs } = w;
	const take = TAKES[op];
	const change = take ?? GIVES[op];
	const refuses = take !== undefined && by !== "queue";
	stats.ops++;
	const run = (ctx) => {
		if (isSettled(walk)) return playSettled(w, made, ctx, stats);
		const visited = [];
		let step = 0;
		let target = null;
		let refused = null;
		const archetypes = new Map(w.rows.map((e) => [e, w.archetypeOf(e)]));
		const error = errorOf(() =>
			WALKS[walk](w, (ids) => {
				visited.push(...ids);
				if (step++ !== stepOf(walk, at)) return;
				[target] = ids;
				if (by === "host") change.host(w, target, archetypes.get(target));
				else change.queue(w, target, ctx.commands);
				if (by === "flush") ctx.flush();
				refused = false;
			})
		);
		if (target === null) return;
		refused ??= true;
		stats.checks++;
		const call = `${op} by ${WHERE[by]} in ${walk}`;
		if (refuses) {
			if (!refused) differ("a change that a walk lets through", `${call} was not refused`);
			if (error?.category !== MID_WALK)
				differ("the error of a walk", `${call} threw ${error?.category ?? error}`);
			stats.saw(`${op} that is refused`);
			stats.saw(`${walk} that refuses`);
			stats.saw(`${WHERE[by]} that is refused`);
			if (by === "host" || op.includes("despawn"))
				if (!w.whole(target)) differ("a refused call that changed the world", call);
			if (by !== "host") return;
			change.host(w, target, archetypes.get(target));
			return;
		}
		if (error !== null)
			differ("a change that a walk refuses", `${call} threw ${error.category}: ${error.message}`);
		stats.saw(`${op} that is let through`);
		const twice = visited.find((e, i) => visited.indexOf(e) !== i);
		if (twice !== undefined) differ("an entity that a walk gives twice", call);
		if (w.rows.some((e) => !visited.includes(e))) differ("an entity that a walk skips", call);
	};
	if (inside) {
		const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: run });
		ecs.addSystems(lib.SCHEDULE.UPDATE, system);
		ecs.startup();
		const error = errorOf(() => ecs.update(1));
		if (error !== null) throw error;
		return;
	}
	run({ commands: ecs["_ctx"].commands, flush: () => ecs.flush() });
	ecs.flush();
}

function makeWalk(rand, seed) {
	const names = Object.keys(WALKS);
	const walk = names[seed % names.length];
	const takes = isSettled(walk)
		? Object.keys(SETTLED_TAKES)
		: Object.keys(TAKES).filter((op) => mustRefuse(walk, TAKES[op]));
	const gives = Object.keys(GIVES);
	let op = takes.length > 0 && chance(rand, 0.7) ? pick(rand, takes) : pick(rand, gives);
	if (walk === RELATED && chance(rand, 0.3)) op = REUSED;
	const { host, queue } = SETTLED_TAKES[op] ?? GIVES[op];
	const bys = ["host", "flush", "flush", "queue"].filter((by) => by !== "host" || host);
	const by = queue === undefined ? "host" : pick(rand, bys);
	const inside = by !== "host" && chance(rand, 0.5);
	return { walk, op, by, inside, at: upTo(rand, 5), victim: upTo(rand, 5) };
}

/** Production checks nothing, so it gets the changes that a walk lets through. */
function playWalkInBoth(lib, made, stats) {
	const safe = isSettled(made.walk) || made.by === "queue" || TAKES[made.op] === undefined;
	if (stats.dev || safe) playWalk(lib, made, stats);
}

// ── layout listeners ────────────────────────────────────────────────────────
const LAYOUT = {
	self: "a listener that ends in its own call, with one after it",
	other: "a listener that ends another one",
	late: "a listener that comes in the call of another one",
	round: "a round with several listeners"
};

function playListeners(lib, { listeners, growths }, stats) {
	const ecs = new lib.ECS({ memory: { maxBytes: 4 << 20, columnCapacity: 1 } });
	const live = [];
	let round = null;
	const add = (ops) => {
		const listener = { ops, calls: 0, off: null, live: true };
		const base = live.length;
		live.push(listener);
		let first = true;
		listener.off = ecs.subscribeLayout({
			setLayout: () => {
				if (first) return;
				if (!listener.live) differ("a call after the end", `listener ${base} had ended`);
				listener.calls++;
				if (round === null) {
					round = live.filter((one) => one.live && one !== listener);
					round.push(listener);
				}
				for (const { op, call, at } of ops) {
					if (call !== listener.calls) continue;
					const last = live.findLastIndex((one) => one.live) === base;
					const other = op === "self" ? listener : live[at % live.length];
					if (op === "add") {
						stats.saw(LAYOUT.late);
						add([]);
						continue;
					}
					if (!other.live) continue;
					if (op === "self" && !last) stats.saw(LAYOUT.self);
					if (op !== "self") stats.saw(LAYOUT.other);
					other.live = false;
					other.off();
				}
			}
		});
		first = false;
	};
	// The witness never ends, so it tells how many rounds there were.
	let rounds = 0;
	const witness = { setLayout: () => rounds++ };
	ecs.subscribeLayout(witness);
	rounds = 0;
	for (const ops of listeners) add(ops);
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	for (const [number, tags] of growths.entries()) {
		stats.ops++;
		const before = live.map((one) => ({ one, live: one.live, calls: one.calls }));
		const from = rounds;
		const e = ecs.spawn();
		for (let i = 0; i < tags; i++) ecs.addComponent(e, ecs.registerTag({ name: `${number}.${i}` }));
		if (number % 2 === 0) ecs.addComponent(e, P, { x: number });
		if (before.length > 1 && rounds > from) stats.saw(LAYOUT.round);
		for (const [at, { one, live: was, calls }] of before.entries()) {
			stats.checks++;
			const got = one.calls - calls;
			const want = rounds - from;
			if (was && one.live && got !== want)
				differ("a layout that a listener missed", `listener ${at} got ${got} of ${want} calls`);
			if (!was && got !== 0) differ("a call after the end", `listener ${at} got ${got} calls`);
		}
	}
}

const everyWalk = Object.keys(WALKS)
	.filter((walk) => !isSettled(walk))
	.map((walk) => `${walk} that refuses`);
const everyTake = Object.keys(TAKES).map((op) => `${op} that is refused`);
const everySettled = [
	...Object.keys(WALKS)
		.filter(isSettled)
		.map((walk) => `${walk} that settles first`),
	...Object.keys(SETTLED_TAKES).map((op) => `${op} in a walk that settles first`),
	"an entity that no longer fits at its turn",
	"a new entity in the slot of one whose turn comes"
];

export const WALK_FAMILIES = {
	walks: plainFamily({
		salt: SALT,
		seeds: 420,
		make: makeWalk,
		play: playWalkInBoth,
		needs: [
			...[...Object.keys(GIVES), "despawn", "an add"].map((op) => `${op} that is let through`),
			...everySettled
		],
		devNeeds: [...everyWalk, ...everyTake, "a flush that is refused"]
	}),
	listeners: plainFamily({
		salt: SALT,
		seeds: 80,
		make: (rand) => ({
			listeners: times(2 + upTo(rand, 4), () =>
				times(upTo(rand, 3), () => ({
					op: pick(rand, ["self", "self", "other", "add"]),
					call: 1 + upTo(rand, 6),
					at: upTo(rand, 6)
				}))
			),
			growths: times(2 + upTo(rand, 5), () => upTo(rand, 3))
		}),
		play: playListeners,
		needs: Object.values(LAYOUT)
	})
};
