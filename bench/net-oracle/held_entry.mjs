/**
 * The worker entry of a late history. It starts the real entry, and it stops the worker
 * before a read of the store that the host picks.
 *
 * A kernel can only stop inside its rows. But a worker is also late when it wakes after the
 * join, or while it still looks for its columns. This file covers that part of a pass.
 */
import { getEnvironmentData, workerData } from "node:worker_threads";
import { ARMED, AT, LATCH_KEY, LOOKED, STALL, hold } from "./late_kernels.mjs";

const { latch, busy, entry } = getEnvironmentData(LATCH_KEY);
const control = workerData.control;
let reads = 0;
let looked = false;

const { getUint32 } = DataView.prototype;
DataView.prototype.getUint32 = function (...args) {
	reads++;
	if (reads === 1) Atomics.store(latch, busy, 1);
	const at = Atomics.load(latch, AT);
	if ((at === LOOKED ? looked : reads === at) && Atomics.load(latch, ARMED) === STALL) {
		if (looked) Atomics.store(latch, AT, 0);
		hold();
	}
	return getUint32.apply(this, args);
};

/** A worker that found its columns looks one time whether they have moved. */
const { or } = Atomics;
Atomics.or = (words, at, value) => {
	const was = or(words, at, value);
	if (words.buffer === control) looked = true;
	return was;
};

/** The word of the control buffer that counts the workers that ended the pass. */
const DONE = 1;
const { add } = Atomics;
Atomics.add = (words, at, value) => {
	if (words.buffer === control && at === DONE) {
		reads = 0;
		looked = false;
		Atomics.store(latch, busy, 0);
	}
	return add(words, at, value);
};

await import(entry);
