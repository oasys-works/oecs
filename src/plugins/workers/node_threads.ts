/***
 * The way to the threads module of Node, for the pool and for the worker entry.
 ***/

type NodeThreads = typeof import("node:worker_threads");

interface BuiltinHost {
	getBuiltinModule?: (id: string) => unknown;
}

// contract: PACKAGE-8
export async function loadNodeThreads(): Promise<NodeThreads> {
	const proc = (globalThis as { process?: BuiltinHost }).process;
	const builtin = proc?.getBuiltinModule;
	if (typeof builtin === "function")
		return builtin.call(proc, "node:worker_threads") as NodeThreads;
	const specifier = ["node", "worker_threads"].join(":");
	return (await import(/* @vite-ignore */ specifier)) as NodeThreads;
}
