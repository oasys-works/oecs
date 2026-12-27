/***
 * The worker side of the pool. It loads kernels and runs their passes.
 *
 * `src/worker.ts` makes one runtime in each thread and hands it the messages of
 * `pool.ts`. `protocol.ts` holds the shared words, and `worker_bind.ts` finds the
 * columns.
 ***/

// contract: PACKAGE-6
import {
	CTL_ANY_OF,
	CTL_DONE,
	CTL_DT,
	CTL_EPOCH,
	CTL_EXCLUDE,
	CTL_FAILED,
	CTL_HAS_ANY_OF,
	CTL_HAS_EXCLUDE,
	CTL_INCLUDE,
	CTL_KERNEL,
	CTL_MOVED,
	CTL_NEXT_ROW,
	JOB_STOP,
	JOB_YIELD,
	KERNEL_STACK_ALIGN,
	KERNEL_STACK_MIN_BYTES,
	type HostMessage,
	type KernelMessage,
	type WorkerReply,
	type WorkerStart
} from "./protocol.ts";
import {
	bindArchetypes,
	readEnabledCount,
	readViewStamp,
	type BoundArchetype
} from "./worker_bind.ts";
import { COMPONENT_MASK_WORDS } from "../../core/store/vendored_abi/abi.ts";

// contract: WORKER-39
const CLAIM_COST_ROWS = 64;

type KernelFn = (...args: number[]) => void;

function globalObject(exported: unknown): WebAssembly.Global | null {
	return typeof exported === "object" && exported !== null && "value" in exported
		? (exported as WebAssembly.Global)
		: null;
}

function globalNumber(exported: unknown): number | null {
	const global = globalObject(exported);
	const raw = global === null ? exported : (global.value as unknown);
	return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

// contract: WORKER-11, WORKER-13
function assignStackRegion(
	instance: WebAssembly.Instance,
	exportName: string,
	storeBase: number,
	index: number,
	count: number,
	stackBytes: number
): void {
	const pointer = globalObject(instance.exports.__stack_pointer);
	if (pointer === null || count === 1) return;

	const heapBase = globalNumber(instance.exports.__heap_base);
	if (heapBase === null) {
		throw new Error(
			`the kernel export '${exportName}' comes from a module with a '__stack_pointer' and no numeric '__heap_base', so the worker cannot find the span its stack may use. Link with --export=__heap_base.`
		);
	}
	const floor = Math.ceil(heapBase / KERNEL_STACK_ALIGN) * KERNEL_STACK_ALIGN;
	const reserve = storeBase - floor;
	const region =
		// contract: WORKER-12
		stackBytes > 0
			? stackBytes
			: Math.floor(reserve / count / KERNEL_STACK_ALIGN) * KERNEL_STACK_ALIGN;
	if (region < KERNEL_STACK_MIN_BYTES) {
		throw new Error(
			`the kernel export '${exportName}' needs one stack region for each of ${count} workers, and the ${reserve} bytes between __heap_base ${heapBase} and the store base ${storeBase} leave ${region} for each. Raise memory.storeBase to reserve at least ${count * KERNEL_STACK_MIN_BYTES} bytes above the module's heap.`
		);
	}
	if (count * region > reserve) {
		throw new Error(
			`the kernel export '${exportName}' needs one stack region of ${region} bytes for each of ${count} workers, and the ${reserve} bytes between __heap_base ${heapBase} and the store base ${storeBase} hold fewer. Raise memory.storeBase, or lower stackBytes on workers.attach.`
		);
	}
	try {
		pointer.value = storeBase - index * region;
	} catch {
		throw new Error(
			`the kernel export '${exportName}' comes from a module whose '__stack_pointer' is immutable, so every worker would share one stack. Build with mutable globals, or give the kernel a body that uses no stack.`
		);
	}
}

// contract: WORKER-36
function misfitOf(call: KernelFn, columns: number): number | undefined {
	const count = call.length;
	if (count > columns + 3) return count;
	if (count >= columns + 2) return undefined;
	const source = Function.prototype.toString.call(call).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	const list = /^[^(]*=>/.test(source) ? "" : source.slice(0, endOfList(source));
	return /=|\.\.\./.test(list) || /\barguments\b|\[native code\]/.test(source) ? undefined : count;
}

function endOfList(source: string): number {
	let depth = 0;
	for (let i = 0; i < source.length; i++) {
		if (source[i] === "(") depth++;
		else if (source[i] === ")" && --depth === 0) return i;
	}
	return source.length;
}

interface Kernel {
	readonly call: KernelFn;
	readonly exportName: string;
	readonly specs: Int32Array;
	readonly wantViews: boolean;
	readonly args: unknown[];
	buffer: ArrayBufferLike | null;
	stamp: number;
	readonly masks: Uint32Array;
	hasExclude: boolean;
	hasAnyOf: boolean;
	bound: BoundArchetype[];
}

export interface WorkerRuntime {
	onMessage(message: HostMessage): void;
}

export function createWorkerRuntime(
	start: WorkerStart,
	post: (reply: WorkerReply) => void
): WorkerRuntime {
	const memory: WebAssembly.Memory | null =
		start.store instanceof SharedArrayBuffer ? null : (start.store as WebAssembly.Memory);
	const sab: SharedArrayBuffer | null = memory === null ? (start.store as SharedArrayBuffer) : null;
	const storeBase = start.storeBase;
	const index = start.index;
	const count = start.count;
	const stackBytes = start.stackBytes ?? 0;
	const ctl = new Int32Array(start.control);
	const ctlF64 = new Float64Array(start.control);
	const kernels: (Kernel | undefined)[] = [];
	const include = new Uint32Array(COMPONENT_MASK_WORDS);
	const exclude = new Uint32Array(COMPONENT_MASK_WORDS);
	const anyOf = new Uint32Array(COMPONENT_MASK_WORDS);

	// contract: MEMORY-2
	function currentBuffer(): ArrayBufferLike {
		return memory !== null ? memory.buffer : (sab as SharedArrayBuffer);
	}

	function loadKernel(message: KernelMessage): void {
		const specs = message.specs;
		const settle = (call: KernelFn, wantViews: boolean): void => {
			kernels[message.slot] = {
				call,
				exportName: message.exportName,
				specs,
				wantViews,
				args: new Array<unknown>((specs.length >> 1) + 3),
				buffer: null,
				stamp: -1,
				masks: new Uint32Array(COMPONENT_MASK_WORDS * 3),
				hasExclude: false,
				hasAnyOf: false,
				bound: []
			};
			const misfit = wantViews ? misfitOf(call, specs.length >> 1) : undefined;
			post({ type: "kernel", slot: message.slot, misfit });
		};
		const fail = (error: unknown): void => {
			post({
				type: "kernel",
				slot: message.slot,
				error: error instanceof Error ? error.message : String(error)
			});
		};

		try {
			if (message.wasm !== undefined) {
				if (memory === null) {
					throw new Error(
						"a wasm kernel imports the world's memory, and this world is not backed by a " +
							"WebAssembly.Memory. Build the world with the wasm backing, or give the system a js kernel"
					);
				}
				const instance = new WebAssembly.Instance(message.wasm, { env: { memory } });
				const call = instance.exports[message.exportName];
				if (typeof call !== "function") {
					throw new Error(`the wasm kernel exports no function named ${message.exportName}`);
				}
				const arity = (specs.length >> 1) + 3;
				if (call.length !== arity) {
					throw new Error(
						`the wasm kernel export '${message.exportName}' takes ${call.length} parameters and the system declares ${specs.length >> 1} columns, which needs ${arity}. Give the kernel one parameter for each column, then begin, end and dt.`
					);
				}
				assignStackRegion(instance, message.exportName, storeBase, index, count, stackBytes);
				settle(call as KernelFn, false);
				return;
			}
			void import(/* @vite-ignore */ message.js as string).then(
				(module: Record<string, unknown>) => {
					const call = module[message.exportName];
					if (typeof call !== "function") {
						fail(new Error(`the js kernel exports no function named ${message.exportName}`));
						return;
					}
					settle(call as KernelFn, true);
				},
				fail
			);
		} catch (error) {
			fail(error);
		}
	}

	function readMasks(kernel: Kernel): boolean {
		const hasExclude = ctl[CTL_HAS_EXCLUDE] === 1;
		const hasAnyOf = ctl[CTL_HAS_ANY_OF] === 1;
		let moved = hasExclude !== kernel.hasExclude || hasAnyOf !== kernel.hasAnyOf;
		for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
			include[w] = ctl[CTL_INCLUDE + w] >>> 0;
			exclude[w] = ctl[CTL_EXCLUDE + w] >>> 0;
			anyOf[w] = ctl[CTL_ANY_OF + w] >>> 0;
			if (
				kernel.masks[w] !== include[w] ||
				kernel.masks[COMPONENT_MASK_WORDS + w] !== exclude[w] ||
				kernel.masks[COMPONENT_MASK_WORDS * 2 + w] !== anyOf[w]
			) {
				moved = true;
			}
		}
		if (moved) {
			kernel.masks.set(include, 0);
			kernel.masks.set(exclude, COMPONENT_MASK_WORDS);
			kernel.masks.set(anyOf, COMPONENT_MASK_WORDS * 2);
			kernel.hasExclude = hasExclude;
			kernel.hasAnyOf = hasAnyOf;
		}
		return moved;
	}

	function runJob(slot: number): void {
		const kernel = kernels[slot];
		if (kernel === undefined) throw new Error(`no kernel is registered in slot ${slot}`);
		const buffer = currentBuffer();
		const stamp = readViewStamp(buffer, storeBase);
		const masksMoved = readMasks(kernel);
		// contract: STORE-4, MEMORY-2
		if (masksMoved || kernel.buffer !== buffer || kernel.stamp !== stamp) {
			kernel.bound = bindArchetypes(
				buffer,
				storeBase,
				kernel.specs,
				include,
				kernel.hasExclude ? exclude : null,
				kernel.hasAnyOf ? anyOf : null,
				kernel.wantViews
			);
			kernel.buffer = buffer;
			kernel.stamp = stamp;
			// contract: WORKER-29
			if (Atomics.or(ctl, CTL_MOVED, 0) !== 0) return;
		}

		let total = 0;
		for (const arch of kernel.bound) {
			// contract: WORKER-8, WORKER-30
			arch.rows = Math.min(readEnabledCount(buffer, arch.descriptorOff), arch.rowCapacity);
			total += arch.rows;
		}
		runChunks(kernel, total);
	}

	// contract: WORKER-9
	function runChunks(kernel: Kernel, total: number): void {
		const bound = kernel.bound;
		// contract: WORKER-39
		const chunk = Math.ceil(Math.sqrt((total / count) * CLAIM_COST_ROWS));
		let b = 0;
		let first = 0;
		for (;;) {
			let row = Atomics.add(ctl, CTL_NEXT_ROW, chunk);
			if (row >= total) return;
			const stop = Math.min(total, row + chunk);
			while (row < stop) {
				while (row >= first + bound[b].rows) first += bound[b++].rows;
				const end = Math.min(bound[b].rows, stop - first);
				if (!runRows(kernel, bound[b], row - first, end)) return;
				row = first + end;
			}
		}
	}

	function runRows(kernel: Kernel, arch: BoundArchetype, begin: number, end: number): boolean {
		const args = kernel.args;
		const columns = kernel.specs.length >> 1;
		// contract: WORKER-10
		const source = kernel.wantViews ? arch.views : arch.offsets;
		for (let c = 0; c < columns; c++) args[c] = source[c];
		args[columns] = begin;
		args[columns + 1] = end;
		args[columns + 2] = ctlF64[CTL_DT];
		const answer = (kernel.call as (...a: unknown[]) => unknown).apply(undefined, args);
		// contract: WORKER-38
		if (typeof (answer as PromiseLike<unknown> | undefined)?.then !== "function") return true;
		Promise.resolve(answer).catch(() => {});
		Atomics.compareExchange(ctl, CTL_FAILED, 0, -(index + 1));
		return false;
	}

	// contract: WORKER-5
	let seen = 0;

	function barrierLoop(): boolean {
		for (;;) {
			// contract: WORKER-4
			while (Atomics.load(ctl, CTL_EPOCH) === seen) {
				Atomics.wait(ctl, CTL_EPOCH, seen);
			}
			seen = Atomics.load(ctl, CTL_EPOCH);
			const slot = Atomics.load(ctl, CTL_KERNEL);
			if (slot === JOB_STOP) return false;
			if (slot === JOB_YIELD) return true;
			try {
				runJob(slot);
			} catch {
				// contract: WORKER-25
				Atomics.compareExchange(ctl, CTL_FAILED, 0, index + 1);
			}
			// contract: WORKER-2
			if (Atomics.add(ctl, CTL_DONE, 1) === count - 1) Atomics.notify(ctl, CTL_DONE);
		}
	}

	return {
		onMessage(message: HostMessage): void {
			if (message.type === "kernel") {
				loadKernel(message);
				return;
			}
			if (barrierLoop()) post({ type: "yielded" });
		}
	};
}
