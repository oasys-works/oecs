/**
 * The model of the random observers, and their generator. `observers.mjs` runs the engine
 * beside it.
 *
 * This file imports nothing from the engine. An entity is a plain object with the components
 * that it holds. The engine calls observers in rounds, and the model says for each round which
 * calls each observer gets, and in which order.
 */
import { rng } from "./spec.mjs";
import { pick } from "./entity_model.mjs";
import { PLACES } from "./placed.mjs";

export const DENSE = ["P", "Q", "T"];
export const NAMES = [...DENSE, "S"];
export const VALUED = ["P", "Q", "S"];
export const HOOKS = ["onRemove", "onAdd", "onDisable", "onEnable"];
/** One round of a flush lands one kind of command, and the first kind here goes first. */
const KINDS = [["add", "drop"], ["kill"], ["on", "off"]];

export const callText = (hook, spot) =>
	`${hook} for ${typeof spot === "number" ? `e${spot}` : spot}`;
const groupOf = (e) =>
	`the archetype ${[...e.held]
		.filter((n) => n !== "S")
		.sort()
		.join("+")}`;

export class Model {
	constructor() {
		this.entities = [];
		this.observers = new Map();
		this.born = 0;
		this.clock = 1;
		this.waiting = [];
		this.round = null;
		/** The last touch of each component in each archetype. */
		this.stamps = new Map();
		/** For each component, the moment up to which the records of its entities are gone. */
		this.drained = Object.fromEntries(NAMES.map((name) => [name, 0]));
	}

	// ── the entities ────────────────────────────────────────────────────────
	/** An archetype report is certain for a write, and possible for any other touch. */
	touch(e, names = e.held) {
		const group = groupOf(e);
		for (const name of names) e.touched[name] = ++this.clock;
		for (const name of names) this.stamps.set(`${name} ${group}`, this.clock);
	}

	spawn(names, slot) {
		const e = { at: this.entities.length, slot, alive: true, off: false, held: new Set(names) };
		Object.assign(e, { touched: {}, written: {}, moved: 0 });
		this.entities.push(e);
		this.touch(e);
		return e;
	}

	write(at, name) {
		const e = this.entities[at];
		this.touch(e, [name]);
		e.written[name] = this.clock;
	}

	/** Change what an entity is, now. Gives the hook and the names that it is about. */
	land({ op, at, name }) {
		const e = this.entities[at];
		if (!e.alive) return null;
		if (op === "kill") {
			this.touch(e);
			e.alive = false;
			return ["onRemove", [...e.held]];
		}
		if (op === "on" || op === "off") {
			if (e.off === (op === "off")) return null;
			e.off = op === "off";
			this.touch(e);
			return [e.off ? "onDisable" : "onEnable", [...e.held]];
		}
		if (e.held.has(name) === (op === "add")) {
			// A command that adds what is there gives it new values.
			if (op === "add") this.touch(e, [name]);
			return null;
		}
		this.touch(e);
		if (op === "add") e.held.add(name);
		else e.held.delete(name);
		// A write from before a removal is no news of the component that comes after it.
		delete e.written[name];
		this.touch(e);
		return [op === "add" ? "onAdd" : "onRemove", [name]];
	}

	holders(name, enabledOnly = true) {
		return this.entities
			.filter((e) => e.alive && e.held.has(name) && !(enabledOnly && e.off))
			.sort((a, b) => a.slot - b.slot);
	}

	/** A command is left out if one that waits is about the same thing. */
	fits({ op, at, name }) {
		const e = this.entities[at];
		if (e === undefined || !e.alive) return false;
		return !this.waiting.some((w) => {
			if (w.at !== at) return false;
			if (w.op === "kill" || op === "kill") return true;
			const toggles = ["on", "off"];
			if (toggles.includes(op) || toggles.includes(w.op))
				return w.op === op || toggles.includes(w.op);
			return w.name === name;
		});
	}

	// ── the observers ───────────────────────────────────────────────────────
	observe(key, spec) {
		const o = { ...spec, key, id: this.born++, calls: 0, alive: true, heard: 0 };
		o.birth = ++this.clock;
		o.round = this.round;
		this.observers.set(key, o);
		return o;
	}

	dispose(key) {
		this.observers.get(key).alive = false;
	}

	/** Dense observers by their access, a writer before a reader. The component and then the
	 * age break a tie. A cycle ends the sort, and the rest follow in the order of the ties. The
	 * sparse ones come last, by age. */
	order() {
		const all = [...this.observers.values()].filter((o) => o.alive);
		const tie = (a, b) => NAMES.indexOf(a.on) - NAMES.indexOf(b.on) || a.id - b.id;
		const left = all.filter((o) => o.on !== "S").sort(tie);
		const order = [];
		const waits = (o) => left.some((p) => p !== o && p.writes.some((n) => o.reads.includes(n)));
		while (left.length > 0) {
			const free = left.findIndex((o) => !waits(o));
			if (free < 0) order.push(...left.splice(0));
			else order.push(...left.splice(free, 1));
		}
		return [...order, ...all.filter((o) => o.on === "S").sort((a, b) => a.id - b.id)];
	}

	// ── the rounds ──────────────────────────────────────────────────────────
	/** `must` holds the calls that are due, in their order. `may` holds more calls that are fine. */
	open(kind, turns) {
		this.round = { kind, turns, at: 0 };
		return this.round;
	}

	/** Land the next kind of command, and say what it makes the observers hear. */
	flushRound() {
		const kinds = KINDS.find((ops) => this.waiting.some(({ op }) => ops.includes(op)));
		if (kinds === undefined) return null;
		// All adds land before the removals, so an entity can pass through a third archetype.
		const batch = kinds.flatMap((kind) => this.waiting.filter(({ op }) => op === kind));
		this.waiting = this.waiting.filter(({ op }) => !kinds.includes(op));
		const heard = [];
		for (const w of batch) {
			const news = this.land(w);
			if (news !== null) heard.push([...news, w.at]);
		}
		const bySlot = (a, b) => this.entities[a].slot - this.entities[b].slot;
		const turns = this.order().map((o) => {
			const must = [];
			for (const hook of HOOKS.filter((h) => o.hooks.includes(h))) {
				const spots = heard.filter(([h, names]) => h === hook && names.includes(o.on));
				const mine = spots.map(([, , at]) => at).sort(bySlot);
				must.push(...mine.map((spot) => ({ hook, spot })));
			}
			return { o, must, may: new Set() };
		});
		return Object.assign(this.open("flush", turns), { heard });
	}

	/** The end of an update. */
	setRound() {
		const now = ++this.clock;
		const turns = this.order()
			.filter((o) => o.grain !== null)
			.map((o) => ({ o, ...(o.grain === "entity" ? this.byEntity(o) : this.byGroup(o)) }));
		const news = new Set(
			VALUED.filter((name) => this.byEntity({ on: name, birth: 0 }).must.length > 0)
		);
		return Object.assign(this.open("set", turns), { now, news });
	}

	byEntity({ on, birth }) {
		const since = this.drained[on];
		const holders = this.holders(on);
		const must = holders.filter((e) => e.written[on] > Math.max(since, birth));
		const may = holders.filter((e) => e.touched[on] > since);
		const call = (e) => ({ hook: "onSet", spot: e.at });
		return { must: must.map(call), may: new Set(may.map((e) => e.at)) };
	}

	byGroup({ on, birth, heard }) {
		const since = Math.max(birth, heard);
		const must = new Set(
			this.holders(on)
				.filter((e) => e.written[on] > since)
				.map(groupOf)
		);
		const may = this.holders(on, false).map(groupOf);
		const stamped = may.filter((group) => this.stamps.get(`${on} ${group}`) > heard);
		return {
			loose: true,
			must: [...must].map((spot) => ({ hook: "onSet", spot })),
			may: new Set(stamped)
		};
	}

	groupOf(at) {
		return groupOf(this.entities[at]);
	}

	/** Close a round. The records of a component go once an observer had its turn with them, or
	 * nobody is left who keeps them. */
	close() {
		const { round } = this;
		this.round = null;
		if (round === null || round.kind !== "set") return;
		for (const { o, had } of round.turns) if (o.alive || had) o.heard = round.now;
		for (const name of VALUED) {
			const mine = (o) => o.on === name && o.grain === "entity";
			const kept = [...this.observers.values()].some((o) => o.alive && mine(o));
			const turned = round.turns.some(({ o, had }) => mine(o) && (o.alive || had));
			if (turned || !kept) this.drained[name] = round.now;
		}
	}
}

// ── the histories ───────────────────────────────────────────────────────────
/**
 * `rules` says what a history can hold: `hooks` for the structural callbacks, `grains` for the
 * kinds of `onSet`, `sparse` for a sparse component, `moves` for commands and `writes` for writes
 * of a field. `disposes` and `makes` are for callbacks that dispose and observe, `throws` for ones
 * that throw, `seeds` for `yieldExisting`, and `objects` for configs that are no plain literals.
 */
export function historyOf(seed, rules) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x2545f491) >>> 0);
	const chance = (p) => rand() < p;
	const acts = rules.disposes === true || rules.makes === true;
	const specs = [];
	const starts = 3 + Math.floor(rand() * 3);
	const extras = acts ? 4 : 2;
	const names = [...(rules.dense ? ["P", "P", "Q"] : []), ...(rules.sparse ? ["S", "S"] : [])];
	if (rules.hooks) names.push("T");
	// Several observers of one component show more than one observer of each.
	const usual = pick(rand, names);
	for (let key = 0; key < starts + extras; key++) {
		const on = chance(0.55) ? usual : pick(rand, names);
		const spec = { on, hooks: [], grain: null, reads: [], writes: [], seeds: false, acts: [] };
		Object.assign(spec, { places: null, uses: [] });
		if (on === "S") spec.grain = "entity";
		else {
			if (rules.hooks) spec.hooks = HOOKS.filter(() => chance(0.5));
			if (rules.grains && on !== "T" && (spec.hooks.length === 0 || chance(0.4))) {
				spec.grain = pick(rand, ["entity", "archetype"]);
			}
			if (spec.hooks.length === 0 && spec.grain === null) spec.hooks = [pick(rand, HOOKS)];
			if (chance(0.3)) spec.reads = [pick(rand, DENSE)];
			if (chance(0.3)) spec.writes = [pick(rand, DENSE)];
			spec.seeds = rules.seeds === true && spec.hooks.includes("onAdd") && chance(0.35);
		}
		if (rules.objects !== undefined && chance(rules.objects)) {
			spec.uses = ["reads", "writes", "exclusive"].filter(() => chance(0.4));
			const plain = ["access", "granularity", "yieldExisting", "reads", "writes", "exclusive"];
			spec.places = {};
			for (const member of [...plain, ...HOOKS, "onSet"]) spec.places[member] = pick(rand, PLACES);
		}
		specs.push(spec);
	}
	const total = specs.length;
	const command = (at) => {
		const op = pick(rand, ["add", "add", "drop", "drop", "off", "on", "kill"]);
		return { op: "command", what: op, at, name: pick(rand, DENSE) };
	};
	if (acts) {
		specs.forEach((spec, key) => {
			if (!chance(0.6)) return;
			const ops = [];
			if (rules.disposes && chance(0.75)) {
				const target = chance(0.45) ? key : Math.floor(rand() * total);
				ops.push({ op: "dispose", key: target, by: pick(rand, ["dispose", "symbol"]) });
			}
			if (rules.makes && (chance(0.45) || ops.length === 0)) {
				const loud = rules.throws === true && chance(0.5);
				ops.push({ op: "observe", key: starts + Math.floor(rand() * extras), loud });
			}
			if (chance(0.5)) ops.reverse();
			// A command here lands in the next round of the same flush.
			const free = spec.places === null || spec.uses.includes("exclusive");
			if (rules.moves && spec.grain === null && free && chance(0.5)) {
				ops.push(command(Math.floor(rand() * 5)));
			}
			spec.acts.push({ call: 1 + Math.floor(rand() * 4), ops });
		});
	}
	if (rules.throws) {
		for (const spec of specs) {
			if (!chance(0.45)) continue;
			const raise = { op: "raise" };
			// The first call of an observer with yieldExisting is often one of its observe().
			const call = 1 + Math.floor(rand() * (spec.seeds ? 2 : 4));
			if (spec.acts.length > 0 && chance(0.6)) spec.acts[0].ops.push(raise);
			else spec.acts.push({ call, ops: [raise] });
		}
	}
	const holds = () => NAMES.filter((n) => (n !== "S" || rules.sparse) && chance(0.6));
	const script = [];
	const count = 4 + Math.floor(rand() * 3);
	for (let i = 0; i < count; i++) script.push({ op: "spawn", names: holds() });
	if (rules.moves && chance(0.5)) {
		for (let at = 0; at < count; at++) {
			if (chance(0.7)) script.push({ op: "host", what: "off", at });
		}
	}
	const ready = script.length;
	for (let key = 0; key < starts; key++) script.push({ op: "observe", key });
	if (chance(0.3)) script.splice(ready, 0, { op: "frame", inside: [], late: [] });
	const batch = (most) => {
		const ops = [];
		const n = Math.floor(rand() * (most + 1));
		const kind = rand();
		for (let i = 0; i < n; i++) {
			const at = Math.floor(rand() * (count + 2));
			if (rules.writes && (!rules.moves || chance(0.5))) {
				ops.push({ op: "write", at, name: pick(rand, VALUED) });
				continue;
			}
			const one = command(at);
			// Most batches hold one kind of command for one component, so a round has many calls.
			if (kind < 0.25) one.what = "add";
			else if (kind < 0.4) one.what = "drop";
			else if (kind < 0.7) one.what = kind < 0.5 ? "off" : "on";
			if (kind < 0.4 && usual !== "S") one.name = usual;
			ops.push(one);
		}
		if (rules.moves && chance(0.25))
			ops.push({ op: "born", names: ["P", ...holds().filter((x) => x !== "S" && x !== "P")] });
		if (rules.makes && chance(0.1)) {
			ops.push({ op: "observe", key: starts + Math.floor(rand() * extras) });
		}
		if (rules.throws && rules.moves && chance(0.3)) {
			ops.splice(Math.floor(rand() * (ops.length + 1)), 0, { op: "flush" });
		}
		return ops;
	};
	for (let i = 0; i < 9; i++) {
		if (chance(0.25)) script.push({ op: "observe", key: starts + Math.floor(rand() * extras) });
		const leaves = { op: "dispose", key: Math.floor(rand() * total), by: "dispose" };
		const when = rand();
		if (when < 0.1) script.push(leaves);
		if (rules.writes) for (const op of batch(4)) if (op.op === "write") script.push(op);
		// The writes of this frame still wait for the observers that stay.
		if (when > 0.9) script.push(leaves);
		if (rules.moves && chance(0.3)) {
			script.push({ ...command(Math.floor(rand() * count)), op: "host" });
		}
		if (rules.makes && rules.throws && chance(0.1)) {
			script.push({ op: "stranger", kind: pick(rand, ["dense", "sparse"]) });
		}
		script.push({ op: "frame", inside: batch(6), late: chance(0.4) ? batch(4) : [] });
	}
	return { specs, script };
}
