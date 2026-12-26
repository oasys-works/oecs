/**
 * The model of the random systems, and their generator. `system_world.mjs` runs the engine
 * beside it.
 *
 * This file imports nothing from the engine. A system is a plain object, and an order is a
 * list of pairs. The model sorts by the rule of the docs: of all systems that nothing holds
 * back, the one that was added first runs next.
 */
import { rng } from "./spec.mjs";
import { pick } from "./entity_model.mjs";
import { PLACES } from "./placed.mjs";

/** One fixed step, and the most steps in one update. */
export const STEP = 1;
export const MOST_STEPS = 4;
const BUILT_IN = {
	startup: ["PRE_STARTUP", "STARTUP", "POST_STARTUP"],
	fixed: ["FIXED_UPDATE"],
	update: ["PRE_UPDATE", "UPDATE", "POST_UPDATE"]
};
const LOOP_OF = Object.fromEntries(
	Object.entries(BUILT_IN).flatMap(([loop, names]) => names.map((name) => [name, loop]))
);

export const nameOf = (key) => `s${key}`;
export const showTarget = (t) => (typeof t === "number" ? nameOf(t) : `set ${t.set}`);

/** Sort `nodes`, given in the order of their ties. `pairs` holds `[first, then]`. */
function sorted(nodes, pairs) {
	const left = [...nodes];
	const order = [];
	while (left.length > 0) {
		const free = left.findIndex((n) => !pairs.some(([a, b]) => b === n && left.includes(a)));
		if (free < 0) return { order, stuck: left };
		order.push(...left.splice(free, 1));
	}
	return { order, stuck: null };
}

export class Timetable {
	constructor({ phases, sets, flags }) {
		this.systems = new Map();
		this.sets = Array.from({ length: sets }, () => ({ before: [], after: [], gates: [] }));
		this.flags = Array.from({ length: flags }, () => true);
		this.resource = 0;
		this.tick = 0;
		this.owed = 0;
		this.added = 0;
		this.runs = [];
		this.run = null;
		this.stuck = null;
		this.late = new Set();
		/** The systems that must get `onAdded` before the first phase of `startup()`. */
		this.heads = [];
		this.loopOf = { ...LOOP_OF };
		this.loops = {};
		for (const { name, loop } of phases) this.loopOf[name] = loop;
		for (const [loop, names] of Object.entries(BUILT_IN)) {
			const extra = phases.filter((p) => p.loop === loop);
			const pairs = names.slice(1).map((name, i) => [names[i], name]);
			for (const { name, before, after } of extra) {
				pairs.push(...before.map((t) => [name, t]), ...after.map((t) => [t, name]));
			}
			this.loops[loop] = sorted([...names, ...extra.map(({ name }) => name)], pairs).order;
		}
	}

	// ── the systems ─────────────────────────────────────────────────────────
	register(key, facts) {
		const system = { key, phase: null, held: true, runs: 0, before: [], after: [], sets: [] };
		this.systems.set(key, Object.assign(system, { gates: [], removedInRun: false }, facts));
		return system;
	}

	place(key, phase, { before, after, sets, gates }) {
		const facts = { phase, before, after, sets, gates, at: this.added++ };
		Object.assign(this.systems.get(key), facts);
		// The docs do not say whether a system that comes while its phase runs starts at once.
		if (this.run?.phase === phase) this.late.add(key);
	}

	remove(key) {
		Object.assign(this.systems.get(key), { held: false, phase: null });
		this.late.delete(key);
	}

	/** Whether this run is the early one of a system that came while its phase ran. A phase that
	 * runs again in this update makes that unclear, and then the system waits for that run. */
	joins(key) {
		return this.late.has(key) && !this.runs.some(({ phase }) => phase === this.run.phase);
	}

	/** Whether the running phase still has to run this system. */
	isDue(key) {
		return this.run?.order?.includes(key) === true;
	}

	// ── the order ───────────────────────────────────────────────────────────
	members(target, phase) {
		const all =
			typeof target === "number" ? [this.systems.get(target)] : [...this.systems.values()];
		return all.filter(
			(s) => s.phase === phase && (typeof target === "number" || s.sets.includes(target.set))
		);
	}

	/** Each pair that a constraint gives in one phase, with the constraint. */
	pairs(phase) {
		const out = [];
		for (const s of this.systems.values()) {
			if (s.phase !== phase) continue;
			const asks = [[s, `${nameOf(s.key)} has`]];
			for (const i of s.sets) asks.push([this.sets[i], `set ${i} of ${nameOf(s.key)} has`]);
			for (const [{ before, after }, who] of asks) {
				for (const [side, targets] of Object.entries({ before, after })) {
					for (const target of targets) {
						for (const other of this.members(target, phase)) {
							if (other === s) continue;
							const pair = side === "before" ? [s.key, other.key] : [other.key, s.key];
							out.push([...pair, `${who} ${side}: [${showTarget(target)}]`]);
						}
					}
				}
			}
		}
		return out;
	}

	orderOf(phase) {
		const here = [...this.systems.values()].filter((s) => s.phase === phase);
		return sorted(
			here.sort((a, b) => a.at - b.at).map(({ key }) => key),
			this.pairs(phase)
		);
	}

	// ── the conditions ──────────────────────────────────────────────────────
	opens(gate) {
		const { kind } = gate;
		if (kind === "flag") return this.flags[gate.flag];
		if (kind === "remover") return true;
		if (kind === "resource") return this.resource === gate.value;
		if (kind === "every") return (this.tick - gate.offset) % gate.n === 0;
		if (kind === "not") return !this.opens(gate.of[0]);
		return kind === "all"
			? gate.of.every((g) => this.opens(g))
			: gate.of.some((g) => this.opens(g));
	}

	/** The condition that holds a system back, or undefined. */
	closed({ gates, sets }) {
		return [...gates, ...sets.flatMap((i) => this.sets[i].gates)].find((g) => !this.opens(g));
	}

	// ── onAdded ─────────────────────────────────────────────────────────────
	/** Whether a phase holds the system, and its `onAdded` did not run yet. */
	waits(key) {
		const { phase, hooks, greeted } = this.systems.get(key);
		return phase !== null && hooks.includes("onAdded") && greeted !== true;
	}

	/** Whether hooks run now, right before `phase` starts. */
	greeting(phase) {
		return this.run?.phase === phase && this.run.order === null;
	}

	/** The systems that must get `onAdded` before anything else runs. */
	greets() {
		if (this.run === null) return this.heads.filter((key) => this.waits(key));
		if (this.run.order !== null) return [];
		const { phase } = this.run;
		return [...this.systems.keys()].filter(
			(key) => this.systems.get(key).phase === phase && this.waits(key) && !this.late.has(key)
		);
	}

	/** Take the `onAdded` of a system, and say whether this is its moment. */
	greet(key) {
		const system = this.systems.get(key);
		const early = this.heads.length > 0 && this.run === null;
		// A hook of this phase added it, so it may start now or wait for the next run.
		const guest = this.late.has(key) && this.run.ran.length === 0;
		if (!early && !guest) this.next();
		// The rule does not say whether the hooks of a phase that has a cycle run.
		if (this.stuck !== null && this.stuck.phase === system.phase) {
			Object.assign(this, this.stuck.before, { stuck: null });
		}
		const fine = this.waits(key) && (early || guest || this.greeting(system.phase));
		system.greeted = true;
		return fine;
	}

	// ── a frame ─────────────────────────────────────────────────────────────
	begin(runs) {
		this.heads = [];
		this.runs = runs;
		this.run = null;
		this.stuck = null;
		this.late.clear();
	}

	beginStartup() {
		this.begin(this.loops.startup.map((phase) => ({ phase, dt: 0 })));
		this.heads = [...this.systems.keys()].filter((key) => this.waits(key));
	}

	/** Without a fixed system, the time between the steps stands still. */
	beginUpdate(dt) {
		const runs = [];
		const fixed = [...this.systems.values()].some((s) => this.loopOf[s.phase] === "fixed");
		if (fixed) {
			this.owed = Math.min(this.owed + dt, MOST_STEPS * STEP);
			for (let step = 1; this.owed >= STEP; this.owed -= STEP, step++) {
				runs.push(...this.loops.fixed.map((phase) => ({ phase, dt: STEP, step })));
			}
		}
		runs.push(...this.loops.update.map((phase) => ({ phase, dt })));
		this.begin(runs);
	}

	/** Fix the order of the phase that starts, when no hook must come before it. */
	arrange() {
		const { run, runs, owed } = this;
		if (run.order !== null) return;
		const { order, stuck } = this.orderOf(run.phase);
		if (stuck !== null) {
			// The step that failed is over, and the ones after it are still owed.
			const later = runs.filter(({ step }) => step > run.step).map(({ step }) => step);
			this.owed += new Set(later).size * STEP;
			const before = { run, runs, owed };
			this.stuck = { phase: run.phase, keys: stuck, before };
			Object.assign(this, { runs: [], run: null });
		} else if (this.greets().length === 0) {
			const here = order.filter((key) => !this.late.has(key));
			Object.assign(run, { order: here, pairs: this.pairs(run.phase) });
		}
	}

	/** The system that must run next or get its `onAdded` next, or null. */
	next() {
		if (this.stuck !== null) return null;
		for (;;) {
			if (this.run === null) {
				const [head] = this.greets();
				if (head !== undefined) return { ...this.systems.get(head), greet: true };
				if (this.runs.length === 0) return null;
				this.run = { ...this.runs.shift(), order: null, ran: [], pairs: [] };
				this.late.clear();
			}
			if (this.run.order === null) {
				this.arrange();
				if (this.stuck !== null) return null;
				const [first] = this.greets();
				if (first !== undefined) return { ...this.systems.get(first), greet: true };
			}
			const { order, phase } = this.run;
			while (order.length > 0) {
				const system = this.systems.get(order[0]);
				if (system.phase === phase && this.closed(system) === undefined) return system;
				order.shift();
			}
			if (this.runs.length === 0) return null;
			this.run = null;
		}
	}

	took(key) {
		const { order, ran } = this.run;
		order.splice(order.indexOf(key), 1);
		ran.push(key);
		this.systems.get(key).runs++;
	}
}

// ── the histories ───────────────────────────────────────────────────────────
const UPDATES = ["PRE_UPDATE", "UPDATE", "UPDATE", "UPDATE", "POST_UPDATE"];
export const USES = [
	"reads",
	"writes",
	"spawns",
	"removes",
	"despawns",
	"transitions",
	"resourceReads",
	"resourceWrites",
	"relationReads",
	"relationWrites",
	"exclusive"
];
const HOOKS = ["onAdded", "onRemoved", "dispose"];
const DTS = [0, 0.25, 0.5, 1, 1.25, 2.5, 3, 6];

/**
 * `rules` says what a history can hold: `order` for constraints, sets, phases and conditions,
 * `lists` for a caller that changes its lists after the call, `places` for configs that are more than a literal, `inside` for calls from a running system,
 * `later` for the removal of a system that the running phase still has to run, by a system, by a
 * condition or by `ecs.dispose()`, and `ends` for
 * an `onRemoved` that removes systems, and `breaks` for hooks that throw when a system or the
 * world ends.
 */
export function historyOf(seed, rules) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x5bd1e995) >>> 0);
	const chance = (p) => rand() < p;
	const phases = [];
	if (rules.order && chance(0.5)) {
		const loop = pick(rand, ["update", "update", "fixed", "startup"]);
		const built = BUILT_IN[loop];
		const at = Math.floor(rand() * built.length);
		phases.push({
			name: "extra0",
			loop,
			before: chance(0.7) ? [built[at]] : [],
			after: at > 0 && chance(0.5) ? [built[at - 1]] : []
		});
		if (chance(0.5)) phases.push({ name: "extra1", loop, before: ["extra0"], after: [] });
	}
	const world = { phases, sets: rules.order ? 3 : 0, flags: 2, uses: rules.places === true };
	world.lists = rules.lists === true;
	/** Whether the `onDispose` hook of each plugin throws. */
	world.closers = rules.breaks ? [chance(0.3), chance(0.3)] : [];
	const later = (part) =>
		rules.lists && chance(0.5) ? { ...part, later: pick(rand, ["more", "less"]) } : part;
	const script = [];
	const known = [];
	// Each system has a hidden rank, and most constraints agree with it. So a cycle is rare.
	const rankOf = (sets) => (sets.length > 0 ? sets[0] + rand() * 0.9 : rand() * 3);
	const phaseOf = () => {
		const roll = rand();
		if (phases.length > 0 && roll < 0.3) return pick(rand, phases).name;
		if (roll < 0.42) return "FIXED_UPDATE";
		return roll < 0.5 ? pick(rand, BUILT_IN.startup) : pick(rand, UPDATES);
	};
	const gateOf = (deep = 0) => {
		const roll = rand();
		if (deep < 2 && roll < 0.3) {
			const kind = pick(rand, ["not", "all", "any"]);
			const n = kind === "not" ? 1 : Math.floor(rand() * 3);
			return { kind, of: Array.from({ length: n }, () => gateOf(deep + 1)) };
		}
		if (roll < 0.5) return { kind: "resource", value: Math.floor(rand() * 2) };
		return { kind: "flag", flag: Math.floor(rand() * world.flags) };
	};
	const gatesOf = (p) => (rules.order && chance(p) ? [gateOf()] : []);
	const isStartup = (phase) =>
		BUILT_IN.startup.includes(phase) ||
		phases.some((p) => p.name === phase && p.loop === "startup");

	const register = (key) => {
		const op = { op: "register", key, how: "config", places: {}, uses: [], hooks: [], acts: {} };
		const roll = rand();
		if (roll < 0.12) op.how = "function";
		else if (roll < 0.2) op.how = "builder";
		if (op.how !== "config") return op;
		op.hooks = HOOKS.filter(() => chance(0.4));
		if (rules.breaks) op.breaks = op.hooks.filter((hook) => hook !== "onAdded" && chance(0.4));
		if (rules.places) {
			op.uses = USES.filter(() => chance(0.15));
			if (chance(0.15)) op.how = "backend";
			op.wrong = chance(0.05);
			const plain = ["fn", "backendHandle", "parallel", "name", "reads", "writes"];
			for (const member of [...plain, ...op.hooks, ...op.uses]) {
				op.places[member] = pick(rand, PLACES);
			}
		}
		return op;
	};
	const entryOf = (key, phase) => {
		const sets = [];
		if (rules.order && !isStartup(phase) && chance(0.45)) {
			sets.push(Math.floor(rand() * world.sets));
			if (chance(0.2)) sets.push((sets[0] + 1) % world.sets);
		}
		const rank = rankOf(sets);
		known[key] = { ...known[key], rank, placed: true };
		const entry = { key, as: chance(0.4) ? "entry" : "handle", before: [], after: [], sets };
		for (let i = 0; rules.order && i < 3; i++) {
			if (!chance(0.45)) continue;
			const other = Math.floor(rand() * known.length);
			if (other === key) continue;
			// A target that nobody added yet has no rank, so its side is a guess.
			const theirs = known[other].rank ?? rand() * 3;
			const wrong = chance(0.06);
			if (isStartup(phase)) {
				if (other < key) entry.after.push(other);
			} else entry[rank < theirs !== wrong ? "before" : "after"].push(other);
		}
		if (rules.order && !isStartup(phase) && chance(0.2)) {
			const set = Math.floor(rand() * world.sets);
			if (sets.length === 0) entry[rank < set + 0.45 ? "before" : "after"].push({ set });
		}
		entry.gates = gatesOf(0.3);
		if (rules.order && phase !== "FIXED_UPDATE" && !phase.startsWith("extra") && chance(0.12)) {
			const n = 1 + Math.floor(rand() * 3);
			entry.gates.push({ kind: "every", n, offset: Math.floor(rand() * n) });
		}
		if (rules.later && !isStartup(phase) && chance(0.2)) {
			const other = Math.floor(rand() * known.length);
			entry.gates.push({ kind: "remover", key: chance(0.5) ? key : other });
		}
		return later(entry);
	};
	const fresh = () => {
		const key = known.length;
		known.push({ placed: false, gone: false });
		return key;
	};
	/** Calls that a running system or a hook makes. */
	const actsOf = (key) => {
		const ops = [];
		const others = known.map((_, i) => i).filter((i) => !known[i].gone);
		if (chance(0.5)) ops.push({ op: "remove", key: chance(0.35) ? key : pick(rand, others) });
		if (chance(0.6)) {
			const other = fresh();
			const phase = pick(rand, ["FIXED_UPDATE", ...UPDATES]);
			ops.push({ ...register(other), acts: {} });
			ops.push({ op: "add", phase, entries: [entryOf(other, phase)] });
		}
		if (rules.later && chance(0.06)) ops.push({ op: "end" });
		if (rules.breaks && chance(0.15)) ops.push({ op: "end", loose: chance(0.5) });
		return ops;
	};
	const come = () => {
		const op = register(fresh());
		script.push(op);
		const gone = known.map((_, key) => key).filter((key) => known[key].gone);
		if (op.how === "config" && gone.length > 0 && chance(0.4)) {
			op.from = pick(rand, gone);
			return;
		}
		if (rules.inside && op.how === "config" && chance(0.6)) {
			op.acts[1 + Math.floor(rand() * 3)] = actsOf(op.key);
		}
		if (rules.inside && op.hooks.includes("onAdded") && chance(0.4)) {
			op.acts.onAdded = actsOf(op.key);
		}
		if (rules.ends && op.hooks.includes("onRemoved") && chance(0.7)) {
			const key = chance(0.5) ? op.key : Math.floor(rand() * known.length);
			op.acts.onRemoved = [{ op: "remove", key, again: key === op.key }];
		}
	};

	for (let i = 0; i < 4; i++) come();
	for (let i = 0; i < 24; i++) {
		const roll = rand();
		const free = known.map((_, key) => key).filter((key) => !known[key].placed);
		if (roll < 0.16) come();
		else if (roll < 0.44 && free.length > 0) {
			const phase = phaseOf();
			const keys = [...new Set([pick(rand, free), pick(rand, free), pick(rand, free)])];
			script.push({ op: "add", phase, entries: keys.map((key) => entryOf(key, phase)) });
		} else if (roll < 0.52) {
			const key = Math.floor(rand() * known.length);
			Object.assign(known[key], { placed: true, gone: true });
			script.push({ op: "remove", key });
		} else if (roll < 0.6 && rules.order) {
			const set = Math.floor(rand() * world.sets);
			const op = { op: "set", set, before: [], after: [], gates: gatesOf(0.4) };
			const other = Math.floor(rand() * known.length);
			const { rank } = known[other];
			if (rank !== undefined && Math.floor(rank) !== set) {
				op[set < rank ? "before" : "after"].push(other);
			} else if (set > 0 && chance(0.4)) op.after.push({ set: set - 1 });
			script.push(later(op));
		} else if (roll < 0.68 && rules.order) {
			if (chance(0.3)) script.push({ op: "resource", value: Math.floor(rand() * 2) });
			else script.push({ op: "flag", flag: Math.floor(rand() * world.flags), open: chance(0.6) });
		} else script.push({ op: "frame", dt: pick(rand, DTS) });
	}
	script.push({ op: "frame", dt: 1 });
	return { world, script };
}
