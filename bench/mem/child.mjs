import { Session } from "node:inspector/promises";
import { loadLib } from "./build.mjs";
import { installLedger, record } from "./ledger.mjs";

const [, , mode, suite, name] = process.argv;
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const session = new Session();
session.connect();
const profile = async () => (await session.post("HeapProfiler.getSamplingProfile")).profile.head;

/** Self bytes for each leaf, with a builtin charged to the script frame that called it. */
function collect(head) {
	const out = new Map();
	const visit = (node, owner, caller) => {
		const { url, functionName, lineNumber, columnNumber } = node.callFrame;
		let nextOwner = owner;
		let nextCaller = caller;
		if (url.startsWith("file:")) {
			nextOwner = {
				url,
				fn: functionName || "(anonymous)",
				line: lineNumber,
				column: columnNumber
			};
			nextCaller = owner;
		}
		if (node.selfSize > 0 && nextOwner !== null && nextOwner.url !== import.meta.url) {
			const via = url.startsWith("file:") ? "" : functionName;
			const key = `${nextOwner.url}:${nextOwner.line}:${nextOwner.column}:${via}`;
			const row = out.get(key) ?? { ...nextOwner, via, caller: nextCaller, bytes: 0 };
			row.bytes += node.selfSize;
			out.set(key, row);
		}
		for (const child of node.children) visit(child, nextOwner, nextCaller);
	};
	visit(head, null, null);
	return out;
}

const median = (xs) => xs.toSorted((a, b) => a - b)[xs.length >> 1];

async function alloc(c) {
	await session.post("HeapProfiler.startSampling", {
		samplingInterval: 512,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true
	});
	const { run, ops } = c;
	const warmUntil = performance.now() + 400;
	let calls = 0;
	while (performance.now() < warmUntil || calls < 30) {
		run();
		if (++calls % 10 === 0) await settle();
	}
	const t0 = performance.now();
	for (let i = 0; i < 10; i++) run();
	const repeat = Math.max(1, Math.min(2000, Math.ceil(300 / (performance.now() - t0 + 0.01))));

	const windows = [];
	const heap = [];
	let before = collect(await profile());
	for (let w = 0; w < 5; w++) {
		const h0 = process.memoryUsage().heapUsed;
		for (let i = 0; i < repeat; i++) run();
		heap.push((process.memoryUsage().heapUsed - h0) / (repeat * ops));
		const after = collect(await profile());
		const rows = [];
		for (const [key, row] of after) {
			const bytes = (row.bytes - (before.get(key)?.bytes ?? 0)) / (repeat * ops);
			if (bytes > 0) rows.push({ ...row, bytes });
		}
		windows.push({ rows, total: rows.reduce((s, r) => s + r.bytes, 0) });
		before = after;
	}
	const mid = median(windows.map((w) => w.total));
	return {
		bytes: mid,
		heap: median(heap),
		rows: windows.find((w) => w.total === mid).rows
	};
}

/** V8 keeps compiling for about the first half, and that code stays live. From the
 * middle to the end the number of cycles doubles, so a collection that grows by
 * doubling must grow there at least once. */
const HALF = 12;
const LEAK_BYTES = 4096;
/** A leak grows each time that the cycles double. V8 also compiles late now and
 * then, and that code can pass the line once. */
const DOUBLINGS = 3;

async function live() {
	await settle();
	gc();
	await settle();
	gc();
	const m = process.memoryUsage();
	return m.heapUsed + m.arrayBuffers;
}

async function leak(c) {
	const { cycle, cycles = 400, arena } = c;
	const advance = async (rounds) => {
		for (let k = 0; k < rounds; k++) {
			for (let i = 0; i < cycles; i++) cycle();
			await live();
		}
		return { bytes: await live(), arena: arena?.() ?? 0 };
	};
	let from = await advance(HALF);
	await session.post("HeapProfiler.startSampling", { samplingInterval: 256 });
	from.bytes = await live();
	let rounds = HALF;
	let grown = 0;
	let arenaGrown = 0;
	let profiled = 0;
	for (let n = 0; n < DOUBLINGS; n++) {
		const to = await advance(rounds);
		grown = to.bytes - from.bytes;
		arenaGrown = to.arena - from.arena;
		profiled += rounds;
		if (grown <= LEAK_BYTES || arenaGrown > 0) break;
		from = to;
		if (n < DOUBLINGS - 1) rounds *= 2;
	}
	const total = cycles * rounds;
	const rows = [...collect(await profile()).values()].map((r) => ({
		...r,
		bytes: r.bytes / (cycles * profiled)
	}));
	return {
		bytes: grown / total,
		grows: grown > LEAK_BYTES,
		arena: arenaGrown / total,
		cycles: total,
		rows
	};
}

function copies(c) {
	for (let i = 0; i < 3; i++) c.run();
	return {
		rows: record(c.run).map((r) => ({ ...r, calls: r.calls / c.ops, bytes: r.bytes / c.ops }))
	};
}

if (mode === "copies") installLedger();
const lib = await loadLib();
const all = (await import(suite))[mode === "leak" ? "leaks" : "hot"](lib);
const chosen = all.find((c) => c.name === name);
const result = await { alloc, sites: alloc, leak, copies }[mode](chosen.setup());
process.stdout.write(JSON.stringify(result), () => process.exit(0));
