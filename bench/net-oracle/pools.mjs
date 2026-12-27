/**
 * The random pools. Two kinds of history run here.
 *
 * A life is a random order of `attach`, `detach`, `dispose`, frames, and systems that come
 * and go. Its model says which call must succeed, which must be refused and with which
 * code, and whether a frame can run on the workers. A call can start while another one
 * still runs, at a moment that the threads give and no clock does.
 *
 * A late history stops a worker inside a pass, until that pass has failed. Then the caller
 * goes on, and the worker goes on when the host lets it. The world must equal a model that
 * knows nothing of that worker. In Node the pool ends the thread, so the same histories run
 * in more runtimes, where the thread goes on. Then only a move of the columns keeps the
 * world safe, and a world near its limit can have no room for that.
 *
 * After each history no thread is alive. A call that hangs is a difference.
 */
import { rng } from "./spec.mjs";
import { Divergence } from "./driver.mjs";
import {
	Difference,
	PATHS,
	asDifference,
	check,
	cuts,
	differ,
	print as printHistory
} from "./entities.mjs";
import { Author, pick, showOp } from "./entity_model.mjs";
import { FIRST_FREE, PAGE, openPlace } from "./backings.mjs";
import { Limited, fillBefore, limitOf, unmix } from "./limits.mjs";
import { INDEX_MOVED, liveBytes } from "./moving.mjs";
import { Crew, Guard, PATIENCE_MS, settles, stalled, watchThreads, wrote } from "./threads.mjs";
import { AT, IDLE, LATCH_BYTES, LATE_VALUE, LOOKED, MARK, STALL, THROW } from "./late_kernels.mjs";
import { HEAP_BASE, LATCH_AT, kernelModule } from "./wasm_kernel.mjs";
import { CREW_FAMILIES } from "./crews.mjs";
import { STALE_CREWS } from "./stale_crews.mjs";

/** How long the workers get to show their stacks. */
const STACKS_MS = 5_000;

/** The error of an `attach()` that a `detach()` stopped. */
export const STOPPED_BY_DETACH = "WORKERS_DETACHED";
const STOPPED_BY = { "detach()": STOPPED_BY_DETACH, "dispose()": "WORLD_DISPOSED" };

const JS_KERNELS = new URL("./late_kernels.mjs", import.meta.url).href;
const SLOW_KERNELS = new URL("./slow_kernels.mjs", import.meta.url).href;
const NOWHERE = new URL("./no_such_worker.mjs", import.meta.url);
const LOST = "PARALLEL_KERNEL_FAILED";
const AFTER_LOOK = "a worker that stopped after its look at the move";
/** Longer than any healthy pass, so a lost wake is an error and no hang. */
const JOIN_MS = 6000;
const LIMIT = 256 * PAGE;
const STACK_BYTES = 65536;

let module = null;
const kernel = (wasm, name) =>
	wasm ? { wasm: (module ??= kernelModule()), export: name } : { js: JS_KERNELS, export: name };

const STEPS = {
	step: (x, y) => (x + y + 1) | 0,
	addOne: (x) => (x + 1) | 0,
	addY: (x, y) => (x + y) | 0,
	addTwoY: (x, y) => (x + 2 * y + 5) | 0,
	mark: (x) => (x + MARK) | 0
};

function openWorldPlace(lib, { place, stacks = 0, base }) {
	const wasm = place !== "shared";
	const storeBase = base ?? upToPage(HEAP_BASE + stacks * STACK_BYTES);
	return openPlace(lib, place, {
		limit: LIMIT,
		first: 1,
		omitBase: !wasm,
		base: Math.max(storeBase, FIRST_FREE)
	});
}
const upToPage = (n) => Math.ceil(n / PAGE) * PAGE;

/** The latch of a `wasm` kernel is in the memory of the world, because the module has no
 * other. */
function placeLatch(crew, ecs, wasm) {
	if (!wasm) return;
	const { wasmMemory } = ecs.memoryPlan;
	crew.latch = new Int32Array(wasmMemory.buffer, LATCH_AT, LATCH_BYTES / 4);
	crew.latch.fill(0);
}

/** Run a frame whose kernels all come back. One that takes the whole join wait lost a wake,
 * also when the host then finds the work done. */
function healthy(what, frame) {
	const start = performance.now();
	try {
		frame();
	} catch (err) {
		differ("a healthy pass", `${what} gave ${err.category ?? err.name}: ${err.message}`);
	}
	if (performance.now() - start < JOIN_MS) return;
	differ("a lost wake", `${what} came back only at the end of its joinTimeoutMs`);
}

const isSlow = ({ gate }) => gate !== undefined;
const BACK = "a removed system that the caller scheduled again";

// ── the life of a pool ──────────────────────────────────────────────────────
const BAD_OPTIONS = {
	"no worker": [{ count: 0 }, "WORKERS_COUNT_INVALID"],
	"half a worker": [{ count: 1.5 }, "WORKERS_COUNT_INVALID"],
	"no time to join": [{ joinTimeoutMs: 0 }, "WORKERS_COUNT_INVALID"],
	"a crooked stack": [{ stackBytes: 65537 }, "WORKERS_COUNT_INVALID"],
	"a wrong url": [{ workerUrl: NOWHERE }, "WORKERS_ENTRY_UNREACHABLE"]
};

class Life {
	constructor(lib, spec, stats, workerUrl) {
		Object.assign(this, { lib, spec, stats, workerUrl });
		this.crew = new Crew();
		// `none`, `starting`, `attached`, `stopping` or `disposed`.
		this.phase = "none";
		this.owner = null;
		this.pool = null;
		this.old = null;
		this.faults = [];
		this.pending = [];
		this.rows = new Map();
		this.systems = [];
		/** The system that went last. */
		this.gone = null;
		this.opened = new Set();
		this.build();
	}

	build() {
		const { lib, spec } = this;
		const memory = spec.place === "heap" ? {} : openWorldPlace(lib, spec).memory;
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { entities: 1000, columnCapacity: 4, ...memory },
			plugins: [lib.snapshots(), lib.workers()]
		});
		this.ecs = ecs;
		const pair = { x: "i32", y: "i32" };
		this.def = {
			A: ecs.registerComponent(pair, { name: "A" }),
			B: ecs.registerComponent(pair, { name: "B" }),
			C: ecs.registerComponent(pair, { name: "C" }),
			T: ecs.registerComponent({}, { name: "T" })
		};
		placeLatch(this.crew, ecs, spec.wasm);
		spec.rows.forEach((row) => this.spawn(row));
		spec.systems.forEach((system) => this.register(system));
		ecs.startup();
	}

	met(what) {
		this.stats.met[what] = (this.stats.met[what] ?? 0) + 1;
	}

	fault(kind, message) {
		this.faults.push(new Difference(kind, message));
	}

	raise() {
		if (this.faults.length > 0) throw this.faults[0];
	}

	// ── rows and systems ────────────────────────────────────────────────────
	spawn(row) {
		const items = Object.entries(row).map(([name, values]) =>
			values === null ? this.def[name] : this.def[name](values)
		);
		this.rows.set(this.ecs.spawnBundle(...items), structuredClone(row));
	}

	matches({ comp, not }) {
		return [...this.rows].filter(([, row]) => row[comp] !== undefined && !(not && "T" in row));
	}

	register(spec) {
		const { ecs, lib } = this;
		const def = this.def[spec.comp];
		let query = ecs.query(def);
		if (spec.not) query = query.not(this.def.T);
		const system = { ...spec, ran: 0, ready: false };
		const step = STEPS[spec.kernel];
		const name = spec.broken ? "nothing" : spec.kernel;
		const parallel = {
			kernel: isSlow(spec)
				? { js: `${SLOW_KERNELS}?gate=${spec.gate}`, export: name }
				: // Development looks into a wasm module when its system registers.
					kernel(this.spec.wasm && !spec.broken, name),
			columns: [
				[def, "x"],
				[def, "y"]
			],
			query,
			...(spec.minRows === null ? {} : { minRows: spec.minRows })
		};
		const fn = (ctx) => {
			system.ran++;
			query.forEachEntity((id) => {
				const y = ctx.getField(id, def, "y");
				ctx.updateField(id, def, "x", (x) => step(x, y));
			});
		};
		system.handle = ecs.registerSystem({ reads: [], writes: [def], parallel, fn });
		ecs.addSystems(lib.SCHEDULE[spec.phase], system.handle);
		this.systems.push(system);
		return system;
	}

	/** Whether the workers cannot have the module of this system yet. */
	isShut(system) {
		return isSlow(system) && !this.opened.has(system.gate);
	}

	remove(at) {
		if (this.systems.length === 0) return;
		const i = at % this.systems.length;
		// The world does not take the second remove of a system that came back.
		if (this.systems[i].back) return;
		// The kernels load one after another, in the order of their systems.
		const waits = this.systems.slice(0, i + 1).some((system) => this.isShut(system));
		const [system] = this.systems.splice(i, 1);
		if (system.broken) this.lost = true;
		if (this.phase === "starting") {
			const asked = this.owner.broken.delete(system) && !waits;
			this.owner.either ||= asked;
			if (waits) this.met("a system that went before its kernel came");
		}
		this.gone = system;
		this.ecs.removeSystem(system.handle);
	}

	/** Schedule the system that went last again. Development refuses it. Production does not
	 * check, and there the system has no kernel any more. */
	again() {
		const { gone, ecs, lib } = this;
		if (gone === null) return;
		this.gone = null;
		this.met(BACK);
		let code = null;
		try {
			ecs.addSystems(lib.SCHEDULE[gone.phase], gone.handle);
		} catch (err) {
			code = err.category ?? err.name;
		}
		const want = this.stats.dev ? "SYSTEM_NOT_REGISTERED" : null;
		if (code !== want) {
			const got = code === null ? "took it" : `threw ${code}`;
			differ(
				"a removed system",
				`addSystems of a removed system ${got}, want ${want ?? "no error"}`
			);
		}
		if (code !== null) return;
		Object.assign(gone, { minRows: null, broken: false, gate: undefined, back: true });
		this.systems.push(gone);
	}

	/** Open a gate. With `late` each worker first gives its answer for a kernel that the
	 * pool does not want any more. */
	open({ gate, late }) {
		this.opened.add(gate);
		if (late && this.phase === "attached") {
			const answers = new Promise((resolve) => this.crew.at("a kernel", this.pool.count, resolve));
			this.pending.push(settles(answers, "the late answer of each worker"));
			this.met("a late answer for a system that went");
		}
		this.crew.open(gate);
	}

	// ── a frame ─────────────────────────────────────────────────────────────
	frame(how) {
		if (this.phase === "disposed") return;
		const before = this.systems.map(({ ran }) => ran);
		healthy(`${how}() with a pool that is ${this.phase}`, () => this.ecs[how](1));
		this.stats.ops++;
		for (const [i, system] of this.systems.entries()) {
			const rows = this.matches(system);
			const { comp } = system;
			for (const [, row] of rows) row[comp].x = STEPS[system.kernel](row[comp].x, row[comp].y);
			this.path(system, rows.length, system.ran - before[i]);
		}
		this.look();
	}

	/** Whether the system ran where it must. While a pool starts or stops, both are right. */
	path(system, rows, ran) {
		const { phase } = this;
		const what = `a system on ${rows} rows with minRows ${system.minRows}`;
		if (ran > 1) differ("a system that ran twice", `${what} ran its fn ${ran} times`);
		const enough = system.minRows !== null && rows >= system.minRows;
		if (ran === 0 && (phase === "none" || !enough)) {
			differ("a system without its fn", `${what} did not run its fn, and ${phase} is the pool`);
		}
		if (phase !== "attached") return;
		if (ran === 0) this.met("a pass on the workers");
		else if (!enough) this.met("a pass with too few rows");
		else if (system.ready) {
			const since = system.late ? "registered while the pool started, " : "";
			differ("a system that stays off the pool", `${what}, ${since}ran its fn after settled()`);
		}
	}

	look() {
		const { ecs, def } = this;
		this.stats.checks++;
		for (const [id, row] of this.rows) {
			for (const [name, values] of Object.entries(row)) {
				if (values === null) continue;
				const got = [ecs.getField(id, def[name], "x"), ecs.getField(id, def[name], "y")];
				if (got[0] === values.x && got[1] === values.y) continue;
				differ(
					"the values of a pass",
					`${name} of entity ${id} is ${got}, want ${[values.x, values.y]}`
				);
			}
		}
	}

	// ── attach ──────────────────────────────────────────────────────────────
	attach({ count, bad }) {
		const call = { count, stopped: [], want: null, bad: null, broken: new Set(), over: false };
		const { phase, spec } = this;
		const options = { count, joinTimeoutMs: JOIN_MS, workerUrl: this.workerUrl };
		if (phase === "disposed") call.want = "WORLD_DISPOSED";
		else if (spec.place === "heap") call.want = "WORKERS_NEED_SHARED_BACKING";
		else if (phase !== "none") call.want = "WORKERS_ATTACHED";
		else {
			call.broken = new Set(this.systems.filter((system) => system.broken));
			call.bad = bad ? BAD_OPTIONS[bad][1] : null;
			Object.assign(options, bad ? BAD_OPTIONS[bad][0] : {});
			call.systems = [...this.systems];
			this.phase = "starting";
			this.owner = call;
		}
		const during = phase === "none" ? "" : ` with a pool that is ${phase}`;
		const { crew, ecs } = this;
		const done = crew
			.run(async () => ecs.workers.attach(options))
			.then(
				(pool) => this.started(call, pool, during),
				(error) => this.refused(call, error, during)
			);
		call.done = settles(done, `an attach()${during}`);
		this.pending.push(call.done);
	}

	/** What the options and the kernels make of an attach. */
	fails({ bad, broken }) {
		return bad ?? (broken.size > 0 ? LOST : null);
	}

	started(call, pool, during) {
		call.over = true;
		if (call.want !== null) {
			this.fault(
				"an attach that must be refused",
				`an attach()${during} resolved, want ${call.want}. ${this.crew.alive.length} threads are alive`
			);
			return;
		}
		if (this.fails(call) !== null) {
			this.fault("an attach that must fail", `an attach() resolved, want ${this.fails(call)}`);
			return;
		}
		if (call.stopped.length > 0) {
			const alive = this.crew.alive.length;
			this.fault(
				"an attach that a stop must end",
				`an attach() resolved after ${call.stopped.join(" and ")} had stopped it, and ${alive} threads are alive`
			);
			return;
		}
		this.phase = "attached";
		this.pool = pool;
		for (const system of call.systems) system.ready = true;
		if (this.ecs.workers.pool !== pool)
			this.fault("workers.pool", "workers.pool is not the new pool");
		if (pool.count !== call.count) {
			this.fault("pool.count", `the count of a pool of ${call.count} is ${pool.count}`);
		}
		this.met("a pool that started");
	}

	refused(call, error, during) {
		call.over = true;
		const got = error.category ?? `${error.name}: ${error.message}`;
		const want = call.want ?? this.fails(call) ?? (call.either && got === LOST ? LOST : null);
		if (call.stopped.length > 0) {
			const codes = call.stopped.map((by) => STOPPED_BY[by]);
			if (!codes.includes(got)) {
				this.fault(
					"the error of a stopped attach",
					`an attach() that ${call.stopped.join(" and ")} stopped gave ${got}, want ${codes.join(" or ")}`
				);
			}
			this.met("an attach that a stop ended");
		} else if (want === null) {
			const why = got === LOST && this.lost ? ", for the kernel of a system that is gone" : "";
			this.fault("an attach that must work", `an attach()${during} gave ${got}${why}`);
		} else if (got !== want) {
			this.fault("the error of an attach", `an attach()${during} gave ${got}, want ${want}`);
		} else this.met(`an attach that gave ${want}`);
		if (call !== this.owner) return;
		if (this.phase === "starting") this.phase = "none";
		if (want !== null && this.crew.alive.length > 0) {
			this.fault(
				"a thread that outlives its pool",
				`an attach() gave ${got}, and ${this.crew.alive.length} threads are alive`
			);
		}
	}

	// ── the ways to stop ────────────────────────────────────────────────────
	detach(on) {
		const { ecs, crew, phase } = this;
		const target =
			(on === "pool" ? this.pool : on === "an old pool" ? this.old : null) ?? ecs.workers;
		const stale = target === this.old && target !== this.pool;
		if (!stale) {
			if (phase === "starting") this.owner.stopped.push("detach()");
			if (["starting", "attached"].includes(phase)) this.phase = "stopping";
			if (phase === "attached") this.old = this.pool;
		}
		const what = `a detach() of ${target === ecs.workers ? "the world" : on} with a pool that is ${phase}`;
		const done = target.detach().then(
			() => {
				if (stale) return;
				const alive = crew.alive.length;
				if (alive > 0) {
					this.fault(
						"a detach that ends too early",
						`${what} resolved while ${alive} threads were alive`
					);
				}
				if (this.phase === "stopping") this.stopped();
				this.met(`a detach of a pool that is ${phase}`);
			},
			(error) => this.fault("a detach that fails", `${what} gave ${error.category ?? error}`)
		);
		this.pending.push(settles(done, what));
	}

	stopped() {
		this.phase = "none";
		this.pool = null;
		for (const system of this.systems) system.ready = false;
	}

	dispose() {
		const { phase, crew } = this;
		if (phase === "disposed") return;
		// A detach() can have stopped the same start before, and then both codes are right.
		const { owner } = this;
		const starting = owner !== null && !owner.over;
		if (starting) owner.stopped.push("dispose()");
		this.phase = "disposed";
		this.ecs.dispose();
		this.met(`a dispose of a pool that is ${phase}`);
		this.ends = (async () => {
			// The threads of a start can still come, so its end is the first fact.
			if (starting) await owner.done;
			if (this.faults.length === 0 && !(await crew.empty())) {
				this.fault(
					"a thread that outlives its world",
					`${crew.alive.length} threads are alive after a dispose() with a pool that is ${phase}`
				);
			}
		})();
	}

	settle() {
		if (this.phase !== "attached") return;
		const { pool } = this;
		const known = [...this.systems];
		const done = pool.settled().then(
			() =>
				known.forEach((system) => (system.ready = this.pool === pool && this.phase === "attached")),
			(error) => {
				if (this.phase !== "attached") return;
				this.fault("settled", `settled() gave ${error.category ?? error}`);
			}
		);
		this.pending.push(settles(done, "a settled()"));
	}

	// ── the script ──────────────────────────────────────────────────────────
	start(op) {
		if (this.phase === "disposed" && !["attach", "detach", "dispose"].includes(op.op)) return;
		switch (op.op) {
			case "attach":
				return this.attach(op);
			case "detach":
				return this.detach(op.on);
			case "dispose":
				return this.dispose();
			case "settle":
				return this.settle();
			case "frame":
				return this.frame(op.how);
			case "register": {
				// The pool leaves its barrier to take a kernel, so no system is sure of it.
				for (const system of this.systems) system.ready = false;
				const system = this.register(op.system);
				system.late = this.phase === "starting";
				return;
			}
			case "remove":
				return this.remove(op.at);
			case "again":
				return this.again();
			case "open":
				return this.open(op);
			case "join":
				for (const system of this.systems) system.ready = false;
				this.register(op.system);
				return this.settle();
			case "spawn":
				return op.rows.forEach((row) => this.spawn(row));
			case "despawn":
				for (const id of [...this.rows.keys()].slice(0, op.count)) {
					this.ecs.despawn(id);
					this.rows.delete(id);
				}
				return;
			default:
				throw new Error(`no operation ${op.op}`);
		}
	}

	/** An operation that runs inside another one. It cannot throw into the engine. */
	aside(op) {
		try {
			this.start(op);
			this.met("an operation at a moment of the threads");
		} catch (err) {
			this.faults.push(asDifference(err));
		}
	}

	async quiet() {
		while (this.pending.length > 0) await Promise.all(this.pending.splice(0));
		if (this.ends) await this.ends;
	}

	async step(op) {
		const waits = [];
		for (const { at, nth, op: inner } of op.during ?? []) {
			if (at !== "a turn") waits.push([this.crew.at(at, nth, () => this.aside(inner)), inner]);
		}
		this.start(op);
		for (const { at, nth, op: inner } of op.during ?? []) {
			if (at !== "a turn") continue;
			let turn = Promise.resolve();
			for (let i = 0; i < nth; i++) turn = turn.then(() => {});
			if (nth === 0) this.aside(inner);
			else this.pending.push(turn.then(() => this.aside(inner)));
		}
		await this.quiet();
		// A moment that never came. The operation runs now.
		for (const [cancel, inner] of waits) {
			if (!cancel()) continue;
			this.aside(inner);
			await this.quiet();
		}
		this.raise();
		const alive = this.crew.alive.length;
		const want = this.phase === "attached" ? this.pool.count : 0;
		if (alive !== want) {
			differ(
				"the threads of a pool",
				`${alive} threads are alive with a pool that is ${this.phase}, want ${want}`
			);
		}
		if (this.phase !== "disposed") {
			const held = this.ecs.workers.pool;
			if (held !== this.pool)
				differ("workers.pool", `workers.pool is wrong with a pool that is ${this.phase}`);
			this.look();
		}
	}

	/** The stack pointer of each worker, which the `stack` kernel writes into its rows. */
	async readStacks(count, stackBytes) {
		const { ecs, def, lib, crew } = this;
		const ids = Array.from({ length: 4 * count }, () => ecs.spawnBundle(def.C({ x: 0, y: 0 })));
		const query = ecs.query(def.C);
		const columns = [
			[def.C, "x"],
			[def.C, "y"]
		];
		const parallel = { kernel: kernel(true, "stack"), columns, query, minRows: 0 };
		const fn = () => {};
		const handle = ecs.registerSystem({ reads: [], writes: [def.C], parallel, fn });
		ecs.addSystems(lib.SCHEDULE.PRE_UPDATE, handle);
		const options = { count, joinTimeoutMs: JOIN_MS, workerUrl: this.workerUrl };
		if (stackBytes) options.stackBytes = stackBytes;
		await settles(
			crew.run(() => ecs.workers.attach(options)),
			"an attach()"
		);
		// Any worker can take any row, so the passes go on until each of them had one.
		const seen = new Set();
		const end = performance.now() + STACKS_MS;
		while (seen.size < count && performance.now() < end) {
			ecs.update(1);
			for (const id of ids) seen.add(ecs.getField(id, def.C, "x"));
		}
		const base = ecs.memoryPlan.storeBase;
		const region = stackBytes ?? Math.floor((base - HEAP_BASE) / count / 16) * 16;
		const want = Array.from({ length: count }, (_, i) =>
			count === 1 ? HEAP_BASE : base - i * region
		);
		const got = [...seen].sort((a, b) => b - a);
		if (got.join() !== want.join()) {
			differ(
				"the stack of a worker",
				`the stacks of ${count} workers start at ${got}, want ${want}`
			);
		}
		this.met("the stacks of the workers");
		await settles(ecs.workers.detach(), "a detach()");
	}

	/** End the life, and look for what is left. The world can go with its pool. */
	async finish() {
		if (this.phase === "attached" && !this.spec.leaves) {
			await this.step({ op: "detach", on: "world" });
		}
		await this.step({ op: "dispose" });
		if (!(await this.crew.empty())) differ("a thread that outlives its world", "a thread is alive");
	}
}

async function runLife(lib, { spec, script, stacks }, stats, workerUrl) {
	const life = new Life(lib, spec, stats, workerUrl);
	try {
		if (stacks) await life.readStacks(stacks.count, stacks.stackBytes);
		else {
			for (const op of script) await life.step(op);
		}
		await life.finish();
	} finally {
		stats.threads += life.crew.threads.length;
		for (const gate of [0, 1]) life.crew.open(gate);
		await life.crew.end();
		if (life.phase !== "disposed") life.ecs.dispose();
	}
}

// ── a worker that misses its join ───────────────────────────────────────────
/** The components whose fields can hold the value of a late kernel. */
const WIDE = ["A", "B", "D"];
/** What the error of a missed join says when the columns could not move. */
const NOT_SAFE = "may still write to the world";
/** A frame that despawned each row of its pass. */
const NO_ROWS = new Error("the pass has no row");

/** A world with a pool, and with a limit that can be small. */
class LateWorld extends Limited {
	constructor(lib, spec, path, stats, workerUrl) {
		super(lib, spec, path, stats);
		this.workerUrl = workerUrl;
		this.crew = new Crew({ holds: true });
		placeLatch(this.crew, this.ecs, spec.wasm);
		this.pool = null;
		this.failed = false;
		this.unfinished = [];
		this.over = false;
	}

	plugins() {
		return [this.lib.workers()];
	}

	schedule() {
		const { ecs, lib, def, spec } = this;
		const { A } = def;
		let query = ecs.query(A);
		if (spec.none.length > 0) query = query.not(...spec.none.map((name) => def[name]));
		const columns = [
			[A, "x"],
			[A, "y"]
		];
		const parallel = { kernel: kernel(spec.wasm, "step"), columns, query, minRows: 0 };
		const fn = (ctx) => {
			this.ran++;
			query.forEachEntity((id) => {
				const y = ctx.getField(id, A, "y");
				ctx.updateField(id, A, "x", (x) => STEPS.step(x, y));
			});
		};
		const system = ecs.registerSystem({ reads: [], writes: [A], parallel, fn });
		const passing = { name: "passing", reads: [], evaluate: () => this.passing === true };
		ecs.addSystems(lib.SCHEDULE.POST_UPDATE, { system, runIf: passing });
	}

	met(what) {
		this.stats.met[what] = (this.stats.met[what] ?? 0) + 1;
	}

	// ── a small limit ───────────────────────────────────────────────────────
	refused(what, ops) {
		if (!this.spec.tight)
			differ("a refusal with room", `a ${what} was refused, far from the limit`);
		super.refused(what, ops);
		if (this.failed) this.met("a refusal after a missed join");
	}

	/** Only a world near its limit pays for the look at the whole state. */
	guarded(what, call, ops) {
		if (this.spec.tight) return super.guarded(what, call, ops);
		call();
		return true;
	}

	// ── the pool ────────────────────────────────────────────────────────────
	async attach({ count, runtime }) {
		if (this.pool !== null) return;
		const { crew } = this;
		const options = { count, joinTimeoutMs: JOIN_MS, workerUrl: this.workerUrl };
		crew.disarm();
		crew.runtime = runtime;
		this.failed = false;
		this.count = count;
		if (crew.late.length > 0) this.met("a new pool beside a late worker");
		this.pool = await settles(
			crew.run(() => this.ecs.workers.attach(options)),
			"an attach()"
		);
	}

	/** Each entity that the pass gives a new value. */
	matched() {
		return this.facts.find(["A"], this.spec.none, false).map((key) => {
			const { A } = this.facts.live.get(key).values;
			return { key, A, next: STEPS.step(A.x, A.y) };
		});
	}

	run1(how) {
		this.ran = 0;
		this.passing = true;
		try {
			this.ecs[how](1);
			return null;
		} catch (err) {
			if (err instanceof Difference) throw err;
			return err;
		} finally {
			this.passing = false;
			this.job = null;
		}
	}

	/** A pass that nothing holds back. */
	pass(how) {
		const onPool = this.pool !== null && !this.failed;
		const rows = this.matched();
		healthy(`${how}()${onPool ? " with a healthy pool" : ""}`, () => {
			const error = this.run1(how);
			if (error !== null) throw error;
		});
		for (const { A, next } of rows) A.x = next;
		const where = onPool ? "on the workers" : this.failed ? "after a missed join" : "with no pool";
		if (this.ran !== (onPool ? 0 : 1)) {
			differ("the path of a pass", `a pass ${where} ran its fn ${this.ran} times`);
		}
		this.met(`a pass ${where}`);
		this.look();
	}

	/** A pass whose workers stop, and wait there or throw. In `transact` the frame can change
	 * the world before its pass, and all of that must go back. */
	async hold({ mode, how, rows: share, ops, ...stop }) {
		if (this.pool === null || this.failed) return;
		// The latch holds one pass at a time.
		await this.free({});
		const { crew, ecs, count } = this;
		const inside = how === "transact" ? ops : [];
		if (inside.length === 0 && this.matched().length === 0) return;
		const hash = ecs.snapshots.stateHash();
		const back = this.keep();
		const safe = this.canMove();
		let rows = [];
		this.job = (ctx) => {
			for (const op of inside) if (op.op !== "look") this.command(op, ctx);
			rows = this.matched();
			if (rows.length === 0) throw NO_ROWS;
			const keys = share.map((part) => rows[Math.floor(part * rows.length)].A.y);
			crew.arm(mode, keys, stop);
		};
		const error = crew.miss(count, JOIN_MS, () => this.run1(how));
		if (mode === THROW) crew.disarm();
		if (how === "transact") {
			back();
			this.flushed();
			if (error === NO_ROWS || this.expects(error)) {
				crew.disarm();
				this.sameHash("stateHash after a rollback", hash);
				return this.look();
			}
		}
		const what = mode === THROW ? "a kernel that threw" : "a missed join";
		if (error?.category !== LOST) {
			const got = error === null ? "did not throw" : `threw ${error.category ?? error}`;
			differ("the error of a pass", `${how}() with ${what} ${got}, want ${LOST}`);
		}
		this.met(`${what} in ${how}()`);
		if (mode === STALL) {
			this.failed = true;
			this.unfinished = rows.map(({ next }) => next);
		}
		if (how === "update") this.adopt(rows, what);
		else this.sameHash(`stateHash after ${what} in transact()`, hash);
		if (mode === STALL) {
			const late = crew.late.length;
			if (late > 0) this.met(`a late worker in a runtime that is ${crew.runtime}`);
			if (late > 1) this.met("more than one late worker");
			if (late > 0 && stop.at !== 0 && wrote(crew.latch) === 0) {
				this.met("a worker that stopped before its kernel");
			}
			if (late > 0 && stop.at === LOOKED && Atomics.load(crew.latch, AT) === 0)
				this.met(AFTER_LOOK);
			if (error.message.includes(NOT_SAFE)) return this.giveUp(inside.length === 0 && safe, how);
			if (late > 0 && this.spec.tight) this.met("a small limit with room for the columns");
		}
		this.look();
	}

	/** After a pass that threw in `update`, a row has the value of before or of after. */
	adopt(rows, what) {
		for (const { key, A, next } of rows) {
			const got = this.ecs.getField(this.ids.get(key), this.def.A, "x");
			if (got !== A.x && got !== next) {
				differ(
					"a row of a failed pass",
					`after ${what} x of e${key} is ${got}, want ${A.x} or ${next}`
				);
			}
			A.x = got;
		}
	}

	/** Whether there is room for one more copy of the columns that a pass can write. */
	canMove() {
		const { archetypes } = this.ecs.columnStore;
		const id = this.def.A.id;
		let bytes = 0;
		for (const { columnsInOrder } of archetypes.values()) {
			if (!columnsInOrder.some(({ componentId }) => componentId === id)) continue;
			for (const { view } of columnsInOrder) bytes += view.byteLength + 8;
		}
		return bytes <= this.place.room(this.ecs);
	}

	/** The columns could not move, and the error says so. Then the world is safe again only
	 * when the late workers have ended. So the history ends with them. */
	async giveUp(safe, how) {
		const { crew } = this;
		if (crew.late.length === 0) {
			differ("a missed join", `the error of ${how}() says that a worker goes on, and none does`);
		}
		if (safe) {
			differ("a missed join", `the columns of a missed join in ${how}() did not move, with room`);
		}
		this.look();
		this.met("a late worker with no room for the columns");
		this.over = true;
		await this.stop();
		this.inside();
	}

	/** Let the late workers go on, and wait until each of them is at rest or gone. `now` does
	 * so with a host that blocks. */
	async free({ now = false }) {
		const { crew } = this;
		const { late } = crew;
		if (stalled(crew.latch) === 0) return;
		const live = () => (this.over ? null : liveBytes(this.ecs));
		let bytes = live();
		crew.release();
		if (now && late.length > 0) {
			crew.restNow(late, PATIENCE_MS);
			this.sameBytes(bytes);
			this.unlessOver(() => this.look());
			bytes = live();
		}
		await crew.rest();
		this.sameBytes(bytes);
		if (late.length > 0) this.met("a worker that went on after its join");
		if (this.failed === false && late.length > 0) this.met("a worker that outlived its pool");
		this.unlessOver(() => this.look());
		await crew.end(late);
		crew.arm(IDLE, [0]);
	}

	/** The host did nothing while the late worker went on, so no byte that the store uses has
	 * changed. This also sees a write that no read of the world meets. */
	sameBytes(bytes) {
		if (bytes === null || liveBytes(this.ecs).equals(bytes)) return;
		// A changed value gives the better message.
		this.look();
		differ(
			"the bytes beside a late kernel",
			"a worker that missed its join wrote in a part of the store that is in use"
		);
	}

	unlessOver(call) {
		if (!this.over) call();
	}

	look() {
		check(this);
		this.inside();
	}

	/** The value of a late kernel says who changed the world. */
	blame(err) {
		const { ecs, def, ids } = this;
		const holds = (id) =>
			WIDE.some((name) =>
				["x", "y"].some((field) => ecs.tryGetField(id, def[name], field) === LATE_VALUE)
			);
		// The world can move on before this look, so the reading in the message counts too. A
		// worker that stopped before its kernel gives the value of a healthy pass.
		const late = [LATE_VALUE, ...this.unfinished];
		const seen = late.some((value) => err.message.includes(`gave ${value},`));
		if (!seen && ![...this.facts.live.keys()].some((key) => holds(ids.get(key)))) return;
		err.kind = "a late kernel";
		err.message = `a worker that missed its join changed the world after the frame threw. ${err.message}`;
	}

	/** The threads that the pool must have ended by now. */
	get left() {
		return this.crew.alive.filter(({ worker }) => !worker.goesOn);
	}

	async stop() {
		if (this.pool === null) return;
		const { crew, pool } = this;
		if (this.failed && !(await crew.empty(this.left))) {
			differ(
				"a thread that outlives its pass",
				`${this.left.length} threads are alive after a missed join, and this runtime can end them`
			);
		}
		// In the `stuck` runtime a thread ends only when it comes to rest.
		const stuck = () => crew.late.filter(({ worker }) => worker.runtime === "stuck").length;
		let ended = null;
		const done = pool.detach().then(() => {
			ended = this.left.length + stuck();
		});
		if (stuck() > 0) {
			await new Promise((next) => setImmediate(next));
			if (ended === null) await this.free({});
		}
		await settles(done, "a detach()");
		if (ended > 0) {
			differ(
				"a detach that ends too early",
				`a detach() resolved while ${ended} threads were alive`
			);
		}
		this.pool = null;
		this.failed = false;
		this.unlessOver(() => this.look());
	}

	async step(op) {
		if (this.over) return;
		if (op.op in showLate) this.settle();
		switch (op.op) {
			case "attach":
				return this.attach(op);
			case "hold":
				return this.hold(op);
			case "pass":
				return this.pass(op.how);
			case "compact":
				this.ecs.relations.compact();
				return this.look();
			case "free":
				return this.free(op);
			case "stop":
				return this.stop();
			case "look":
				this.settle();
				return this.look();
			default:
				return void this.do(op);
		}
	}
}

async function runLate(lib, { world, script, leaves }, stats, workerUrl) {
	const spec = { ...world, limit: world.tight ? limitOf(lib, world) : LIMIT };
	const w = new LateWorld(lib, spec, world.paths[0], stats, workerUrl);
	const { crew } = w;
	try {
		for (const op of script) await w.step(op);
		if (!leaves) await w.step({ op: "stop" });
		await w.step({ op: "look" });
		w.ecs.dispose();
		w.over = true;
		await w.free({});
		if (!(await crew.empty())) differ("a thread that outlives its world", "a thread is alive");
		for (const place of w.places) place.check(null);
	} catch (err) {
		if (err instanceof Difference && !w.over) w.blame(err);
		throw err;
	} finally {
		stats.threads += crew.threads.length;
		crew.release();
		await crew.end();
	}
}

// ── the generators ──────────────────────────────────────────────────────────
const PLACES_OF_POOLS = ["shared", "engine wasm", "own wasm"];
const MOMENTS = ["a turn", "a thread", "a message", "a reply", "an exit"];

const randomOf = (family, seed) => {
	const salt = Math.imul(Object.keys(POOL_FAMILIES).indexOf(family) + 1, 0x85ebca6b);
	return rng((Math.imul(seed, 0x9e3779b1) ^ salt) >>> 0);
};

const HEAVY = ["step", "addOne", "addY", "addTwoY"];
function randomRow(rand) {
	const values = () => ({ x: Math.floor(rand() * 2000) - 1000, y: Math.floor(rand() * 90) - 40 });
	const row = {};
	if (rand() < 0.8) row.A = values();
	if (rand() < 0.4 || row.A === undefined) row.B = values();
	if (rand() < 0.3) row.T = null;
	return row;
}
const randomRows = (rand, most) =>
	Array.from({ length: Math.floor(rand() * (most + 1)) }, () => randomRow(rand));
const randomSystem = (rand) => ({
	kernel: pick(rand, HEAVY),
	comp: pick(rand, ["A", "A", "B"]),
	not: rand() < 0.3,
	minRows: pick(rand, [0, 0, 0, 1, 6, 20, null]),
	phase: pick(rand, ["UPDATE", "UPDATE", "POST_UPDATE"])
});

function lifeSpec(rand, wasm) {
	return {
		wasm,
		place: wasm ? pick(rand, ["engine wasm", "own wasm"]) : pick(rand, PLACES_OF_POOLS),
		stacks: 4,
		rows: randomRows(rand, 40),
		systems: Array.from({ length: 1 + Math.floor(rand() * 3) }, () => randomSystem(rand)),
		/** The world is disposed with its pool, and no detach() comes first. */
		leaves: rand() < 0.5
	};
}

const randomAttach = (rand) => ({ op: "attach", count: pick(rand, [1, 1, 2, 2, 3, 4]) });
const randomFrame = (rand) => ({ op: "frame", how: pick(rand, ["update", "update", "transact"]) });
const randomDetach = (rand) => ({
	op: "detach",
	on: pick(rand, ["world", "world", "pool", "an old pool"])
});

function smallOp(rand) {
	const roll = rand();
	if (roll < 0.5) return randomFrame(rand);
	if (roll < 0.62) return { op: "register", system: randomSystem(rand) };
	if (roll < 0.72) return { op: "remove", at: Math.floor(rand() * 9) };
	if (roll < 0.84) return { op: "spawn", rows: randomRows(rand, 12) };
	if (roll < 0.92) return { op: "despawn", count: 1 + Math.floor(rand() * 8) };
	return { op: "settle" };
}

const moment = (rand, kinds = MOMENTS) => ({
	at: pick(rand, kinds),
	nth: 1 + Math.floor(rand() * 6) - (rand() < 0.3 ? 1 : 0) || 1
});

/** Lives in which each call waits for the one before it. */
function calmCase(rand, wasm) {
	const spec = lifeSpec(rand, wasm);
	const script = [];
	for (let i = 0; i < 2; i++) {
		script.push(randomFrame(rand));
		if (rand() < 0.3)
			script.push({ op: "attach", count: 1, bad: pick(rand, Object.keys(BAD_OPTIONS)) });
		script.push(randomAttach(rand));
		for (let n = 3 + Math.floor(rand() * 7); n > 0; n--) {
			script.push(smallOp(rand));
			if (rand() < 0.15) script.push({ op: "attach", count: 1 });
		}
		script.push({ op: "settle" }, randomFrame(rand));
		const last = randomDetach(rand);
		if (last.on === "an old pool")
			script.push(last, randomFrame(rand), { op: "detach", on: "pool" });
		else script.push(last);
		if (rand() < 0.4) script.push(randomDetach(rand));
		script.push(randomFrame(rand));
	}
	if (rand() < 0.5) script.push(randomAttach(rand), randomFrame(rand));
	return { spec, script };
}

/** After a race the world must still take a pool and run on it. */
const goOn = (rand) => [
	randomFrame(rand),
	{ op: "attach", count: pick(rand, [1, 2]) },
	{ op: "settle" },
	randomFrame(rand),
	{ op: "detach", on: "world" },
	randomFrame(rand)
];

/** One operation, and others that begin while it runs. */
function raceCase(rand, wasm, outer, inner) {
	const spec = lifeSpec(rand, wasm);
	const script = [];
	const attached = outer(rand).op !== "attach";
	if (attached) script.push(randomAttach(rand), randomFrame(rand));
	const during = [];
	for (let n = 1 + Math.floor(rand() * 2); n > 0; n--) {
		during.push({
			...moment(rand, attached ? ["a turn", "an exit"] : MOMENTS.slice(0, 4)),
			op: inner(rand)
		});
	}
	if (rand() < 0.4) during.push({ ...moment(rand, MOMENTS.slice(0, 4)), op: randomFrame(rand) });
	script.push({ ...outer(rand), during });
	if (during.some(({ op }) => op.op === "detach") || attached) {
		script.push({ op: "detach", on: "world" }, ...goOn(rand));
	} else if (!during.some(({ op }) => op.op === "dispose")) {
		script.push({ op: "settle" }, randomFrame(rand), { op: "detach", on: "world" }, ...goOn(rand));
	} else script.push(randomAttach(rand), { op: "detach", on: "world" });
	return { spec, script };
}

/** Systems that come and go while the pool starts. */
function joinCase(rand, wasm) {
	const spec = lifeSpec(rand, wasm);
	const during = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({
		...moment(rand, MOMENTS.slice(0, 4)),
		op:
			rand() < 0.75
				? { op: "register", system: { ...randomSystem(rand), minRows: 0 } }
				: { op: "remove", at: Math.floor(rand() * 9) }
	}));
	const script = [{ ...randomAttach(rand), during }, { op: "settle" }, randomFrame(rand)];
	script.push(
		smallOp(rand),
		{ op: "settle" },
		randomFrame(rand),
		{ op: "detach", on: "world" },
		...goOn(rand)
	);
	return { spec, script };
}

/** A kernel that will not load. */
function brokenCase(rand) {
	const spec = lifeSpec(rand, false);
	const system = { ...randomSystem(rand), broken: true };
	const script = [{ op: "register", system }, randomFrame(rand)];
	for (let i = 0; i < 2; i++)
		script.push(randomAttach(rand), randomFrame(rand), randomDetach(rand));
	return { spec, script };
}

/** A system goes. The pool lets go of its kernel: before the attach, while the kernel loads,
 * while it waits for another one, or on a pool that runs. */
function goneCase(rand) {
	const when = pick(rand, [
		"before",
		"loading",
		"loading",
		"waiting",
		"waiting",
		"running",
		"running"
	]);
	const spec = lifeSpec(rand, rand() < 0.3);
	const at = spec.systems.length;
	const count = pick(rand, [1, 2, 2, 3]);
	const broken = rand() < 0.5;
	const slow = (gate, more) => ({ ...randomSystem(rand), minRows: 0, gate, ...more });
	const remove = { op: "remove", at };
	/** The moment at which the pool asks some worker for the kernel after \`before\` others. */
	const asked = (before) => ({
		at: "a message",
		nth: before * count + 1 + Math.floor(rand() * count)
	});
	const attach = { op: "attach", count };
	const script = [];
	if (when === "before") {
		script.push({ op: "register", system: { ...randomSystem(rand), broken: true } });
		if (rand() < 0.6) script.push(attach, randomFrame(rand));
		script.push(remove, attach);
	} else if (when === "loading") {
		script.push({ op: "register", system: slow(0, { kernel: "mark", broken }) });
		script.push({ ...attach, during: [{ ...asked(at), op: remove }] });
	} else if (when === "waiting") {
		const open = { op: "open", gate: 0 };
		const moment = asked(at);
		script.push({ op: "register", system: slow(0, { kernel: "step" }) });
		// A pool that asks for the second kernel after all gets an error, or it waits for ever.
		const second = rand() < 0.5 ? { ...randomSystem(rand), broken: true } : slow(1, {});
		script.push({ op: "register", system: second });
		script.push({
			...attach,
			during: [
				{ ...moment, op: { op: "remove", at: at + 1 } },
				{ ...moment, op: open }
			]
		});
	} else {
		const system = slow(0, { kernel: "mark", broken });
		script.push(attach, { op: "join", system, during: [{ ...asked(0), op: remove }] });
	}
	script.push(randomFrame(rand));
	if (rand() < 0.4) script.push({ op: "again" }, randomFrame(rand));
	// The next kernels come while the workers can still answer for the one that went.
	const next = () => ({ op: "join", system: { ...randomSystem(rand), minRows: 0 } });
	if (["loading", "running"].includes(when)) {
		script.push(next(), randomFrame(rand));
		script.push({ op: "register", system: slow(1, { kernel: "step" }) });
		script.push({ op: "open", gate: 0, late: true }, { op: "open", gate: 1 });
		script.push({ op: "settle" }, randomFrame(rand));
	}
	script.push(next(), randomFrame(rand), randomFrame(rand));
	if (rand() < 0.5) {
		// A system that ran on the workers goes, another kernel takes its place, and it comes back.
		script.push({ op: "remove", at: Math.floor(rand() * 4) }, next(), randomFrame(rand));
		script.push({ op: "again" }, randomFrame(rand));
	}
	script.push({ op: "detach", on: "world" }, ...goOn(rand));
	return { spec, script };
}

/** Calls on a world that is gone. */
function buriedCase(rand) {
	const spec = lifeSpec(rand, rand() < 0.3);
	const script = [randomFrame(rand)];
	if (rand() < 0.7) script.push(randomAttach(rand), randomFrame(rand));
	if (rand() < 0.4) script.push({ op: "detach", on: "world" });
	script.push(disposeOp(), randomAttach(rand), { op: "detach", on: "world" }, randomAttach(rand));
	return { spec, script };
}

function heapCase(rand) {
	const spec = { ...lifeSpec(rand, false), place: "heap" };
	return {
		spec,
		script: [randomFrame(rand), randomAttach(rand), randomFrame(rand), randomDetach(rand)]
	};
}

function stackCase(rand) {
	const count = 1 + Math.floor(rand() * 4);
	const stackBytes = pick(rand, [undefined, 65536, 65536 + 16, 131072]);
	const base = HEAP_BASE + count * (stackBytes ?? 65536) + 16 * Math.floor(rand() * 5000);
	const place = pick(rand, ["engine wasm", "own wasm"]);
	const spec = { wasm: true, place, base: Math.ceil(base / 16) * 16, rows: [], systems: [] };
	return { spec, script: [], stacks: { count, stackBytes } };
}

/** Entity histories with a pass that misses its join in the middle. */
function lateCase(rand, { wasm, tight = false }) {
	const wasmPlaces = ["engine wasm", "own wasm"];
	const all = tight
		? [...wasmPlaces, "own wasm", "own wasm with no maxBytes", "shared"]
		: PLACES_OF_POOLS;
	const place = pick(
		rand,
		all.filter((name) => !wasm || name !== "shared")
	);
	const close = tight && ["own wasm", "shared"].includes(place);
	const world = {
		paths: [pick(rand, ["host", ...PATHS])],
		wasm,
		tight,
		place,
		rowless: false,
		float: false,
		observed: rand() < 0.3,
		capacity: pick(rand, tight ? [2, 4, 16, 256] : [2, 4, 16]),
		entities: tight ? 64 : 2048,
		none: rand() < 0.3 ? ["T"] : [],
		// The module of the oracle and the stacks of its workers are below the store.
		omitBase: place === "shared",
		base: wasm ? upToPage(HEAP_BASE + 4 * STACK_BYTES) : FIRST_FREE,
		own: wasm ? HEAP_BASE : 0,
		first: 1,
		close,
		room: close ? Math.floor(rand() ** 2 * 6000) : pick(rand, [0, 0, 1, 2])
	};
	world.moving = rand() < (tight ? 0.5 : 0.7);
	world.worn = world.moving && !tight && rand() < 0.4;
	const author = new Author(rand, world, {});
	author.kinds[0] = [...new Set(["A", ...author.kinds[0]])];
	const back = () => ({ op: "away", ops: author.aside(2), into: "same" });
	const fail = () => ({ op: "fail", ops: author.aside(2), at: pick(rand, ["flush", "end"]) });
	const some = (steps) => {
		const out = author.run(steps);
		if (rand() < 0.35) out.push(rand() < 0.5 ? back() : fail());
		if (rand() < 0.15) out.push({ op: "compact" });
		if (tight && rand() < 0.3) out.push({ op: "outside", pages: pick(rand, [1, 2, 64]) });
		return out;
	};
	const pass = () => ({ op: "pass", how: pick(rand, ["update", "transact"]) });
	const hold = (mode) => ({
		op: "hold",
		mode,
		how: pick(rand, ["update", "transact", "transact"]),
		ops: rand() < 0.5 ? author.aside(2) : [],
		rows: Array.from({ length: 1 + Math.floor(rand() * 3) }, () => rand()),
		at: rand() < 0.4 ? 1 + Math.floor(rand() ** 3 * 60) : rand() < 0.3 ? LOOKED : 0,
		onward: rand() < 0.7,
		spin: rand() < 0.2
	});
	const attach = () => ({
		op: "attach",
		count: pick(rand, [1, 1, 2, 3, 4]),
		runtime: pick(rand, [
			"ends",
			"slow",
			...(tight ? ["slow", "slow"] : []),
			"blind",
			"blind",
			"blind",
			"stuck",
			"stuck"
		])
	});
	// What moves the store again while the worker is late: two new layouts, or a growth and a
	// rollback, or a new layout and a rollback.
	const full = () => [{ op: "fill", left: Math.floor(rand() * 100) }, ...author.run(2, 5)];
	const grown = () => author.crowd(6 + Math.floor(rand() * 20));
	/** A frame that grows the columns and rolls back. */
	const lost = () => ({ op: "fail", ops: author.aside(0, () => author.crowd(80)), at: "flush" });
	const again = () =>
		pick(rand, [
			() => [...full(), ...full()],
			() => [...full(), ...full()],
			() => [...grown(), ...full()],
			() => [...grown(), lost()],
			() => [...full(), ...grown(), lost()]
		])();
	const script = [...some(3)];
	for (let round = rand() < 0.4 ? 2 : 1; round > 0; round--) {
		const moves = world.moving && !tight && rand() < 0.85;
		const first = attach();
		if (moves) {
			// With more rows the late worker writes more bytes, and they hit more of a wrong layout.
			first.runtime = pick(rand, ["blind", "stuck"]);
			script.push(...author.crowd(20 + Math.floor(rand() * 30)));
		}
		script.push(first);
		if (rand() < 0.5) script.push(pass(), ...(rand() < 0.5 ? some(1) : []));
		if (rand() < 0.2) script.push(hold(THROW), pass());
		const held = hold(STALL);
		held.onward ||= moves;
		script.push(held);
		if (moves) script.push(...again());
		const rest = [...some(1), pass(), ...some(2), pass(), ...some(1)];
		// The next pool can run before any call has changed the rows of the columns that moved.
		if (rand() < 0.25) rest.unshift({ op: "stop" }, attach(), pass());
		rest.push({ op: "stop" });
		// The worker can also go on when its pool is gone, and beside the next one.
		if (rand() < 0.5) rest.push(...some(1), attach(), pass(), ...some(1), { op: "stop" });
		const at = rand() < 0.2 ? 0 : Math.floor(rand() * (rest.length + 1));
		if (rand() < 0.9) rest.splice(at, 0, { op: "free", now: rand() < 0.5 });
		if (world.moving) fillBefore(rand, rest, 0.12);
		script.push(...rest);
	}
	script.push(...some(1));
	if (rand() < 0.3) script.push(attach(), pass());
	// The `mixed` limits hold the refusal of such a call.
	if (tight) script.forEach(unmix);
	return { world, script, leaves: rand() < 0.3 };
}

/** A late worker reads the row count of the next pool, which is far past the room of its old
 * columns. In a WebAssembly memory the columns that moved are pages away, so it takes that
 * many rows to reach them. */
function crowdCase(rand) {
	const { world } = lateCase(rand, { wasm: true });
	Object.assign(world, {
		paths: ["host"],
		entities: 50_000,
		observed: false,
		moving: false,
		worn: false
	});
	const author = new Author(rand, world, {});
	author.kinds[0] = pick(rand, [["A"], ["A", "B"], ["A", "T"]]);
	const attach = { op: "attach", count: 1, runtime: "blind" };
	const pass = { op: "pass", how: pick(rand, ["update", "transact"]) };
	const script = [
		...author.crowd(1 + Math.floor(rand() * 3)),
		attach,
		{ op: "hold", mode: STALL, how: "update", ops: [], rows: [0], at: LOOKED, onward: true },
		...author.crowd(33_000 + Math.floor(rand() * 9000)),
		{ op: "stop" },
		attach,
		pass,
		{ op: "free", now: rand() < 0.5 }
	];
	return { world, script, leaves: false };
}

const attachOp = (rand) => randomAttach(rand);
const detachOp = (rand) => ({ op: "detach", on: pick(rand, ["world", "pool"]) });
const disposeOp = () => ({ op: "dispose" });
const anyStop = (rand) => pick(rand, [attachOp, detachOp, detachOp, disposeOp])(rand);

const life = (seeds, make, needs) => ({ seeds, make, needs, run: runLife });
const late = (seeds, make, needs) => ({ seeds, make, needs, run: runLate });

const LATE_NEEDS = [
	"a missed join in update()",
	"a missed join in transact()",
	"a kernel that threw in update()",
	"a kernel that threw in transact()",
	"a pass on the workers",
	"a pass after a missed join",
	"a late worker in a runtime that is blind",
	"a late worker in a runtime that is stuck",
	"a worker that went on after its join",
	"a worker that stopped before its kernel",
	AFTER_LOOK,
	"more than one late worker"
];
const ROOMY_NEEDS = [
	...LATE_NEEDS,
	"a worker that outlived its pool",
	"a new pool beside a late worker",
	"a store that moved in a flush",
	"a store that moved in an immediate call",
	"a store that moved in a frame that threw",
	INDEX_MOVED
];
const TIGHT_NEEDS = [
	...LATE_NEEDS,
	"a late worker with no room for the columns",
	"a small limit with room for the columns",
	"a refusal after a missed join",
	"a refusal beside them"
];

/** The families from `late` on stop workers inside a pass, and the others are lives. A family
 * has one rule, so one fault does not hide another. */
export const POOL_FAMILIES = {
	calm: life(60, (rand) => calmCase(rand, false), [
		"a pool that started",
		"a pass on the workers",
		"a pass with too few rows",
		"an attach that gave WORKERS_ATTACHED",
		"an attach that gave WORKERS_COUNT_INVALID",
		"an attach that gave WORKERS_ENTRY_UNREACHABLE"
	]),
	wasm: life(40, (rand) => calmCase(rand, true), ["a pass on the workers"]),
	stacks: life(16, stackCase, ["the stacks of the workers"]),
	heap: life(6, heapCase, ["an attach that gave WORKERS_NEED_SHARED_BACKING"]),
	overlaps: life(40, (rand) => raceCase(rand, rand() < 0.3, attachOp, attachOp), [
		"an attach that gave WORKERS_ATTACHED"
	]),
	stops: life(40, (rand) => raceCase(rand, rand() < 0.3, attachOp, detachOp), [
		"an attach that a stop ended"
	]),
	leaves: life(40, (rand) => raceCase(rand, rand() < 0.3, attachOp, disposeOp), [
		"an attach that a stop ended",
		"an attach that gave WORLD_DISPOSED"
	]),
	buried: life(12, buriedCase, ["an attach that gave WORLD_DISPOSED"]),
	detaches: life(40, (rand) => raceCase(rand, rand() < 0.3, detachOp, detachOp), [
		"a detach of a pool that is stopping"
	]),
	joins: life(40, (rand) => joinCase(rand, rand() < 0.3), ["a pass on the workers"]),
	broken: life(12, brokenCase, ["an attach that gave PARALLEL_KERNEL_FAILED"]),
	gone: life(60, goneCase, [
		"an attach that gave PARALLEL_KERNEL_FAILED",
		"a system that went before its kernel came",
		"a late answer for a system that went",
		BACK
	]),
	races: life(60, (rand) => raceCase(rand, rand() < 0.3, attachOp, anyStop), [
		"an attach that a stop ended"
	]),
	late: late(120, (rand) => lateCase(rand, { wasm: false }), ROOMY_NEEDS),
	"late-wasm": late(120, (rand) => lateCase(rand, { wasm: true }), ROOMY_NEEDS),
	"late-tight": late(
		200,
		(rand) => lateCase(rand, { wasm: rand() < 0.5, tight: true }),
		TIGHT_NEEDS
	),
	"late-crowd": late(4, crowdCase, [AFTER_LOOK, "a worker that outlived its pool"]),
	...Object.fromEntries(
		Object.entries({ ...CREW_FAMILIES, ...STALE_CREWS }).map(([name, { attempt, ...family }]) => [
			name,
			{ ...family, run: attempt }
		])
	)
};

// ── a smaller case ──────────────────────────────────────────────────────────
function* poolCuts(made) {
	if (made.world !== undefined) {
		yield* cuts(made);
		if (made.world.none.length > 0) yield () => (made.world.none = []);
		return;
	}
	const lists = [made.script, made.spec.systems, made.spec.rows];
	for (const op of made.script) if (op.during !== undefined) lists.push(op.during);
	for (const list of lists) {
		for (let size = list.length; size >= 1; size = Math.floor(size / 2)) {
			for (let at = 0; at < list.length; at += size) yield () => list.splice(at, size);
		}
	}
	for (const op of made.script) if (op.count > 1) yield () => (op.count = 1);
}

async function smallerCase(made, first, again, shrinkMs, cutsOf) {
	let best = made;
	let error = first;
	const end = performance.now() + shrinkMs;
	for (let progress = true; progress;) {
		progress = false;
		for (let i = 0; performance.now() < end;) {
			const copy = clone(best);
			const cut = [...cutsOf(copy)][i];
			if (cut === undefined) break;
			cut();
			const found = await again(copy);
			if (found !== null && found.kind === error.kind) {
				best = copy;
				error = found;
				progress = true;
			} else i++;
		}
	}
	return { made: best, error };
}

const clone = (made) => structuredClone(made);

const showSystem = ({ kernel: name, comp, not, minRows, phase, broken, gate }) =>
	`${broken ? "a kernel that does not load" : name}${gate === undefined ? "" : ` behind gate ${gate}`} on ${comp}${not ? " without T" : ""}, minRows ${minRows}, ${phase}`;

function showStep(op) {
	const inner = (op.during ?? []).map(
		({ at, nth, op: other }) =>
			`at ${at === "a turn" ? "turn" : at.replace(/^an? /, "")} ${nth}, ${showStep(other)}`
	);
	const during = inner.length > 0 ? ` and [${inner.join("; ")}]` : "";
	switch (op.op) {
		case "attach":
			return `attach(${op.bad ?? `count ${op.count}`})${during}`;
		case "detach":
			return `detach() of ${op.on === "world" ? "the world" : op.on}${during}`;
		case "frame":
			return `${op.how}()`;
		case "register":
			return `register ${showSystem(op.system)}`;
		case "remove":
			return `remove system ${op.at}`;
		case "join":
			return `register ${showSystem(op.system)}, await settled()${during}`;
		case "again":
			return "schedule the last removed system again";
		case "open":
			return `open gate ${op.gate}${op.late ? ", and wait for the late answers" : ""}`;
		case "settle":
			return "await settled()";
		case "spawn":
			return `spawn ${op.rows.length} entities`;
		case "despawn":
			return `despawn ${op.count} entities`;
		default:
			return `${op.op}()${during}`;
	}
}

const LATE_THREADS = {
	ends: "whose threads end",
	slow: "whose late threads end, and the host sees it late",
	blind: "whose late threads go on, and nobody sees it",
	stuck: "whose late threads go on"
};
const showLate = {
	attach: ({ count, runtime }) => `attach(count ${count}) of workers ${LATE_THREADS[runtime]}`,
	hold({ mode, how, ops, at, onward }) {
		const first = how === "transact" && ops.length > 0 ? ` [${ops.map(showOp).join("; ")}]` : "";
		const waits = at > 0 ? `waits before read ${at} of the store` : "waits inside its kernel";
		const what = mode === THROW ? "throws" : `${waits}${onward ? "" : ", then writes one row"}`;
		return `${how}()${first} with a pass whose worker ${what}`;
	},
	pass: ({ how }) => `${how}() with a pass`,
	free: () => "the late worker goes on",
	compact: () => "relations.compact()",
	stop: () => "detach()"
};

function print(made) {
	if (made.stacks) {
		const { count, stackBytes } = made.stacks;
		return [
			`${made.spec.place}, ${count} workers, stackBytes ${stackBytes}, storeBase ${made.spec.base}`
		];
	}
	if (made.world === undefined) {
		const { place, wasm, rows, systems } = made.spec;
		return [
			`${place}, ${wasm ? "wasm" : "js"} kernels, ${rows.length} entities`,
			...systems.map((system) => `system ${showSystem(system)}`),
			...made.script.map(showStep)
		];
	}
	const { world, script } = made;
	const limit = world.tight ? `, ${world.room} ${world.close ? "bytes" : "pages"} of room` : "";
	const lines = [
		`${world.place}, ${world.wasm ? "wasm" : "js"} kernels${world.none.length > 0 ? ", without T" : ""}${limit}`
	];
	const plain = printHistory({ world, script: script.filter((op) => !(op.op in showLate)) });
	lines.push(plain.shift());
	const kept = [];
	for (const op of script) kept.push(op.op in showLate ? showLate[op.op](op) : null);
	// The history leaves out what the facts refuse, so its lines go between the pool calls.
	let at = 0;
	const shown = [];
	const chunk = [];
	for (const [i, op] of script.entries()) {
		if (kept[i] === null) chunk.push(op);
		else {
			const until = printHistory({ world, script: chunk }).length - 1;
			shown.push(...plain.slice(at, until), kept[i]);
			at = until;
		}
	}
	shown.push(...plain.slice(at));
	return [...lines, ...shown];
}

// ── the arms ────────────────────────────────────────────────────────────────
const newStats = (dev) => ({
	dev,
	cases: 0,
	checks: 0,
	ops: 0,
	refusals: 0,
	threads: 0,
	met: {}
});
const HISTORY_COUNTERS = [
	"a view of the same entity",
	"a view of another entity",
	"a sparse view",
	"a view of a disabled entity",
	"a load into the same world",
	"a load into a new world",
	"a rollback",
	"a disabled entity with no row",
	"pages that something else added",
	"a call that worked beside them",
	"a refusal beside them",
	"a store that moved in a flush",
	"a store that moved in an immediate call",
	"a store that moved in a frame that threw",
	INDEX_MOVED
];

function assertFloors(family, stats) {
	const unmet = POOL_FAMILIES[family].needs.filter((name) => !(stats.met[name] > 0));
	if (unmet.length > 0) {
		throw new Divergence(`the ${family} pools [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/** The cases that run side by side. Each has its own world and its own threads. */
const ABREAST = 6;

/**
 * Run the families, each to its first difference. The options are those of `entityArms`,
 * and `workerUrl`, the entry of the worker. With `guard` a thread ends the process when
 * the host blocks for good.
 */
export async function poolArms(lib, options = {}) {
	const { families = Object.keys(POOL_FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, dev = true, onFamily = () => {}, workerUrl, shrinkMs = 8000 } = options;
	watchThreads();
	const guard = options.guard ? new Guard() : null;
	const failures = [];
	let cases = 0;
	const attempt = async (family, made, stats, s) => {
		guard?.beat(hangMessage(family, s, options.prod));
		for (const name of HISTORY_COUNTERS) stats.met[name] ??= 0;
		try {
			await POOL_FAMILIES[family].run(lib, made, stats, workerUrl);
			return null;
		} catch (err) {
			return asDifference(err);
		} finally {
			guard?.beat(hangMessage(family, s, options.prod));
		}
	};
	try {
		for (const family of families) {
			const {
				seeds,
				make,
				plain,
				abreast = ABREAST,
				cutsOf = poolCuts,
				show = print
			} = POOL_FAMILIES[family];
			const caseOf = (s) => make(plain ? s : randomOf(family, s));
			const count = Math.ceil(seeds * (soak ? 10 : scale));
			const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
			const stats = newStats(dev);
			const start = performance.now();
			let failure = null;
			for (let i = 0; i < list.length && failure === null; i += abreast) {
				const batch = list.slice(i, i + abreast);
				const errors = await Promise.all(batch.map((s) => attempt(family, caseOf(s), stats, s)));
				stats.cases += batch.length;
				const at = errors.findIndex((error) => error !== null);
				if (at < 0) continue;
				failure = { family, seed: batch[at], error: errors[at], small: null };
				if (quick) continue;
				const again = (copy) => attempt(family, copy, newStats(dev), batch[at]);
				const small = await smallerCase(caseOf(batch[at]), errors[at], again, shrinkMs, cutsOf);
				failure.small = show(small.made);
				failure.smallError = small.error;
			}
			cases += stats.cases;
			if (failure === null && seed === null && scale >= 1) assertFloors(family, stats);
			onFamily(family, stats, failure, performance.now() - start);
			if (failure !== null) failures.push(failure);
			if (failure !== null && quick) break;
		}
	} finally {
		await guard?.end();
	}
	return { cases, failures };
}

const repeat = (family, seed, prod) =>
	`  repeat it: node bench/net-oracle/run.mjs --pools --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;

const hangMessage = (family, seed, prod) =>
	`${family} pools, seed ${seed} [ecs]: the host blocked for good inside a frame\n${repeat(family, seed, prod)}`;

export function describePoolFailure({ family, seed, error, small, smallError }, { prod } = {}) {
	const lines = [`${family} pools, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	lines.push(repeat(family, seed, prod));
	return lines.join("\n");
}
