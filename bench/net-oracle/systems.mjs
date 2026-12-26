/**
 * The random systems. A world registers, schedules and removes systems in random order, and a
 * model says which of them must run. The layer holds these rules:
 *
 *   - each scheduled system runs as often as its phase, in an order that keeps each constraint
 *     between the systems that are scheduled now. The one that was added first wins a tie,
 *   - a condition that says no skips a system, which keeps its place in the order,
 *   - a system runs no more once it is removed. A system that is registered again is a new one,
 *     and a constraint that names the old one does not apply to it,
 *   - each hook runs one time,
 *   - `ecs.dispose()` runs each hook, also after one that throws, and then throws the first error.
 *     A system whose `onRemoved` throws in `removeSystem` is gone, and the caller gets the error,
 *   - a config can be any object. Each member counts the same as an own property, a getter, a
 *     member of its class or one of a base class, and `fn` and the hooks get the config as `this`,
 *   - a list that the caller changes after its call changes nothing,
 *   - in development a world refuses a system that it does not hold, with
 *     `SYSTEM_NOT_REGISTERED`: one that was removed, and one of another world,
 *   - in development a world refuses a system that is scheduled already, and a call that names
 *     one system two times, with `DUPLICATE_SYSTEM`,
 *   - a refused call changes nothing, also when the other systems of the call are fine.
 *
 * A production build does not check the systems of `addSystems`. There the family `lives` makes
 * the wrong calls after the last update, and none of them may throw. What such a world does
 * afterwards is open, so nothing looks at it.
 *
 * `system_model.mjs` holds the model and the histories of all families but `lives`, and
 * `system_world.mjs` runs the engine beside it.
 */
import { rng } from "./spec.mjs";
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { historyOf, showTarget } from "./system_model.mjs";
import { SAW, SystemWorld, showGate } from "./system_world.mjs";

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
			const memory = { maxBytes: 4 << 20 };
			return { ecs: lib.ECS.create({ memory, onWarn: () => {} }), started: false, count: 0 };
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
			if (list.some(({ refused }) => refused)) stats.saw(AGAIN);
			for (const system of list) Object.assign(system, { phase, at: this.order++ });
			stats.saw(ADDED);
			return;
		}
		if (want === TWICE) stats.saw(REPEATED);
		if (list.some(({ held }) => !held)) stats.saw(REMOVED);
		if (list.some((system) => system.held && system.world !== world)) stats.saw(FOREIGN);
		const fine = list.filter((s) => s.held && s.world === world && s.phase === null);
		if (fine.length > 0) stats.saw(BESIDE);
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
		if (system.runs > 0) this.stats.saw(GONE);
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
			this.stats.saw(UNCHECKED);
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

const historyWith = (rules) => (seed) => {
	const made = historyOf(seed, rules);
	made.world.later = rules.later === true;
	return made;
};
const ORDER_NEEDS = [
	SAW.constraint,
	SAW.set,
	SAW.early,
	SAW.gone,
	SAW.cycle,
	SAW.twoSteps,
	SAW.noStep,
	SAW.extra,
	SAW.closed,
	SAW.reopened,
	SAW.stopped,
	SAW.beat,
	SAW.reborn,
	SAW.greeted,
	SAW.held
];
const CONFIG_NEEDS = [
	SAW.backend,
	SAW.parallel,
	SAW.member,
	SAW.hook,
	SAW.list,
	SAW.reborn,
	SAW.ended
];
const INSIDE_NEEDS = [
	SAW.self,
	SAW.behind,
	SAW.ahead,
	SAW.came,
	SAW.joined,
	SAW.added,
	SAW.greeted,
	SAW.missed
];

export const SYSTEM_FAMILIES = {
	lives: {
		seeds: 300,
		needs: [ADDED, GONE],
		devNeeds: [REMOVED, FOREIGN, REPEATED, BESIDE, AGAIN],
		prodNeeds: [UNCHECKED],
		make: livesCase
	},
	// constraints, sets, conditions, phases and fixed steps.
	order: {
		seeds: 500,
		needs: ORDER_NEEDS,
		devNeeds: [SAW.dropped],
		make: historyWith({ order: true })
	},
	// a caller that changes the lists of an entry and of a set after the call.
	lists: {
		seeds: 200,
		needs: [SAW.runIfList, SAW.setList, SAW.sideList, SAW.configList],
		make: historyWith({ order: true, lists: true })
	},
	// configs that are more than a literal, with a call for each access list.
	configs: {
		seeds: 250,
		needs: CONFIG_NEEDS,
		devNeeds: [SAW.refused],
		make: historyWith({ places: true })
	},
	// calls from a running system and from `onAdded`.
	inside: { seeds: 300, needs: INSIDE_NEEDS, make: historyWith({ inside: true }) },
	// a running system, a condition or a dispose removes what the phase still has to run.
	due: {
		seeds: 300,
		needs: [SAW.due, SAW.asked, SAW.end],
		make: historyWith({ inside: true, later: true })
	},
	// an `onRemoved` that removes systems, its own among them.
	ends: { seeds: 150, needs: [SAW.again, SAW.other, SAW.ended], make: historyWith({ ends: true }) },
	// hooks that throw when a system or the world ends.
	breaks: {
		seeds: 300,
		needs: [
			SAW.brokenDispose,
			SAW.brokenRemoved,
			SAW.brokenCloser,
			SAW.several,
			SAW.after,
			SAW.brokenInside,
			SAW.loose,
			SAW.brokenRemoval
		],
		make: historyWith({ inside: true, later: true, breaks: true })
	},
	mixed: {
		seeds: 300,
		needs: [...ORDER_NEEDS, ...CONFIG_NEEDS, ...INSIDE_NEEDS],
		devNeeds: [SAW.dropped, SAW.refused],
		make: historyWith({ order: true, places: true, inside: true })
	}
};

// ── a smaller case with the same difference, and how it reads ───────────────
function* cutsOf({ world = null, script }) {
	yield* partsOf(script);
	for (const { keys = [] } of script) yield* partsOf(keys, 1);
	const all = script.flatMap(({ acts = {} }) => Object.values(acts).flat());
	for (const { acts = {} } of script) for (const list of Object.values(acts)) yield* partsOf(list);
	for (const op of [...script, ...all]) {
		if (op.from !== undefined) yield () => delete op.from;
		if (op.wrong) yield () => (op.wrong = false);
		if (op.breaks !== undefined) yield* partsOf(op.breaks);
		if (op.loose) yield () => (op.loose = false);
		if (op.entries !== undefined) yield* partsOf(op.entries, 1);
		for (const part of [op, ...(op.entries ?? [])]) {
			if (part.later !== undefined) yield () => delete part.later;
			for (const list of [part.before, part.after, part.sets, part.gates, part.hooks, part.uses]) {
				if (Array.isArray(list)) yield* partsOf(list);
			}
		}
		for (const [member, place] of Object.entries(op.places ?? {})) {
			if (place !== "own") yield () => (op.places[member] = "own");
		}
	}
	for (const [i, throws] of (world?.closers ?? []).entries()) {
		if (throws) yield () => (world.closers[i] = false);
	}
	const unused = world?.phases?.at(-1);
	if (unused !== undefined && ![...script, ...all].some(({ phase }) => phase === unused.name)) {
		yield () => world.phases.pop();
	}
}

const LATER = {
	more: "then the caller puts more in its lists",
	less: "then the caller clears its lists"
};
const showSides = ({ before = [], after = [], sets = [], gates = [], later }) =>
	[
		before.length > 0 ? `before: [${before.map(showTarget).join(", ")}]` : "",
		after.length > 0 ? `after: [${after.map(showTarget).join(", ")}]` : "",
		sets.length > 0 ? `in ${sets.map((set) => `set ${set}`).join(" and ")}` : "",
		gates.length > 0 ? `if ${gates.map(showGate).join(" and ")}` : "",
		LATER[later] ?? ""
	]
		.filter((text) => text !== "")
		.join(", ");

function showRegister(op) {
	const { key, how, places = {}, uses = [], hooks = [], acts = {}, from, wrong } = op;
	const throws = (op.breaks ?? []).filter((hook) => hooks.includes(hook));
	const again = from === undefined ? "" : `, with the config of s${from} if that one is gone`;
	const members = [...hooks, ...uses, "name", "reads", "writes"];
	members.push(how === "backend" ? "backendHandle" : "fn", ...(wrong ? ["parallel"] : []));
	const away = Object.entries(places).filter(
		([member, place]) => place !== "own" && members.includes(member)
	);
	const has = [...hooks, ...uses];
	const lines = [
		`register s${key} as a ${how}${has.length > 0 ? ` with ${has.join(", ")}` : ""}${again}`,
		...away.map(([member, place]) => `  ${member}: ${place}`)
	];
	if (wrong) lines.push("  after a try with a parallel that has no query");
	if (throws.length > 0) lines.push(`  its ${throws.join(" and its ")} throws`);
	for (const [when, ops] of Object.entries(acts)) {
		if (ops.length === 0) continue;
		const moment = Number.isInteger(Number(when)) ? `in its run ${when}` : `in its ${when}`;
		lines.push(`  ${moment}: ${ops.map(showOp).join("; ")}`);
	}
	return lines.join("\n    ");
}

function showOp(op) {
	const { key, world, how, phase, keys, entries } = op;
	switch (op.op) {
		case "register":
			if (world === undefined) return showRegister(op);
			return `world ${world} registers s${key} as a ${how}`;
		case "add": {
			if (entries !== undefined && world === undefined) {
				const list = entries.map((entry) => {
					const sides = showSides(entry);
					return `s${entry.key}${sides === "" ? "" : ` { ${sides} }`}`;
				});
				return `add ${list.join(", ")} to ${phase}`;
			}
			return `world ${world} adds ${keys.map((k) => `s${k}`).join(", ") || "nothing"} to ${phase}`;
		}
		case "remove":
			return world === undefined ? `remove s${key}` : `world ${world} removes s${key}`;
		case "set":
			return `configure set ${op.set} { ${showSides(op)} }`;
		case "flag":
			return `flag ${op.flag} says ${op.open ? "yes" : "no"}`;
		case "end":
			return `dispose the world${op.loose ? ", and let its error out" : ""}`;
		case "resource":
			return `mode = ${op.value}`;
		default:
			return world === undefined ? `update(${op.dt})` : `world ${world} updates`;
	}
}

function show({ world = null, script }) {
	const phases = (world?.phases ?? []).map(({ name, loop, before, after }) => {
		const sides = [
			before.length > 0 ? `before ${before.join(", ")}` : "",
			after.length > 0 ? `after ${after.join(", ")}` : ""
		].filter((text) => text !== "");
		return `phase ${name} in the ${loop} loop ${sides.join(", ")}`;
	});
	const closers = (world?.closers ?? []).flatMap((throws, i) =>
		throws ? [`the onDispose hook of plugin${i} throws`] : []
	);
	return [...phases, ...closers, ...script.map(showOp)];
}

// ── the arms ────────────────────────────────────────────────────────────────
const LAYER = {
	flag: "systems",
	title: (family) => `the ${family} of systems`,
	families: SYSTEM_FAMILIES,
	attempt(lib, made, stats, family) {
		if (family === "lives") new Worlds(lib, stats).run(made.script);
		else new SystemWorld(lib, made, stats).play();
	},
	cutsOf,
	show
};

export const systemArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeSystemFailure = (failure, options) => describeLayer(LAYER, failure, options);
