/**
 * Buffer allocators. Each makes the one buffer that a store lives in, and gives
 * it more bytes later.
 *
 * `../ecs/ecs_memory.ts` picks the allocator of a world, `column_store.ts` makes a
 * store with it, and `layout_ops.ts` asks it for more. A world can sit on a heap
 * buffer, a fixed or growable shared buffer, a WebAssembly.Memory or its own.
 */

/**
 * Source of `SharedArrayBuffer`s for the SAB layer. See the file header
 * for the contract, in particular, the detachment caveat for in-place
 * implementations.
 *
 * The optional `isInPlace` marker tells the SAB layer that
 * **TypedArray and DataView views built over a returned buffer remain
 * valid after a subsequent allocator call**, reads and writes through
 * the old views land on the same underlying memory the new buffer
 * exposes. The `extendColumnStore` fast path uses this hint to skip the
 * snapshot+restore + view-rebuild work that's only necessary when the
 * memory actually moves.
 *
 * `isInPlace` does not promise the SAB *reference* stays
 * identical. `growableSabAllocator` happens to return the same SAB
 * instance every time (`SharedArrayBuffer.prototype.grow` resizes in
 * place). `wasmMemoryAllocator` on shared `WebAssembly.Memory`
 * returns a *new* SAB ref after `memory.grow()`, but old views built
 * over the previous ref keep working. V8 keeps the underlying linear
 * memory mapped at the same address. Verified empirically on Bun and V8:
 * writes via an old `Int32Array(old_ref, off, len)` after
 * `memory.grow()` are visible through a fresh view over the new ref,
 * and vice versa. Default allocator omits the marker
 * `growableSabAllocator` and `wasmMemoryAllocator` set it.
 */
export interface BufferAllocator {
	/** Returns a buffer of byteLength >= `bytes`. The historical name is
	 * "SAB", but the return is `ArrayBufferLike`. `growableSabAllocator` and
	 * `wasmMemoryAllocator` produce a `SharedArrayBuffer` (the SAB profile),
	 * while `heapArrayBufferAllocator` produces a plain fixed (non-resizable)
	 * `ArrayBuffer` reserved at the cap (the pure-TS heap profile, no
	 * cross-origin isolation required). The store layer treats the backing
	 * uniformly. Only the WASM or worker boundary narrows back to
	 * `SharedArrayBuffer`. */
	(bytes: number): ArrayBufferLike;
	// contract: MEMORY-1
	readonly isInPlace?: boolean;
	/**
	 * The allocator reserves the whole cap in one buffer at the first call, and
	 * the buffer never grows.
	 *
	 * Bytes that the store did not use yet are then still zero, so a new column
	 * region needs no clearing.
	 */
	readonly reservedAtCap?: boolean;
}

/**
 * The only allocator shape a **live `Store`** accepts. The engine makes
 * "a live Store is backed by an in-place allocator" a correctness invariant,
 * the flush loops hoist entity-index views across grows. This brand moves
 * that invariant from runtime convention to the type and construction boundary.
 * `growableSabAllocator`, `wasmMemoryAllocator` and `heapArrayBufferAllocator`
 * return it. `DEFAULT_SAB_ALLOCATOR` keeps the wide `BufferAllocator` type, so
 * it cannot typecheck where a live-Store backing is required. An allocator that
 * is not in-place stays valid for snapshot or test sizing only.
 *
 * The brand says nothing about *shared* against *heap* backing.
 * `heapArrayBufferAllocator`'s fixed `ArrayBuffer` is as in-place as a growable
 * SAB. It is reserved at the full cap up front and never moves, so grow and
 * extend relocate columns *within* it (`copyWithin`) rather than resizing the
 * buffer. Existing views stay valid, the same guarantee
 * `SharedArrayBuffer.prototype.grow` gives by resizing in place.
 */
export type InPlaceBufferAllocator = BufferAllocator & { readonly isInPlace: true };

export class StoreCapExceededError extends Error {
	constructor(
		message: string,
		public readonly requestedBytes: number,
		public readonly capBytes: number | null,
		options?: ErrorOptions
	) {
		super(message, options);
		this.name = "StoreCapExceededError";
	}
}

type ByteRanges = readonly (readonly [from: number, to: number])[];

type InternalAllocator = InPlaceBufferAllocator & {
	readonly limitBytes?: number;
	readonly foreignPages?: () => ByteRanges;
};

export function limitAllocator(
	inner: InPlaceBufferAllocator,
	limitBytes: number
): InPlaceBufferAllocator {
	const alloc = (bytes: number): ArrayBufferLike => {
		// contract: MEMORY-6
		if (bytes > limitBytes) {
			throw new StoreCapExceededError(
				`the world needs its backing to be ${bytes} bytes long, and the limit is ${limitBytes}`,
				bytes,
				limitBytes
			);
		}
		return inner(bytes);
	};
	const limited: InternalAllocator = Object.assign(alloc, {
		isInPlace: true as const,
		// contract: STORE-6
		reservedAtCap: inner.reservedAtCap === true,
		limitBytes,
		foreignPages: (inner as InternalAllocator).foreignPages
	});
	return limited;
}

export function allocatorLimit(allocator: BufferAllocator): number | null {
	return (allocator as InternalAllocator).limitBytes ?? null;
}

export function foreignPages(allocator: BufferAllocator): ByteRanges {
	return (allocator as InternalAllocator).foreignPages?.() ?? [];
}

/** Thrown when a **SAB-producing** allocator runs in an environment that
 * doesn't expose `SharedArrayBuffer`. The fix is environment-level (the host
 * must serve the page cross-origin isolated, or be a runtime like Bun that
 * exposes SAB unconditionally). Or choose the pure-TS heap profile
 * (`memory: { backing: "heap" }`, `heapArrayBufferAllocator`), which needs no SAB
 * and no cross-origin isolation. Lives on the allocator (not the store)
 * because the allocator is the only thing that constructs a SAB. */
export class SabUnavailableError extends Error {
	constructor() {
		super(
			"SharedArrayBuffer is not available in this runtime. " +
				"The chosen world backing is SAB-based and cannot start without it. " +
				"In browsers this requires cross-origin isolation: serve the page with " +
				"`Cross-Origin-Opener-Policy: same-origin` and " +
				"`Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`). " +
				'Alternatively choose the pure-TS heap profile (`memory: { backing: "heap" }`), ' +
				"which is backed by a plain ArrayBuffer and needs no SAB and no COOP+COEP. " +
				"In Bun or Node SAB is available unconditionally. If you see this there, the " +
				"runtime is older than expected, or the global was shadowed."
		);
		this.name = "SabUnavailableError";
	}
}

/**
 * Allocate a fresh `SharedArrayBuffer` per call. Prior buffers are
 * untouched and remain valid for as long as the caller holds references.
 * This is the default used by `createColumnStore` when no allocator is
 * provided. Throws `SabUnavailableError` in a runtime without SAB, the
 * availability check lives here (the SAB-producing seam), not in
 * `createColumnStore`, so a heap allocator never trips it.
 */
export const DEFAULT_SAB_ALLOCATOR: BufferAllocator = (bytes) => {
	// contract: MEMORY-7
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return new SharedArrayBuffer(bytes);
};

// contract: STORE-7
export const STORE_MAX_BYTE_OFFSET = 2 ** 31;

const WASM_PAGE_BYTES = 64 * 1024;

interface BufferStrategy {
	create(byteLength: number, maxByteLength: number): ArrayBufferLike;
	growTo(buffer: ArrayBufferLike, byteLength: number): void;
}

const LEAST_RESERVED_BYTES = 4 * 1024 * 1024;

// contract: MEMORY-4
function reserveMost(strategy: BufferStrategy): { buffer: ArrayBufferLike; maxBytes: number } {
	for (let maxBytes = STORE_MAX_BYTE_OFFSET; ; maxBytes /= 2) {
		try {
			return { buffer: strategy.create(0, maxBytes), maxBytes };
		} catch (error) {
			if (!(error instanceof RangeError) || maxBytes <= LEAST_RESERVED_BYTES) throw error;
		}
	}
}

function createSingleBufferAllocator(
	label: string,
	strategy: BufferStrategy,
	givenMaxBytes: number | undefined,
	reservedAtCap = false
): InPlaceBufferAllocator {
	if (givenMaxBytes !== undefined && (givenMaxBytes <= 0 || !Number.isInteger(givenMaxBytes))) {
		throw new Error(`${label}: maxBytes must be a positive integer (got ${givenMaxBytes})`);
	}
	const most = givenMaxBytes === undefined ? reserveMost(strategy) : null;
	const maxBytes = most?.maxBytes ?? givenMaxBytes!;
	let buffer: ArrayBufferLike | null = most?.buffer ?? null;
	const alloc = (bytes: number): ArrayBufferLike => {
		if (bytes > maxBytes) {
			// contract: MEMORY-5
			throw new StoreCapExceededError(
				`${label}: requested ${bytes} bytes exceeds the by-design ` +
					`maxBytes cap of ${maxBytes}. This is a hard ceiling with no ` +
					`grow-beyond-cap fallback. Reaching it signals runaway entity ` +
					`or column growth upstream, so diagnose that rather than ` +
					`raising the cap blindly.`,
				bytes,
				maxBytes
			);
		}
		if (buffer === null) {
			buffer = strategy.create(bytes, maxBytes);
			return buffer;
		}
		if (bytes > buffer.byteLength) {
			strategy.growTo(buffer, bytes);
		}
		return buffer;
	};
	Object.defineProperty(alloc, "isInPlace", { value: true, enumerable: true });
	// contract: STORE-6
	Object.defineProperty(alloc, "reservedAtCap", { value: reservedAtCap, enumerable: true });
	Object.defineProperty(alloc, "limitBytes", { value: maxBytes, enumerable: true });
	return alloc as InPlaceBufferAllocator;
}

/**
 * Allocator that backs the SAB by a single growable `SharedArrayBuffer`
 * (created with `{ maxByteLength: maxBytes }`). The first call allocates. A
 * later call grows the existing buffer and returns it.
 *
 * JavaScriptCore pays for the growth. It has no fast store path for a
 * TypedArray view over a growable `SharedArrayBuffer`. A column read costs what
 * a fixed buffer costs, but every column write costs far more. A system that
 * writes a column in a loop is thus much slower here than the same system on
 * the heap profile. The cost is per access and not per byte, so a small world
 * pays the same penalty as a large one. V8 shows no such difference at the time
 * of measurement. Safari and Bun are JavaScriptCore.
 *
 * Use `fixedSabAllocator` if you need a shared buffer and your code runs on
 * JavaScriptCore. It reserves the cap at construction and keeps the fast store
 * path on both engine families. It gives up the growth, and nothing else.
 *
 * The `isInPlace` marker is set so `extendColumnStore` knows it can
 * reuse the buffer rather than allocating fresh and copying data,
 * existing typed-array views built with explicit `(byteOffset, length)`
 * stay valid after `.grow()` in Bun + V8 (the underlying mapping extends
 * in place rather than relocating).
 *
 * Sizing: `maxBytes` is committed *virtual* memory, not resident ram,
 * physical pages fault in lazily as the SAB actually grows. A larger cap costs
 * more time per allocation than a smaller one, because V8 does per-byte
 * bookkeeping when it constructs the buffer. Without `maxBytes` the cap is what
 * a store can address, 2 GiB, or less when the runtime refuses that much.
 *
 * The cap is a hard ceiling, not a soft target, and exceeding it is intended
 * to be fatal. There is deliberately no grow-beyond-cap fallback or compaction
 * pass (see the loud note at the `bytes > maxBytes` throw above).
 *
 * Cited verification: a Bun runtime check
 * confirms `new Int32Array(buffer, off, len)` retains identical byteOffset,
 * length, and stored values after `.grow()`. DataView byteLength
 * auto-tracks the grown buffer.
 *
 * Used by the `extendColumnStore` fast path during lazy archetype
 * registration, keeps existing column views valid so
 * `refreshViews` is a no-op for old archetypes.
 */
export function growableSabAllocator(maxBytes?: number): InPlaceBufferAllocator {
	// contract: MEMORY-7
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return createSingleBufferAllocator(
		"growableSabAllocator",
		{
			create: (byteLength, maxByteLength) => {
				const SabCtor = SharedArrayBuffer as unknown as new (
					len: number,
					opts: { maxByteLength: number }
				) => SharedArrayBuffer;
				return new SabCtor(byteLength, { maxByteLength });
			},
			growTo: (buffer, byteLength) =>
				(buffer as unknown as { grow(n: number): void }).grow(byteLength)
		},
		maxBytes
	);
}

export function heapArrayBufferAllocator(maxBytes?: number): InPlaceBufferAllocator {
	return createSingleBufferAllocator(
		"heapArrayBufferAllocator",
		{
			// contract: MEMORY-3
			create: (_byteLength, maxByteLength) => new ArrayBuffer(maxByteLength),
			growTo: () => {
				throw new Error(
					"heapArrayBufferAllocator: the heap buffer is fixed at maxBytes and must " +
						"never grow. Relocate columns within the buffer instead of resizing it."
				);
			}
		},
		maxBytes,
		true
	);
}

/**
 * Allocator that backs the store by a single **fixed (non-growable)
 * `SharedArrayBuffer`** reserved at the full `maxBytes` cap up front. This is
 * the shared profile without the growth, and it exists for one measured
 * reason.
 *
 * Why fixed, not growable: JavaScriptCore has no fast store path for a
 * TypedArray view over a **growable** `SharedArrayBuffer`. A column read there
 * costs what a fixed buffer costs, but every column write costs far
 * more, so an iteration-bound system that updates a column is far slower on
 * JavaScriptCore than the same system on the heap profile. Safari and Bun are
 * JavaScriptCore. V8 shows no such difference at the time of measurement, so
 * this is one engine family paying and the other not. A fixed buffer restores
 * the fast store path on both.
 *
 * This is `heapArrayBufferAllocator` with a `SharedArrayBuffer` in place of the
 * `ArrayBuffer`, and it keeps every property the shared profile needs: the
 * buffer is shared, so a worker or a WASM module reads the same bytes, and it
 * never moves, so views built over it stay valid. Growth still works the way
 * the heap profile's does, the store relocates columns to the tail *within*
 * the reserved buffer.
 *
 * The trade: the cap is reserved at construction instead of growing into. That
 * is address space and not resident memory, the same as the heap profile's
 * reservation.
 */
export function fixedSabAllocator(maxBytes?: number): InPlaceBufferAllocator {
	// contract: MEMORY-7
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return createSingleBufferAllocator(
		"fixedSabAllocator",
		{
			// contract: MEMORY-3
			create: (_byteLength, maxByteLength) => new SharedArrayBuffer(maxByteLength),
			growTo: () => {
				throw new Error(
					"fixedSabAllocator: the buffer is fixed at maxBytes and must never grow. " +
						"Relocate columns within the buffer instead of resizing it."
				);
			}
		},
		maxBytes,
		true
	);
}

export function wasmMemoryAllocator(memory: WebAssembly.Memory): InPlaceBufferAllocator {
	if (!(memory.buffer instanceof SharedArrayBuffer)) {
		throw new Error(
			"wasmMemoryAllocator: WebAssembly.Memory must be constructed with `shared: true` " +
				"so its buffer is a SharedArrayBuffer"
		);
	}
	// contract: MEMORY-2
	const bufferAsSab = (): SharedArrayBuffer => memory.buffer as unknown as SharedArrayBuffer;
	const foreign: [from: number, to: number][] = [];
	let known = memory.buffer.byteLength;
	// contract: STORE-21
	const findForeign = (): ByteRanges => {
		const length = memory.buffer.byteLength;
		if (length > known) foreign.push([known, length]);
		known = length;
		return foreign;
	};
	const alloc = (bytes: number): SharedArrayBuffer => {
		findForeign();
		const current = known;
		if (bytes <= current) {
			return bufferAsSab();
		}
		const additionalPages = Math.ceil((bytes - current) / WASM_PAGE_BYTES);
		// contract: MEMORY-5
		const growFailed = (cause?: unknown): Error => {
			return new StoreCapExceededError(
				`wasmMemoryAllocator: memory.grow(${additionalPages}) failed ` +
					`(current=${current} bytes, requested=${bytes} bytes, maximum may be reached)`,
				bytes,
				null,
				{ cause }
			);
		};
		let result: number;
		try {
			result = memory.grow(additionalPages);
		} catch (cause) {
			throw growFailed(cause);
		}
		if (result === -1) {
			throw growFailed();
		}
		// contract: STORE-21
		known = memory.buffer.byteLength;
		return bufferAsSab();
	};
	const allocator: InternalAllocator = Object.assign(alloc, {
		isInPlace: true as const,
		foreignPages: findForeign
	});
	return allocator;
}
