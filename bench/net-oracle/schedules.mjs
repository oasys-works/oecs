/**
 * The random schedules. The layer holds these rules:
 *
 *   - `onAdded` runs once, before the first run of its system: in `startup()` for a system that a
 *     phase holds there, and right before its phase for a later one. What it queues lands before
 *     the first system of the phase, the hooks of a phase run in the order of `addSystems`, a
 *     closed condition does not hold it back, a throw makes it
 *     run again, and a frame that is put back takes it back,
 *   - `runEveryNTicks` counts fixed steps in the fixed loop and updates elsewhere, and `loopTick`
 *     says the same number. A save keeps the count, and a save of version 5 loads with a count of 0,
 *   - the phases of a loop keep every `before` and `after`, a phase that nobody waits for comes
 *     behind each one that was declared before it, a new phase moves only the ones that it waits
 *     for, and a refused `addPhase` changes nothing,
 *   - a set that is ordered against its own member is refused, and the message names both,
 *   - a condition reads the relations that it declares, and in dev no others,
 *   - a system that replaces itself in each update leaves nothing behind, and each new one starts
 *     with a clock of its own, so everything is news to it.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";
import { OLD_SAVE, oldWorld } from "./saves.mjs";
import { errorOf } from "./watchers.mjs";

const SALT = 0x2f8a61b7;
const memory = { maxBytes: 4 << 20 };
const LATER = ["FIXED_UPDATE", "PRE_UPDATE", "UPDATE", "POST_UPDATE"];

class Planned extends Error {}

// ── onAdded ─────────────────────────────────────────────────────────────────
const HOOK = {
	late: "an onAdded after startup()",
	fixed: "an onAdded before a fixed step",
	shut: "an onAdded of a system that a condition holds back",
	throws: "an onAdded that throws",
	again: "an onAdded that runs again after a throw",
	back: "an onAdded in a frame that was put back",
	gone: "a system that goes before its onAdded",
	order: "several systems of a phase that wait for their onAdded",
	startup: "a system that comes to a startup phase too late"
};

class HookWorld {
	constructor(lib, made, stats) {
		Object.assign(this, { lib, stats, ...made });
		this.ecs = lib.ECS.create({
			memory,
			deterministic: true,
			fixedTimestep: 1,
			maxFixedSteps: 4,
			onWarn: () => {},
			plugins: [lib.snapshots()]
		});
		this.P = this.ecs.registerComponent({ x: "i32" }, { name: "P" });
		this.all = this.ecs.query(this.P);
		this.known = [];
		this.hooked = [];
		this.started = false;
		this.fails = false;
		this.adds = 0;
		for (const phase of ["PRE_STARTUP", "STARTUP", ...LATER]) {
			this.system(phase, () => this.begins(phase));
		}
		this.system("POST_UPDATE", () => {
			if (this.fails) throw new Planned("the last system throws");
		});
	}

	system(phase, fn) {
		const { ecs, lib } = this;
		ecs.addSystems(lib.SCHEDULE[phase], ecs.registerSystem({ reads: [this.P], writes: [], fn }));
	}

	values() {
		const found = [];
		this.all.forEachColumns((cols, count) => found.push(...cols.read(this.P).x.slice(0, count)));
		return found;
	}

	pending(system) {
		return system.held && system.phase !== null && !system.done;
	}

	/** The first system of each phase calls this. */
	begins(phase) {
		const { hooked, stats } = this;
		const startup = !this.started;
		const missing = this.known.find(
			(one) => this.pending(one) && (startup ? one.early : one.phase === phase)
		);
		stats.checks++;
		if (missing !== undefined)
			differ("a phase that started before an onAdded", `${phase} ran before that of ${missing.id}`);
		const wrong = startup ? undefined : hooked.find((one) => one.phase !== phase);
		if (wrong !== undefined)
			differ("the moment of an onAdded", `${wrong.id} of ${wrong.phase} got it before ${phase}`);
		// The rule says when they land for a later system. Those of startup() land in its first phase.
		if (phase === "PRE_STARTUP") return;
		const values = this.values();
		for (const { id } of hooked) {
			const count = values.filter((x) => x === id).length;
			if (count !== 1)
				differ("the commands of an onAdded", `${id} spawned ${count} entities before ${phase}`);
		}
		hooked.length = 0;
	}

	register({ phase, shut, throws, plain }) {
		const { ecs, stats, lib } = this;
		const one = { id: this.known.length, phase: null, held: true, done: plain, early: false };
		Object.assign(one, { throws, runs: 0, tries: 0 });
		const fn = () => {
			one.runs++;
			if (!one.done) differ("a system that ran before its onAdded", `it is ${one.id} of ${phase}`);
			if (shut) differ("a system that its condition holds back", `it is ${one.id}`);
		};
		const config = { name: `s${one.id}`, reads: [], writes: [], spawns: [[this.P]], fn };
		if (!plain) {
			config.onAdded = (ctx) => {
				if (!this.pending(one)) {
					const why = one.done ? "it had it already" : "no phase holds it";
					differ("an onAdded that must not run", `${one.id} got it, and ${why}`);
				}
				if (this.started) {
					stats.saw(phase === "FIXED_UPDATE" ? HOOK.fixed : HOOK.late);
					const beside = this.known.filter(
						(other) => other !== one && other.phase === phase && this.pending(other)
					);
					if (beside.length > 0) stats.saw(HOOK.order);
					const first = beside.find(({ added }) => added < one.added);
					if (first !== undefined)
						differ("the order of the onAdded of a phase", `${one.id} got it before ${first.id}`);
				}
				if (this.started && shut) stats.saw(HOOK.shut);
				if (one.tries > 0) stats.saw(HOOK.again);
				if (one.tries++ < throws) {
					stats.saw(HOOK.throws);
					throw new Planned(`the onAdded of ${one.id} throws`);
				}
				ctx.commands.spawn(this.P({ x: one.id }));
				one.done = true;
				this.hooked.push(one);
			};
		}
		one.handle = ecs.registerSystem(config);
		one.add = () => {
			if (!one.held || one.added) return;
			one.added = ++this.adds;
			const entry = { system: one.handle };
			if (shut) entry.runIf = { name: "shut", evaluate: () => false };
			ecs.addSystems(lib.SCHEDULE[phase], entry);
			one.phase = phase;
			one.early = !this.started;
			if (this.started && phase === "STARTUP") {
				stats.saw(HOOK.startup);
				// The phase never runs again, so the hook must not run either.
				one.phase = null;
			}
		};
		this.known.push(one);
	}

	/** Gives whether the call ended. */
	drive(call, back) {
		const before = this.known.map(({ done }) => done);
		this.hooked.length = 0;
		const error = errorOf(call);
		if (error !== null && !(error instanceof Planned)) throw error;
		if (error !== null && back) {
			if (this.known.some(({ done }, i) => done !== before[i])) this.stats.saw(HOOK.back);
			this.known.forEach((one, i) => (one.done = before[i]));
		}
		return error === null;
	}

	run() {
		const { ecs, stats } = this;
		for (const { op, ...rest } of this.ops) {
			stats.ops++;
			const one = this.known[rest.at % Math.max(this.known.length, 1)];
			if (op === "register") this.register(rest);
			else if (op === "add") one?.add();
			else if (op === "remove") {
				if (one === undefined || !one.held) continue;
				if (this.started && this.pending(one)) stats.saw(HOOK.gone);
				ecs.removeSystem(one.handle);
				one.held = false;
			} else {
				// Each hook throws a known number of times, so this ends.
				while (!this.started) this.started = this.drive(() => ecs.startup(), false);
				this.fails = rest.fails;
				const { back, dt } = rest;
				const ended = this.drive(() => (back ? ecs.transact(dt) : ecs.update(dt)), back);
				if (ended && this.fails) differ("a frame that throws", "it threw nothing");
			}
		}
	}
}

const HOOK_FAMILY = {
	make: (rand) => ({
		ops: times(14 + upTo(rand, 12), () => {
			const roll = rand();
			const at = upTo(rand, 12);
			if (roll < 0.3) {
				return {
					op: "register",
					phase: pick(rand, ["STARTUP", ...LATER, ...LATER]),
					shut: chance(rand, 0.25),
					throws: chance(rand, 0.25) ? 1 + upTo(rand, 2) : 0,
					plain: chance(rand, 0.1)
				};
			}
			if (roll < 0.6) return { op: "add", at };
			if (roll < 0.68) return { op: "remove", at };
			return { op: "frame", dt: upTo(rand, 3), back: chance(rand, 0.4), fails: chance(rand, 0.3) };
		})
	}),
	play: (lib, made, stats) => new HookWorld(lib, made, stats).run()
};

// ── the clocks ──────────────────────────────────────────────────────────────
const BEAT = {
	several: "an update with several fixed steps",
	none: "an update with no fixed step",
	split: "counts of the two loops that differ",
	set: "a beat on a set in the fixed loop",
	extra: "a beat in a fixed phase that the caller added",
	inner: "a beat inside another condition",
	back: "fixed steps that were put back",
	broken: "a fixed step in an update that threw",
	load: "a load after fixed steps",
	old: "a save of version 5 that was loaded"
};

function playBeats(lib, { looks, phases, ops }, stats) {
	const { ecs, steps } = oldWorld(lib);
	const { SCHEDULE } = lib;
	const extra = ecs.addPhase("extra", { loop: "fixed", after: [SCHEDULE.FIXED_UPDATE] });
	const model = { tick: 0, steps: 0, owed: 0 };
	let got = [];
	let now = null;
	let fails = null;
	const kindOf = (phase) => (phase === "FIXED_UPDATE" || phase === "extra" ? "fixed" : "update");
	const add = (phase, name, fn, entry = {}) => {
		const system = ecs.registerSystem({ name, reads: [], writes: [], fn });
		ecs.addSystems(phase === "extra" ? extra : SCHEDULE[phase], { system, ...entry });
	};
	const look = (phase) => ({
		name: "look",
		evaluate: (ctx) => {
			stats.checks++;
			now = kindOf(phase) === "fixed" ? model.steps - 1 : model.tick;
			if (ctx.ecsTick !== model.tick)
				differ("ecsTick in a condition", `it is ${ctx.ecsTick} in ${phase}, want ${model.tick}`);
			if (looks && ctx.loopTick !== now)
				differ("loopTick in a condition", `it is ${ctx.loopTick} in ${phase}, want ${now}`);
			return true;
		}
	});
	add("FIXED_UPDATE", "step", () => {
		model.steps++;
		model.owed--;
		steps.count++;
		if (fails === "fixed") throw new Planned("a fixed step throws");
	});
	phases.forEach(({ phase, n, offset, how }, i) => {
		const beat = lib.runEveryNTicks(n, offset);
		const saw = kindOf(phase) === "fixed" && n > 1;
		const fn = () => got.push(i);
		if (saw && phase === "extra") stats.saw(BEAT.extra);
		if (saw && how === "set") stats.saw(BEAT.set);
		if (saw && (how === "not" || how === "all")) stats.saw(BEAT.inner);
		const inner = { not: lib.runIfNot(lib.runIfNot(beat)), all: lib.runIfAll(beat) }[how] ?? beat;
		add(phase, `look${i}`, () => {}, { runIf: how === "set" ? [] : look(phase) });
		if (how !== "set") return add(phase, `beat${i}`, fn, { runIf: inner });
		const set = lib.systemSet(`set${i}`);
		ecs.configureSet(set, { runIf: beat });
		add(phase, `beat${i}`, fn, { set });
	});
	add("POST_UPDATE", "end", () => {
		if (fails === "update") throw new Planned("the last system throws");
	});
	ecs.startup();
	const saves = [];
	const frame = ({ dt, back, fails: site }) => {
		const kept = { ...model };
		fails = site;
		got = [];
		const total = Math.min(model.owed + dt, 4);
		const due = Math.floor(total);
		model.owed = total;
		const first = model.steps;
		const error = errorOf(() => (back ? ecs.transact(dt) : ecs.update(dt)));
		if (error !== null && !(error instanceof Planned)) throw error;
		if (due > 1) stats.saw(BEAT.several);
		if (due === 0) stats.saw(BEAT.none);
		if (error === null) {
			if (model.steps !== first + due)
				differ("the fixed steps of an update", `${model.steps - first} ran, want ${due}`);
			const want = [];
			phases.forEach(({ phase, n, offset }, i) => {
				const on = (t) => (t - offset) % n === 0;
				if (kindOf(phase) === "update") want.push(...(on(model.tick) ? [i] : []));
				else for (let t = first; t < first + due; t++) if (on(t)) want.push(i);
			});
			const [ran, right] = [got, want].map((list) => [...list].sort((a, b) => a - b).join());
			if (ran !== right)
				differ(
					"the runs of runEveryNTicks",
					`[${ran}] ran in update ${model.tick} with the steps ${first} to ${first + due - 1}, want [${right}]`
				);
			model.tick++;
			if (model.tick !== model.steps) stats.saw(BEAT.split);
			return;
		}
		if (due > 0) stats.saw(back ? BEAT.back : BEAT.broken);
		if (back) Object.assign(model, kept);
	};
	for (const op of ops) {
		stats.ops++;
		if (op.op === "frame") frame(op);
		else if (op.op === "save") saves.push([ecs.snapshots.capture(), { ...model }]);
		else if (op.op === "old") {
			ecs.snapshots.restore(OLD_SAVE.bytes());
			Object.assign(model, { tick: OLD_SAVE.tick, steps: 0, owed: OLD_SAVE.owed });
			stats.saw(BEAT.old);
		} else if (saves.length > 0) {
			const [bytes, state] = saves[op.at % saves.length];
			if (state.steps > 0) stats.saw(BEAT.load);
			ecs.snapshots.restore(bytes);
			Object.assign(model, state);
		}
		stats.checks++;
		if (Math.abs(ecs.fixedAlpha - model.owed) > 1e-9)
			differ("the part of a step that waits", `it is ${ecs.fixedAlpha}, want ${model.owed}`);
	}
}

const makeBeats = (looks) => (rand) => ({
	looks,
	phases: times(1 + upTo(rand, 4), () => {
		const n = 1 + upTo(rand, 4);
		return {
			phase: pick(rand, ["FIXED_UPDATE", "FIXED_UPDATE", "extra", "UPDATE", "PRE_UPDATE"]),
			n,
			offset: upTo(rand, n),
			how: pick(rand, ["alone", "alone", "set", "not", "all"])
		};
	}),
	ops: times(6 + upTo(rand, 8), () => {
		const roll = rand();
		if (roll < 0.1) return { op: "save" };
		if (roll < 0.2) return { op: "load", at: upTo(rand, 4) };
		if (roll < 0.26) return { op: "old" };
		const back = chance(rand, 0.25);
		const fails = chance(rand, back ? 0.6 : 0.1) ? pick(rand, ["fixed", "update"]) : null;
		return { op: "frame", dt: pick(rand, [0, 0.25, 0.5, 1, 1.5, 2, 3]), back, fails };
	})
});

// ── a set against its own member ────────────────────────────────────────────
const CIRCLE = {
	before: "a set before its own member",
	after: "a set after its own member",
	early: "a set that is configured before its member comes",
	alone: "a set of one member",
	fine: "a set that is ordered against another system"
};

function playCircles(lib, { side, early, others, own, member }, stats) {
	const ecs = new lib.ECS({ memory, onWarn: () => {} });
	const ran = [];
	const system = (name) =>
		ecs.registerSystem({ name, reads: [], writes: [], fn: () => void ran.push(name) });
	const set = lib.systemSet("physics");
	const target = system("mover");
	const rest = times(others, (i) => system(`other${i}`));
	const steps = [
		() => ecs.configureSet(set, { [side]: [target] }),
		() => {
			ecs.addSystems(lib.SCHEDULE.UPDATE, own ? { system: target, set } : target);
			for (const one of rest)
				ecs.addSystems(lib.SCHEDULE.UPDATE, member ? { system: one, set } : one);
		},
		() => ecs.startup(),
		() => ecs.update(1)
	];
	if (!early) steps.splice(0, 2, steps[1], steps[0]);
	const error = errorOf(() => steps.forEach((step) => step()));
	stats.checks++;
	stats.ops++;
	if (!own) {
		stats.saw(CIRCLE.fine);
		if (error !== null) throw error;
		const at = ran.indexOf("mover");
		const right = !member || (side === "before" ? at === ran.length - 1 : at === 0);
		if (!right) differ("a set beside another system", `[${ran}] ran, with the set ${side} mover`);
		return;
	}
	stats.saw(CIRCLE[side]);
	if (early) stats.saw(CIRCLE.early);
	if (others === 0 || !member) stats.saw(CIRCLE.alone);
	if (error?.category !== "CIRCULAR_SYSTEM_DEPENDENCY")
		differ("a set against its own member", `it gave ${error?.category ?? "no error"}`);
	for (const name of ["physics", "mover"]) {
		if (!error.message.includes(name))
			differ(
				"the message about a set and its member",
				`it does not name ${name}: ${error.message}`
			);
	}
}

// ── the relations of a condition ────────────────────────────────────────────
const GATE = {
	one: "a condition that declares its relation",
	any: "a condition that declares every relation",
	inner: "a condition inside another one that reads a relation",
	set: "a condition of a set that reads a relation",
	shut: "a condition that found no link"
};
const REFUSED = "a condition that reads a relation that it does not declare";

function playGates(lib, { declares, walk, how, onSet, links }, stats) {
	const ecs = lib.ECS.create({ memory, onWarn: () => {}, plugins: [lib.relations()] });
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const [R, O] = times(2, () => ecs.relations.register({ onDeleteTarget: "clear" }));
	const [hub, ...rows] = times(4, () => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 0 });
		return e;
	});
	rows.slice(0, links).forEach((e) => ecs.relations.add(e, R, hub));
	const all = ecs.query(P);
	const linked = all.andRelation(R);
	let ran = 0;
	const reads = { one: [R], any: [lib.ANY_RELATION], other: [O], none: [] }[declares];
	const condition = {
		name: "linked",
		reads: [P],
		...(declares !== "none" && { relationReads: reads }),
		evaluate: () => {
			let count = 0;
			if (walk === "linked") linked.forEachEntity(() => count++);
			else all.forEachRelatedTo(hub, () => count++);
			return count > 0;
		}
	};
	const runIf = { not: lib.runIfNot(lib.runIfNot(condition)), all: lib.runIfAll(condition) }[how];
	const system = ecs.registerSystem({ name: "gated", reads: [], writes: [], fn: () => ran++ });
	const set = lib.systemSet("set");
	if (onSet) ecs.configureSet(set, { runIf: runIf ?? condition });
	ecs.addSystems(lib.SCHEDULE.UPDATE, {
		system,
		...(onSet ? { set } : { runIf: runIf ?? condition })
	});
	ecs.startup();
	const error = errorOf(() => ecs.update(1));
	stats.checks++;
	stats.ops++;
	const allowed = declares === "one" || declares === "any";
	if (allowed) {
		stats.saw(GATE[declares]);
		if (runIf !== undefined) stats.saw(GATE.inner);
		if (onSet) stats.saw(GATE.set);
		if (links === 0) stats.saw(GATE.shut);
	}
	if (stats.dev && !allowed) {
		stats.saw(REFUSED);
		if (error?.category !== "ACCESS_UNDECLARED")
			differ("an undeclared relation of a condition", `it gave ${error?.category ?? "no error"}`);
		return;
	}
	if (error !== null)
		differ("a declared relation of a condition", `${error.category}: ${error.message}`);
	if (ran !== (links > 0 ? 1 : 0))
		differ("a condition that reads a relation", `it ran ${ran} times`);
}

// ── a system that replaces itself ───────────────────────────────────────────
const SWAP = {
	first: "a system that adds the next one and then goes",
	last: "a system that goes and then adds the next one",
	fixed: "a system of the fixed loop that replaces itself",
	gated: "a system with a condition that replaces itself"
};

/** The number of values that `root` holds, at any depth. */
export function weigh(root) {
	const seen = new Set();
	const open = [root];
	let size = 0;
	while (open.length > 0) {
		const one = open.pop();
		if (one === null || (typeof one !== "object" && typeof one !== "function")) continue;
		if (seen.has(one)) continue;
		seen.add(one);
		size++;
		if (ArrayBuffer.isView(one)) size += one.length;
		else if (one instanceof Map) {
			size += one.size;
			for (const pair of one) open.push(...pair);
		} else if (one instanceof Set) {
			size += one.size;
			open.push(...one);
		} else {
			if (Array.isArray(one)) size += one.length;
			for (const key of Reflect.ownKeys(one)) {
				const own = Object.getOwnPropertyDescriptor(one, key);
				if ("value" in own) open.push(own.value);
			}
		}
	}
	return size;
}

function playSwaps(lib, { swaps, rounds }, stats) {
	const ecs = new lib.ECS({ memory, fixedTimestep: 1, onWarn: () => {} });
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	ecs.addComponent(ecs.spawn(), P, { x: 1 });
	const changed = ecs.query(P).changed(P);
	const runs = swaps.map(() => 0);
	const sets = swaps.map((_, i) => lib.systemSet(`set${i}`));
	const add = (i) => {
		const { phase, first, gated, set } = swaps[i];
		const self = ecs.registerSystem({
			name: "same",
			reads: [P],
			writes: [],
			onAdded() {},
			onRemoved() {},
			fn: () => {
				runs[i]++;
				let news = 0;
				changed.forEachArchetype(() => news++);
				if (news === 0) differ("the first run of a system", `${i} found nothing new in it`);
				if (first) add(i);
				ecs.removeSystem(self);
				if (!first) add(i);
			}
		});
		const entry = { system: self };
		if (gated) entry.runIf = { name: "open", evaluate: () => true };
		if (set) entry.set = sets[i];
		ecs.addSystems(lib.SCHEDULE[phase], entry);
	};
	swaps.forEach(({ first, phase, gated }, i) => {
		stats.saw(first ? SWAP.first : SWAP.last);
		if (phase === "FIXED_UPDATE") stats.saw(SWAP.fixed);
		if (gated) stats.saw(SWAP.gated);
		add(i);
	});
	ecs.startup();
	const go = (count) => {
		for (let i = 0; i < count; i++) ecs.update(1);
		return weigh(ecs["_schedule"]);
	};
	const small = go(8);
	const large = go(rounds);
	stats.ops += rounds;
	stats.checks++;
	runs.forEach((count, i) => {
		if (count !== rounds + 8) differ("a system that replaces itself", `${i} ran ${count} times`);
	});
	if (ecs.systemCount !== swaps.length)
		differ("systemCount after replacements", `it is ${ecs.systemCount}, want ${swaps.length}`);
	if (large > small)
		differ(
			"what replaced systems leave behind",
			`the schedule holds ${small} values after 8 updates, and ${large} after ${rounds} more`
		);
}

// ── the order of the phases ─────────────────────────────────────────────────
const ORDER = {
	free: "a phase that names no other, with a later phase before UPDATE",
	pulled: "a phase that moves forward, because a later one waits for it",
	circle: "a phase that would close a circle",
	unknown: "a phase that names one that this world doesn't have",
	loop: "a phase that names one of another loop"
};
const BUILT_IN = {
	startup: ["PRE_STARTUP", "STARTUP", "POST_STARTUP"],
	fixed: ["FIXED_UPDATE"],
	update: ["PRE_UPDATE", "UPDATE", "POST_UPDATE"]
};
const LOOPS = Object.keys(BUILT_IN);

function makeOrder(rand) {
	const loopOf = (i) => (i % 4 === 3 ? pick(rand, LOOPS) : "update");
	const target = (i, loop) => {
		const roll = rand();
		if (roll < 0.04) return pick(rand, ["TYPO", "foreign"]);
		if (roll < 0.12) return pick(rand, Object.values(BUILT_IN).flat());
		return i > 0 && roll < 0.6 ? upTo(rand, i) : pick(rand, BUILT_IN[loop]);
	};
	return {
		phases: times(2 + upTo(rand, 6), (i) => {
			const loop = loopOf(i);
			const named = () => times(chance(rand, 0.35) ? 1 + upTo(rand, 2) : 0, () => target(i, loop));
			return { key: i, loop, before: named(), after: named() };
		})
	};
}

/** What the phases must do: each pair `[first, then]` of one loop, and the refused ones. */
function orderModel(phases) {
	const loops = new Map(LOOPS.flatMap((loop) => BUILT_IN[loop].map((name) => [name, loop])));
	const pairs = LOOPS.flatMap((loop) =>
		BUILT_IN[loop].slice(1).map((name, i) => [BUILT_IN[loop][i], name])
	);
	const reach = (from, all) => {
		const seen = new Set([from]);
		for (const at of seen) for (const [a, b] of all) if (a === at) seen.add(b);
		return seen;
	};
	const refused = new Map();
	for (const { key, loop, before, after } of phases) {
		if ([...before, ...after].some((name) => !loops.has(name))) {
			refused.set(key, "UNKNOWN_PHASE");
			continue;
		}
		const same = (name) => loops.get(name) === loop;
		const more = [
			...before.filter(same).map((name) => [key, name]),
			...after.filter(same).map((name) => [name, key])
		];
		if (more.some(([a, b]) => reach(b, [...pairs, ...more]).has(a))) {
			refused.set(key, "CIRCULAR_PHASE_DEPENDENCY");
			continue;
		}
		pairs.push(...more);
		loops.set(key, loop);
	}
	return { pairs, refused, loops, reach: (from) => reach(from, pairs) };
}

/** Run a world with these phases, and give the phases in the order that they ran. */
function orderOf(lib, phases, refused) {
	const ecs = lib.ECS.create({ memory, fixedTimestep: 1 });
	const foreign = lib.ECS.create({ memory }).addPhase("foreign", { loop: "update" });
	const handles = new Map([["foreign", foreign]]);
	const ran = [];
	const watch = (key, phase) => {
		const fn = () => void ran.push(key);
		ecs.addSystems(phase, ecs.registerSystem({ reads: [], writes: [], fn }));
	};
	for (const name of Object.values(BUILT_IN).flat()) watch(name, lib.SCHEDULE[name]);
	for (const { key, loop, before, after } of phases) {
		const all = (names) => names.map((name) => handles.get(name) ?? lib.SCHEDULE[name] ?? name);
		let phase = null;
		const error = errorOf(() => {
			phase = ecs.addPhase(`p${key}`, { loop, before: all(before), after: all(after) });
		});
		const [got, want] = [error?.category ?? "nothing", refused.get(key) ?? "nothing"];
		if (got !== want) differ("a refused phase", `phase ${key} threw ${got}, not ${want}`);
		if (phase === null) continue;
		handles.set(key, phase);
		watch(key, phase);
	}
	ecs.startup();
	ecs.update(1);
	return ran;
}

function playOrder(lib, { phases }, stats) {
	let last = orderOf(lib, [], new Map());
	for (let n = 1; n <= phases.length; n++) {
		const { pairs, refused, loops, reach } = orderModel(phases.slice(0, n));
		const { key, loop, before, after } = phases[n - 1];
		stats.ops++;
		stats.checks++;
		const now = orderOf(lib, phases.slice(0, n), refused);
		const text = now.join(" ");
		const at = new Map(now.map((name, i) => [name, i]));
		if (refused.has(key)) {
			stats.saw(refused.get(key) === "UNKNOWN_PHASE" ? ORDER.unknown : ORDER.circle);
			if (text !== last.join(" ")) differ("a refused phase", `${text}, not ${last.join(" ")}`);
			continue;
		}
		if ([...before, ...after].some((name) => loops.get(name) !== loop)) stats.saw(ORDER.loop);
		for (const [a, b] of pairs) {
			if (at.get(a) < at.get(b)) continue;
			differ("the order of the phases", `${b} ran before ${a} in ${text}`);
		}
		const mine = [...loops.keys()].filter((name) => loops.get(name) === loop);
		mine.forEach((name, i) => {
			if (pairs.some(([a]) => a === name)) return;
			if (name !== key && pairs.some(([a, b]) => a === key && b === "UPDATE"))
				stats.saw(ORDER.free);
			const behind = mine.slice(0, i).find((one) => at.get(one) > at.get(name));
			if (behind === undefined) return;
			const why = `nobody waits for ${name}, and it ran before ${behind}, which is older`;
			differ("the order of the phases", `${why}: ${text}`);
		});
		const old = last.filter((name) => loops.get(name) === loop);
		old.forEach((first, i) => {
			for (const then of old.slice(i + 1)) {
				if (at.get(first) < at.get(then)) continue;
				if (reach(then).has(key)) {
					stats.saw(ORDER.pulled);
					continue;
				}
				const why = `phase ${key} doesn't wait for ${then}, and it moved it before ${first}`;
				differ("the order of the phases", `${why}: ${text}`);
			}
		});
		last = now;
	}
}

const family = (seeds, make, play, saw, more = {}) =>
	plainFamily({ salt: SALT, seeds, make, play, needs: Object.values(saw), ...more });

export const SCHEDULE_FAMILIES = {
	hooks: family(200, HOOK_FAMILY.make, HOOK_FAMILY.play, HOOK),
	beats: family(120, makeBeats(false), playBeats, BEAT),
	clocks: family(60, makeBeats(true), playBeats, BEAT),
	order: family(300, makeOrder, playOrder, ORDER),
	circles: family(
		40,
		(rand) => ({
			side: pick(rand, ["before", "after"]),
			early: chance(rand, 0.5),
			others: upTo(rand, 3),
			own: chance(rand, 0.75),
			member: chance(rand, 0.6)
		}),
		playCircles,
		CIRCLE
	),
	gates: family(
		60,
		(rand) => ({
			// A system names the relation for the first walk, and ANY_RELATION for the second.
			...pick(rand, [
				{ declares: "one", walk: "linked" },
				{ declares: "any", walk: "related" },
				{ declares: pick(rand, ["other", "none"]), walk: pick(rand, ["linked", "related"]) }
			]),
			how: pick(rand, ["alone", "not", "all"]),
			onSet: chance(rand, 0.3),
			links: upTo(rand, 4)
		}),
		playGates,
		GATE,
		{ devNeeds: [REFUSED] }
	),
	swaps: family(
		16,
		(rand) => ({
			swaps: times(1 + upTo(rand, 3), () => ({
				phase: pick(rand, LATER),
				first: chance(rand, 0.5),
				gated: chance(rand, 0.3),
				set: chance(rand, 0.3)
			})),
			rounds: 24
		}),
		playSwaps,
		SWAP
	)
};
