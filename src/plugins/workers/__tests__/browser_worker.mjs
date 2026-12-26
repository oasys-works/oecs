/** The worker entry as a browser runs it: with the globals of a worker scope, and no `workerData`. */
import { parentPort, workerData } from "node:worker_threads";

globalThis.WorkerGlobalScope = class {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
globalThis.addEventListener = (type, listener) =>
	void parentPort.on(type, (data) => listener({ data }));
await import(workerData.entry);
