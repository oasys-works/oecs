/** The worker entry with a stop inside a pass. The test picks the read of the store before which
 * the worker stops, so a pass can be late at each step of its bind. */
import { workerData } from "node:worker_threads";

const params = new URL(import.meta.url).searchParams;
const { store } = workerData;
const bytes = store instanceof SharedArrayBuffer ? store : store.buffer;
/** `[times parked, the read to stop before, stopped, go]`. Read 0 is the wake. */
const flags = new Int32Array(bytes, Number(params.get("at")), 4);
const wait = Atomics.wait;
let reads = -1;

function step() {
	if (reads < 0) return;
	if (reads++ !== Atomics.load(flags, 1) - 1) return;
	reads = -1;
	Atomics.store(flags, 2, 1);
	wait(flags, 3, 0);
}

Atomics.wait = (...args) => {
	reads = -1;
	Atomics.add(flags, 0, 1);
	const woke = wait(...args);
	reads = 0;
	step();
	return woke;
};

const getUint32 = DataView.prototype.getUint32;
DataView.prototype.getUint32 = function (...args) {
	step();
	return getUint32.apply(this, args);
};

await import(params.get("entry"));
