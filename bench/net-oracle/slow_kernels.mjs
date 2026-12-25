/**
 * Kernels whose module loads only when the host opens a gate, `?gate=N` of the URL. So a
 * system can go while the workers still load its kernel.
 */
import { getEnvironmentData } from "node:worker_threads";
import { GATES, LATCH_KEY } from "./late_kernels.mjs";

export { mark, step } from "./late_kernels.mjs";

const { latch } = getEnvironmentData(LATCH_KEY);
const gate = GATES + Number(new URL(import.meta.url).searchParams.get("gate"));
while (Atomics.load(latch, gate) === 0) await Atomics.waitAsync(latch, gate, 0).value;
