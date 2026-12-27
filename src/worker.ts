/***
 * The worker entry of the package, `@oasys/oecs/worker`.
 *
 * The pool in `plugins/workers` starts this file in each thread. It picks the
 * runtime, Node or a browser, and gives each message of the host to the runtime of
 * `plugins/workers/worker_loop.ts`. It builds as a bundle of its own.
 ***/

// contract: PACKAGE-6
import { loadNodeThreads } from "./plugins/workers/node_threads.ts";
import { createWorkerRuntime, type WorkerRuntime } from "./plugins/workers/worker_loop.ts";
import type { HostMessage, WorkerReply, WorkerStart } from "./plugins/workers/protocol.ts";

interface WorkerScope {
	postMessage(reply: WorkerReply): void;
	addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

function startBrowser(): void {
	const scope = globalThis as unknown as WorkerScope;
	let runtime: WorkerRuntime | null = null;
	scope.addEventListener("message", (event: MessageEvent) => {
		// contract: WORKER-7
		if (runtime === null) {
			runtime = createWorkerRuntime(event.data as WorkerStart, (reply) => scope.postMessage(reply));
			scope.postMessage({ type: "ready" });
			return;
		}
		runtime.onMessage(event.data as HostMessage);
	});
}

function startNode(): void {
	// contract: PACKAGE-7, PACKAGE-8
	void loadNodeThreads().then((threads) => {
		const port = threads.parentPort;
		if (port === null) return;
		// contract: WORKER-7
		const runtime = createWorkerRuntime(threads.workerData as WorkerStart, (reply) =>
			port.postMessage(reply)
		);
		port.on("message", (message: HostMessage) => runtime.onMessage(message));
		port.postMessage({ type: "ready" });
	});
}

if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined") {
	startBrowser();
} else {
	startNode();
}
