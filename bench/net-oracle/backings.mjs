/**
 * Every place where a caller can put a world, for the layers of the limits and of the
 * pools. It uses the public options only.
 *
 * A place knows its limit in bytes, counted from byte 0. Memory of the caller is full of a
 * pattern before the world gets it. So a place also knows whether the world changed a byte
 * below its store base or past its limit.
 */
import { differ } from "./entities.mjs";

export const PAGE = 65536;
export const FIRST_FREE = 65536;
/** The most bytes that a store can use. An offset of the store is a signed 32-bit number. */
export const MOST_BYTES = 2 ** 31;
const FILL = 0xa5;
const TAKEN = 0x5a;
const CHUNK = 2 ** 20;

const filled = (buffer, from = 0) => new Uint8Array(buffer, from).fill(FILL);

/** The bytes of a caller that the world must leave alone. They are the ones below its store
 * base, the ones past its limit, and the pages that something else added to the memory. A
 * module of the oracle writes the bytes below `own` itself. */
class Outside {
	constructor(bytes, base, limit, own = 0) {
		this.bytes = bytes;
		this.own = own;
		this.base = base;
		this.limit = limit;
		this.start = bytes().byteLength;
		this.taken = [];
	}

	/** The end of the last page that something else added. */
	get top() {
		return this.taken.at(-1)?.to ?? 0;
	}

	/** Add pages, as the code of a module does with its own `memory.grow`. A memory with less
	 * room gives half of them, or half of that, and a full one gives none. */
	take(store, pages) {
		const from = store.buffer.byteLength;
		for (; pages > 0; pages >>= 1) {
			try {
				store.grow(pages);
				break;
			} catch {
				// The next try asks for less.
			}
		}
		if (pages === 0) return false;
		const to = from + pages * PAGE;
		new Uint8Array(store.buffer, from, to - from).fill(TAKEN);
		this.taken.push({ from, to });
		return true;
	}

	/** What the byte at `at` holds when nobody wrote it, and where that ends. A page that
	 * the world added has zeros. */
	untouched(at) {
		if (at < this.start) return { byte: FILL, to: this.start };
		for (const { from, to } of this.taken) {
			if (at < from) return { byte: 0, to: from };
			if (at < to) return { byte: TAKEN, to };
		}
		return { byte: 0, to: Infinity };
	}

	/** The first byte that changed from `from` to `to`, or -1. */
	changed(from, to) {
		const buffer = this.bytes();
		for (let at = from; at < to;) {
			const { byte, to: end } = this.untouched(at);
			const size = Math.min(to, end, at + CHUNK) - at;
			const got = Buffer.from(buffer, at, size);
			if (!got.equals(SAME[byte].subarray(0, size))) return at + got.findIndex((b) => b !== byte);
			at += size;
		}
		return -1;
	}

	check() {
		const size = this.bytes().byteLength;
		const below = this.changed(Math.min(this.own, size), Math.min(this.base, size));
		if (below >= 0) {
			differ(
				"bytes below its store base",
				`the world changed byte ${below} of the caller's memory, below its store base of ${this.base}`
			);
		}
		for (const { from, to } of this.taken) {
			const at = this.changed(from, to);
			if (at < 0) continue;
			differ(
				"pages that something else added",
				`the world changed byte ${at} of the caller's memory, in pages that something else added at ${from}`
			);
		}
		const past = this.changed(this.limit, size);
		if (past >= 0) {
			differ(
				"bytes past its limit",
				`the world changed byte ${past} of the caller's memory, past its limit of ${this.limit}`
			);
		}
	}
}

const SAME = Object.fromEntries([0, FILL, TAKEN].map((byte) => [byte, Buffer.alloc(CHUNK, byte)]));

/** A wasm memory grows by whole pages, so its last page can end past the limit. */
const pagesOf = (limit) => Math.ceil(limit / PAGE);

/** Each place takes `limit`. The ones on memory of a caller also take `extra`, the pages
 * that the caller has past the limit from the start, and `first`, the pages of a memory
 * that grows. `base` is the store base of a world that gives none. */
export const PLACES = {
	heap: { base: 0, open: (lib, { limit }) => ({ memory: { maxBytes: limit } }) },
	shared: {
		base: 0,
		open: (lib, { limit }) => ({ memory: { backing: "shared", maxBytes: limit } })
	},
	fixedSabAllocator: {
		base: 0,
		open: (lib, { limit }) => ({
			memory: { backing: { allocator: lib.fixedSabAllocator(limit) } }
		})
	},
	growableSabAllocator: {
		base: 0,
		open: (lib, { limit }) => ({
			memory: { backing: { allocator: lib.growableSabAllocator(limit) } }
		})
	},
	"engine wasm": {
		pages: true,
		base: FIRST_FREE,
		open(lib, { limit, first = 1 }) {
			const maximumPages = pagesOf(limit);
			const wasm = { initialPages: Math.min(first, maximumPages), maximumPages };
			return { memory: { backing: { wasm } } };
		}
	},
	"own wasm with no maxBytes": {
		pages: true,
		base: FIRST_FREE,
		open(lib, { limit }) {
			const pages = pagesOf(limit);
			const store = new WebAssembly.Memory({ initial: 1, maximum: pages, shared: true });
			filled(store.buffer);
			return {
				store,
				bytes: () => store.buffer,
				memory: { backing: { wasm: { memory: store } } }
			};
		}
	},
	"own wasm": {
		pages: true,
		given: true,
		base: FIRST_FREE,
		open(lib, { limit, extra, first = 1 }) {
			const pages = pagesOf(limit);
			const store = new WebAssembly.Memory({
				initial: extra > 0 ? pages + extra : Math.min(first, Math.floor(limit / PAGE)),
				maximum: pages + 512,
				shared: true
			});
			filled(store.buffer);
			const memory = { backing: { wasm: { memory: store } }, maxBytes: limit };
			return { store, bytes: () => store.buffer, memory };
		}
	},
	"own allocator": {
		given: true,
		reserved: "by the caller",
		base: 0,
		open(lib, { limit, extra }) {
			const store = new SharedArrayBuffer(limit + Math.max(extra, 4) * PAGE);
			filled(store);
			const allocator = Object.assign(() => store, { isInPlace: true, reservedAtCap: true });
			const memory = { backing: { allocator }, maxBytes: limit };
			return { store, bytes: () => store, memory };
		}
	},
	"fixedSabAllocator with maxBytes": {
		given: true,
		reserved: "by the allocator",
		base: 0,
		open(lib, { limit, extra }) {
			const allocator = lib.fixedSabAllocator(limit + Math.max(extra, 4) * PAGE);
			const memory = { backing: { allocator }, maxBytes: limit };
			return { memory };
		}
	},
	"growableSabAllocator with maxBytes": {
		given: true,
		base: 0,
		open(lib, { limit, extra }) {
			const allocator = lib.growableSabAllocator(limit + Math.max(extra, 4) * PAGE);
			const memory = { backing: { allocator }, maxBytes: limit };
			return { memory };
		}
	},
	wasmMemoryAllocator: {
		pages: true,
		given: true,
		base: FIRST_FREE,
		needs: "wasmMemoryAllocator",
		open(lib, { limit, extra }) {
			const pages = pagesOf(limit);
			const store = new WebAssembly.Memory({
				initial: extra > 0 ? pages + extra : 1,
				maximum: pages + 512,
				shared: true
			});
			filled(store.buffer);
			const allocator = lib.wasmMemoryAllocator(store);
			const memory = { backing: { allocator }, maxBytes: limit };
			return { store, bytes: () => store.buffer, memory };
		}
	}
};

/** Whether this build has the place. A later version can drop an allocator. */
export const hasPlace = (lib, name) =>
	PLACES[name].needs === undefined || lib[PLACES[name].needs] !== undefined;

export function openPlace(lib, name, options) {
	const kind = PLACES[name];
	const { limit } = options;
	const base = options.omitBase === false ? options.base : kind.base;
	const made = kind.open(lib, { extra: 0, ...options });
	if (options.omitBase === false) made.memory.storeBase = base;
	const start = made.bytes?.().byteLength ?? 0;
	const most = kind.pages ? pagesOf(limit) * PAGE : limit;
	// Without `maxBytes` a world can use the whole last page of its memory.
	const top = kind.given ? limit : most;
	let outside = made.bytes === undefined ? null : new Outside(made.bytes, base, top, options.own);
	return {
		name,
		limit,
		memory: made.memory,
		store: made.store,
		/** Whether something else has added pages to the memory. */
		get taken() {
			return outside !== null && outside.taken.length > 0;
		},
		/** The pages that something else added, as `[from, to]` in bytes. */
		get foreign() {
			return (outside?.taken ?? []).map(({ from, to }) => [from, to]);
		},
		/** The largest free piece of memory behind the last column of a store, up to the limit.
		 * A slot index that grew is among the columns. Before the first column nobody outside of
		 * the store knows where it can put one. */
		room({ columnStore, _store: { _entityArchetypes, _entityRows } }) {
			const columns = [...columnStore.archetypes.values()].flatMap((arch) => arch.columnsInOrder);
			if (columns.length === 0) return 0;
			const views = [...columns.map(({ view }) => view), _entityArchetypes, _entityRows];
			let end = Math.max(...views.map((view) => view.byteOffset + view.byteLength));
			let free = 0;
			for (const { from, to } of outside?.taken ?? []) {
				free = Math.max(free, Math.min(from, top) - end);
				end = Math.max(end, to);
			}
			return Math.max(free, top - end);
		},
		/** Let something else than the world add pages. A full memory takes none. */
		take(pages, ecs) {
			const store = made.store ?? ecs.wasmMemory;
			if (!(store instanceof WebAssembly.Memory)) return false;
			// The caller has no byte of a memory that the engine makes, until it adds some.
			outside ??= new Outside(() => store.buffer, 0, Infinity);
			return outside.take(store, pages);
		},
		check(ecs) {
			outside?.check();
			if (ecs === null || kind.reserved === "by the caller") return;
			const { buffer } = ecs.columnStore;
			if (kind.reserved === "by the allocator") {
				const tail = Buffer.from(buffer, limit);
				if (!tail.equals(Buffer.alloc(tail.length))) {
					const at = limit + tail.findIndex((b) => b !== 0);
					differ(
						"bytes past its limit",
						`the world changed byte ${at}, past its limit of ${limit}`
					);
				}
			} else if (buffer.byteLength > Math.max(most, start, outside?.top ?? 0)) {
				differ(
					"the limit",
					`the store grew to ${buffer.byteLength} bytes, past its limit of ${limit}`
				);
			}
		}
	};
}

/** Most tries of a world to reserve memory. After them the runtime gives no bytes at all, so a
 * world that asks for ever gets an error. */
const MOST_TRIES = 10_000;

/** Run `call` in a runtime that refuses each buffer of more than `most` bytes, as a phone does.
 * `call` gets a function that tells how many buffers the runtime refused. */
export function inRuntime(most, call) {
	const real = { ArrayBuffer, SharedArrayBuffer };
	let refused = 0;
	const construct = (target, [length, options]) => {
		const size = Math.max(Number(length) || 0, options?.maxByteLength ?? 0);
		if (size <= most) return new target(length, options);
		if (++refused > MOST_TRIES) return new target(0);
		throw new RangeError("Array buffer allocation failed");
	};
	for (const [name, target] of Object.entries(real)) {
		globalThis[name] = new Proxy(target, { construct });
	}
	try {
		return call(() => refused);
	} finally {
		Object.assign(globalThis, real);
	}
}
