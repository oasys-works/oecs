/**
 * The joins of the stale layer: queries with two to four sparse components, over few and many
 * members, and over low and high slots. The model is one set of names for each entity.
 *
 * The order of a join is free, so nothing here names one. The walks of one query agree on it,
 * `firstEntity` is its first entity, and a world that is read after each step has the order of a
 * world with the same calls that nobody read before.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, partsOf, plainFamily, times, upTo } from "./layer.mjs";
import { idsOf } from "./stale_world.mjs";

const STOP = new Error("the frame threw on purpose");
const SPARSE = ["S0", "S1", "S2", "S3"];
const NAMES = ["A", "T", ...SPARSE];
const SAW = {
	four: "a join of four sparse components",
	small: "a join of a small component with a large one",
	respawn: "a member whose slot had another member before",
	throw: "a frame that threw between two joins",
	load: "a load between two joins",
	sparse: "a sparse load between two joins",
	high: "a member in a high slot",
	single: "a join with one entity",
	inside: "an entity that stopped matching inside a walk",
	back: "a load inside a walk"
};

class Joined {
	constructor(lib, { capacity, below }, queries) {
		this.lib = lib;
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { entities: 16384, columnCapacity: capacity, maxBytes: 16 << 20 },
			plugins: [lib.relations(), lib.snapshots()]
		});
		this.ecs = ecs;
		this.def = {
			A: ecs.registerComponent({ v: "i32" }, { name: "A" }),
			T: ecs.registerComponent({}, { name: "T" })
		};
		SPARSE.forEach((name, i) => {
			const schema = i === 3 ? {} : { v: "i32" };
			this.def[name] = ecs.registerComponent(schema, { name, storage: "sparse" });
		});
		this.all = [];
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
		ecs.startup();
		if (below > 0) ecs.spawnMany(ecs.template(this.def.T), below);
		this.specs = queries;
		this.queries = queries.map(({ all, none, whole }) => {
			const query = ecs.query(...all.map((name) => this.def[name]));
			const less = none.length > 0 ? query.not(...none.map((name) => this.def[name])) : query;
			return whole ? less.includeDisabled() : less;
		});
	}

	part(name, v) {
		return name === "T" || name === "S3" ? this.def[name] : this.def[name]({ v });
	}

	/** The entities that a step names. An id that died is in none of them. */
	members({ from, by, count }) {
		const live = this.all.filter(({ dead }) => !dead);
		const out = [];
		for (let i = from; i < live.length && out.length < count; i += by) out.push(live[i]);
		return out;
	}

	run(step, ctx = null) {
		const { ecs, def } = this;
		const { op, names = [], v = 0 } = step;
		const to = ctx?.commands;
		if (op === "spawn") {
			const parts = names.map((name) => this.part(name, v));
			const ids =
				ctx === null
					? ecs.spawnMany(ecs.template(...parts), step.count)
					: times(step.count, () => to.spawn(...parts));
			for (const id of ids) this.all.push({ id, off: false, dead: false, held: new Set(names) });
			return;
		}
		for (const e of this.members(step)) {
			const { id, held } = e;
			switch (op) {
				case "add":
					for (const name of names) {
						held.add(name);
						if (ctx === null) ecs.addComponent(id, this.part(name, v));
						else if (step.now && name === "S3") ctx.addSparse(id, def[name]);
						else if (step.now) ctx.addSparse(id, def[name], { v });
						else to.add(id, this.part(name, v));
					}
					break;
				case "drop":
					for (const name of names) {
						if (!held.delete(name)) continue;
						if (ctx === null) ecs.removeComponent(id, def[name]);
						else if (step.now) ctx.removeSparse(id, def[name]);
						else to.remove(id, def[name]);
					}
					break;
				case "despawn":
					e.dead = true;
					(to ?? ecs).despawn(id);
					break;
				case "off":
				case "on":
					e.off = op === "off";
					(to ?? ecs)[op === "off" ? "disable" : "enable"](id);
			}
		}
	}

	do(step) {
		if (step.op === "inside") return this.inside(step);
		if (step.ops !== undefined) return this.undo(step);
		if (step.via === "host") return this.run(step);
		this.job = (ctx) => this.run(step, ctx);
		this.ecs.update(1);
	}

	/** Change the world at one entity of a walk. An entity comes when it matches at its turn. */
	inside({ at, query, change, load }) {
		const spec = this.specs[query % this.specs.length];
		const { snapshots } = this.ecs;
		const names = spec.none.filter((name) => SPARSE.includes(name));
		const saved = load && { bytes: snapshots.capture(), all: structuredClone(this.all) };
		if (load) this.run({ op: "add", ...change, names: spec.all, v: 5 });
		else if (names.length === 0) return;
		const idsNow = () => new Set(this.want(spec).map(({ id }) => id));
		const before = idsNow();
		let now = before;
		const got = new Set();
		this.queries[query % this.queries.length].forEachEntity((id) => {
			if (!now.has(id))
				differ("a walk that changes", `it gave ${id}, which does not match any more`);
			if (got.has(id) && !load) differ("a walk that changes", `it gave ${id} twice`);
			got.add(id);
			if (got.size !== at + 1 || now !== before) return;
			if (load) {
				snapshots.restore(saved.bytes);
				this.all = saved.all;
			} else this.run({ op: "add", ...change, names, v: 5 });
			now = idsNow();
			if ([...before].some((one) => !now.has(one))) this.seen = SAW[load ? "back" : "inside"];
		});
		const missed = [...before].find((id) => now.has(id) && !got.has(id));
		if (missed !== undefined && !load) differ("a walk that changes", `it missed ${missed}`);
	}

	undo({ op, ops }) {
		const { ecs } = this;
		const { snapshots } = ecs;
		const all = structuredClone(this.all);
		if (op === "throw") {
			this.job = (ctx) => {
				for (const one of ops) {
					this.run(one, ctx);
					ctx.flush();
				}
				throw STOP;
			};
			try {
				ecs.transact(1);
			} catch (err) {
				if (err !== STOP) throw err;
			}
		} else {
			const bytes = op === "load" ? snapshots.capture() : snapshots.captureSparse();
			for (const one of ops) this.run(one);
			if (op === "load") snapshots.restore(bytes);
			else snapshots.restoreSparse(bytes);
		}
		this.all = all;
	}

	want({ all, none, whole }) {
		return this.all.filter(
			({ dead, off, held }) =>
				!dead &&
				(whole || !off) &&
				all.every((name) => held.has(name)) &&
				!none.some((name) => held.has(name))
		);
	}

	/** Compare each join with the model, and give the orders. */
	read(specs, stats) {
		return this.queries.map((query, i) => {
			const spec = specs[i];
			const name = `query(${spec.all})${spec.none.length > 0 ? `.not(${spec.none})` : ""}${spec.whole ? ".includeDisabled()" : ""}`;
			const order = idsOf(query);
			stats.checks++;
			const want = new Set(this.want(spec).map(({ id }) => id));
			const got = new Set(order);
			const missed = [...want].find((id) => !got.has(id));
			if (missed !== undefined) differ("a join", `${name} missed the entity ${missed}`);
			const extra = order.find((id) => !want.has(id));
			if (extra !== undefined) differ("a join", `${name} gave ${extra}, which does not match`);
			if (got.size < order.length) differ("a join", `${name} gave an entity twice`);
			const runs = [];
			query.forEachIds((ids, count) => {
				for (let k = 0; k < count; k++) runs.push(ids[k]);
			});
			if (runs.join() !== order.join())
				differ("the order of forEachIds", `${name}: ${runs} and ${order} from forEachEntity`);
			const first = query.firstEntity();
			if (first !== order[0])
				differ(
					"firstEntity of a join",
					`${name} gave ${first}, and the walk starts with ${order[0]}`
				);
			let single = null;
			try {
				single = query.singleEntity();
			} catch (err) {
				if (err.category !== this.lib.ECS_ERROR.QUERY_NOT_SINGLETON) throw err;
			}
			if (single !== (want.size === 1 ? order[0] : null))
				differ("singleEntity of a join", `${name} gave ${single} for ${want.size} entities`);
			if (want.size === 1) stats.saw(SAW.single);
			return `${name}: ${order}`;
		});
	}
}

function playJoins(lib, { spec, queries, script }, stats) {
	const read = new Joined(lib, spec, queries);
	const late = new Joined(lib, spec, queries);
	for (const step of script) {
		stats.ops++;
		read.do(step);
		late.do(step);
		if (step.ops !== undefined) stats.saw(SAW[step.op]);
		if (read.seen !== undefined) stats.saw(read.seen);
		read.seen = undefined;
		read.read(queries, stats);
	}
	const sizes = Object.fromEntries(
		SPARSE.map((name) => [name, read.want({ all: [name], none: [], whole: true }).length])
	);
	for (const { all } of queries) {
		const list = all.filter((name) => SPARSE.includes(name)).map((name) => sizes[name]);
		if (list.length === 4) stats.saw(SAW.four);
		if (Math.min(...list) < 8 && Math.max(...list) > 200) stats.saw(SAW.small);
	}
	const held = read.all.filter(({ dead, held }) => !dead && held.has("S0"));
	if (held.some(({ id }) => id >= 2 ** 21)) stats.saw(SAW.respawn);
	if (held.some(({ id }) => (id & 0xfffff) > 5000)) stats.saw(SAW.high);
	const [mine, its] = [read, late].map((w) => w.read(queries, stats));
	mine.forEach((order, i) => {
		if (order === its[i]) return;
		differ("the order of a join", `${order} after many reads, ${its[i]} in a world without them`);
	});
	if (read.ecs.snapshots.stateHash() !== late.ecs.snapshots.stateHash())
		differ("two hashes of one history", "a world that was read has another hash");
	read.ecs.dispose();
	late.ecs.dispose();
}

const some = (rand, list, p) => list.filter(() => chance(rand, p));
const few = (rand, list, most) => [...new Set(times(1 + upTo(rand, most), () => pick(rand, list)))];
/** Around the bits of one word, and far past it. */
const BELOW = [0, 0, 1, 31, 32, 63, 64, 1000, 6000];
const COUNTS = [0, 1, 2, 31, 33, 64, 300, 900];

function makeJoins(rand) {
	const spec = { capacity: pick(rand, [1, 16]), below: pick(rand, BELOW) };
	const queries = times(5, () => {
		const all = [...SPARSE].sort(() => rand() - 0.5).slice(0, 2 + upTo(rand, 3));
		const rest = SPARSE.filter((name) => !all.includes(name));
		if (chance(rand, 0.3)) all.push(pick(rand, ["A", "T"]));
		return { all, none: some(rand, rest, 0.5), whole: chance(rand, 0.3) };
	});
	const range = () => ({
		from: chance(rand, 0.5) ? 0 : upTo(rand, 80),
		by: pick(rand, [1, 1, 2, 3, 7, 32]),
		count: pick(rand, COUNTS)
	});
	const change = () => {
		const names = few(rand, SPARSE, 3);
		const how = { via: pick(rand, ["host", "commands"]), now: chance(rand, 0.4) };
		const roll = rand();
		if (roll < 0.12) return { op: "despawn", ...how, ...range(), count: pick(rand, [1, 5, 60]) };
		if (roll < 0.3)
			return {
				op: "spawn",
				...how,
				names: few(rand, NAMES, 5),
				v: 1,
				count: pick(rand, [1, 5, 60])
			};
		if (roll < 0.62) return { op: "add", ...how, ...range(), names, v: 2 };
		if (roll < 0.88) return { op: "drop", ...how, ...range(), names };
		return { op: pick(rand, ["off", "on"]), ...how, ...range() };
	};
	const script = [
		{ op: "spawn", via: "host", names: ["A"], v: 0, count: pick(rand, [3, 40, 200, 700]) },
		...SPARSE.map((name) => ({ op: "add", via: "host", ...range(), names: [name], v: 1 }))
	];
	for (let i = 0; i < 12; i++) {
		if (chance(rand, 0.3)) {
			const at = pick(rand, [0, 0, 1, 5, 40]);
			const [query, load] = [upTo(rand, queries.length), chance(rand, 0.4)];
			script.push({ op: "inside", at, query, load, change: range() });
		} else if (!chance(rand, 0.25)) script.push(change());
		else {
			const op = pick(rand, ["throw", "load", "sparse"]);
			const ops = times(1 + upTo(rand, 3), change);
			// The sparse data of an entity that is gone has no place to go back to.
			const loose = op === "sparse" ? ops.filter((one) => ["add", "drop"].includes(one.op)) : ops;
			script.push({ op, ops: loose });
		}
	}
	return { spec, queries, script };
}

export const JOIN_FAMILIES = {
	joins: {
		...plainFamily({
			salt: 0x3c6ef372,
			seeds: 120,
			make: makeJoins,
			play: playJoins,
			needs: Object.values(SAW)
		}),
		*cutsOf({ script, queries }) {
			yield* partsOf(script);
			yield* partsOf(queries, 1);
			for (const { ops, names } of script) {
				if (ops !== undefined) yield* partsOf(ops);
				if (names !== undefined) yield* partsOf(names, 1);
			}
		}
	}
};
