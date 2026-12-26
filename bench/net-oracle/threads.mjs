/**
 * The threads of a pool as facts. The layer of the pools never asks the engine whether a
 * thread is alive, and it never sleeps to find out.
 *
 * `watchThreads` puts a subclass of `Worker` on the module object of
 * `node:worker_threads`, which is the object that the engine takes its `Worker` from. A
 * `Crew` then holds each thread that one case made, and its `exit` event says that the
 * thread is gone.
 *
 * In Node `terminate()` ends a thread, and the host can see that. In another runtime this
 * is not so, and there a worker goes on after the pool has given it up. So a crew also has
 * a runtime. It decides what `terminate()` does to a thread that is inside a pass:
 *
 *   - `ends`: the thread ends, as in Node.
 *   - `slow`: the thread ends, but the host sees that late. So it is in Node with a call that
 *     runs on for a while.
 *   - `blind`: the thread goes on, the host cannot see that, and `exit` comes at once. So
 *     it is in Deno.
 *   - `stuck`: the thread goes on, and the host can see that. So it is in Node with a call
 *     that nothing can stop.
 */
import threads from "node:worker_threads";
import { AsyncLocalStorage } from "node:async_hooks";
import { differ } from "./entities.mjs";
import * as latch from "./late_kernels.mjs";

/** A step that takes longer than this hangs. A healthy one takes a fraction of a second,
 * so the size of the number changes no result. */
export const PATIENCE_MS = 20_000;

/** Longer than the first wait of a pool for its threads, and shorter than its join. */
const SLOW_END_MS = 1000;

const HELD_ENTRY = new URL("./held_entry.mjs", import.meta.url);
const scope = new AsyncLocalStorage();
const Real = threads.Worker;
let watching = false;

class Watched extends Real {
	constructor(url, options) {
		const crew = scope.getStore() ?? null;
		const nth = crew?.holds ? crew.threads.length : 0;
		if (nth >= latch.MOST_THREADS) throw new Error("a case made too many threads");
		const busy = latch.BUSY + nth;
		// A thread copies the environment data when it is made.
		threads.setEnvironmentData(
			latch.LATCH_KEY,
			crew && { latch: crew.latch, busy, entry: crew.entry ?? String(url) }
		);
		super(crew?.holds ? HELD_ENTRY : url, options);
		threads.setEnvironmentData(latch.LATCH_KEY, null);
		if (crew === null) return;
		this.crew = crew;
		this.goesOn = false;
		this.shownAt = 0;
		const { runtime } = crew;
		this.runtime = runtime;
		if (runtime === "blind") Object.defineProperty(this, "performance", { value: {} });
		if (runtime === "stuck" || runtime === "slow") {
			const real = this.performance;
			const eventLoopUtilization = (...args) =>
				this.goesOn || performance.now() < this.shownAt
					? { idle: 0, active: 1, utilization: 1 }
					: real.eventLoopUtilization(...args);
			Object.defineProperty(this, "performance", { value: { eventLoopUtilization } });
		}
		crew.add(this, busy);
	}

	postMessage(...args) {
		super.postMessage(...args);
		this.crew?.tell("a message");
	}

	terminate() {
		const { crew, runtime } = this;
		if (crew === undefined || !crew.isBusy(this)) return super.terminate();
		if (runtime === "slow") this.shownAt = performance.now() + SLOW_END_MS;
		if (runtime === "ends" || runtime === "slow") return super.terminate();
		this.goesOn = true;
		if (runtime === "stuck") return crew.threads.find(({ worker }) => worker === this).gone;
		this.pretends = true;
		this.emit("exit", 0);
		this.pretends = false;
		return Promise.resolve(0);
	}
}

export function watchThreads() {
	if (watching) return;
	watching = true;
	threads.Worker = Watched;
}

/** The threads that one case made, and the moments of their life. With `holds` a thread can
 * stop at each step of a pass. */
export class Crew {
	constructor({ holds = false } = {}) {
		this.holds = holds;
		this.runtime = "ends";
		this.threads = [];
		this.alarms = [];
		this.counts = { "a thread": 0, "a message": 0, "a reply": 0, "a kernel": 0, "an exit": 0 };
		this.latch = new Int32Array(new SharedArrayBuffer(latch.LATCH_BYTES));
	}

	/** Run `call`, so each thread that it makes belongs to this crew. */
	run(call) {
		return scope.run(this, call);
	}

	add(worker, busy) {
		const thread = { worker, busy, alive: true };
		// These listeners come before those of the engine.
		thread.gone = new Promise((resolve) => {
			worker.on("exit", () => {
				if (worker.pretends || !thread.alive) return;
				thread.alive = false;
				resolve();
				this.tell("an exit");
			});
		});
		worker.on("message", ({ type }) => {
			this.tell("a reply");
			if (type === "kernel") this.tell("a kernel");
		});
		worker.on("error", () => {});
		this.threads.push(thread);
		this.tell("a thread");
	}

	get alive() {
		return this.threads.filter((thread) => thread.alive);
	}

	/** The threads that go on after the pool gave them up. */
	get late() {
		return this.alive.filter(({ worker }) => worker.goesOn);
	}

	isBusy(worker) {
		const thread = this.threads.find((one) => one.worker === worker);
		return thread.alive && Atomics.load(this.latch, thread.busy) === 1;
	}

	/** Whether the host cannot see the end of a thread that it looks for. */
	isUnseen() {
		return this.threads.some(({ worker }) => worker.goesOn || performance.now() < worker.shownAt);
	}

	/** Call `action` at the `nth` moment of `kind` from now on. */
	at(kind, nth, action) {
		const alarm = { kind, at: this.counts[kind] + nth, action };
		this.alarms.push(alarm);
		return () => {
			const i = this.alarms.indexOf(alarm);
			if (i >= 0) this.alarms.splice(i, 1);
			return i >= 0;
		};
	}

	tell(kind) {
		const now = ++this.counts[kind];
		const due = this.alarms.filter((alarm) => alarm.kind === kind && alarm.at <= now);
		this.alarms = this.alarms.filter((alarm) => !due.includes(alarm));
		for (const { action } of due) queueMicrotask(action);
	}

	/** Wait until each of `list` is gone, or until the patience ends. */
	async empty(list = this.threads) {
		return (await within(Promise.all(list.map((thread) => thread.gone)))) !== LATE;
	}

	/** End `list`. Each of them is at rest or its case is over, so this hides nothing. */
	async end(list = this.alive) {
		await Promise.all(list.map(({ worker }) => Real.prototype.terminate.call(worker)));
	}

	// ── a worker that waits for the host ────────────────────────────────────
	arm(mode, keys, { onward = true, spin = false, first = false, at = 0 } = {}) {
		const words = this.latch;
		words.fill(0, 0, latch.BUSY);
		for (let k = 0; k < latch.KEY_COUNT; k++) words[latch.KEYS + k] = keys[k % keys.length];
		words[latch.ONWARD] = onward ? 1 : 0;
		words[latch.SPIN] = spin ? 1 : 0;
		// A worker that reads less often than `at` stops at its first row.
		words[latch.FIRST] = first || at !== 0 ? 1 : 0;
		words[latch.AT] = at;
		Atomics.store(words, latch.ARMED, mode);
	}

	disarm() {
		Atomics.store(this.latch, latch.ARMED, latch.IDLE);
	}

	/** Run `call`, whose pass can miss its join. The wait of the host ends as soon as each
	 * of the `count` workers is done or stopped, and its clock goes on by the time that it
	 * did not wait. So a missed join takes no time and depends on no fast machine. */
	miss(count, joinMs, call) {
		const { wait } = Atomics;
		const now = () => Performance.prototype.now.call(performance);
		const start = now();
		let ahead = 0;
		Atomics.wait = (words, at, value, ms = Infinity) => {
			const skips = ahead > 0 && this.isUnseen();
			const from = now();
			for (;;) {
				const left = ms - (now() - from);
				const over = stalled(this.latch) > 0 && now() - start > SLOW_MS;
				if (skips || (ahead === 0 && (over || isOver(this.latch, words, at, count)))) {
					if (left > joinMs) {
						differ("a join with no limit", `the host waits for ${left} ms, want ${joinMs}`);
					}
					if (Atomics.load(words, at) !== value) return "not-equal";
					ahead += left;
					return "timed-out";
				}
				const got = wait(words, at, value, Math.min(left, 1));
				if (got !== "timed-out" || left <= 1) return got;
			}
		};
		performance.now = () => now() + ahead;
		try {
			return call();
		} finally {
			Atomics.wait = wait;
			delete performance.now;
		}
	}

	/** Let the modules behind a gate load. */
	open(gate) {
		Atomics.store(this.latch, latch.GATES + gate, 1);
		Atomics.notify(this.latch, latch.GATES + gate);
	}

	/** Let the stopped workers go on. */
	release() {
		Atomics.store(this.latch, latch.GO, 1);
		Atomics.notify(this.latch, latch.GO);
	}

	/** Block until no thread of `list` is inside a pass. */
	restNow(list, ms) {
		const end = performance.now() + ms;
		const sleep = new Int32Array(new SharedArrayBuffer(4));
		while (list.some(({ worker }) => this.isBusy(worker)) && performance.now() < end) {
			Atomics.wait(sleep, 0, 0, 0.1);
		}
	}

	/** Wait until each thread is at rest or gone. */
	async rest() {
		const end = performance.now() + PATIENCE_MS;
		while (this.threads.some(({ worker }) => this.isBusy(worker)) && performance.now() < end) {
			await new Promise((next) => setImmediate(next));
		}
	}
}

/** A busy machine can keep a worker from its first step for this long. Then its pass is
 * late with no stop, which is a right history too. */
const SLOW_MS = 2000;

/** Whether each worker is done or stopped. The host waits on the count of the done ones. */
const isOver = (words, waited, at, count) =>
	stalled(words) > 0 && stalled(words) + Atomics.load(waited, at) >= count;

export const stalled = (words) => Atomics.load(words, latch.STALLED);
export const wrote = (words) => Atomics.load(words, latch.WROTE);

export const LATE = Symbol("late");

/** The result of `promise`, or `LATE` when it takes longer than the patience. */
export async function within(promise, ms = PATIENCE_MS) {
	let timer = null;
	const limit = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, LATE);
	});
	try {
		return await Promise.race([promise, limit]);
	} finally {
		clearTimeout(timer);
	}
}

/** `within`, and a hang is a difference. */
export async function settles(promise, what) {
	const got = await within(promise);
	if (got === LATE) differ("a call that hangs", `${what} did not settle in ${PATIENCE_MS} ms`);
	return got;
}

// ── a guard for a host that blocks ──────────────────────────────────────────
/** The host parks inside `update`, so a lost wake can stop this thread for good. No code
 * here runs then. This thread watches from outside, prints the case, and ends the process. */
export class Guard {
	constructor(silenceMs = 3 * PATIENCE_MS) {
		this.words = new Int32Array(new SharedArrayBuffer(8));
		this.text = new Uint8Array(new SharedArrayBuffer(1024));
		const code = `
			const { workerData } = require("node:worker_threads");
			const { writeSync } = require("node:fs");
			const { words, text, silenceMs } = workerData;
			let seen = -1;
			let since = Date.now();
			for (;;) {
				Atomics.wait(words, 1, 0, 500);
				if (Atomics.load(words, 1) === 1) break;
				const beat = Atomics.load(words, 0);
				if (beat !== seen) { seen = beat; since = Date.now(); }
				if (Date.now() - since < silenceMs) continue;
				const said = Buffer.from(text).toString().replace(/\\0+$/, "");
				writeSync(1, "\\nDIVERGENCE\\n" + said + "\\n");
				process.kill(process.pid, "SIGKILL");
			}`;
		const workerData = { words: this.words, text: this.text, silenceMs };
		this.worker = new threads.Worker(code, { eval: true, workerData });
		this.worker.unref();
	}

	/** Say what runs now. The text is what a blocked process prints. */
	beat(text) {
		const bytes = Buffer.from(text).subarray(0, this.text.length);
		this.text.fill(0);
		this.text.set(bytes);
		Atomics.add(this.words, 0, 1);
	}

	async end() {
		Atomics.store(this.words, 1, 1);
		Atomics.notify(this.words, 1);
		await this.worker.terminate();
	}
}
