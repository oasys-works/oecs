/**
 * The reads of the stale layer: queries that live as long as their world, while entities come
 * and go on every path. The rules:
 *
 *   - a query gives the entities of the model, also when nobody read it for a long time, and when
 *     more archetypes changed since then than it has,
 *   - `firstEntity`, `singleEntity` and each walk agree with `forEachEntity`,
 *   - a hierarchy goes by depth and then by slot, also when one link far above moved, when a link
 *     came back, and when nothing changed at all,
 *   - a join of sparse components gives the entities of the model. Its order is free. Yet it is
 *     one order for all walks, and for a world that nobody read before.
 *
 * The query layer gives the model, the random queries and the comparison.
 */
import { differ } from "./entities.mjs";
import { chance, partsOf, plainFamily, times, upTo } from "./layer.mjs";
import { World, checkQuery } from "./queries.mjs";
import { COLUMNS, DENSE, SPARSE, VALUED, pick, randomOp, randomQuery } from "./query_model.mjs";
import { Facts, expected, has, isDense, show as showQuery, showOp } from "./query_model.mjs";

const STOP = new Error("the frame threw on purpose");
const VIAS = ["host", "host", "commands", "queue"];
const EXTRA = times(8, (i) => `E${i}`);
/** Around the number of changes that a short log can hold, and far past it. */
const GAPS = [0, 1, 2, 5, 20, 63, 64, 65, 130, 300];

// ── the world ───────────────────────────────────────────────────────────────
/** The world of the query layer, with more paths to a change. The tags `E0` and up are in no
 * query, so they only make more archetypes. */
class Held extends World {
	constructor(lib, spec) {
		const memory = { columnCapacity: spec.capacity, entities: spec.entities };
		super(lib, spec, { memory, plugins: [lib.snapshots()], deterministic: true });
		const { ecs } = this;
		for (const name of EXTRA) this.def[name] = ecs.registerComponent({}, { name });
		this.ran = true;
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
		ecs.startup();
	}

	part(name, v = 0) {
		return VALUED.includes(name) ? this.def[name]({ v }) : this.def[name];
	}

	change(ops, via) {
		if (via === "host") for (const op of ops) this.apply(op);
		else if (via === "commands") {
			this.job = (ctx) => ops.forEach((op) => this.command(op, ctx));
			this.ecs.update(1);
		} else {
			for (const op of ops) this.enqueue(op);
			this.ecs.update(1);
		}
	}

	command(op, ctx) {
		const [kind, key, name, value] = op;
		if (kind === "sprinkle") return;
		if (["set", "link", "unlink"].includes(kind)) ctx.flush();
		if (!this.facts.apply(op)) return;
		const { commands } = ctx;
		const id = this.ids[key];
		switch (kind) {
			case "spawn":
				return this._spawned(commands.spawn(...key.map((n) => this.part(n))));
			case "many":
				for (let i = 0; i < key; i++) {
					this._spawned(commands.spawn(...name.map((n) => this.part(n))));
				}
				return;
			case "despawn":
				return void commands.despawn(id);
			case "add":
				return void commands.add(id, this.part(name, value));
			case "drop":
				return void commands.remove(id, this.def[name]);
			case "set":
				return void ctx.setField(id, this.def[name], "v", value);
			case "off":
				return void commands.disable(id);
			case "on":
				return void commands.enable(id);
			case "link":
				return void ctx.addRelation(id, this.relation[name], this.ids[value]);
			default:
				return void ctx.removeRelation(id, this.relation[name]);
		}
	}

	enqueue(op) {
		const [kind, key, name, value] = op;
		if (kind === "sprinkle") return;
		const waits = this.ids.length < this.facts.spawned;
		if (["set", "link", "unlink"].includes(kind) || waits) this.ecs.update(1);
		const { queue, def, lib } = this;
		const targets =
			kind === "unlink" ? [...(this.facts.live.get(key)?.links[name] ?? [])] : [value];
		if (!this.facts.apply(op)) return;
		const id = this.ids[key];
		const valuesOf = (n, v) => (VALUED.includes(n) ? { v } : {});
		const spawn = (names) => {
			const entries = names.map((n) => lib.spawnEntry(def[n], valuesOf(n, 0)));
			queue.spawn(entries, (e) => this._spawned(e));
		};
		switch (kind) {
			case "spawn":
				return spawn(key);
			case "many":
				for (let i = 0; i < key; i++) spawn(name);
				return;
			case "despawn":
				return void queue.despawn(id);
			case "add":
				return void queue.add(id, def[name], valuesOf(name, value));
			case "drop":
				return void queue.remove(id, def[name]);
			case "set":
				return void queue.setField(id, def[name], "v", value);
			case "off":
				return void queue.disable(id);
			case "on":
				return void queue.enable(id);
			default: {
				const command = kind === "link" ? "add_relation" : "remove_relation";
				for (const target of targets) {
					const relation = this.relation[name];
					queue.push({ kind: command, eid: id, relation, target: this.ids[target] });
				}
			}
		}
	}

	keep() {
		const facts = new Facts(this.facts);
		facts.live = structuredClone(this.facts.live);
		facts.spawned = this.facts.spawned;
		const [ids, keys] = [[...this.ids], new Map(this.keys)];
		return () => Object.assign(this, { facts, ids, keys });
	}

	/** Changes that go away again, in a frame that throws or before a load. */
	undo({ how, ops, looks }, look) {
		const back = this.keep();
		if (how === "throw") {
			this.job = (ctx) => {
				for (const op of ops) this.command(op, ctx);
				ctx.flush();
				look(looks);
				throw STOP;
			};
			try {
				this.ecs.transact(1);
			} catch (err) {
				if (err !== STOP) throw err;
			}
			back();
			return;
		}
		const bytes = this.ecs.snapshots.capture();
		this.change(ops, "host");
		look(looks);
		back();
		this.ecs.snapshots.restore(bytes);
	}
}

// ── the queries that stay ───────────────────────────────────────────────────
const SAW = {
	gap: "a query that nobody read while many archetypes changed",
	many: "a query with more archetypes than a word has bits",
	throw: "a frame that threw between two looks",
	load: "a load between two looks",
	link: "a link that changed between two walks",
	cancel: "a link that came back",
	none: "two walks with nothing between them",
	deep: "a hierarchy of many levels",
	leave: "several commands for one entity that empty its archetype",
	inside: "a link that changed inside a walk, and a walk again there"
};

const kindOf = (e) =>
	[...e.held]
		.filter((name) => !SPARSE.includes(name))
		.sort()
		.join();

/** An archetype that lost its last entity is in no list of a query. */
function checkGroups({ facts }, query, q) {
	if (!isDense(query)) return;
	const want = new Set(expected(facts, query).map((key) => kindOf(facts.live.get(key)))).size;
	const sizes = [];
	q.forEachArchetype((arch) => void sizes.push(arch.entityCount));
	const text = showQuery(query);
	if (sizes.includes(0)) differ("an empty archetype", `${text}.forEachArchetype gave an empty one`);
	if (sizes.length !== want)
		differ("the archetypes of a query", `${text} gave ${sizes.length} archetypes, want ${want}`);
	if (q.some(() => true) !== want > 0) differ("some", `${text}.some gave ${want === 0}`);
}

/** Links that change inside a walk leave it as it was, also when it walks again there. */
function walkInside(w, { query, q }, { at, inside }, count) {
	if (q === null) return;
	const want = expected(w.facts, query, w.id);
	const got = [];
	const again = () => {
		if (got.length - 1 !== at) return;
		for (const op of inside) w.apply(op);
		checkQuery(w, query, q, count);
	};
	q.forEachEntity((id) => {
		got.push(id);
		again();
	});
	const ids = want.map(w.id);
	if (got.join() === ids.join()) return;
	differ("a walk that links", `${showQuery(query)} gave ${got}, and it began with ${ids}`);
}

function playReads(lib, { spec, queries, script }, stats) {
	const w = new Held(lib, spec);
	const memo = new Map();
	const count = { checks: 0, partial: 0, changed: 0 };
	// Half of the queries are older than all archetypes.
	const asked = queries.map((query, i) => ({
		query,
		q: i % 2 === 0 ? w.build(query, memo) : null,
		asleep: 0
	}));
	const look = (list) => {
		for (const at of list) {
			const one = asked[at % asked.length];
			if (one === undefined) continue;
			if (one.asleep >= 65) stats.saw(SAW.gap);
			if (one.asleep === 0) stats.saw(SAW.none);
			one.asleep = 0;
			one.q ??= w.build(one.query, memo);
			checkQuery(w, one.query, one.q, count);
			checkGroups(w, one.query, one.q);
		}
	};
	const slept = (n) => asked.forEach((one) => (one.asleep += n));
	for (const step of script) {
		stats.ops++;
		if (step.look !== undefined) {
			look(step.look);
			const groups = new Set([...w.facts.live.values()].map(kindOf));
			if (groups.size > 64) stats.saw(SAW.many);
			if ([...w.facts.live.keys()].some((key) => w.facts.depth(key, "Tree") > 8)) {
				stats.saw(SAW.deep);
			}
		} else if (step.inside !== undefined) {
			walkInside(w, asked[step.query % asked.length], step, count);
			stats.saw(SAW.inside);
		} else if (step.how !== undefined) {
			w.undo(step, look);
			slept(step.ops.length);
			stats.saw(SAW[step.how]);
		} else {
			w.change(step.ops, step.via);
			slept(step.ops.length);
			if (step.saw !== undefined) stats.saw(SAW[step.saw]);
		}
	}
	look(asked.keys());
	asked.forEach(({ query }) => checkQuery(w, query, w.build(query, null), count));
	stats.checks += count.checks;
	w.ecs.dispose();
}

const some = (rand, list, p) => list.filter(() => chance(rand, p));
const pads = (rand) => pick(rand, [0, 0, 29, 61]);

function makeHeld(rand) {
	const bare = chance(rand, 0.25);
	const spec = { bare, pad: pads(rand), capacity: pick(rand, [1, 4, 16]), entities: 8192 };
	const facts = new Facts({ bare });
	const script = [];
	const kinds = pick(rand, [0, 2, 4, 8]);
	const extra = EXTRA.slice(0, kinds);
	const draw = () => {
		if (extra.length === 0 || chance(rand, 0.6)) return randomOp(rand, facts);
		const key = pick(rand, [...facts.live.keys()]);
		const name = pick(rand, extra);
		return [facts.live.get(key)?.held.has(name) ? "drop" : "add", key, name, 0];
	};
	const change = (count, make = draw) => {
		const ops = [];
		for (let i = 0; i < count; i++) {
			const op = make();
			if (facts.apply(op)) ops.push(op);
		}
		return ops;
	};
	/** The last enabled entities of one archetype go, and then one comes. */
	const dark = () => {
		const keys = [...facts.live.keys()];
		const kind = kindOf(facts.live.get(pick(rand, keys)));
		const all = keys.filter((key) => kindOf(facts.live.get(key)) === kind);
		const [name] = kind.split(",");
		if (all.length > 4 || name === "") return [];
		const ops = all.map((key) => ["off", key]);
		if (chance(rand, 0.7)) ops.push(["spawn", kind.split(",")]);
		else ops.push([pick(rand, ["on", "despawn"]), pick(rand, all)]);
		return ops.filter((op) => facts.apply(op));
	};
	/** Every entity of one archetype gets, or loses, several components in one flush. */
	const leave = () => {
		const kind = kindOf(facts.live.get(pick(rand, [...facts.live.keys()])));
		const all = [...facts.live.keys()].filter((key) => kindOf(facts.live.get(key)) === kind);
		const held = kind === "" ? [] : kind.split(",");
		if (all.length > 4) return [];
		const drops = held.length > 2 && chance(rand, 0.6);
		const names = [...(drops ? held : [...DENSE, ...extra].filter((n) => !held.includes(n)))];
		const some = names.sort(() => rand() - 0.5).slice(0, 2);
		const ops = all.flatMap((key) =>
			some.map((name) => (drops ? ["drop", key, name] : ["add", key, name, 1]))
		);
		return ops.filter((op) => facts.apply(op));
	};
	const size = pick(rand, [12, 40, 120]);
	const first = change(size, () => {
		const names = [
			...some(rand, DENSE, 0.45),
			...some(rand, SPARSE, 0.3),
			...some(rand, extra, 0.4)
		];
		return ["spawn", names.length > 0 ? names : ["A"]];
	});
	script.push({ ops: first, via: "host" });
	const queries = times(8, () =>
		randomQuery(rand, facts, {
			where: true,
			accept: (query) => !has(query, "changed")
		})
	);
	// One query is often the only one that anybody reads.
	const whole = queries.findIndex((query) => has(query, "includeDisabled"));
	const alone = chance(rand, 0.5) ? Math.max(0, whole) : upTo(rand, queries.length);
	const list = () =>
		chance(rand, 0.4) ? [alone] : some(rand, [...queries.keys()], pick(rand, [0.1, 0.4, 1]));
	script.push({ look: [...queries.keys()] });
	for (let i = 0; i < 12; i++) {
		const roll = rand();
		if (roll < 0.25) {
			const copy = new Facts(facts);
			Object.assign(copy, { live: structuredClone(facts.live), spawned: facts.spawned });
			const ops = change(pick(rand, GAPS));
			Object.assign(facts, { live: copy.live, spawned: copy.spawned });
			script.push({ how: pick(rand, ["throw", "load"]), ops, looks: list() });
		} else if (roll < 0.47) {
			for (const op of dark()) script.push({ ops: [op], via: pick(rand, VIAS) }, { look: list() });
		} else if (roll < 0.63) {
			const [ops, via] = [leave(), pick(rand, ["commands", "queue"])];
			script.push({ ops, via, ...(ops.length > 0 ? { saw: "leave" } : {}) });
		} else script.push({ ops: change(pick(rand, GAPS)), via: pick(rand, VIAS) });
		script.push({ look: chance(rand, 0.8) ? list() : [...queries.keys()] });
	}
	return { spec, queries, script };
}

// ── the hierarchies ─────────────────────────────────────────────────────────
const TERMS = [
	[],
	[["not", "T"]],
	[["and", "S"]],
	[["includeDisabled"]],
	[["not", "S"]],
	[["and", "B"], ["includeDisabled"]],
	[["andRelation", "Tree"]]
];

function makeOrders(rand) {
	const spec = { bare: false, pad: 0, capacity: pick(rand, [4, 64]), entities: 4096 };
	const facts = new Facts();
	const size = pick(rand, [6, 20, 80]);
	const all = ["Tree", "Hold"];
	const live = () => [...facts.live.keys()];
	const run = (ops) => ops.filter((op) => facts.apply(op));
	const names = () => ["A", ...some(rand, ["B", "T", "S"], 0.4)];
	const script = [{ ops: run(times(size, () => ["spawn", names()])), via: "host" }];
	const near = pick(rand, [2, 5, size]);
	const links = [];
	for (const relation of all) {
		for (let key = 1; key < size; key++) {
			if (chance(rand, 0.1)) continue;
			links.push(["link", key, relation, Math.max(0, key - 1 - upTo(rand, near))]);
		}
	}
	script.push({ ops: run(links.sort(() => rand() - 0.5)), via: pick(rand, VIAS) });
	const queries = all.flatMap((relation) =>
		times(3, (i) => {
			const depth = i === 2 ? [upTo(rand, 4)] : [];
			return [["query", "A"], ...pick(rand, TERMS), ["hierarchy", relation, ...depth]];
		})
	);
	const look = () => script.push({ look: [...queries.keys()] });
	look();
	const parentOf = (key, relation) => facts.live.get(key).links[relation].values().next().value;
	const kinds = {
		none: () => [],
		link: () => [["link", pick(rand, live()), pick(rand, all), pick(rand, live())]],
		far: () => {
			const relation = pick(rand, all);
			const top = live().filter((key) => facts.depth(key, relation) === 0);
			return [["link", pick(rand, top), relation, pick(rand, live())]];
		},
		cancel: () => {
			const relation = pick(rand, all);
			const key = pick(rand, live());
			const old = parentOf(key, relation);
			const other = ["link", key, relation, pick(rand, live())];
			if (old === undefined) return [other, ["unlink", key, relation]];
			const away = chance(rand, 0.5) ? other : ["unlink", key, relation];
			return [away, ["link", key, relation, old]];
		},
		enter: () => {
			const key = pick(rand, live());
			const name = pick(rand, ["A", "B", "T", "S"]);
			return [[facts.live.get(key).held.has(name) ? "drop" : "add", key, name, 1]];
		},
		toggle: () => {
			const key = pick(rand, live());
			return [[facts.live.get(key).off ? "on" : "off", key]];
		},
		despawn: () => [["despawn", pick(rand, live())]],
		again: () => {
			const key = facts.spawned;
			const relation = pick(rand, all);
			return [
				["despawn", pick(rand, live())],
				["spawn", names()],
				["link", key, relation, pick(rand, live())]
			];
		}
	};
	for (let i = 0; i < 26 && facts.live.size > 3; i++) {
		const kind = pick(rand, Object.keys(kinds));
		const roll = rand();
		if (roll < 0.15) {
			const inside = run([...kinds.link(), ...kinds.far()]);
			script.push({ inside, at: upTo(rand, 4), query: upTo(rand, queries.length) });
		} else if (roll < 0.28) {
			const saved = [structuredClone(facts.live), facts.spawned];
			const ops = run([...kinds[kind](), ...kinds.link()]);
			[facts.live, facts.spawned] = saved;
			script.push({
				how: pick(rand, ["throw", "load"]),
				ops,
				looks: some(rand, [...queries.keys()], 0.5)
			});
		} else {
			const saw = ["cancel", "link"].includes(kind) ? { saw: kind } : {};
			script.push({ ops: run(kinds[kind]()), via: pick(rand, VIAS), ...saw });
		}
		look();
	}
	return { spec, queries, script };
}

const readsFamily = (family) => ({
	...plainFamily({ ...family, play: playReads }),
	*cutsOf({ script, queries }) {
		yield* partsOf(script);
		yield* partsOf(queries, 1);
		for (const { ops, look, looks, inside } of script) {
			for (const list of [ops, look, looks, inside]) if (list !== undefined) yield* partsOf(list);
		}
	},
	show: ({ spec, queries, script }) => [
		`world: ${JSON.stringify(spec)}`,
		...queries.map((query, i) => `query ${i}: ${showQuery(query)}`),
		...script.map(({ look, how, ops, looks, via, inside, at, query }) => {
			if (inside !== undefined) {
				return `  walk query ${query}, and at entity ${at} [${inside.map(showOp).join("; ")}] and walk again`;
			}
			if (look !== undefined) return `  read the queries ${look}`;
			const text = ops.map(showOp).join("; ");
			if (how === undefined) return `  ${via}: ${text}`;
			const end = how === "throw" ? "transact that throws" : "save, and load after";
			return `  ${end} [${text}] and a read of ${looks}`;
		})
	]
});

export const READ_FAMILIES = {
	held: readsFamily({
		salt: 0x7f4a7c15,
		seeds: 160,
		make: makeHeld,
		needs: [SAW.gap, SAW.many, SAW.throw, SAW.load, SAW.leave]
	}),
	orders: readsFamily({
		salt: 0x4cf5ad43,
		seeds: 200,
		make: makeOrders,
		needs: [SAW.throw, SAW.load, SAW.link, SAW.cancel, SAW.none, SAW.deep, SAW.inside]
	})
};
