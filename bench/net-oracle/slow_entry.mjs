/** The entry of the pool, behind a gate that the host opens. */
import { getEnvironmentData } from "node:worker_threads";
import { GATES, LATCH_KEY } from "./late_kernels.mjs";

const { latch, entry } = getEnvironmentData(LATCH_KEY);
// A wait alone does not keep the thread.
const stay = setInterval(() => {}, 1000);
while (Atomics.load(latch, GATES) === 0) await Atomics.waitAsync(latch, GATES, 0).value;
await import(entry);
clearInterval(stay);
