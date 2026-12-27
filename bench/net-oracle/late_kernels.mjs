/**
 * The kernels of the pool layer, and the latch that holds one of them back.
 *
 * A worker imports this file by URL, so it is a plain module and it imports nothing of
 * the oracle. The latch is a block of shared memory that the host gives to each thread
 * at its start. With it the host says where a worker stops, and when it goes on. So a
 * worker misses its join when the host wants that, and no test waits for a time.
 */
import { getEnvironmentData } from "node:worker_threads";

/** What each thread gets: `latch`, the word that says whether it is `busy`, and the real
 * `entry` of a worker that starts with `held_entry.mjs`. */
export const LATCH_KEY = "oecs-net-oracle-latch";
/** The words of the latch. A row whose `y` is one of the keys stops the kernel, and with
 * `FIRST` its first row does. With `ONWARD` it writes the rest of its rows after the first
 * late one. `AT` stops the worker before it reads the store for that many times, and with
 * `LOOKED` before its first read after it looked whether the columns have moved. */
export const ARMED = 0;
export const GO = 1;
export const STALLED = 2;
export const WROTE = 3;
export const ONWARD = 4;
export const SPIN = 5;
export const KEYS = 6;
export const KEY_COUNT = 3;
export const FIRST = 9;
export const AT = 10;
export const LOOKED = -1;
/** One word for each thread of a case. It is 1 while the thread runs a pass. */
export const BUSY = 12;
export const MOST_THREADS = 36;
/** The gates of `slow_kernels.mjs`. */
export const GATES = BUSY + MOST_THREADS;
export const LATCH_BYTES = 4 * (GATES + 2);

/** What `ARMED` holds. */
export const IDLE = 0;
export const STALL = 1;
export const THROW = 2;

/** The value that a late kernel writes. No other call writes it. */
export const LATE_VALUE = -7_777_777;

const latch = getEnvironmentData(LATCH_KEY)?.latch ?? null;
let late = false;

function stops(y) {
	if (Atomics.load(latch, FIRST) === 1) return true;
	for (let k = 0; k < KEY_COUNT; k++) if (latch[KEYS + k] === y) return true;
	return false;
}

/** Wait for the host. A thread that ends here never writes. */
export function hold() {
	Atomics.add(latch, STALLED, 1);
	Atomics.notify(latch, STALLED);
	const spin = Atomics.load(latch, SPIN) === 1;
	while (Atomics.load(latch, GO) === 0) if (!spin) Atomics.wait(latch, GO, 0);
}

/** `x += y + 1` for each row. */
export function step(x, y, begin, end) {
	const mode = latch === null ? IDLE : Atomics.load(latch, ARMED);
	for (let i = begin; i < end; i++) {
		if (mode !== IDLE && !late && stops(y[i])) {
			if (mode === THROW) throw new Error("the kernel threw on purpose");
			hold();
			late = true;
			x[i] = LATE_VALUE;
			Atomics.add(latch, WROTE, 1);
			if (Atomics.load(latch, ONWARD) === 0) return;
			continue;
		}
		x[i] = late ? LATE_VALUE : x[i] + y[i] + 1;
	}
}

/** More steps. Their sum does not depend on the order. */
export function addOne(x, y, begin, end) {
	for (let i = begin; i < end; i++) x[i] = x[i] + 1;
}
export function addY(x, y, begin, end) {
	for (let i = begin; i < end; i++) x[i] = x[i] + y[i];
}
export function addTwoY(x, y, begin, end) {
	for (let i = begin; i < end; i++) x[i] = x[i] + 2 * y[i] + 5;
}
/** No other step adds this, so it says that the kernel of a removed system ran. */
export const MARK = 1_000_000;
export function mark(x, y, begin, end) {
	for (let i = begin; i < end; i++) x[i] = x[i] + MARK;
}
