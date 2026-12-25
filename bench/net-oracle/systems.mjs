/**
 * The random systems. Two worlds register, schedule and remove systems in random order, and
 * a plain list says which of them must run. The layer holds these rules:
 *
 *   - each scheduled system runs one time in each update, in the order of the phases and then
 *     in the order that the caller added them,
 *   - a system runs no more once it is removed, and its `onRemoved` runs one time,
 *   - in development a world refuses a system that it does not hold, with
 *     `SYSTEM_NOT_REGISTERED`: one that was removed, and one of another world,
 *   - in development a world refuses a system that is scheduled already, and a call that names
 *     one system two times, with `DUPLICATE_SYSTEM`,
 *   - a refused call changes nothing, also when the other systems of the call are fine.
 *
 * A production build does not check the systems of `addSystems`. There the layer makes the wrong
 * calls after the last update, and none of them may throw.
 */
import { rng } from "./spec.mjs";
import { Divergence } from "./driver.mjs";
import { asDifference, differ, smaller } from "./entities.mjs";
import { pick } from "./entity_model.mjs";

const UNKNOWN = "SYSTEM_NOT_REGISTERED";
const TWICE = "DUPLICATE_SYSTEM";
const PHASES = ["PRE_UPDATE", "UPDATE", "POST_UPDATE"];
const WORLDS = 2;

const REMOVED = "a removed system that a world refused";
const FOREIGN = "a system of another world that a world refused";
const REPEATED = "a refused call that would run a system two times";
const BESIDE = "a refused call with systems that were fine";
const AGAIN = "a system that a world took after it had refused its call";
const ADDED = "a call that a world took";
const GONE = "a system that ran and went";
const UNCHECKED = "a wrong call that production took";

// ── the worlds and the model ────────────────────────────────────────────────
class Worlds {
	constructor(lib, stats) {
		Object.assign(this, { lib, stats });
		this.ran = [];
		this.worlds = Array.from({ length: WORLDS }, () => {
			return { ecs: lib.ECS.create({ onWarn: () => {} }), started: false, count: 0 };
		});
		/** What the caller knows of each system. `phase` is null until it is scheduled. */
		this.systems = new Map();
		this.order = 0;
		/** The wrong calls of a production build. */
		this.unchecked = [];
	}

	register({ key, world, how }) {
		const { ecs } = this.worlds[world];
		const system = { key, world, phase: null, held: true, ended: 0, runs: 0, refused: false };
		const fn = () => void this.ran.push(key);
		const onRemoved = () => void system.ended++;
		const reads = [];
		system.handle =
			how === "function"
				? ecs.registerSystem(fn)
				: ecs.registerSystem({ name: `s${key}`, reads, writes: [], fn, onRemoved });
		system.hooked = how !== "function";
		this.worlds[world].count++;
		this.systems.set(key, system);
	}

	/** The error code of a call, or null. */
	codeOf(call) {
		try {
			call();
			return null;
		} catch (err) {
			if (err.category === undefined) throw err;
			return err.category;
		}
	}

	/** What the docs say about a call that adds `list` to `world`. */
	verdict(world, list) {
		if (list.some((system) => !system.held || system.world !== world)) return UNKNOWN;
		const twice = new Set(list).size < list.length || list.some(({ phase }) => phase !== null);
		return twice ? TWICE : null;
	}

	add({ world, phase, keys, entries }) {
		const { stats, lib } = this;
		const list = keys.map((key) => this.systems.get(key)).filter((system) => system !== undefined);
		if (list.length === 0) return;
		const want = this.verdict(world, list);
		if (want !== null && !stats.dev) {
			if (want === UNKNOWN) this.unchecked.push({ world, phase, list });
			return;
		}
		const items = list.map(({ handle }, i) =>
			entries[i % entries.length] === "entry" ? { system: handle } : handle
		);
		const { ecs } = this.worlds[world];
		const got = this.codeOf(() => ecs.addSystems(lib.SCHEDULE[phase], ...items));
		const what = `addSystems(${phase}, ${list.map((system) => this.name(system, world)).join(", ")}) of world ${world}`;
		if (got !== want) {
			differ(
				"addSystems",
				`${what} ${got === null ? "worked" : `threw ${got}`}, want ${want ?? "no error"}`
			);
		}
		if (want === null) {
			if (list.some(({ refused }) => refused)) stats.met[AGAIN]++;
			for (const system of list) Object.assign(system, { phase, at: this.order++ });
			stats.met[ADDED]++;
			return;
		}
		if (want === TWICE) stats.met[REPEATED]++;
		if (list.some(({ held }) => !held)) stats.met[REMOVED]++;
		if (list.some((system) => system.held && system.world !== world)) stats.met[FOREIGN]++;
		const fine = list.filter((s) => s.held && s.world === world && s.phase === null);
		if (fine.length > 0) stats.met[BESIDE]++;
		for (const system of fine) system.refused = true;
	}

	name({ key, held, world }, here) {
		return `s${key}${held ? "" : ", which was removed"}${world === here ? "" : `, of world ${world}`}`;
	}

	remove({ key, world }) {
		const system = this.systems.get(key);
		if (system === undefined) return;
		const holds = system.held && system.world === world;
		const got = this.codeOf(() => this.worlds[world].ecs.removeSystem(system.handle));
		const want = holds || !this.stats.dev ? null : UNKNOWN;
		if (got !== want) {
			const what = `removeSystem(${this.name(system, world)}) of world ${world}`;
			differ(
				"removeSystem",
				`${what} ${got === null ? "worked" : `threw ${got}`}, want ${want ?? "no error"}`
			);
		}
		if (!holds) return;
		if (system.runs > 0) this.stats.met[GONE]++;
		Object.assign(system, { held: false, phase: null });
		this.worlds[world].count--;
	}

	frame({ world }) {
		const at = this.worlds[world];
		if (!at.started) at.ecs.startup();
		at.started = true;
		this.ran.length = 0;
		at.ecs.update(1);
		const mine = [...this.systems.values()].filter((s) => s.world === world && s.phase !== null);
		const want = PHASES.flatMap((phase) =>
			mine.filter((s) => s.phase === phase).sort((a, b) => a.at - b.at)
		);
		for (const system of want) system.runs++;
		const [ran, right] = [this.ran, want.map(({ key }) => key)].map((keys) =>
			keys.map((key) => `s${key}`).join(" ")
		);
		if (ran !== right) {
			differ("the systems that ran", `an update of world ${world} ran [${ran}], want [${right}]`);
		}
	}

	look() {
		this.stats.checks++;
		for (const [i, { ecs, count }] of this.worlds.entries()) {
			if (ecs.systemCount !== count) {
				differ("systemCount", `systemCount of world ${i} is ${ecs.systemCount}, want ${count}`);
			}
		}
		for (const { key, hooked, held, ended } of this.systems.values()) {
			const want = hooked && !held ? 1 : 0;
			if (ended !== want)
				differ("onRemoved", `onRemoved of s${key} ran ${ended} times, want ${want}`);
		}
	}

	run(script) {
		for (const op of script) {
			this[op.op](op);
			this.stats.ops++;
			this.look();
		}
		// Each update proves that the refused calls before it changed nothing.
		for (let world = 0; world < WORLDS; world++) this.frame({ world });
		for (const { world, phase, list } of this.unchecked) {
			const handles = list.map(({ handle }) => handle);
			const code = this.codeOf(() =>
				this.worlds[world].ecs.addSystems(this.lib.SCHEDULE[phase], ...handles)
			);
			if (code !== null)
				differ("addSystems", `production checked addSystems, and it threw ${code}`);
			this.stats.met[UNCHECKED]++;
		}
		for (const { ecs } of this.worlds) ecs.dispose();
	}
}

// ── the histories ───────────────────────────────────────────────────────────
function livesCase(seed) {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ 0x3c6ef372) >>> 0);
	const script = [];
	const known = [];
	const key = () => (known.length > 0 ? pick(rand, known).key : 0);
	const some = (world) => {
		const free = known.filter((s) => s.world === world && s.held && !s.placed);
		const list = free.filter(() => rand() < 0.5).slice(0, 3);
		return list.length > 0 || free.length === 0 ? list : [pick(rand, free)];
	};
	for (let i = 0; i < 26; i++) {
		const roll = rand();
		const world = Math.floor(rand() * WORLDS);
		if (known.length < 3 || roll < 0.25) {
			const system = { key: known.length, world, held: true, placed: false };
			known.push(system);
			script.push({
				op: "register",
				key: system.key,
				world,
				how: pick(rand, ["function", "config"])
			});
		} else if (roll < 0.65) {
			const list = some(world);
			const bad = known.filter((s) => !s.held || s.world !== world);
			const wrong = bad.length > 0 && rand() < 0.45;
			const keys = list.map((s) => s.key);
			const twice = known.filter((s) => s.world === world && (s.placed || list.includes(s)));
			const repeated = twice.length > 0 && (keys.length === 0 || rand() < 0.2);
			const extra = [...(wrong ? [pick(rand, bad)] : []), ...(repeated ? [pick(rand, twice)] : [])];
			for (const { key } of extra) keys.splice(Math.floor(rand() * (keys.length + 1)), 0, key);
			if (extra.length === 0) for (const system of list) system.placed = true;
			const entries = [0, 1, 2].map(() => pick(rand, ["handle", "handle", "entry"]));
			script.push({ op: "add", world, phase: pick(rand, PHASES), keys, entries });
		} else if (roll < 0.82) {
			const one = key();
			const system = known[one];
			const own = rand() < 0.85 ? system.world : world;
			if (own === system.world) Object.assign(system, { held: false, placed: false });
			script.push({ op: "remove", key: one, world: own });
		} else script.push({ op: "frame", world });
	}
	return { script };
}

export const SYSTEM_FAMILIES = {
	lives: {
		seeds: 300,
		needs: [ADDED, GONE],
		devNeeds: [REMOVED, FOREIGN, REPEATED, BESIDE, AGAIN],
		prodNeeds: [UNCHECKED],
		make: livesCase
	}
};

const newStats = (dev) => ({
	dev,
	cases: 0,
	checks: 0,
	ops: 0,
	met: Object.fromEntries(
		Object.values(SYSTEM_FAMILIES)
			.flatMap(({ needs, devNeeds, prodNeeds }) => [...needs, ...devNeeds, ...prodNeeds])
			.map((name) => [name, 0])
	)
});

function attempt(lib, { script }, stats) {
	try {
		new Worlds(lib, stats).run(script);
		return null;
	} catch (err) {
		return asDifference(err);
	}
}

// ── a smaller case with the same difference, and how it reads ───────────────
function* cutsOf({ script }) {
	for (let size = script.length; size >= 1; size = Math.floor(size / 2)) {
		for (let at = 0; at < script.length; at += size) yield () => script.splice(at, size);
	}
	for (const { keys = [] } of script) {
		for (let i = 0; keys.length > 1 && i < keys.length; i++) yield () => keys.splice(i, 1);
	}
}

function showOp({ op, key, world, how, phase, keys }) {
	switch (op) {
		case "register":
			return `world ${world} registers s${key} as a ${how}`;
		case "add":
			return `world ${world} adds ${keys.map((k) => `s${k}`).join(", ") || "nothing"} to ${phase}`;
		case "remove":
			return `world ${world} removes s${key}`;
		default:
			return `world ${world} updates`;
	}
}

// ── the arms ────────────────────────────────────────────────────────────────
function assertFloors(family, stats) {
	const { needs, devNeeds, prodNeeds } = SYSTEM_FAMILIES[family];
	const unmet = [...needs, ...(stats.dev ? devNeeds : prodNeeds)].filter(
		(name) => stats.met[name] === 0
	);
	if (unmet.length > 0) {
		throw new Divergence(`the ${family} of systems [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/** Run the families, each to its first difference. The options are those of `entityArms`. */
export function systemArms(lib, options = {}) {
	const { families = Object.keys(SYSTEM_FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, dev = true, onFamily = () => {} } = options;
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, make } = SYSTEM_FAMILIES[family];
		const count = Math.ceil(seeds * (soak ? 20 : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = newStats(dev);
		const start = performance.now();
		let failure = null;
		for (const s of list) {
			const made = make(s);
			const error = attempt(lib, structuredClone(made), stats);
			stats.cases++;
			if (error === null) continue;
			failure = { family, seed: s, error, small: null };
			if (!quick) {
				const again = (copy) => attempt(lib, copy, newStats(dev));
				const small = smaller(made, error, again, { ...options, cutsOf });
				failure.small = small.made.script.map(showOp);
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

export function describeSystemFailure({ family, seed, error, small, smallError }, { prod } = {}) {
	const lines = [`${family} of systems, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	const flags = `--systems --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}
