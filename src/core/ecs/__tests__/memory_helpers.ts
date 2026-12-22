import { Session } from "node:inspector/promises";
import v8 from "node:v8";
import vm from "node:vm";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

export async function bytesAllocatedIn(names: readonly string[], run: () => void): Promise<number> {
	const session = new Session();
	session.connect();
	await session.post("HeapProfiler.startSampling", {
		samplingInterval: 128,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true
	} as object);
	run();
	const { profile } = await session.post("HeapProfiler.stopSampling");
	session.disconnect();
	let bytes = 0;
	const visit = (node: typeof profile.head, inside: boolean): void => {
		const builtin = node.callFrame.url === "";
		const here = names.includes(node.callFrame.functionName) || (inside && builtin);
		if (here) bytes += node.selfSize;
		for (const child of node.children) visit(child, here);
	};
	visit(profile.head, false);
	return bytes;
}

export async function heapAfterGc(): Promise<number> {
	await new Promise((resolve) => setTimeout(resolve, 5));
	gc();
	return process.memoryUsage().heapUsed;
}
