/** A worker file that is not the entry of the pool. Its thread lives, and it answers nothing. */
import { parentPort } from "node:worker_threads";

parentPort.on("message", () => {});
