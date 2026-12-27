/**
 * The calls of the stale layer: runs of queued commands for one entity, and ids that go through
 * all the lives of a slot. The rules:
 *
 *   - the last command for one component of one entity wins. The world, the observers in their
 *     order and the readers of changes get what the model says, also when the engine lands a
 *     run of adds with one move,
 *   - the same commands with a flush after each one give the same entities. Runs that only add
 *     also give the same hash,
 *   - no id comes twice, a dead id stays dead, and a world holds as many entities as its limit
 *     says, however old its slots are,
 *   - a world with saves and frames that throw gives the ids of a world without them.
 *
 * Nothing here says which archetypes an entity passes on its way, or which free slot comes next.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, partsOf, plainFamily, times, upTo } from "./layer.mjs";
import { LEAST, LIMIT, idsOf } from "./stale_world.mjs";

const STOP = new Error("the frame threw on purpose");
const slotOf = (id) => id & 0xfffff;

// ── runs of commands ────────────────────────────────────────────────────────
const SHAPES = {
	A: { x: "i32", y: "i32" },
	B: { x: "i32" },
	T: {},
	C: { x: "i16", y: "i32" },
	D: { x: "i32" },
	U: {},
	S: { x: "i32", y: "i32" },
	Q: {}
};
const NAMES = Object.keys(SHAPES);
const SPARSE = ["S", "Q"];
const DENSE = NAMES.filter((name) => !SPARSE.includes(name));
const VALUED = NAMES.filter((name) => Object.keys(SHAPES[name]).length > 0);
const CUTS = { i32: (v) => v | 0, i16: (v) => (v << 16) >> 16 };
const full = (name, given) =>
	Object.fromEntries(
		Object.entries(SHAPES[name]).map(([field, type]) => [field, CUTS[type](given[field] ?? 0)])
	);
const WALKS = [
	[["A"], []],
	[["A", "B"], ["T"]],
	[["S"], ["A"]],
	[["C", "D"], []]
];

const SAW = {
	run: "a run of adds that crosses several archetypes",
	twice: "one component twice in a run",
	renew: "a remove with an add after it",
	undone: "an add with a remove after it",
	sparse: "a sparse add in a run",
	off: "a run for a disabled entity",
	dead: "a run for an entity that the same flush despawns",
	fresh: "a run behind a spawn",
	set: "a field that is written before the run lands",
	queue: "a run in the queue of the host",
	fill: "a write of whole columns that reports its rows",
	pure: "a history of runs that only add"
};

/** The entities, and what observers and readers hear of them. */
class Told {
	constructor(watched, written) {
		Object.assign(this, { watched, writtenOf: written });
		this.live = new Map();
		this.queued = [];
		this.doomed = [];
		this.toggled = [];
		this.log = [];
		this.touched = new Map();
		this.writes = Object.fromEntries(VALUED.map((name) => [name, new Set()]));
		/** The writes that a row tick still holds. A component that comes back begins with none. */
		this.ticks = Object.fromEntries(VALUED.map((name) => [name, new Set()]));
	}

	spawn(key) {
		this.live.set(key, { held: new Map(), off: false });
	}

	kind(key) {
		return DENSE.filter((name) => this.live.get(key).held.has(name));
	}

	/** Note where the entity comes from, and what the frame does to it. */
	touch(key, gained = [], lost = []) {
		const seen = this.touched.get(key) ?? {
			from: this.kind(key),
			gained: new Set(),
			lost: new Set()
		};
		for (const name of lost) seen.lost.add(name);
		for (const name of gained) seen.gained.add(name);
		this.touched.set(key, seen);
	}

	write(key, name) {
		if (!VALUED.includes(name)) return;
		this.writes[name].add(key);
		this.ticks[name].add(key);
	}

	/** One round of the observers. Each one hears of its slots in rising order. */
	tell(events, idOf, hooks) {
		for (const name of this.watched) {
			for (const hook of hooks) {
				const keys = events.filter(([h, , n]) => h === hook && n === name).map(([, key]) => key);
				const ids = keys.map(idOf).sort((a, b) => slotOf(a) - slotOf(b));
				for (const id of ids) this.log.push(`${hook} ${name} ${id}`);
			}
		}
	}

	flush(idOf, stats) {
		const { live, queued, doomed, toggled } = this;
		const parts = new Map();
		for (const { key, name, values } of queued) {
			if (!live.has(key)) continue;
			const id = `${key} ${name}`;
			if (!parts.has(id)) parts.set(id, { key, name, calls: [] });
			parts.get(id).calls.push(values);
		}
		const events = [];
		for (const { key, name, calls } of parts.values()) {
			const { held } = live.get(key);
			const had = held.has(name);
			const last = calls.lastIndexOf(null);
			const adds = calls.slice(last + 1);
			this.touch(key, adds.length > 0 ? [name] : [], last >= 0 ? [name] : []);
			if (last >= 0 && had) events.push(["onRemove", key, name]);
			if (last >= 0) this.ticks[name]?.delete(key);
			if (adds.length === 0) {
				held.delete(name);
				if (calls.length > 1) stats.saw(SAW.undone);
				continue;
			}
			if (last >= 0 || !had) events.push(["onAdd", key, name]);
			if (last >= 0 && had) stats.saw(SAW.renew);
			if (adds.length > 1 || (last < 0 && had)) this.write(key, name);
			if (adds.length > 1) stats.saw(SAW.twice);
			held.set(name, full(name, adds.at(-1)));
		}
		this.tell(events, idOf, ["onRemove", "onAdd"]);
		const dead = [...new Set(doomed)].filter((key) => live.has(key));
		const gone = dead.flatMap((key) =>
			[...live.get(key).held.keys()].map((name) => ["onRemove", key, name])
		);
		this.tell(gone, idOf, ["onRemove"]);
		for (const key of dead) {
			this.touch(key);
			live.delete(key);
		}
		const before = new Map();
		for (const { key, off } of toggled) {
			const e = live.get(key);
			if (e === undefined) continue;
			this.touch(key);
			if (!before.has(key)) before.set(key, e.off);
			if (e.off && !off) for (const name of e.held.keys()) this.write(key, name);
			e.off = off;
		}
		const turned = [...before].filter(([key, off]) => live.get(key).off !== off);
		const flips = turned.flatMap(([key, off]) =>
			[...live.get(key).held.keys()].map((name) => [off ? "onEnable" : "onDisable", key, name])
		);
		this.tell(flips, idOf, ["onDisable", "onEnable"]);
		Object.assign(this, { queued: [], doomed: [], toggled: [] });
	}

	/** The entities that a reader of writes hears of now. */
	fresh(name, kept = this.writes) {
		return [...kept[name]].filter((key) => {
			const e = this.live.get(key);
			return e !== undefined && !e.off && e.held.has(name);
		});
	}
}

class Runner {
	constructor(lib, { capacity, watched, written }) {
		this.lib = lib;
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { entities: 1024, columnCapacity: capacity, maxBytes: 16 << 20 },
			plugins: [lib.relations(), lib.snapshots(), lib.observers()]
		});
		this.ecs = ecs;
		this.def = {};
		for (const name of NAMES) {
			const options = SPARSE.includes(name) ? { name, storage: "sparse" } : { name };
			this.def[name] = ecs.registerComponent(SHAPES[name], options);
		}
		const { def } = this;
		for (const name of ["A", "C", "S"]) ecs.trackRows(def[name]);
		this.ids = new Map();
		this.log = [];
		this.heard = {};
		const access = { reads: [] };
		for (const name of watched) {
			const hooks = ["onAdd", "onRemove", "onDisable", "onEnable"];
			const note = (hook) => [hook, (id) => void this.log.push(`${hook} ${name} ${id}`)];
			ecs.observe(def[name], { access, ...Object.fromEntries(hooks.map(note)) });
		}
		for (const name of written) {
			this.heard[name] = [];
			const onSet = (id) => void this.heard[name].push(id);
			ecs.observe(def[name], { access, granularity: "entity", onSet });
		}
		this.walks = WALKS.map(([all, none]) => {
			const query = ecs.query(...all.map((name) => def[name]));
			return none.length > 0 ? query.not(...none.map((name) => def[name])) : query;
		});
		this.queue = lib.installHostCommands(ecs);
		this.job = null;
		const jobs = (ctx) => {
			const { job } = this;
			this.job = null;
			job?.(ctx);
		};
		const system = (fn) => ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
		ecs.addSystems(lib.SCHEDULE.UPDATE, system(jobs));
		this.changes = {};
		const dense = VALUED.filter((name) => DENSE.includes(name));
		this.rows = Object.fromEntries(dense.map((name) => [name, ecs.query(def[name])]));
		const rows = Object.fromEntries(["A", "C"].map((name) => [name, ecs.query(def[name])]));
		const groups = Object.fromEntries(
			VALUED.filter((name) => name !== "S").map((name) => [
				name,
				ecs.query(def[name]).changed(def[name])
			])
		);
		const members = ecs.query(def.S);
		const read = (ctx) => {
			const fresh = { S: idsOf(members).filter((id) => ctx.sparseChanged(def.S, id)) };
			for (const [name, query] of Object.entries(rows)) {
				fresh[name] = [];
				query.forEachColumns((cols, count) => {
					const ticks = cols.ticksRead(def[name]);
					for (let i = 0; i < count; i++) {
						if (ticks[i] > cols.since) fresh[name].push(cols.arch.entityIds[i]);
					}
				});
			}
			const kinds = {};
			for (const [name, query] of Object.entries(groups)) {
				kinds[name] = [];
				query.forEachArchetype((arch) => {
					kinds[name].push(DENSE.filter((one) => arch.mask.has(def[one].id)).join());
				});
			}
			this.changes = { fresh, kinds };
		};
		ecs.addSystems(lib.SCHEDULE.POST_UPDATE, system(read));
		ecs.startup();
		ecs.update(1);
		this.clear();
	}

	clear() {
		this.log.length = 0;
		for (const list of Object.values(this.heard)) list.length = 0;
	}

	part(name, values) {
		return Object.keys(SHAPES[name]).length === 0 ? this.def[name] : this.def[name](values);
	}

	/** Give the commands of one frame. `apart` puts a flush behind each part of each of them. */
	frame({ via, ops }, told, stats, apart) {
		const idOf = (key) => this.ids.get(key);
		if (via === "queue") this.enqueue(ops, told, stats);
		else {
			this.job = (ctx) => {
				for (const op of ops) this.command(op, ctx, told, stats, apart);
			};
		}
		this.ecs.update(1);
		if (via === "queue" && ops.length > 0) stats.saw(SAW.queue);
		told.flush(idOf, stats);
	}

	command(op, ctx, told, stats, apart) {
		const { commands } = ctx;
		const flush = () => {
			ctx.flush();
			told.flush((key) => this.ids.get(key), stats);
		};
		if (op.op === "flush") return flush();
		if (op.op === "fill") return this.fill(op, told, stats);
		if (op.op === "spawn") {
			if (told.live.has(op.key)) return;
			const parts = op.parts.map(([name, values]) => this.part(name, values));
			this.ids.set(op.key, commands.spawn(...parts));
			told.spawn(op.key);
			for (const [name, values] of op.parts) told.queued.push({ key: op.key, name, values });
			if (apart) flush();
			return;
		}
		if (!told.live.has(op.key)) return;
		const id = this.ids.get(op.key);
		if (!apart) this.note(op, told, stats);
		switch (op.op) {
			case "add":
				if (apart || op.single) {
					for (const [name, values] of op.parts) {
						commands.add(id, this.part(name, values));
						told.queued.push({ key: op.key, name, values });
						if (apart) flush();
					}
					return;
				}
				if (op.parts.length === 0) return;
				commands.add(id, ...op.parts.map(([name, values]) => this.part(name, values)));
				for (const [name, values] of op.parts) told.queued.push({ key: op.key, name, values });
				return;
			case "drop":
				commands.remove(id, this.def[op.name]);
				told.queued.push({ key: op.key, name: op.name, values: null });
				break;
			case "set": {
				const values = told.live.get(op.key).held.get(op.name);
				if (values === undefined) return;
				ctx.setField(id, this.def[op.name], "x", op.value);
				values.x = full(op.name, { x: op.value }).x;
				told.touch(op.key);
				told.write(op.key, op.name);
				return;
			}
			case "despawn":
				commands.despawn(id);
				told.doomed.push(op.key);
				break;
			default:
				commands[op.op === "off" ? "disable" : "enable"](id);
				told.toggled.push({ key: op.key, off: op.op === "off" });
		}
		if (apart) flush();
	}

	/** Write one field of every row, and say so in the row ticks. */
	fill({ name, value }, told, stats) {
		const def = this.def[name];
		const tracked = told.writtenOf.includes(name) || ["A", "C"].includes(name);
		this.rows[name].forEachColumns((cols, count) => {
			cols.mut(def).x.fill(value, 0, count);
			if (tracked) cols.ticksMut(def).fill(cols.tick, 0, count);
		});
		for (const [key, { held, off }] of told.live) {
			if (off || !held.has(name)) continue;
			held.get(name).x = full(name, { x: value }).x;
			told.touch(key);
			told.write(key, name);
			stats.saw(SAW.fill);
		}
	}

	note({ op, key, parts = [], name }, told, stats) {
		const { held, off } = told.live.get(key);
		const names = parts.map(([one]) => one);
		if (op === "set" && held.has(name)) stats.saw(SAW.set);
		if (op !== "add") return;
		if (names.filter((one) => !held.has(one) && DENSE.includes(one)).length > 1) stats.saw(SAW.run);
		if (names.length > 1 && names.some((one) => SPARSE.includes(one))) stats.saw(SAW.sparse);
		if (off) stats.saw(SAW.off);
		if (told.doomed.includes(key)) stats.saw(SAW.dead);
		if (held.size === 0) stats.saw(SAW.fresh);
	}

	enqueue(ops, told, stats) {
		const { queue, def } = this;
		for (const op of ops) {
			if (!told.live.has(op.key) || ["set", "spawn", "flush", "fill"].includes(op.op)) continue;
			const id = this.ids.get(op.key);
			this.note(op, told, stats);
			switch (op.op) {
				case "add":
					for (const [name, values] of op.parts) {
						queue.add(id, def[name], full(name, values));
						told.queued.push({ key: op.key, name, values });
					}
					break;
				case "drop":
					queue.remove(id, def[op.name]);
					told.queued.push({ key: op.key, name: op.name, values: null });
					break;
				case "despawn":
					queue.despawn(id);
					told.doomed.push(op.key);
					break;
				default:
					queue[op.op === "off" ? "disable" : "enable"](id);
					told.toggled.push({ key: op.key, off: op.op === "off" });
			}
		}
	}

	/** Compare the entities with the model. */
	check(told, where) {
		const { ecs, def, ids } = this;
		const wrong = (key, what) => differ("a run of commands", `${where}: e${key} ${what}`);
		for (const [key, id] of ids) {
			const e = told.live.get(key);
			if (ecs.isAlive(id) !== (e !== undefined))
				wrong(key, `is ${e === undefined ? "alive" : "dead"}`);
			if (e === undefined) continue;
			if (ecs.isDisabled(id) !== e.off) wrong(key, e.off ? "is enabled" : "is disabled");
			for (const name of NAMES) {
				const has = SPARSE.includes(name)
					? ecs.hasSparse(id, def[name])
					: ecs.hasComponent(id, def[name]);
				const values = e.held.get(name);
				if (has !== (values !== undefined)) wrong(key, `${has ? "has" : "lacks"} ${name}`);
				for (const [field, want] of Object.entries(values ?? {})) {
					const got = ecs.getField(id, def[name], field);
					if (got !== want) wrong(key, `has ${name}.${field} = ${got}, want ${want}`);
				}
			}
		}
		if (ecs.entityCount !== told.live.size)
			differ("entityCount", `${where}: ${ecs.entityCount}, want ${told.live.size}`);
		WALKS.forEach(([all, none], i) => {
			const want = [...told.live]
				.filter(([, { held, off }]) => !off && all.every((n) => held.has(n)))
				.filter(([, { held }]) => !none.some((n) => held.has(n)))
				.map(([key]) => ids.get(key));
			const got = idsOf(this.walks[i]);
			const text = (list) => [...list].sort((a, b) => a - b).join();
			if (text(got) !== text(want))
				differ(
					"a walk after a run",
					`${where}: query(${all}).not(${none}) gave ${got}, want ${want}`
				);
		});
	}

	checkNews(told) {
		const { log, heard, changes, ids } = this;
		const list = (keys) => keys.map((key) => ids.get(key)).sort((a, b) => slotOf(a) - slotOf(b));
		if (log.join("\n") !== told.log.join("\n")) {
			const at = told.log.findIndex((line, i) => line !== log[i]);
			const [got, want] = at < 0 ? [log[told.log.length], "nothing"] : [log[at], told.log[at]];
			differ("the calls of the observers", `an observer heard "${got}", want "${want}"`);
		}
		for (const name of told.writtenOf) {
			const [got, want] = [heard[name], list(told.fresh(name))].map((all) => all.join());
			if (got !== want) differ("what onSet hears", `onSet of ${name} gave ${got}, want ${want}`);
		}
		for (const [name, got] of Object.entries(changes.fresh)) {
			const text = [...got].sort((a, b) => slotOf(a) - slotOf(b)).join();
			const want = list(told.fresh(name, told.ticks)).join();
			if (text !== want)
				differ("the rows that changed", `the row ticks of ${name} gave ${text}, want ${want}`);
		}
		for (const [name, got] of Object.entries(changes.kinds)) {
			const sure = new Set(told.fresh(name).map((key) => told.kind(key).join()));
			const may = (kind) =>
				[...told.touched].some(([key, { from, gained, lost }]) => {
					const has = kind.split(",");
					const own = told.live.has(key) ? told.kind(key) : [];
					return (
						has.every((one) => from.includes(one) || gained.has(one)) &&
						own
							.filter((one) => from.includes(one) && !lost.has(one))
							.every((one) => has.includes(one))
					);
				});
			for (const [key] of told.touched) {
				const e = told.live.get(key);
				const kind = e === undefined ? [] : told.kind(key);
				const moved = kind.join() !== told.touched.get(key).from.join();
				if (moved && e?.off === false && kind.includes(name)) sure.add(kind.join());
			}
			const missed = [...sure].find((kind) => !got.includes(kind));
			if (missed !== undefined)
				differ("changed()", `changed(${name}) missed the archetype of ${missed}`);
			const extra = got.find((kind) => !may(kind));
			if (extra !== undefined)
				differ(
					"changed()",
					`changed(${name}) gave the archetype of ${extra}, which no entity touched`
				);
		}
		told.log.length = 0;
		told.touched.clear();
		for (const kept of [told.writes, told.ticks]) {
			for (const keys of Object.values(kept)) keys.clear();
		}
		this.clear();
	}
}

function playRuns(lib, { spec, frames }, stats) {
	const one = new Runner(lib, spec);
	const apart = new Runner(lib, spec);
	const [told, slow] = times(2, () => new Told(spec.watched, spec.written));
	const quiet = { saw() {} };
	const pure = frames.every(({ ops }) => {
		const keys = ops.map(({ key }) => key);
		const inRuns = keys.every((key, i) => keys[i - 1] === key || keys.indexOf(key) === i);
		return inRuns && ops.every(({ op }) => op === "add" || op === "spawn");
	});
	if (pure) stats.saw(SAW.pure);
	for (const frame of frames) {
		stats.ops += frame.ops.length;
		one.frame(frame, told, stats, false);
		one.check(told, "one flush");
		one.checkNews(told);
		apart.frame({ ...frame, via: "commands" }, slow, quiet, true);
		apart.check(slow, "a flush after each command");
		stats.checks++;
		if (!pure) continue;
		const [a, b] = [one, apart].map(({ ecs }) => ecs.snapshots.stateHash());
		if (a !== b) differ("the hash of runs", `${a} with one flush, ${b} with a flush for each add`);
	}
	one.ecs.dispose();
	apart.ecs.dispose();
}

function makeRuns(rand) {
	const pure = chance(rand, 0.25);
	const spec = {
		capacity: pick(rand, [1, 2, 16]),
		watched: DENSE.filter(() => chance(rand, 0.6)),
		written: VALUED.filter(() => chance(rand, 0.5))
	};
	let next = 0;
	const values = (name) =>
		Object.fromEntries(
			Object.keys(SHAPES[name])
				.filter(() => chance(rand, 0.85))
				.map((field) => [field, upTo(rand, 90000) - 45000])
		);
	const parts = (most) =>
		times(1 + upTo(rand, most), () => {
			const name = pick(rand, NAMES);
			return [name, values(name)];
		});
	const unique = (list) => list.filter(([name], i) => list.findIndex(([n]) => n === name) === i);
	const add = (key) => {
		const single = chance(rand, 0.5);
		const list = parts(5);
		return { op: "add", key, single, parts: single ? list : unique(list) };
	};
	const run = (key) =>
		times(1 + upTo(rand, 4), () => {
			const roll = rand();
			if (pure || roll < 0.6) return add(key);
			if (roll < 0.85) return { op: "drop", key, name: pick(rand, NAMES) };
			if (roll < 0.95) return { op: "set", key, name: pick(rand, VALUED), value: upTo(rand, 999) };
			return { op: pick(rand, ["off", "on"]), key };
		});
	const frames = times(3 + upTo(rand, 6), () => {
		const keys = times(1 + upTo(rand, 4), () => upTo(rand, next + 1)).filter(
			(key, i, all) => key < next && all.indexOf(key) === i
		);
		const ops = keys.flatMap((key) => {
			const list = run(key);
			if (!pure && chance(rand, 0.12)) list.splice(upTo(rand, 3), 0, { op: "despawn", key });
			return list;
		});
		for (let i = next === 0 ? 5 : upTo(rand, 3); i > 0; i--) {
			const key = next++;
			ops.push({ op: "spawn", key, parts: unique(parts(4)) });
			if (chance(rand, 0.4)) ops.push(...run(key));
		}
		// Commands for two entities that take turns, so no run is longer than one call.
		if (!pure && chance(rand, 0.3)) ops.sort(() => rand() - 0.5);
		if (!pure && chance(rand, 0.4)) ops.splice(upTo(rand, ops.length), 0, { op: "flush" });
		if (!pure && chance(rand, 0.3)) {
			const name = pick(rand, ["A", "B", "C", "D"]);
			ops.unshift({ op: "fill", name, value: upTo(rand, 999) });
			// The component leaves an entity and comes back, before anybody reads the write.
			const key = upTo(rand, next);
			const drops = [name, pick(rand, DENSE)].map((one) => ({ op: "drop", key, name: one }));
			if (chance(rand, 0.6)) ops.splice(1, 0, ...drops, { op: "flush" }, add(key));
			if (chance(rand, 0.6))
				ops.push({ op: "add", key, single: true, parts: [[name, values(name)]] });
		}
		const queued = next > 5 && chance(rand, 0.3) && ops.every(({ op }) => op !== "spawn");
		return { via: queued ? "queue" : "commands", ops };
	});
	return { spec, frames };
}

function* cutsOfRuns({ frames }) {
	yield* partsOf(frames);
	for (const { ops } of frames) {
		yield* partsOf(ops);
		for (const { parts } of ops) if (parts !== undefined) yield* partsOf(parts);
	}
}

function showRun({ op, key, parts, name, value, single }) {
	const list = (parts ?? []).map(([n, v]) => `${n}(${Object.values(v)})`).join(", ");
	if (op === "add") return `add(e${key}, ${list})${single ? " one by one" : ""}`;
	if (op === "spawn") return `e${key} = spawn(${list})`;
	if (op === "drop") return `remove(e${key}, ${name})`;
	if (op === "fill") return `write ${value} to ${name}.x of every row`;
	if (op === "set") return `setField(e${key}, ${name}.x, ${value})`;
	return op === "flush" ? "flush" : `${op}(e${key})`;
}

// ── the ids ─────────────────────────────────────────────────────────────────
const LIVES = {
	high: "an id of 2 ** 30 or more",
	last: "a slot that is used up",
	full: "a world with as many entities as it holds",
	throw: "ids of a frame that threw",
	load: "ids after a load",
	fresh: "ids after a load into a new world"
};
const STARTS = [0, 1021, 2044];
/** One more than the last slot that an id can name, and the generation of a slot that is used up. */
const ALL_SLOTS = 2 ** 20;
const RETIRED = 2047;
const HALF = LIMIT / 2;
/** The next id of a slot is 2 ** 30 or more when its last one is this or more. */
const OLDEST = 2 ** 30 - 2 ** 20;

/** Every id that a world gave out: one bit for each life of each slot. */
class Given {
	constructor(slots = new Map()) {
		this.slots = slots;
	}

	copy() {
		return new Given(new Map([...this.slots].map(([slot, lives]) => [slot, lives.slice()])));
	}

	has(id) {
		const lives = this.slots.get(slotOf(id));
		return lives !== undefined && ((lives[id >>> 25] >>> ((id >>> 20) & 31)) & 1) === 1;
	}

	flip(id) {
		const slot = slotOf(id);
		if (!this.slots.has(slot)) this.slots.set(slot, new Uint32Array(64));
		this.slots.get(slot)[id >>> 25] ^= 1 << ((id >>> 20) & 31);
	}

	/** The last id of each slot. */
	*newest() {
		for (const [slot, lives] of this.slots) {
			const at = lives.findLastIndex((word) => word !== 0);
			if (at >= 0) yield [slot, slot + (at * 32 + 31 - Math.clz32(lives[at])) * 2 ** 20];
		}
	}

	/** The ids of one slot of every `step`. */
	*some(step, from) {
		for (const slot of this.slots.keys()) {
			if (slot % step !== from) continue;
			for (let id = slot; id < 2 ** 31; id += 2 ** 20) if (this.has(id)) yield id;
		}
	}
}

/** For each bundle, the save of a world with old slots, and the ids that it gave out. */
const OLD = new Map();

class Lives {
	constructor(lib, { start, slots, last }) {
		Object.assign(this, { lib, last, given: new Given(), live: [], log: [], young: new Set() });
		this.open();
		if (start === 0) return;
		const known = OLD.get(lib) ?? new Map();
		OLD.set(lib, known);
		const name = `${start} ${slots} ${last}`;
		if (!known.has(name)) {
			if (last) this.useUpTheRest();
			for (let i = 0; i < start; i++) this.kill(this.spawn(slots));
			known.set(name, { bytes: this.ecs.snapshots.capture(), given: this.given });
		}
		const { bytes, given } = known.get(name);
		this.ecs.snapshots.restore(bytes);
		this.given = given.copy();
		this.log = [];
		this.findYoung();
	}

	/** Leave the world with no slot but its first ones. With calls alone, that takes 2 ** 30 spawns. */
	useUpTheRest() {
		this.kill(this.spawn(LIMIT));
		const store = this.ecs._store;
		const slots = store._entityAllocator;
		store._growEntityIndex(ALL_SLOTS);
		slots.generations.fill(RETIRED, LIMIT);
		store._entityArchetypes.fill(-1, LIMIT);
		slots.setHighWater(ALL_SLOTS);
		slots.publishLength();
	}

	open() {
		const { lib } = this;
		this.ecs = lib.ECS.create({
			deterministic: true,
			memory: { entities: LEAST, columnCapacity: 1, maxBytes: 16 << 20 },
			onWarn: () => {},
			plugins: [lib.snapshots()]
		});
		this.def = this.ecs.registerComponent({ v: "i32" }, { name: "A" });
		this.bare = this.ecs.template();
		this.part = this.ecs.template(this.def({ v: 1 }));
		this.job = null;
		const system = this.ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const { job } = this;
				this.job = null;
				job?.(ctx);
			}
		});
		this.ecs.addSystems(lib.SCHEDULE.UPDATE, system);
		this.ecs.startup();
	}

	/** The slots that are free, and whose next id is below 2 ** 30. */
	findYoung() {
		const ages = new Map(this.given.newest());
		for (const id of this.live) ages.delete(slotOf(id));
		this.young = new Set([...ages].filter(([, id]) => id < OLDEST).map(([slot]) => slot));
	}

	born(id) {
		this.young.delete(slotOf(id));
		if (id >= 2 ** 30 && (!this.last || this.young.size > 0))
			differ("a worn slot", `a spawn gave ${id} while the world has slots with lower ids`);
		if (!Number.isInteger(id) || id < 0 || id >= 2 ** 31) differ("an id", `a spawn gave ${id}`);
		if (this.given.has(id)) differ("an id that came twice", `a spawn gave ${id} again`);
		this.given.flip(id);
		this.log.push(id);
	}

	spawn(count, ctx = null) {
		const many = Math.min(count, LIMIT - this.live.length);
		const ids =
			ctx === null
				? [...this.ecs.spawnMany(many % 2 === 0 ? this.bare : this.part, many)]
				: times(many, () => ctx.commands.spawn());
		for (const id of ids) {
			this.born(id);
			this.live.push(id);
		}
		return ids;
	}

	kill(ids, ctx = null) {
		for (const id of ids) (ctx?.commands ?? this.ecs).despawn(id);
		const dead = new Set(ids);
		for (const id of ids) if (id < OLDEST) this.young.add(slotOf(id));
		this.live = this.live.filter((id) => !dead.has(id));
	}

	do({ op, count, rounds, at, back }, stats, ctx = null) {
		switch (op) {
			case "turn":
				for (let i = 0; i < rounds; i++) {
					const ids = this.spawn(count, ctx);
					this.kill(back ? ids.reverse() : ids, ctx);
					ctx?.flush();
				}
				return;
			case "spawn":
				return void this.spawn(count, ctx);
			case "kill":
				this.kill(
					this.live.filter((_, i) => i % at === 0),
					ctx
				);
				return void ctx?.flush();
			case "full": {
				if (ctx !== null) return;
				this.refuse(LIMIT - this.live.length + 1);
				const ids = this.spawn(LIMIT);
				if (this.ecs.entityCount !== LIMIT)
					differ("a full world", `it has ${this.ecs.entityCount} entities, want ${LIMIT}`);
				this.refuse(1);
				stats.saw(LIVES.full);
				return this.kill(ids);
			}
		}
	}

	/** A spawn of one more than the room is refused as a whole. */
	refuse(count) {
		let error = null;
		try {
			this.ecs.spawnMany(this.bare, count);
		} catch (err) {
			error = err;
		}
		if (error?.category !== this.lib.ECS_ERROR.EID_MAX_INDEX_OVERFLOW)
			differ("one entity too many", `the spawn of ${count} gave ${error?.message ?? "no error"}`);
	}

	/** Run `ops`, and make the world forget them. */
	aside({ how, ops }, stats) {
		const { ecs, live } = this;
		const young = new Set(this.young);
		const mark = this.log.length;
		this.live = [...live];
		if (how === "throw") {
			this.job = (ctx) => {
				for (const op of ops) this.do(op, stats, ctx);
				throw STOP;
			};
			try {
				ecs.transact(1);
			} catch (err) {
				if (err !== STOP) throw err;
			}
		} else {
			const bytes = ecs.snapshots.capture();
			for (const op of ops) this.do(op, stats);
			if (how === "fresh") {
				ecs.dispose();
				this.open();
			}
			this.ecs.snapshots.restore(bytes);
		}
		Object.assign(this, { live, young });
		// The world never gave these ids out, so they may come again.
		for (const id of this.log.splice(mark)) this.given.flip(id);
		stats.saw(LIVES[how]);
	}

	check(step, from) {
		const { ecs, live } = this;
		const alive = new Set(live);
		for (const id of live) if (!ecs.isAlive(id)) differ("a living id", `${id} is dead`);
		if (ecs.entityCount !== live.length)
			differ("entityCount", `${ecs.entityCount}, want ${live.length}`);
		for (const id of this.given.some(step, from)) {
			if (!alive.has(id) && ecs.isAlive(id)) differ("a dead id", `${id} is alive again`);
		}
	}
}

function playLives(lib, { script, ...from }, stats) {
	const w = new Lives(lib, from);
	const twin = new Lives(lib, from);
	const same = (when) => {
		const [a, b] = [w, twin].map(({ ecs }) => ecs.snapshots.stateHash());
		if (a !== b) differ("the hash of the slots", `${a} after saves and throws, ${b} without them`);
		const at = w.log.findIndex((id, i) => id !== twin.log[i]);
		if (at >= 0) {
			const why = `spawn ${at} ${when} gave ${w.log[at]}, and ${twin.log[at]} without saves and throws`;
			differ("the next ids", why);
		}
	};
	script.forEach((step, i) => {
		stats.ops++;
		if (step.ops !== undefined) w.aside(step, stats);
		else for (const one of [w, twin]) one.do(step, stats);
		stats.checks++;
		w.check(256, i);
		same("in the script");
	});
	for (const one of [w, twin]) one.spawn(LIMIT);
	same("at the end");
	w.check(16, 3);
	// The same slots are free in both, in another order.
	w.kill([...w.live].reverse());
	twin.kill([...twin.live]);
	const hashes = [w, twin].map(({ ecs }) => ecs.snapshots.stateHash());
	if (hashes[0] === hashes[1]) {
		const start = w.log.length;
		for (const one of [w, twin]) one.spawn(HALF);
		if (w.log.slice(start).join() !== twin.log.slice(start).join())
			differ("the next ids of two worlds with one hash", `both have the hash ${hashes[0]}`);
	}
	if (w.log.some((id) => id >= 2 ** 30)) stats.saw(LIVES.high);
	if (w.log.some((id) => slotOf(id) >= LIMIT)) stats.saw(LIVES.last);
	w.ecs.dispose();
	twin.ecs.dispose();
}

function makeLives(rand) {
	const start = pick(rand, STARTS);
	const slots = start === 0 ? 0 : pick(rand, [LIMIT, LIMIT, HALF]);
	// A slot needs lives for the whole script when the world has no other slots.
	const last = start === 1021 && chance(rand, 0.6);
	const change = () => {
		const roll = rand();
		const count = pick(rand, [1, 5, 100, HALF, LIMIT, LIMIT]);
		if (roll < 0.5) {
			return { op: "turn", count, rounds: 1 + upTo(rand, 4), back: chance(rand, 0.5) };
		}
		if (roll < 0.7) return { op: "spawn", count };
		if (roll < 0.88) return { op: "kill", at: 1 + upTo(rand, 3) };
		return { op: "full" };
	};
	const script = times(8, () => {
		if (!chance(rand, 0.4)) return change();
		return { how: pick(rand, ["throw", "load", "fresh"]), ops: times(1 + upTo(rand, 3), change) };
	});
	return { start, slots, last, script };
}

export const CALL_FAMILIES = {
	runs: {
		...plainFamily({
			salt: 0x510e527f,
			seeds: 500,
			make: makeRuns,
			play: playRuns,
			needs: Object.values(SAW)
		}),
		cutsOf: cutsOfRuns,
		show: ({ spec, frames }) => [
			`world: ${JSON.stringify(spec)}`,
			...frames.map(({ via, ops }) => `  ${via}: ${ops.map(showRun).join("; ")}`)
		]
	},
	ids: plainFamily({
		salt: 0x1f83d9ab,
		seeds: 60,
		make: makeLives,
		play: playLives,
		needs: Object.values(LIVES)
	})
};
