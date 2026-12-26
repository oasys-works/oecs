/**
 * The random lives of a `FrameStepper`. A model of the frame source holds each frame that the
 * stepper asked for, and it says which of them can still run an update. The layer holds these
 * rules:
 *
 *   - while the loop runs, one frame waits, and never two. A frame from before a `pause()`,
 *     `toggle()` or `dispose()` runs no update, also when the source can't cancel it,
 *   - this also holds when a system, the end of a frame or the source itself makes the call,
 *   - the stepper gives a handle back only to the side that made it, and a handle is any value,
 *   - `step()`, `stepFrames(n)` and the first frame after `play()` take `ecs.fixedTimestep`, as
 *     it is at that moment, until `fixedDt` has a value. `maxDt` limits a frame, not a step,
 *   - so one such step runs one fixed step, whatever part of a step waits already,
 *   - a frame that throws stops the loop, and `play()` starts it again.
 */
import { Difference, differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { ending } from "./guard.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { rng } from "./spec.mjs";

const SALT = 0x7e4c1f35;
const chance = (rand, p) => rand() < p;
const upTo = (rand, n) => Math.floor(rand() * n);
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const LATE = "a frame from before a pause that comes while the loop runs again";
const ORPHAN = "a frame from before a pause that comes while the loop is still";
const inside = (call, where) => `a ${call} from ${where}`;
const PLACES = {
	fixed: "a fixed system",
	update: "a system",
	settle: "the end of an update",
	request: "requestFrame",
	cancel: "cancelFrame"
};
/** The places where an update still runs. */
const WITHIN = ["fixed", "update", "settle"];
const BACK = "a pause and a play in one frame";
const PART = "a step while a part of a step waits";
const RETIMED = "a step after a change of the fixed timestep";
const RESIZED = "a new step size while a part of a step waits";
const SMALLER = "a new step size below the part that waits";
const FIRST = "a first frame that takes the fixed timestep";
const LIMITED = "a frame that maxDt limits";
const LONG = "a step that is longer than maxDt";
const NEARLY = "a step while nearly a whole step waits";
const THROWN = "a frame that throws";
const REFUSED = "a frame with a time that goes back";
const STUCK = "a requestFrame that throws";
const AGAIN = "a play after a throw";
const oneSide = (own, cancel) =>
	`${own ? "an own" : "the global"} source, ${cancel ? "with" : "without"} cancelFrame`;
const odd = (kind) => `a handle that is ${kind}`;

class Planned extends Error {}

const HANDLES = {
	"a number": (n) => n,
	"an object": (n) => ({ n, unref() {} }),
	"a string": (n) => `frame ${n}`,
	"a symbol": (n) => Symbol(`frame ${n}`),
	zero: () => 0,
	undefined: () => undefined,
	null: () => null
};
const WITH_CANCEL = Object.keys(HANDLES).slice(0, 5);

class StepperRun {
	constructor(lib, made, stats) {
		Object.assign(this, { lib, stats, at: "the first call", ...made });
		this.want = [];
		this.got = [];
		this.fixedWant = 0;
		this.fixedRuns = 0;
		this.part = 0;
		this.now = 0;
		this.loop = { running: false, last: null };
		this.asked = [];
		this.plan = [];
		this.fault = null;
		this.own = null;
		this.limit = made.maxDt ?? 0.25;
		this.stopped = false;
		this.updating = false;
	}

	build() {
		const { lib, timestep, maxFixedSteps } = this;
		const end = {
			name: "the-end",
			install: (host) => {
				host.onSettle(() => this.hook("settle"));
				return {};
			}
		};
		const ecs = lib.ECS.create({
			fixedTimestep: timestep,
			maxFixedSteps,
			memory: { maxBytes: 4 << 20 },
			plugins: [end]
		});
		this.ecs = ecs;
		const system = (phase, fn) =>
			ecs.addSystems(lib.SCHEDULE[phase], ecs.registerSystem({ reads: [], writes: [], fn }));
		system("FIXED_UPDATE", () => {
			this.fixedRuns++;
			this.hook("fixed");
		});
		system("UPDATE", (_ctx, dt) => {
			this.got.push(dt);
			this.hook("update");
			this.throws("update");
		});
		ecs.startup();
	}

	throws(where) {
		if (this.fault !== where) return;
		this.fault = null;
		throw new Planned(`the ${where} throws`);
	}

	// ── the source ──────────────────────────────────────────────────────────
	request(callback) {
		if (typeof callback !== "function") differ("a frame with no callback", "it asked for nothing");
		const handle = HANDLES[this.handles](this.asked.length + 1);
		const frame = { callback, handle, dead: false, fired: false, cancelled: false };
		if (this.fault === "request") frame.fired = true;
		this.asked.push(frame);
		this.throws("request");
		this.hook("request");
		return handle;
	}

	cancel(handle) {
		const frame = this.asked.find(
			(one) => Object.is(one.handle, handle) && !one.fired && !one.cancelled
		);
		if (frame !== undefined) frame.cancelled = true;
		this.hook("cancel");
	}

	waiting() {
		return this.asked.filter(({ fired, cancelled }) => !fired && !cancelled);
	}

	options() {
		const { fixedDt, maxDt, ownRequest, ownCancel } = this;
		const options = {};
		if (fixedDt !== null) options.fixedDt = this.own = fixedDt;
		if (maxDt !== null) options.maxDt = maxDt;
		if (ownRequest) options.requestFrame = (callback) => this.request(callback);
		if (ownCancel) options.cancelFrame = (handle) => this.cancel(handle);
		return options;
	}

	/** Put the frame functions of a browser in place, and give the call that takes them away. */
	browser() {
		const names = ["requestAnimationFrame", "cancelAnimationFrame"];
		const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
		const put = (name, value) =>
			Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
		for (const name of names) Reflect.deleteProperty(globalThis, name);
		if (this.global) {
			put(names[0], (callback) => {
				if (this.ownRequest) differ("the global source", "it asked the global source for a frame");
				return this.request(callback);
			});
			put(names[1], (handle) => {
				if (this.ownRequest && !this.ownCancel) {
					const kind = "a handle that goes to the wrong side";
					differ(kind, "the global cancelAnimationFrame got a handle of requestFrame");
				}
				if (this.ownCancel) differ("the global source", "it did not call cancelFrame");
				this.cancel(handle);
			});
		}
		return () =>
			names.forEach((name, i) => {
				Reflect.deleteProperty(globalThis, name);
				if (before[i] !== undefined) Object.defineProperty(globalThis, name, before[i]);
			});
	}

	// ── the calls ───────────────────────────────────────────────────────────
	get size() {
		return this.own ?? this.ecs.fixedTimestep;
	}

	end() {
		for (const frame of this.asked) frame.dead = true;
		this.loop.running = false;
	}

	start() {
		if (this.stopped) this.stats.saw(AGAIN);
		this.stopped = false;
		this.loop.running = true;
		this.loop.last = null;
	}

	/** What an update of `dt` adds to the fixed steps, in the arithmetic of the engine. */
	expect(dt) {
		this.want.push(dt);
		const { fixedTimestep } = this.ecs;
		let part = Math.min(this.part + dt, this.maxFixedSteps * fixedTimestep);
		while (part >= fixedTimestep) {
			part -= fixedTimestep;
			this.fixedWant++;
		}
		this.part = part;
	}

	call(op) {
		const { stepper, loop } = this;
		switch (op.op) {
			case "play":
			case "toggle":
				if (op.op === "toggle" && loop.running) this.end();
				else if (!loop.running) this.start();
				try {
					stepper[op.op]();
				} catch (error) {
					this.end();
					throw error;
				}
				return;
			case "pause":
			case "dispose":
				this.end();
				stepper[op.op]();
				return;
			case "step":
				this.step(1, op.dt, () => (op.dt === null ? stepper.step() : stepper.step(op.dt)));
				return;
			case "steps": {
				const { count, dt } = op;
				const run = () => (dt === null ? stepper.stepFrames(count) : stepper.stepFrames(count, dt));
				this.step(count, dt, run);
				return;
			}
			case "size":
				stepper.fixedDt = this.own = op.dt;
				return;
			case "limit":
				stepper.maxDt = this.limit = op.dt;
				return;
			case "retime":
				this.retime(op.dt);
				return;
			default:
				throw new Error(`no call ${op.op}`);
		}
	}

	/** A new step size keeps the part of a step that waits. */
	retime(size) {
		const { ecs, stats } = this;
		const alpha = this.part / ecs.fixedTimestep;
		if (alpha > 0 && size !== ecs.fixedTimestep) stats.saw(size < this.part ? SMALLER : RESIZED);
		ecs.fixedTimestep = size;
		this.retimed = true;
		stats.checks++;
		if (Math.abs(ecs.fixedAlpha - alpha) > 1e-9)
			differ(
				"the part of a step after a new step size",
				`fixedTimestep = ${size} made fixedAlpha ${ecs.fixedAlpha}, want ${alpha}`
			);
		// The rule does not fix the rounding, so the model takes what the engine has.
		this.part = ecs._store.frameClock.accumulator;
	}

	step(count, dt, run) {
		const { stats, ecs } = this;
		const { fixedTimestep } = ecs;
		const plain = dt === null && this.own === null;
		const near = Math.abs(this.part - fixedTimestep) < fixedTimestep * 1e-6;
		if (this.part > 0 && plain && count > 0) stats.saw(near ? NEARLY : PART);
		if (this.retimed && plain) stats.saw(RETIMED);
		if ((dt ?? this.size) > this.limit) stats.saw(LONG);
		const whole = plain && this.part < fixedTimestep && (this.exact || !near);
		const before = this.fixedRuns;
		// The first update that throws is the last one.
		const updates = this.fault === "update" ? Math.min(count, 1) : count;
		for (let i = 0; i < updates; i++) this.expect(dt ?? this.size);
		try {
			run();
		} finally {
			// Rounding decides here, so the model takes what the engine has.
			if (near) [this.part, this.fixedWant] = [ecs._store.frameClock.accumulator, this.fixedRuns];
		}
		this.sizes();
		stats.checks++;
		const ran = this.fixedRuns - before;
		if (ecs.fixedAlpha < 0 || ecs.fixedAlpha >= 1)
			differ("fixedAlpha after an update", `it is ${ecs.fixedAlpha}`);
		if (whole && ran !== count) {
			differ("a step of another size", `${count} steps ran ${ran} fixed steps of ${fixedTimestep}`);
		}
	}

	hook(where) {
		const calls = this.plan.find((one) => one.where === where && !one.done);
		if (calls === undefined) return;
		calls.done = true;
		const { loop, updating } = this;
		this.updating ||= WITHIN.includes(where);
		let paused = false;
		for (const op of calls.ops) {
			const { running } = loop;
			// An update inside an update is no part of the rules.
			if (op.op === "step" && this.updating) continue;
			this.call(op);
			this.stats.saw(inside(op.op, PLACES[where]));
			paused ||= running && !loop.running;
			if (paused && loop.running) this.stats.saw(BACK);
		}
		this.updating = updating;
	}

	/** One frame of the source, with the time `now`. */
	frame(frame) {
		const { loop, stats } = this;
		frame.fired = true;
		const live = loop.running && !frame.dead;
		if (!live) {
			stats.saw(loop.running ? LATE : ORPHAN);
			const { length } = this.asked;
			frame.callback(this.now);
			if (this.got.length > this.want.length)
				differ("an update from a dead frame", "a frame from before a pause ran an update");
			if (this.asked.length > length && this.plan.length === 0)
				differ("a dead frame that asks", "a frame from before a pause asked for a frame");
			return;
		}
		const past = loop.last === null ? null : (this.now - loop.last) / 1000;
		if (past !== null && !(past >= 0)) {
			stats.saw(REFUSED);
			this.end();
			this.stopped = true;
			let error = null;
			try {
				frame.callback(this.now);
			} catch (err) {
				error = err;
			}
			if (error?.category !== "INVALID_FRAME_STEP")
				differ("a time that goes back", `the frame gave ${error?.category ?? "no error"}`);
			return;
		}
		loop.last = this.now;
		const raw = past ?? this.size;
		if (past === null && this.own === null) stats.saw(FIRST);
		if (raw > this.limit) stats.saw(LIMITED);
		this.expect(Math.min(raw, this.limit));
		frame.callback(this.now);
	}

	sizes() {
		const { want, got } = this;
		for (let i = 0; i < Math.max(want.length, got.length); i++) {
			if (Object.is(want[i], got[i])) continue;
			if (want[i] === undefined) differ("an update too many", `an update of ${got[i]} s came too`);
			if (got[i] === undefined)
				differ("an update too few", `the update of ${want[i]} s is missing`);
			differ("the size of an update", `update ${i} took ${got[i]} s, and not ${want[i]} s`);
		}
	}

	compare() {
		const { loop, stepper, stats } = this;
		stats.checks++;
		this.sizes();
		if (this.fixedRuns !== this.fixedWant)
			differ("the fixed steps", `${this.fixedRuns} fixed steps ran, and not ${this.fixedWant}`);
		if (stepper.isRunning !== loop.running)
			differ("the state of the loop", `isRunning is ${stepper.isRunning}`);
		const waiting = this.waiting();
		const live = waiting.filter(({ dead }) => !dead).length;
		const want = loop.running ? 1 : 0;
		if (live !== want) differ("the frames that wait", `${live} frames wait, and not ${want}`);
		const cancels = this.ownCancel || (this.global && !this.ownRequest);
		const known = this.plan.every(({ where }) => where !== "request");
		if (cancels && known && waiting.some(({ dead, left }) => dead && !left)) {
			differ("a frame that nobody cancels", "a frame from before a pause still waits");
		}
	}

	play() {
		const away = this.browser();
		try {
			this.build();
			this.stats.saw(oneSide(this.ownRequest, this.ownCancel));
			this.stats.saw(odd(this.handles));
			const { FrameStepper } = this.lib;
			this.at = "new FrameStepper()";
			this.stepper = new FrameStepper(this.ecs, this.options());
			if (!this.ownRequest && !this.global) {
				this.nowhere();
				return;
			}
			for (const op of this.ops) {
				this.at = showOp(op);
				this.stats.ops++;
				this.turn(op);
				this.compare();
				// What a pause in the source left behind is no longer about this call.
				for (const frame of this.asked) if (frame.dead) frame.left = true;
			}
		} finally {
			away();
		}
	}

	nowhere() {
		let error = null;
		try {
			this.stepper.play();
		} catch (err) {
			error = err;
		}
		if (error?.category !== "INVALID_FRAME_STEP" || this.stepper.isRunning)
			differ("a play with no source", `play() gave ${error?.category ?? "no error"}`);
	}

	turn(op) {
		this.plan = structuredClone(op.plan ?? []);
		this.fault = op.fault ?? null;
		this.updating = false;
		const { fault } = this;
		try {
			if (op.op !== "frame") this.call(op);
			else {
				this.now += op.ms;
				const waiting = this.waiting();
				const some = { all: waiting, back: waiting.toReversed(), one: waiting.slice(-1) };
				for (const frame of some[op.which]) if (!frame.cancelled) this.frame(frame);
			}
			if (fault !== null && this.fault === null)
				differ("an error that is lost", `the caller did not get the error of the ${fault}`);
		} catch (error) {
			if (!(error instanceof Planned)) throw error;
			this.stats.saw(fault === "request" ? STUCK : THROWN);
			if (op.op === "frame") this.end();
			this.stopped ||= !this.loop.running;
		}
		this.fault = null;
	}
}

// ── the histories ───────────────────────────────────────────────────────────
const STEPS = [1 / 20, 1 / 50, 1 / 120, 1 / 30, 1 / 3, 0.1, 1 / 144, 1, 1 / 60];
const LOOP_CALLS = ["pause", "play", "toggle", "dispose"];
const GAPS = [0, 4, 7, 8.3, 16, 16.6, 17, 20, 33.4, 50, 100, 400, 1000];

const lives = (options) => (seed) => {
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ SALT) >>> 0);
	const { sizes, places = [], faults = false, brink = false } = options;
	const { cancel = true, global = false, handles = ["a number"] } = options;
	const calls = () => {
		if (chance(rand, 0.35)) return [{ op: "pause" }, { op: "play" }];
		return times(1 + upTo(rand, 3), () => ({ op: pick(rand, LOOP_CALLS) }));
	};
	const plan = () => {
		if (places.length === 0 || !chance(rand, 0.5)) return [];
		return times(1 + upTo(rand, 2), () => {
			const where = pick(rand, places);
			const ops = calls();
			const after = where === "request" || where === "cancel";
			if (after && chance(rand, 0.3)) ops.push({ op: "step", dt: null });
			return { where, ops };
		});
	};
	const size = () => (chance(rand, 0.6) ? null : pick(rand, [0, 0.01, 1 / 60, 0.05, 0.3, 0.6]));
	const timestep = sizes ? pick(rand, STEPS) : 1 / 60;
	const step = () => {
		const roll = rand();
		if (brink && roll < 0.6) {
			return chance(rand, 0.5)
				? { op: "step", dt: null }
				: { op: "step", dt: pick(rand, [timestep * (1 - 2 ** -53), timestep * (1 - 2 ** -52)]) };
		}
		if (roll < 0.45) {
			const back = faults && chance(rand, 0.1);
			const ms = back ? -5 : pick(rand, GAPS);
			return { op: "frame", ms, which: pick(rand, ["all", "all", "one", "back"]), plan: plan() };
		}
		if (roll < 0.62) return { op: pick(rand, LOOP_CALLS), plan: plan() };
		if (roll < 0.72) return { op: "play" };
		if (sizes && roll < 0.76) return { op: "size", dt: pick(rand, [0.01, 0.05, 1 / 60]) };
		if (sizes && roll < 0.8) return { op: "limit", dt: pick(rand, [0, 0.02, 0.25, 2]) };
		if (sizes && roll < 0.85) return { op: "retime", dt: pick(rand, STEPS) };
		const dt = sizes || chance(rand, 0.5) ? size() : null;
		if (roll < 0.94) return { op: "step", dt, plan: plan() };
		return { op: "steps", count: upTo(rand, 5), dt, plan: plan() };
	};
	const ownRequest = !global || chance(rand, 0.6);
	return {
		timestep,
		maxFixedSteps: sizes ? pick(rand, [1, 2, 4, 10]) : 4,
		fixedDt: sizes && chance(rand, 0.3) ? pick(rand, [0.01, 0.05]) : null,
		maxDt: sizes && chance(rand, 0.4) ? pick(rand, [0.01, 0.1, 1]) : null,
		ownRequest,
		ownCancel: cancel === "both" ? chance(rand, 0.5) : cancel,
		global: global && (ownRequest || chance(rand, 0.9)),
		handles: pick(rand, handles),
		exact: brink,
		ops: times(6 + upTo(rand, 20), () => {
			const op = step();
			const sites = op.op === "steps" ? ["update"] : ["update", "request"];
			if (faults && chance(rand, 0.2)) op.fault = pick(rand, sites);
			// A throw in a fixed system takes the steps after it away too. And whether the stop of
			// the loop comes before a play() of cancelFrame is open.
			const open =
				op.fault === undefined ? [] : ["cancel", ...(op.fault === "request" ? ["fixed"] : [])];
			if (op.plan) op.plan = op.plan.filter(({ where }) => !open.includes(where));
			return op;
		})
	};
};

const froms = (places) =>
	places.flatMap((place) => LOOP_CALLS.map((call) => inside(call, PLACES[place])));
export const STEPPER_FAMILIES = {
	cancels: { seeds: 300, make: lives({}), needs: [PART, FIRST, LIMITED] },
	stale: { seeds: 300, make: lives({ cancel: false }), needs: [LATE, ORPHAN] },
	inside: { seeds: 400, make: lives({ places: WITHIN }), needs: [BACK, ...froms(WITHIN)] },
	"inside-stale": {
		seeds: 300,
		make: lives({ places: WITHIN, cancel: false }),
		needs: [BACK, LATE, ...froms(WITHIN)]
	},
	sources: {
		seeds: 400,
		make: lives({ places: ["request", "cancel"], cancel: "both" }),
		needs: [LATE, ...froms(["request", "cancel"]), inside("step", PLACES.request)]
	},
	globals: {
		seeds: 300,
		make: lives({ global: true, cancel: "both" }),
		needs: [true, false].flatMap((own) => [oneSide(own, true), oneSide(own, false)])
	},
	handles: {
		seeds: 200,
		make: lives({ handles: WITH_CANCEL }),
		needs: WITH_CANCEL.map(odd)
	},
	"stale-handles": {
		seeds: 200,
		make: lives({ handles: Object.keys(HANDLES), cancel: false }),
		needs: [LATE, ...Object.keys(HANDLES).map(odd)]
	},
	sizes: {
		seeds: 500,
		make: lives({ sizes: true }),
		needs: [PART, RETIMED, RESIZED, SMALLER, FIRST, LIMITED, LONG]
	},
	brinks: { seeds: 200, make: lives({ sizes: true, brink: true }), needs: [NEARLY] },
	faults: { seeds: 300, make: lives({ faults: true }), needs: [THROWN, REFUSED, STUCK, AGAIN] },
	mixed: {
		seeds: 500,
		make: lives({
			sizes: true,
			faults: true,
			cancel: "both",
			global: true,
			places: Object.keys(PLACES),
			handles: WITH_CANCEL
		}),
		needs: [LATE, ORPHAN, BACK, PART, THROWN, STUCK, AGAIN]
	}
};

function attempt(lib, made, stats) {
	const run = new StepperRun(lib, made, stats);
	try {
		ending(
			() => run.play(),
			() => run.at
		);
	} catch (error) {
		if (!(error instanceof Difference)) throw error;
		throw new Difference(error.kind, `${error.message} (at ${run.at})`);
	}
}

function* cutsOf({ ops }) {
	yield* partsOf(ops);
	for (const { plan = [] } of ops) {
		yield* partsOf(plan);
		for (const one of plan) yield* partsOf(one.ops);
	}
}

function showOp({ op, dt, count, ms, which, plan = [], fault }) {
	const size = dt === null ? "" : `${dt}`;
	const some = { all: "each frame", back: "each frame, the last one first", one: "the last frame" };
	const calls = {
		step: `step(${size})`,
		steps: `stepFrames(${count}${size === "" ? "" : `, ${size}`})`,
		frame: `${some[which]} that waits, after ${ms} ms`,
		size: `fixedDt = ${dt}`,
		limit: `maxDt = ${dt}`,
		retime: `ecs.fixedTimestep = ${dt}`
	};
	const extra = plan.map(
		({ where, ops }) => `${PLACES[where]} calls ${ops.map(showOp).join(", ")}`
	);
	if (fault) extra.push(`the ${fault} throws`);
	return [calls[op] ?? `${op}()`, ...extra].join("; ");
}

function show(made) {
	const { timestep, maxFixedSteps, fixedDt, maxDt, ownRequest, ownCancel, global, handles } = made;
	const has = [
		`fixedTimestep ${timestep}, maxFixedSteps ${maxFixedSteps}`,
		ownRequest ? `its own requestFrame, that gives ${handles}` : "no requestFrame",
		ownCancel ? "its own cancelFrame" : "no cancelFrame",
		...(global ? ["the frame functions of a browser"] : []),
		...(fixedDt === null ? [] : [`fixedDt ${fixedDt}`]),
		...(maxDt === null ? [] : [`maxDt ${maxDt}`])
	];
	return [has.join(", "), ...made.ops.map(showOp)];
}

const LAYER = {
	flag: "steppers",
	title: (family) => `the ${family} steppers`,
	families: STEPPER_FAMILIES,
	attempt,
	cutsOf,
	show
};

export const stepperArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeStepperFailure = (failure, options) => describeLayer(LAYER, failure, options);
