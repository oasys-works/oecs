/**
 * The random observers beside observers that fail, end entities or come late. The layer holds
 * these rules:
 *
 *   - an observer that throws takes nothing from the others. A `ctx.flush()` in another observer
 *     throws only an error of that flush, and the outer call ends every observer and then throws
 *     the first error,
 *   - `yieldExisting` skips an entity that an earlier callback ended, disabled, or took the
 *     component from,
 *   - `onSet` of an archetype skips one with no enabled entity, and reports the change when an
 *     entity there is enabled again,
 *   - each reader of changes works the same below and above a change tick of 2^32,
 *   - a call that an observer or a startup system makes and that is refused changes nothing, and
 *     the update goes on when the observer catches it,
 *   - an observer keeps the lists that it had when it was registered.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";

const SALT = 0x6b20f4d9;
const memory = { maxBytes: 4 << 20 };
const any = { exclusive: true };

const world = (lib, options = {}) =>
	lib.ECS.create({
		memory,
		onWarn: () => {},
		plugins: [lib.observers(), lib.snapshots(), lib.events(), lib.relations()],
		...options
	});

/** The error of `run`, or `null`. */
export function errorOf(run) {
	try {
		run();
		return null;
	} catch (error) {
		return error;
	}
}

// ── the errors of observers ─────────────────────────────────────────────────
const FAULT = {
	beside: "a flush in an observer after one that threw",
	own: "a flush that throws its own error",
	caught: "an error that the observer catches",
	two: "two observers that throw",
	sparse: "a sparse observer after one that threw"
};

class Named extends Error {}

function playFaults(lib, { rows, frames }, stats) {
	const ecs = world(lib);
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const S = ecs.registerComponent({ v: "f64" }, { name: "S", storage: "sparse" });
	const K = ecs.registerTag({ name: "K" });
	const made = (...defs) => {
		const e = ecs.spawn();
		for (const def of defs) ecs.addComponent(e, def);
		return e;
	};
	const ids = times(rows, () => made(P, S));
	const key = made(ecs.registerTag({ name: "M" }));
	const got = [];
	let frame = null;
	let held = false;
	const act = (name, at, ctx) => {
		got.push(`${name} ${at}`);
		for (const step of frame.plans[name]?.[at] ?? []) {
			if (step === "throw") throw new Named(`${name} ${at}`);
			if (held) ctx.commands.remove(key, K);
			else ctx.commands.add(key, K);
			held = !held;
			const error = errorOf(() => ctx.flush());
			if (error !== null && !(error instanceof Named)) throw error;
			if (error !== null) got.push(`${name} ${at} got the error of ${error.message}`);
			if (error !== null && step !== "catch") throw error;
		}
	};
	const watch = (name, def) =>
		ecs.observe(def, {
			name,
			granularity: "entity",
			access: any,
			onSet: (e, ctx) => act(name, ids.indexOf(e), ctx)
		});
	watch("A", P);
	watch("B", P);
	watch("Z", S);
	for (const name of ["C", "D"]) {
		const heard = (_e, ctx) => act(name, 0, ctx);
		ecs.observe(K, { name, access: any, onAdd: heard, onRemove: heard });
	}
	ecs.startup();
	ecs.update(1);
	for (const [number, next] of frames.entries()) {
		frame = next;
		stats.ops++;
		got.length = 0;
		for (const at of frame.rows) {
			if (at >= rows) continue;
			ecs.setField(ids[at], P, "x", number);
			ecs.setField(ids[at], S, "v", number);
		}
		const want = [];
		let first = null;
		const written = [...new Set(frame.rows)].filter((at) => at < rows).sort((a, b) => a - b);
		for (const name of ["A", "B", "Z"]) {
			for (const at of written) {
				want.push(`${name} ${at}`);
				const error = expected(name, at, frame, want, stats, first !== null);
				if (error !== null && first !== null) stats.saw(FAULT.two);
				first ??= error;
			}
		}
		if (first !== null) stats.saw(FAULT.sparse);
		const error = errorOf(() => ecs.update(1));
		if (error !== null && !(error instanceof Named)) throw error;
		stats.checks++;
		const text = `in update ${number}, want [${want.join(", ")}], got [${got.join(", ")}]`;
		if (got.join() !== want.join()) differ("the calls beside an error", text);
		if ((error?.message ?? null) !== first)
			differ("the error of an update", `update() threw ${error?.message}, want ${first}. ${text}`);
	}
}

/** What the callback of `name` for row `at` does, and the error that it throws. */
function expected(name, at, { plans }, want, stats, after) {
	for (const step of plans[name]?.[at] ?? []) {
		if (step === "throw") return `${name} ${at}`;
		if (after) stats.saw(FAULT.beside);
		let inner = null;
		for (const other of ["C", "D"]) {
			want.push(`${other} 0`);
			if (plans[other]?.[0]?.includes("throw")) inner ??= `${other} 0`;
		}
		if (inner === null) continue;
		stats.saw(FAULT.own);
		want.push(`${name} ${at} got the error of ${inner}`);
		if (step !== "catch") return inner;
		stats.saw(FAULT.caught);
	}
	return null;
}

function makeFaults(rand) {
	const rows = 1 + upTo(rand, 3);
	const plan = (names) => times(rows, () => times(upTo(rand, 3), () => pick(rand, names)));
	return {
		rows,
		frames: times(1 + upTo(rand, 4), () => ({
			rows: times(1 + upTo(rand, 3), () => upTo(rand, rows)),
			plans: {
				A: plan(["throw", "flush", "catch"]),
				B: plan(["throw", "flush", "flush", "catch"]),
				Z: plan(["flush", "catch"]),
				C: [chance(rand, 0.3) ? ["throw"] : []],
				D: [chance(rand, 0.3) ? ["throw"] : []]
			}
		}))
	};
}

// ── yieldExisting ───────────────────────────────────────────────────────────
const YIELD = {
	kill: "a despawn of an entity to come",
	off: "a disable of an entity to come",
	drop: "a removal from an entity to come",
	flush: "a flush in a yield",
	host: "a host call in a yield",
	past: "an end of an entity that had its call"
};

function playYields(lib, { count, plan }, stats) {
	const ecs = world(lib);
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const ids = times(count, () => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 1 });
		return e;
	});
	ecs.startup();
	const ended = new Set();
	const want = [];
	const got = [];
	const wrong = [];
	for (let at = 0; at < count; at++) {
		if (ended.has(at)) continue;
		want.push(at);
		for (const step of plan) {
			if (step.at !== at || ended.has(step.end) || step.end >= count) continue;
			stats.saw(step.end > at ? YIELD[step.op] : YIELD.past);
			stats.saw(step.host ? YIELD.host : YIELD.flush);
			ended.add(step.end);
		}
	}
	const gone = new Set();
	ecs.observe(P, {
		yieldExisting: true,
		access: any,
		onAdd: (e, ctx) => {
			const at = ids.indexOf(e);
			got.push(at);
			if (gone.has(at)) wrong.push(at);
			for (const { at: from, end, op, host } of plan) {
				if (from !== at || gone.has(end) || end >= count) continue;
				gone.add(end);
				const other = ids[end];
				const { commands } = ctx;
				if (op === "kill") (host ? ecs : commands).despawn(other);
				if (op === "off") (host ? ecs : commands).disable(other);
				if (op === "drop") {
					if (host) ecs.removeComponent(other, P);
					else commands.remove(other, P);
				}
				if (!host) ctx.flush();
			}
		}
	});
	stats.checks++;
	stats.ops += plan.length;
	const text = `want [${want}], got [${got}]`;
	if (wrong.length > 0) differ("a yield of an entity that ended", text);
	if (got.join() !== want.join()) differ("the entities of a yield", text);
}

// ── onSet of an archetype with no enabled entity ────────────────────────────
const EMPTY = {
	silent: "a change of an archetype with no enabled entity",
	other: "a report while such a change waits",
	again: "a report after an enable"
};

function playEmpties(lib, { frames }, stats) {
	const ecs = world(lib);
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const Q = ecs.registerTag({ name: "Q" });
	const rows = times(4, (i) => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 0 });
		if (i >= 2) ecs.addComponent(e, Q);
		return { e, off: false, group: i >= 2 ? 1 : 0 };
	});
	const enabled = (group) => rows.filter((row) => row.group === group && !row.off);
	const got = [];
	ecs.observe(P, {
		access: any,
		onSet: (arch) => {
			const row = rows.find(({ e }) => e === arch.entityIds[0]);
			got.push(row.group);
			if (arch.entityCount === 0) differ("a report of an empty archetype", "it has no rows");
		}
	});
	ecs.startup();
	ecs.update(1);
	const dirty = new Set();
	for (const [number, ops] of frames.entries()) {
		got.length = 0;
		for (const { op, row: at } of ops) {
			const row = rows[at];
			stats.ops++;
			if (op === "write") ecs.setField(row.e, P, "x", number + 1);
			else if (op === "off" && !row.off) ecs.disable(row.e);
			else if (op === "on" && row.off) ecs.enable(row.e);
			else continue;
			if (op === "off") row.off = true;
			if (op === "on") {
				if (dirty.has(row.group) && enabled(row.group).length === 0) stats.saw(EMPTY.again);
				row.off = false;
			}
			if (op !== "off") dirty.add(row.group);
		}
		ecs.update(1);
		stats.checks++;
		const want = [...dirty].filter((group) => enabled(group).length > 0).sort();
		const silent = [0, 1].filter((group) => dirty.has(group) && enabled(group).length === 0);
		if (silent.length > 0) stats.saw(want.length > 0 ? EMPTY.other : EMPTY.silent);
		// A disable moves the rows, and no rule says whether that is a change.
		const moved = new Set(ops.filter(({ op }) => op === "off").map(({ row }) => rows[row].group));
		const text = `in update ${number}, want [${want}], got [${got}]`;
		if (got.some((group) => silent.includes(group) || enabled(group).length === 0))
			differ("onSet of an archetype with no enabled entity", text);
		if (want.some((group) => !got.includes(group))) differ("onSet of an archetype", text);
		if (got.some((group) => !want.includes(group) && !moved.has(group)))
			differ("onSet of an archetype that nothing changed", text);
		for (const group of want) dirty.delete(group);
	}
}

// ── the change clock near 2^32 ──────────────────────────────────────────────
const BRINK = {
	below: "an update that ends below 2^32",
	across: "an update that crosses 2^32",
	above: "an update that starts above 2^32",
	grown: "a store that grew above 2^32"
};
const TOP = 2 ** 32;

function playBrinks(lib, { start, frames }, stats) {
	const ecs = world(lib, { memory: { ...memory, columnCapacity: 4 } });
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const S = ecs.registerComponent({ v: "f64" }, { name: "S", storage: "sparse" });
	ecs.trackRows(P);
	ecs.trackRows(S);
	const born = () => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 0 });
		ecs.addComponent(e, S, { v: 0 });
		return e;
	};
	const ids = times(4, born);
	const got = {};
	const tell = (name, list) => (got[name] = list.map((e) => ids.indexOf(e)).sort());
	const told = { "a dense onSet": [], "a sparse onSet": [] };
	const watch = (name, def) =>
		ecs.observe(def, { granularity: "entity", access: any, onSet: (e) => told[name].push(e) });
	watch("a dense onSet", P);
	watch("a sparse onSet", S);
	const all = ecs.query(P);
	const read = ecs.registerSystem({
		name: "read",
		exclusive: true,
		reads: [],
		writes: [],
		fn(ctx) {
			const found = [];
			all.forEachColumns((cols, count) => {
				const ticks = cols.ticksRead(P);
				for (let i = 0; i < count; i++)
					if (ticks[i] > cols.since) found.push(cols.arch.entityIds[i]);
			});
			tell("the row ticks", found);
			tell(
				"sparseChanged",
				ids.filter((e) => ctx.sparseChanged(S, e))
			);
			let groups = 0;
			all.changed(P).forEachArchetype(() => groups++);
			got["changed()"] = groups > 0 ? [0] : [];
		}
	});
	ecs.addSystems(lib.SCHEDULE.UPDATE, read);
	ecs.startup();
	ecs.update(1);
	const store = ecs["_store"];
	store.changeTick = TOP - start;
	for (const [number, { dense, sparse, births }] of frames.entries()) {
		if (births > 0) {
			// The births are news of their own, so the readers hear of them in an update apart.
			ids.push(...times(births, born));
			ecs.update(1);
			if (store.changeTick >= TOP) stats.saw(BRINK.grown);
		}
		const before = store.changeTick;
		stats.ops++;
		for (const at of dense) ecs.setField(ids[at], P, "x", number);
		for (const at of sparse) ecs.setField(ids[at], S, "v", number);
		for (const list of Object.values(told)) list.length = 0;
		ecs.update(1);
		for (const [name, list] of Object.entries(told)) tell(name, list);
		const where = before >= TOP ? "above" : store.changeTick >= TOP ? "across" : "below";
		stats.saw(BRINK[where]);
		const p = [...new Set(dense)].sort();
		const s = [...new Set(sparse)].sort();
		const want = {
			"a dense onSet": p,
			"the row ticks": p,
			"changed()": p.length > 0 ? [0] : [],
			"a sparse onSet": s,
			sparseChanged: s
		};
		for (const [name, list] of Object.entries(want)) {
			stats.checks++;
			if (got[name].join() !== list.join())
				differ(
					`${name} above a change tick of 2^32`,
					`${name} gave [${got[name]}] in update ${number}, want [${list}], at a tick of 2^32 ${before < TOP ? "-" : "+"} ${Math.abs(before - TOP)}`
				);
		}
	}
}

// ── a refused call in the middle of a frame ─────────────────────────────────
const REFUSED = {
	observer: "a refused call in an observer",
	startup: "a refused call in startup()",
	tag: "a tag that comes from registerTag",
	uncaught: "a refused call that nobody catches"
};

/** Each call throws in both builds, and none of them changes the world. */
const REFUSALS = {
	"an event twice": ({ ecs, E }) => ecs.events.register(E, ["n"]),
	"a plugin phase of nowhere": ({ ecs, sys }) => ecs.addSystems("NOWHERE", sys),
	"an unknown resource": ({ ecs, R }) => ecs.resources.get(R),
	"a getter that throws": ({ ecs, e, P }) =>
		ecs.addComponent(e, P, {
			get x() {
				throw new Named("a getter that throws");
			}
		}),
	"a bad save": ({ ecs }) => ecs.snapshots.restore(new Uint8Array(4))
};

function playRefusals(lib, { place, refused, caught, count }, stats) {
	const ecs = world(lib, { deterministic: true });
	const { SCHEDULE } = lib;
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const T = ecs.registerTag({ name: "T" });
	const E = lib.eventKey("E");
	ecs.events.register(E, ["n"]);
	const R = lib.resourceKey("R");
	const ids = times(count, (i) => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: i });
		return e;
	});
	const S = ecs.registerTag({ name: "S", storage: "sparse" });
	const marked = ids.filter((_, i) => i % 2 === 1);
	for (const id of marked) ecs.addComponent(id, S);
	const sys = ecs.registerSystem(() => {});
	const e = ecs.spawn();
	const got = [];
	const attempt = () => {
		for (const name of refused) {
			const { highWater } = ecs["_store"];
			const error = errorOf(() => REFUSALS[name]({ ecs, sys, e, P, E, R }));
			if (error === null) differ("a call that is not refused", `${name} gave no error`);
			if (ecs["_store"].highWater !== highWater) differ("a refused call", `${name} made an entity`);
			if (ecs.hasComponent(e, P)) differ("a refused call", `${name} added a component`);
			if (!caught) throw error;
		}
	};
	const heard = (id, ctx) => {
		got.push(ids.indexOf(id));
		if (place === "observer") {
			stats.saw(REFUSED.observer);
			attempt();
		}
		ctx.emit(E, { n: 1 });
	};
	ecs.observe(T, { access: any, onAdd: heard });
	stats.saw(REFUSED.tag);
	if (place === "startup")
		ecs.addSystems(
			SCHEDULE.STARTUP,
			ecs.registerSystem({
				reads: [],
				writes: [],
				exclusive: true,
				fn(ctx) {
					stats.saw(REFUSED.startup);
					for (const id of ids) ctx.commands.add(id, T);
					attempt();
				}
			})
		);
	const fails = !caught && refused.length > 0 && count > 0;
	if (fails) stats.saw(REFUSED.uncaught);
	const run = place === "startup" ? () => ecs.startup() : () => ecs.flush();
	if (place === "observer") {
		ecs.startup();
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				reads: [],
				writes: [],
				exclusive: true,
				fn(ctx) {
					for (const id of ids) if (!ecs.hasComponent(id, T)) ctx.commands.add(id, T);
				}
			})
		);
	}
	const error = errorOf(place === "observer" ? () => ecs.update(1) : run);
	stats.checks++;
	stats.ops++;
	if ((error !== null) !== (place === "observer" ? fails : !caught && refused.length > 0))
		differ("the error of a refused call", `the caller got ${error?.message ?? "no error"}`);
	const lands = place === "observer" || error === null;
	const want = lands ? ids.map((_, i) => i) : [];
	if (got.join() !== want.join())
		differ("the calls beside a refused call", `want [${want}], got [${got}]`);
	const tagged = ids.filter((id) => ecs.hasComponent(id, T)).length;
	if (tagged !== want.length) differ("the tags after a refused call", `${tagged} have the tag`);
	const kept = ids.filter((id) => ecs.hasSparse(id, S));
	if (kept.join() !== marked.join())
		differ("the sparse tags after a refused call", `[${kept}] have the tag, want [${marked}]`);
}

// ── the lists of an observer ────────────────────────────────────────────────
const LIST = {
	order: "observers whose lists give their order",
	read: "a read that the list of an observer allows",
	refused: "a read that no list of an observer allows",
	spawns: "a spawns, removes and transitions list that the caller changed"
};

function playLists(lib, { chain, change }, stats) {
	const ecs = world(lib);
	const defs = ["A", "B", "C"].map((name) => ecs.registerComponent({ x: "f64" }, { name }));
	const [e, other] = times(2, () => {
		const made = ecs.spawn();
		for (const def of defs) ecs.addComponent(made, def, { x: 1 });
		return made;
	});
	const Late = ecs.registerTag({ name: "Late" });
	const got = [];
	const lists = [];
	const [, , Last] = defs;
	// Each one writes what the next one reads, so the order is the reverse of the ids.
	const count = defs.length;
	for (let i = 0; i < count; i++) {
		const access = {
			reads: i + 1 < count && chain ? [defs[i], defs[i + 1]] : [defs[i]],
			writes: i > 0 && chain ? [defs[i]] : []
		};
		lists.push(access.reads, access.writes);
		ecs.observe(defs[i], {
			name: `o${i}`,
			granularity: "entity",
			access,
			onSet: (_id, ctx) => {
				got.push(i);
				if (!stats.dev || i !== 0) return;
				const allowed = chain;
				const error = errorOf(() => ctx.getField(e, defs[1], "x"));
				stats.saw(allowed ? LIST.read : LIST.refused);
				if ((error === null) !== allowed)
					differ("the access of an observer", `a read gave ${error?.category ?? "a value"}`);
			}
		});
	}
	const R = lib.resourceKey("R");
	ecs.resources.register(R, 7);
	const Link = ecs.relations.register();
	ecs.relations.add(other, Link, e);
	const config = {
		name: "makes",
		resourceReads: [R],
		relationReads: [Link],
		reads: [],
		writes: [],
		spawns: [[defs[0]]],
		removes: [defs[1]],
		transitions: [{ whenHas: [defs[0]], add: [Late] }]
	};
	let refused = null;
	let reads = null;
	const makes = ecs.registerSystem({
		...config,
		fn: (ctx) => {
			ctx.commands.spawn(defs[0]({ x: 2 }));
			ctx.commands.remove(other, defs[1]);
			ctx.commands.add(other, Late);
			refused = errorOf(() => ctx.commands.remove(other, Last));
			reads = errorOf(() => [ctx.getResource(R), ctx.hasRelation(other, Link)]);
		}
	});
	ecs.addSystems(lib.SCHEDULE.UPDATE, makes);
	if (change) {
		stats.saw(LIST.spawns);
		for (const list of lists) list.length = 0;
		for (const inside of [...config.spawns, ...config.transitions.flatMap(Object.values)])
			inside.length = 0;
		config.spawns.length = 0;
		config.transitions.length = 0;
		config.removes.splice(0, 1, Last);
		config.resourceReads.length = 0;
		config.relationReads.length = 0;
	}
	ecs.startup();
	for (const def of defs) ecs.setField(e, def, "x", 5);
	const error = errorOf(() => ecs.update(1));
	if (error !== null)
		differ("the lists of a system", `a command that they name threw ${error.category ?? error}`);
	stats.checks++;
	stats.ops++;
	const seen = [...new Set(got)];
	const want = chain ? [2, 0] : [0, 2];
	if (!ecs.hasComponent(other, Late) || ecs.hasComponent(other, defs[1]))
		differ("the lists of a system", "a command that the lists name did not land");
	const order = seen.filter((i) => i !== 1);
	if (chain) stats.saw(LIST.order);
	if (order.join() !== want.join())
		differ("the order of observers", `they ran as [${seen}], want [${want}]`);
	if (stats.dev && refused === null)
		differ("the lists of a system", "a remove that no list names was not refused");
	if (reads !== null) differ("the lists of a system", `a read gave ${reads.category}`);
}

const family = (seeds, make, play, saw, more = {}) =>
	plainFamily({ salt: SALT, seeds, make, play, needs: Object.values(saw), ...more });

export const WATCHER_FAMILIES = {
	faults: family(120, makeFaults, playFaults, FAULT),
	yields: family(
		80,
		(rand) => {
			const count = 2 + upTo(rand, 6);
			return {
				count,
				plan: times(1 + upTo(rand, 4), () => ({
					at: upTo(rand, count),
					end: upTo(rand, count),
					op: pick(rand, ["kill", "off", "drop"]),
					host: chance(rand, 0.5)
				})).filter(({ at, end }) => at !== end)
			};
		},
		playYields,
		YIELD
	),
	empties: family(
		80,
		(rand) => ({
			frames: times(3 + upTo(rand, 5), () =>
				times(1 + upTo(rand, 4), () => ({
					op: pick(rand, ["write", "write", "off", "off", "on"]),
					row: upTo(rand, 4)
				}))
			)
		}),
		playEmpties,
		EMPTY
	),
	brinks: family(
		40,
		(rand) => ({
			start: 2 + upTo(rand, 60),
			frames: times(8, () => ({
				dense: times(upTo(rand, 3), () => upTo(rand, 4)),
				sparse: times(upTo(rand, 3), () => upTo(rand, 4)),
				births: chance(rand, 0.2) ? 40 : 0
			}))
		}),
		playBrinks,
		BRINK
	),
	refused: family(
		60,
		(rand) => ({
			place: pick(rand, ["observer", "startup"]),
			refused: times(1 + upTo(rand, 3), () => pick(rand, Object.keys(REFUSALS))),
			caught: chance(rand, 0.7),
			count: 1 + upTo(rand, 3)
		}),
		playRefusals,
		REFUSED
	),
	kept: family(
		16,
		(_rand, seed) => ({
			chain: seed % 2 === 0,
			change: seed % 4 > 1
		}),
		playLists,
		{ order: LIST.order, spawns: LIST.spawns },
		{ devNeeds: [LIST.read, LIST.refused] }
	)
};
