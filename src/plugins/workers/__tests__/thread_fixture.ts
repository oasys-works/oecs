/** Watches the threads that a pool starts, and can make them behave like another runtime. */

import type { Worker } from "node:worker_threads";

const threads = process.getBuiltinModule("node:worker_threads");
const Real = threads.Worker;

/**
 * What `terminate` does to a thread that runs a kernel:
 * - `ends`: Node. The thread ends, and the host can see it while it blocks.
 * - `seen`: Node, and the host's first look waits for the end. No test depends on a fast machine.
 * - `slow`: Node, with a built-in call that runs on for longer than the host's first wait.
 * - `stuck`: Node, with a kernel that can't be interrupted. The host sees that it still runs.
 * - `blind`: Deno. The thread runs on, and `terminate` still reports its exit at once.
 */
export type Runtime = "ends" | "seen" | "slow" | "stuck" | "blind";

const SLOW_MS = 300;

export interface Thread {
	readonly worker: Worker;
	exited: boolean;
	/** The slot of each kernel that this thread answered for, in order. */
	readonly loads: number[];
}

export interface WatchedThreads {
	readonly started: readonly Thread[];
	running(): number;
	/** Put the real class back and end every thread. */
	restore(): Promise<void>;
}

export function watchThreads(runtime: Runtime = "ends"): WatchedThreads {
	const started: Thread[] = [];
	class Watched extends Real {
		private _pretends = false;
		constructor(...args: ConstructorParameters<typeof Real>) {
			super(...args);
			const thread: Thread = { worker: this, exited: false, loads: [] };
			started.push(thread);
			this.on("message", ({ type, slot }: { type: string; slot: number }) => {
				if (type === "kernel") thread.loads.push(slot);
			});
			this.on("exit", () => {
				if (!this._pretends) thread.exited = true;
			});
			if (runtime === "blind") Object.defineProperty(this, "performance", { value: {} });
		}
		override terminate(): Promise<number> {
			if (runtime === "blind") {
				this._pretends = true;
				this.emit("exit", 0);
				this._pretends = false;
			}
			if (runtime === "stuck" || runtime === "blind") return Promise.resolve(0);
			if (runtime !== "ends") this._showEndAfter(runtime === "slow" ? SLOW_MS : 0);
			return super.terminate();
		}
		private _showEndAfter(ms: number): void {
			const { performance: real } = this;
			const from = performance.now() + ms;
			const sleep = new Int32Array(new SharedArrayBuffer(4));
			const eventLoopUtilization = () => {
				if (performance.now() < from) return { idle: 0, active: 1 };
				while (real.eventLoopUtilization().idle !== -1) Atomics.wait(sleep, 0, 0, 1);
				return real.eventLoopUtilization();
			};
			Object.defineProperty(this, "performance", { value: { eventLoopUtilization } });
		}
	}
	threads.Worker = Watched;
	return {
		started,
		running: () => started.filter((thread) => !thread.exited).length,
		async restore() {
			threads.Worker = Real;
			await Promise.all(started.map(({ worker }) => Real.prototype.terminate.call(worker)));
		}
	};
}

export async function until(fact: () => boolean): Promise<void> {
	while (!fact()) await new Promise((resolve) => setTimeout(resolve, 1));
}

/** A worker entry with parameters. Node drops the query of a file that a `Worker` starts. */
export function entryWith(module: string, params: Record<string, string>): URL {
	const url = new URL(module, import.meta.url);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return new URL(
		`data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(url.href)};`)}`
	);
}

let channels = 0;

/** The host's end of `gated_worker.mjs` and `gated_kernel.mjs`. */
export function gate() {
	const name = `oecs-gate-${process.pid}-${channels++}`;
	const channel = new BroadcastChannel(name);
	let waiting = 0;
	channel.onmessage = ({ data }: MessageEvent) => {
		if (data === "waiting") waiting++;
	};
	const kernel = new URL("./gated_kernel.mjs", import.meta.url);
	kernel.searchParams.set("channel", name);
	return {
		kernel: { js: kernel.href, export: "addOne" },
		entry: (worker: URL) => entryWith("./gated_worker.mjs", { channel: name, entry: worker.href }),
		/** Resolves when `count` threads wait at the gate. */
		reached: (count: number) => until(() => waiting >= count),
		open: () => channel.postMessage("go"),
		close: () => channel.close()
	};
}
