/** The worker entry, held back before it takes the message that starts the wait for a pass. */
import { parentPort } from "node:worker_threads";

const HOLD_MS = 300;
const sleep = new Int32Array(new SharedArrayBuffer(4));

// Listeners run in their order, so this one is before the listener of the worker.
parentPort.on("message", ({ type }) => {
	if (type === "run") Atomics.wait(sleep, 0, 0, HOLD_MS);
});

await import(new URL(import.meta.url).searchParams.get("entry"));
