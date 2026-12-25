/**
 * BufferAllocator, pluggable buffer source for the SAB layer.
 *
 * The engine has historically allocated its SAB as a fresh
 * `new SharedArrayBuffer(totalBytes)` inside `createColumnStore`.
 * A WASM backend needs the SAB to optionally be backed by a
 * `WebAssembly.Memory.buffer` instead, so a compute backend can read and write the live
 * ECS columns through its own memory handle. This module abstracts the
 * "where does the buffer come from" decision behind a single function
 * type.
 *
 * Contract for every `BufferAllocator`:
 *   - Returns a `SharedArrayBuffer` of byteLength >= `bytes`.
 *   - May detach any prior buffer the implementation has handed out
 *     (e.g., `WebAssembly.Memory.grow` detaches existing typed-array
 *     views into the previous buffer). Callers must snapshot any data
 *     they need to preserve before invoking the allocator.
 *   - Returned buffers may be larger than `bytes` (e.g., wasm-memory
 *     rounds up to 64 KiB page boundaries). Callers must rely on the
 *     SAB header and descriptor for the canonical layout, not on
 *     `buffer.byteLength`.
 *
 * The default `DEFAULT_SAB_ALLOCATOR` does `new SharedArrayBuffer(bytes)`,
 * fast, allocation-per-call, prior buffers untouched. Production code
 * paths that don't care about wasm interop stay on this.
 *
 * `wasmMemoryAllocator(memory)` returns an allocator that grows the
 * given `WebAssembly.Memory` (in 64 KiB page increments) as needed and
 * returns its current buffer. Used by a host so the
 * engine's SAB is the module's own memory.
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

/**
 * Thrown when an allocator cannot satisfy a request because its by-design
 * byte ceiling is reached. The cap is a runaway-growth signal, not a limit to
 * paper over, so there is deliberately no grow-beyond-cap fallback.
 * Typed so `Store`'s grow handler can recognise the cap case and re-throw
 * with the caller's declared sizing intent attached without ever
 * catching-to-recover.
 */
export class StoreCapExceededError extends Error {
	constructor(
		message: string,
		public readonly requestedBytes: number,
		/** `null` when the ceiling isn't knowable from JS (a shared
		 * `WebAssembly.Memory` doesn't expose its `maximum`). */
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

/** Stops `inner` at `limitBytes`, counted from byte 0 of the backing. */
export function limitAllocator(
	inner: InPlaceBufferAllocator,
	limitBytes: number
): InPlaceBufferAllocator {
	const alloc = (bytes: number): ArrayBufferLike => {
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
		reservedAtCap: inner.reservedAtCap === true,
		limitBytes,
		foreignPages: (inner as InternalAllocator).foreignPages
	});
	return limited;
}

/** The byte ceiling that the allocator has, or `null` when it does not say. */
export function allocatorLimit(allocator: BufferAllocator): number | null {
	return (allocator as InternalAllocator).limitBytes ?? null;
}

/** The bytes of the backing that something else added. Only a `WebAssembly.Memory` can have them. */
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
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return new SharedArrayBuffer(bytes);
};

/** First byte offset the SAB layout math cannot represent: 2³¹.
 *
 * `alignUp` rounds with `& ~(align-1)`, and JS bitwise operators coerce
 * their operands to **signed** 32-bit integers (`ToInt32`). Once an offset
 * reaches 2³¹ the result wraps to a negative number (or, for some inputs, a
 * misaligned positive one), which then flows straight into
 * `new Uint8Array(buffer, byte_off, …)`, either a thrown `RangeError` deep in
 * the TypedArray ctor or, worse, a silently wrong view overlapping another
 * column. It is the default cap of a world, and the layout step guards it
 * explicitly, because a caller's own allocator can give more. */
export const STORE_MAX_BYTE_OFFSET = 2 ** 31;

/** WASM linear-memory page size. `memory.grow(n)` adds `n` of these. */
const WASM_PAGE_BYTES = 64 * 1024;

/** The buffer primitive a growable single-buffer allocator runs over.
 * `growableSabAllocator` and `heapArrayBufferAllocator` are the same
 * allocator, cap arithmetic, hard-ceiling semantics, `isInPlace`
 * reporting, differing only in these two operations. */
interface BufferStrategy {
	create(byteLength: number, maxByteLength: number): ArrayBufferLike;
	growTo(buffer: ArrayBufferLike, byteLength: number): void;
}

/** Below this a refusal means that the runtime has no memory left. */
const LEAST_RESERVED_BYTES = 4 * 1024 * 1024;

/** What a store can address, or as much of it as the runtime grants. Chrome gives all fixed
 * buffers of a page about 16 GiB together, and a phone can refuse one large buffer. */
function reserveMost(strategy: BufferStrategy): { buffer: ArrayBufferLike; maxBytes: number } {
	for (let maxBytes = STORE_MAX_BYTE_OFFSET; ; maxBytes /= 2) {
		try {
			return { buffer: strategy.create(0, maxBytes), maxBytes };
		} catch (error) {
			if (!(error instanceof RangeError) || maxBytes <= LEAST_RESERVED_BYTES) throw error;
		}
	}
}

/** One home for the single-buffer allocators: the first call allocates the
 * backing (a resizable SAB grown via `.grow()` for `growableSabAllocator`, a
 * fixed `ArrayBuffer` reserved at `maxBytes` for `heapArrayBufferAllocator`,
 * whose growTo never fires). A later in-cap call returns the same buffer. The cap
 * check, the hard-ceiling throw (deliberately no grow-beyond-cap
 * fallback), and the `isInPlace` marker live here exactly once. The public
 * wrappers contribute only the buffer primitive and any availability guard. */
function createSingleBufferAllocator(
	label: string,
	strategy: BufferStrategy,
	givenMaxBytes: number | undefined,
	/** True when `create` reserves the whole cap and `growTo` never fires. See
	 * `BufferAllocator.reservedAtCap`. */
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
			// By design: the cap is a hard ceiling, not a soft target. We do
			// not fall back to a fresh allocator or compact here. Reaching this
			// throw means something upstream creates entities without bound, or
			// `maxBytes` was set too low for an intentionally huge world. Treat
			// it as a fatal to diagnose, not a limit to route around.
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
	// `isInPlace` lets `extendColumnStore` detect the growable path.
	Object.defineProperty(alloc, "isInPlace", { value: true, enumerable: true });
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
	// Fail fast (at construction, not first grow) in a SAB-less runtime. This
	// allocator produces SharedArrayBuffers. The heap profile uses
	// `heapArrayBufferAllocator` instead and never reaches here. The guard
	// stays in this wrapper (not the shared core), availability is a property
	// of the buffer primitive, and only this one needs SAB.
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return createSingleBufferAllocator(
		"growableSabAllocator",
		{
			create: (byteLength, maxByteLength) => {
				// boundary: `SharedArrayBuffer` constructor with `{ maxByteLength }`
				// is in the ES2024 spec and supported by Bun + V8, but the lib types
				// for ES2022 (this project) only declare the 1-arg overload.
				// Cast the constructor here so the rest of the layer stays
				// strictly typed.
				const SabCtor = SharedArrayBuffer as unknown as new (
					len: number,
					opts: { maxByteLength: number }
				) => SharedArrayBuffer;
				return new SabCtor(byteLength, { maxByteLength });
			},
			// boundary: SharedArrayBuffer.grow is in the spec but not in all
			// lib types. Widen here so the rest of the layer doesn't need to.
			growTo: (buffer, byteLength) =>
				(buffer as unknown as { grow(n: number): void }).grow(byteLength)
		},
		maxBytes
	);
}

/**
 * Allocator that backs the store by a single **fixed (non-resizable) plain
 * `ArrayBuffer`** reserved at the full `maxBytes` cap up front. This is the
 * pure-TS **heap profile**, the oecs default: no `SharedArrayBuffer`,
 * hence no cross-origin isolation
 * (COOP and COEP) requirement, and no worker or WASM transfer (single-process worlds
 * only).
 *
 * Why fixed, not resizable (the 0.5.3 iteration-perf fix): V8 has no fast
 * element-access path for TypedArray views over a **resizable or growable**
 * `ArrayBuffer`, because each `col[i]` reads the mutable length again. Thus a
 * loop over a column is much slower than the same loop over a fixed buffer.
 * Version 0.3.x gave each column its own fixed buffer. The change in 0.5.0 to
 * one resizable arena made every iteration-bound system slower, and it gave no
 * signal. A fixed buffer restores the fast path.
 *
 * How growth still works in place: the cap is reserved as one fixed buffer at
 * construction. A resizable buffer was originally chosen so `.resize()` could
 * grow in place without moving views. A fixed buffer never moves either, the
 * store's grow and extend relocate columns to the tail *within* this buffer
 * (`copyWithin`), so the buffer object and every existing view stay valid.
 * `isInPlace: true` therefore still holds, and the
 * entity-index-hoist-across-grow invariant is preserved. The store keys its
 * tail cursor off the header `capacity` (the logical high-water), not
 * `buffer.byteLength`, which is now always `maxBytes` (the same decoupling the
 * wasm page-rounded allocator already relied on).
 *
 *   - Memory cost is unchanged: a fixed `ArrayBuffer(maxBytes)` faults pages in
 *     lazily (untouched pages cost no RSS), exactly like the resizable buffer's
 *     `maxByteLength` reservation. A large reservation on a small world stays
 *     small in resident memory, the same as the old resizable buffer.
 *   - same default cap and hard-ceiling semantics: a request past `maxBytes`
 *     throws `StoreCapExceededError`, runaway growth signal, not a limit to
 *     route around.
 *
 * Why a non-shared buffer suffices: `Atomics` live only on the cross-thread
 * command, event and action rings, never on the core store path, so a single-process
 * world needs no sharing. `stateHash` determinism works here too. FNV1a over
 * column bytes is backing-agnostic.
 */
export function heapArrayBufferAllocator(maxBytes?: number): InPlaceBufferAllocator {
	return createSingleBufferAllocator(
		"heapArrayBufferAllocator",
		{
			// Reserve the whole cap as one fixed buffer. `byteLength` (the current
			// need) is ignored: the buffer never resizes, so it must be born at the
			// ceiling. Lazy page-faulting keeps RSS proportional to real use.
			create: (_byteLength, maxByteLength) => new ArrayBuffer(maxByteLength),
			// Unreachable: the buffer is created at `maxByteLength`, so
			// `createSingleBufferAllocator`'s `bytes > buffer.byteLength` guard never fires
			// (a byte count past the cap throws first). A fixed `ArrayBuffer` has no
			// `.resize()`. Assert loudly rather than attempt one, in case the guard
			// logic ever changes.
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
	if (typeof SharedArrayBuffer === "undefined") throw new SabUnavailableError();
	return createSingleBufferAllocator(
		"fixedSabAllocator",
		{
			// Reserve the whole cap as one fixed buffer, as the heap allocator
			// does. `byteLength` (the current need) is ignored: the buffer never
			// grows, so it must be born at the ceiling.
			create: (_byteLength, maxByteLength) => new SharedArrayBuffer(maxByteLength),
			// Unreachable for the same reason as the heap allocator's: the buffer
			// is created at the cap, and a request past the cap throws first.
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

/**
 * Allocator that backs the SAB by `memory.buffer`, i.e. makes the engine's
 * live SAB *be* a WASM module's `WebAssembly.Memory`. Grows the memory in
 * 64 KiB page increments when `bytes` exceeds the current buffer.
 *
 * This backing is growable by nature. A shared `WebAssembly.Memory` gives a
 * growable `SharedArrayBuffer` and can give nothing else. That looks like the
 * shape `growableSabAllocator` warns about, and it is not. A probe measured a
 * column write through a shared `WebAssembly.Memory` against the growable
 * `SharedArrayBuffer` on JavaScriptCore and found no such cost. A WASM-backed
 * world costs what the heap profile costs on every runtime tested, so
 * `fixedSabAllocator` is no remedy here and none is needed.
 *
 * `memory: { backing: { wasm: { memory } } }` makes this allocator. It is opt-in,
 * because a world without a WASM module needs no `WebAssembly.Memory`.
 *
 * After `memory.grow()` on a *shared* memory, `memory.buffer` returns a
 * new `SharedArrayBuffer` reference, but **TypedArrays and DataViews
 * built over the previous reference remain valid**. V8 keeps the
 * underlying linear memory mapped at the same address, so reads and
 * writes through old views land on the same bytes the new buffer
 * exposes. This is why `isInPlace: true` is safe here (verified
 * empirically against Bun + V8): the SAB layer's fast path can carry
 * forward existing column views across an `extend` without paying for
 * snapshot+restore. Old DataViews' `byteLength` is frozen at the
 * pre-grow size, so callers needing to write past that boundary must
 * construct a fresh DataView over the post-grow buffer (the SAB-layer
 * extend path does this).
 *
 * Throws if `memory` was not constructed with `shared: true`, the SAB
 * contract requires `SharedArrayBuffer`-backed memory. Throws a contextual
 * error if a needed grow fails (cap reached or host refusal): the JS API's
 * `memory.grow` throws a RangeError on cap overrun rather than returning the
 * core wasm instruction's `-1`, and both are normalised into that error. The
 * caller should construct memory with a `maximum` large enough for the
 * workload's worst-case capacity.
 */
export function wasmMemoryAllocator(memory: WebAssembly.Memory): InPlaceBufferAllocator {
	// Validate once at construction. `WebAssembly.Memory.prototype.buffer`
	// is typed `ArrayBuffer` in the lib, but a memory constructed with
	// `shared: true` returns a `SharedArrayBuffer` at runtime. The
	// instanceof here pins the contract at the boundary. Later reads
	// inside the closure use the same buffer (or its post-grow
	// successor, which is also SAB-backed for shared memory).
	if (!(memory.buffer instanceof SharedArrayBuffer)) {
		throw new Error(
			"wasmMemoryAllocator: WebAssembly.Memory must be constructed with `shared: true` " +
				"so its buffer is a SharedArrayBuffer"
		);
	}
	// boundary: WebAssembly.Memory FFI. `memory.buffer` types as `ArrayBuffer`
	// but is a `SharedArrayBuffer` at runtime (validated above). The cast is
	// localised here so the rest of the SAB layer is SAB-only.
	const bufferAsSab = (): SharedArrayBuffer => memory.buffer as unknown as SharedArrayBuffer;
	// A module can call `memory.grow` itself, and the pages it adds are its own.
	const foreign: [from: number, to: number][] = [];
	let known = memory.buffer.byteLength;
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
		const growFailed = (cause?: unknown): Error => {
			// The JS API doesn't expose the Memory's `maximum`, so the cap is
			// reported as unknowable (`null`), the caller declared it at
			// `new WebAssembly.Memory({ maximum })` time.
			return new StoreCapExceededError(
				`wasmMemoryAllocator: memory.grow(${additionalPages}) failed ` +
					`(current=${current} bytes, requested=${bytes} bytes, maximum may be reached)`,
				bytes,
				null,
				{ cause }
			);
		};
		// The WebAssembly *JS API* (`WebAssembly.Memory.prototype.grow`) throws
		// a RangeError when the grow would exceed `maximum`. It does not return
		// -1. The -1 sentinel is the core wasm `memory.grow` *instruction*'s
		// failure signal, not the JS API's. Normalise both into the allocator's
		// contextual diagnostic (which names current and requested bytes) so callers
		// get the same actionable error regardless of how the host signals it,
		// rather than leaking a raw RangeError past this boundary.
		let result: number;
		try {
			result = memory.grow(additionalPages);
		} catch (cause) {
			throw growFailed(cause);
		}
		if (result === -1) {
			throw growFailed();
		}
		known = memory.buffer.byteLength;
		return bufferAsSab();
	};
	// Shared `WebAssembly.Memory` keeps the underlying linear memory
	// mapped at the same address across `memory.grow()`, old views over
	// the previous `memory.buffer` ref read and write the same bytes the new
	// ref exposes. The SAB layer's `isInPlace` fast path relies on
	// exactly that property (views survive grow), so set the marker.
	// Closing this missed fast path removed a large mutation tax.
	const allocator: InternalAllocator = Object.assign(alloc, {
		isInPlace: true as const,
		foreignPages: findForeign
	});
	return allocator;
}
