/** The pool on a host that has the `Worker` of a browser. Each one is a Node thread with the globals
 * of a browser worker. */

import { Worker as Thread } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { ECSError } from "../../../core/ecs/utils/error";
import { workers } from "../../workers";
import { WORKER_URL } from "./parallel_fixture";

const KERNELS = new URL("./parallel_pass_kernels.mjs", import.meta.url).href;
const ANSWER_MS = 10_000;
const threads: Thread[] = [];
const sent: Record<string, unknown>[][] = [];

class BrowserWorker {
	private readonly _thread: Thread;
	private readonly _sent: Record<string, unknown>[] = [];

	constructor(url: URL | string, options: { type: string }) {
		expect(options).toEqual({ type: "module" });
		this._thread = new Thread(new URL("./browser_worker.mjs", import.meta.url), {
			workerData: { entry: String(url) }
		});
		threads.push(this._thread);
		sent.push(this._sent);
	}

	/** A browser gives no message with the error of a script that it can't fetch. */
	addEventListener(type: "message" | "error", listener: (event: unknown) => void): void {
		if (type === "message") this._thread.on("message", (data) => listener({ data }));
		else if (type === "error") this._thread.on("error", () => listener(new Event("error")));
	}

	postMessage(message: Record<string, unknown>): void {
		this._sent.push(message);
		this._thread.postMessage(message);
	}

	terminate(): void {
		void this._thread.terminate();
	}
}

beforeEach(() => {
	vi.stubGlobal("Worker", BrowserWorker);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(threads.splice(0).map((thread) => thread.terminate()));
	sent.length = 0;
});

/** The pool looks for Node before its first wait, so only the call itself is without it. */
function withoutNode<T>(call: () => T): T {
	const real = process;
	vi.stubGlobal("process", undefined);
	try {
		return call();
	} finally {
		vi.stubGlobal("process", real);
	}
}

function build() {
	const ecs = ECS.create({
		memory: { backing: "shared", maxBytes: 1 << 24 },
		plugins: [workers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const query = ecs.query(P);
	const ids = [1, 2, 3, 4].map((x) => ecs.spawnBundle(P({ x })));
	let fell = 0;
	const system = ecs.registerSystem({
		reads: [],
		writes: [P],
		parallel: {
			kernel: { js: KERNELS, export: "addOne" },
			columns: [[P, "x"]],
			minRows: 1,
			query
		},
		fn: () => void fell++
	} as never);
	ecs.addSystems(SCHEDULE.UPDATE, system);
	const attach = (workerUrl: URL): Promise<string> =>
		Promise.race([
			withoutNode(() => ecs.workers.attach({ count: 2, workerUrl })).then(
				() => "resolved",
				(error: ECSError) => `${error.category}: ${error.message}`
			),
			new Promise<string>((resolve) => setTimeout(() => resolve("no answer"), ANSWER_MS))
		]);
	return { ecs, attach, fell: () => fell, read: () => ids.map((id) => ecs.getField(id, P, "x")) };
}

describe("a pool of browser workers", () => {
	// contract: WORKER-7
	it("sends the start data as the first message, and runs a kernel", async () => {
		const w = build();
		expect(await w.attach(WORKER_URL)).toBe("resolved");
		expect(sent.map((messages) => messages.map(({ type, index }) => type ?? index))).toEqual([
			[0, "kernel", "run"],
			[1, "kernel", "run"]
		]);
		w.ecs.update(1);
		expect(w.read()).toEqual([2, 3, 4, 5]);
		expect(w.fell()).toBe(0);
		await w.ecs.workers.detach();
	});

	// contract: WORKER-33
	it("names the script that did not load", async () => {
		const w = build();
		const missing = new URL("./no_such_worker.ts", WORKER_URL);
		expect(await w.attach(missing)).toMatch(
			/^WORKERS_ENTRY_UNREACHABLE: .*the script at '.*no_such_worker\.ts' did not load/
		);
	});
});
