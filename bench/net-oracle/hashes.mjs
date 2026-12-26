/**
 * The hash layer: two worlds with nearly the same history. The layer reads the whole state of
 * both, and holds these rules:
 *
 *   - `stateHash` is equal exactly when the states are equal, whatever led to them,
 *   - two worlds with one hash give their next entities the same ids,
 *   - a save that is loaded into a new world keeps the hash.
 *
 * A state is the rows of each archetype in their order, with the ids and the values, the rows
 * that are disabled, the entities that are alive, the free slots, and the sparse data and links.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { rng } from "./spec.mjs";

const SALT = 0x51c0de;
const chance = (rand, p) => rand() < p;
const upTo = (rand, n) => Math.floor(rand() * n);
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const PARTS = {
	rows: "the entity of each row",
	alive: "the entities that are alive",
	values: "the values of the rows",
	disabled: "the disabled entities",
	free: "the free slots",
	order: "the order of the free slots",
	sparse: "the sparse data",
	links: "the links",
	tags: "the tags"
};
const only = (part) => `two states that differ in ${PARTS[part]} alone`;
const SAME = "one state after two histories";
const LOADED = "a save in a new world";
const FLIPS = {
	P: "two values of P that differ in the top bit",
	Q: "two values of Q that differ in the top bit",
	S: "two values of S that differ in the sign",
	tags: "two tags in one place of two mask words"
};
const LONG = "a column of many words";
const TAGS = 70;

class World {
	constructor(lib, { tags = false } = {}) {
		const { ECS, relations, snapshots } = lib;
		const ecs = ECS.create({
			deterministic: true,
			memory: { entities: 1 },
			onWarn: () => {},
			plugins: [relations(), snapshots()]
		});
		const P = ecs.registerComponent({ v: "i32" });
		const Q = ecs.registerComponent({ v: "u8" });
		const T = ecs.registerTag();
		const S = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const One = ecs.relations.register();
		const Many = ecs.relations.register({ multi: true });
		const tagged = tags ? times(TAGS, () => ecs.registerTag()) : [];
		Object.assign(this, { ecs, def: { P, Q, T, S }, One, Many, all: [], tagged });
		const dense = [P, Q, T];
		this.queries = times(7, (i) => {
			const has = (_, bit) => ((i + 1) >> bit) & 1;
			const query = ecs.query(...dense.filter(has));
			const others = dense.filter((def, bit) => !has(def, bit));
			return (others.length === 0 ? query : query.not(...others)).includeDisabled();
		});
	}

	run({ op, at, to, comp, v }) {
		const { ecs, def, all, One, Many, tagged } = this;
		const id = all[at % all.length];
		if (op === "spawn") return void all.push(ecs.spawn());
		if (id === undefined || !ecs.isAlive(id)) return;
		const target = all[to % all.length];
		const values = comp === "T" ? undefined : { v };
		const has = comp !== undefined && this.holds(id, comp);
		switch (op) {
			case "despawn":
				return void ecs.despawn(id);
			case "again":
				ecs.despawn(id);
				return void all.push(ecs.spawn());
			case "add":
				return void ecs.addComponent(id, def[comp], values);
			case "tag":
				return void ecs.addComponent(id, tagged[v]);
			case "remove":
				return void (has && ecs.removeComponent(id, def[comp]));
			case "brief":
				if (has) return;
				ecs.addComponent(id, def[comp], values);
				return void ecs.removeComponent(id, def[comp]);
			case "disable":
				return void ecs.disable(id);
			case "enable":
				return void ecs.enable(id);
			case "link":
				if (ecs.isAlive(target)) ecs.relations.add(id, comp === "P" ? One : Many, target);
				return;
			default:
				ecs.relations.remove(id, One);
		}
	}

	holds(id, comp) {
		const { ecs, def } = this;
		return comp === "S" ? ecs.hasSparse(id, def.S) : ecs.hasComponent(id, def[comp]);
	}

	/** Each part of the state as text. */
	state() {
		const { ecs, def, One, Many, tagged } = this;
		const slots = ecs._store._entityAllocator;
		const alive = this.all.filter((id) => ecs.isAlive(id)).sort((a, b) => slotOf(a) - slotOf(b));
		const rows = this.queries.map((query) => {
			const ids = [];
			query.forEachEntity((id) => ids.push(id));
			return ids;
		});
		const value = (id, comp) => (this.holds(id, comp) ? ecs.getField(id, def[comp], "v") : "-");
		const bare = alive.filter((id) => !["P", "Q", "T"].some((comp) => this.holds(id, comp)));
		const order = slots.snapshotFreeIndices();
		const free = [...order].sort((a, b) => a - b);
		return {
			rows: rows.map((ids) => ids.map(slotOf).join()).join(" | "),
			alive: alive.join(),
			values: rows
				.map((ids) => ids.map((id) => `${value(id, "P")},${value(id, "Q")}`).join(";"))
				.join(" | "),
			disabled: [
				...rows.map((ids) => ids.filter((id) => ecs.isDisabled(id)).length),
				...bare.filter((id) => ecs.isDisabled(id)).map(slotOf)
			].join(),
			free: `${free.map((slot) => `${slot}:${slots.generations[slot]}`)} of ${slots.highWater}`,
			order: order.join() === free.join() ? "" : order.join(),
			sparse: alive
				.filter((id) => this.holds(id, "S"))
				.map((id) => `${slotOf(id)}:${value(id, "S")}`)
				.join(),
			links: alive
				.map((id) => {
					const many = [...ecs.relations.targetsOf(id, Many)].sort((a, b) => a - b);
					return `${slotOf(id)}>${ecs.relations.targetOf(id, One)}/${many.join()}`;
				})
				.filter((text) => !text.endsWith(">undefined/"))
				.join(";"),
			tags: tagged
				.map((tag, i) => [i, alive.filter((id) => ecs.hasComponent(id, tag)).map(slotOf)])
				.filter(([, held]) => held.length > 0)
				.join(";")
		};
	}

	hash() {
		return this.ecs.snapshots.stateHash();
	}
}

const slotOf = (id) => id & 0xfffff;

function attempt(lib, { ops, other, load, tags, saw = [] }, stats) {
	for (const what of saw) stats.saw(what);
	stats.ops += ops.length + other.length;
	const [a, b] = [ops, other].map((list) => {
		const world = new World(lib, { tags });
		for (const op of list) world.run(op);
		return world;
	});
	const [one, two] = [a.state(), b.state()];
	const parts = Object.keys(PARTS).filter((part) => one[part] !== two[part]);
	const same = a.hash() === b.hash();
	stats.checks++;
	if (parts.length === 0) {
		if (JSON.stringify(ops) !== JSON.stringify(other)) stats.saw(SAME);
		if (!same) differ("two hashes of one state", `${a.hash()} and ${b.hash()} for one state`);
	} else {
		if (parts.length === 1) stats.saw(only(parts[0]));
		const [part] = parts;
		const what = parts.map((name) => PARTS[name]).join(", ");
		if (same)
			differ(
				"one hash of two states",
				`${what} differ: ${one[part]}, and ${two[part]}, with one hash`
			);
	}
	if (load) {
		stats.saw(LOADED);
		const c = new World(lib);
		c.ecs.snapshots.restore(a.ecs.snapshots.capture());
		if (c.hash() !== a.hash())
			differ("the hash of a save", `${c.hash()} after the load, and ${a.hash()} before it`);
	}
	if (!same) return;
	const [mine, its] = [a, b].map(({ ecs }) => times(4, () => ecs.spawn()).join());
	if (mine !== its) differ("the next ids", `${mine} and ${its} after one hash`);
}

const COMPS = ["P", "P", "Q", "T", "S"];
const WEIGHTS = {
	spawn: 2,
	despawn: 3,
	again: 2,
	add: 6,
	remove: 1,
	brief: 1,
	disable: 1,
	enable: 1,
	link: 2,
	unlink: 1
};
const OPS = Object.entries(WEIGHTS).flatMap(([op, n]) => times(n, () => op));

/** Few entities and few values, so that two rows are often alike. */
function anOp(rand) {
	const op = pick(rand, OPS);
	return { op, at: upTo(rand, 5), to: upTo(rand, 5), comp: pick(rand, COMPS), v: upTo(rand, 2) };
}

function edit(rand, ops) {
	const at = upTo(rand, ops.length);
	const kind = rand();
	if (kind < 0.5 && at + 1 < ops.length) ops.splice(at, 2, ops[at + 1], ops[at]);
	else if (kind < 0.6) ops.splice(at, 1);
	else if (kind < 0.8) ops.splice(at, 1, anOp(rand));
	else ops.splice(at, 0, { ...anOp(rand), op: pick(rand, ["again", "brief", "spawn"]) });
}

const twins =
	({ load }) =>
	(seed) => {
		const rand = rng(seed ^ SALT);
		const ops = [
			...times(1 + upTo(rand, 4), () => ({ op: "spawn" })),
			...times(1 + upTo(rand, 7), () => anOp(rand))
		];
		const { comp, v } = anOp(rand);
		const op = pick(rand, ["despawn", "add"]);
		const at = upTo(rand, 5);
		const last = chance(rand, 0.3) ? times(2, (i) => ({ op, at: at + i, comp, v })) : [];
		ops.push(...last);
		const other = structuredClone(ops);
		if (last.length > 0) other.push(...other.splice(-2).reverse());
		else for (let n = chance(rand, 0.2) ? 2 : 1; n > 0; n--) edit(rand, other);
		return { ops, other, load: load && chance(rand, 0.5) };
	};

const TURNED = { P: (v) => (v ^ 0x80000000) | 0, Q: (v) => v ^ 0x80, S: (v) => -v };

/** One history, where two values differ in their top bit or sign alone. */
function flips(seed) {
	const rand = rng(seed ^ SALT);
	const n = chance(rand, 0.2) ? 40 : 2 + upTo(rand, 10);
	const ops = [
		...times(n, () => ({ op: "spawn" })),
		...["P", "Q", "S"].flatMap((comp) =>
			times(n, (at) => ({ op: "add", at, comp, v: 1 + upTo(rand, 3) }))
		),
		{ op: "tag", at: 0, v: 1 },
		{ op: "tag", at: 0, v: 40 }
	];
	const other = structuredClone(ops);
	const what = pick(rand, Object.keys(FLIPS));
	const saw = n === 40 ? [FLIPS[what], LONG] : [FLIPS[what]];
	const one = upTo(rand, what === "tags" ? 32 : n);
	if (what === "tags") {
		for (const v of [one, one + 32]) other.push({ op: "tag", at: 0, v });
	} else {
		const two = (one + 1 + upTo(rand, n - 1)) % n;
		for (const op of other)
			if (op.comp === what && (op.at === one || op.at === two)) op.v = TURNED[what](op.v);
	}
	return { ops, other, load: false, tags: true, saw };
}

export const HASH_FAMILIES = {
	twins: {
		seeds: 1500,
		make: twins({ load: false }),
		needs: [
			SAME,
			...Object.keys(PARTS)
				.filter((part) => part !== "tags")
				.map(only)
		]
	},
	loads: { seeds: 300, make: twins({ load: true }), needs: [LOADED] },
	flips: { seeds: 400, make: flips, needs: [...Object.values(FLIPS), LONG] }
};

function* cutsOf({ ops, other }) {
	yield* partsOf(ops);
	yield* partsOf(other);
}

function showOp({ op, at, to, comp, v }) {
	const what = { add: ` ${comp} with ${v}`, remove: ` ${comp}`, brief: ` ${comp} for a moment` };
	if (op === "tag") return `tag ${at} with ${v}`;
	const link = op === "link" ? ` to ${to} by ${comp === "P" ? "One" : "Many"}` : "";
	return op === "spawn" ? "spawn" : `${op} ${at}${what[op] ?? ""}${link}`;
}

const LAYER = {
	flag: "hashes",
	title: (family) => `the ${family} hashes`,
	families: HASH_FAMILIES,
	attempt,
	cutsOf,
	show: ({ ops, other, load }) => [
		`one world: ${ops.map(showOp).join(", ")}${load ? ", and a save of it" : ""}`,
		`the other: ${other.map(showOp).join(", ")}`
	]
};

export const hashArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeHashFailure = (failure, options) => describeLayer(LAYER, failure, options);
