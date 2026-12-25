/**
 * Entity-index SAB region, `EntityID` → `(archetype_id, row, generation)`
 * lookup table shared with a compute backend.
 *
 * Every hot fixed-update system that resolves an `EntityID`
 * held in a column (a component field that points at another
 * entity, and through it at that entity's columns) has to do
 * `entityId → archetype + row` translation. A WASM-into-TS callback
 * during a tick is forbidden, so the lookup
 * tables must live in shared memory.
 *
 * Layout:
 *
 *   [ length:    u32 ]   high-water index (count of slots ever issued)
 *   [ capacity:  u32 ]   backing-array length (slots × 1, not bytes)
 *   [ limit:     u32 ]   the most live entities, 0 when it equals `capacity`
 *   [ _pad1:     u32 ]   ───
 *   [ generations[capacity]: i32 ]
 *   [ archetypes[capacity]:  i32 ]
 *   [ rows[capacity]:        i32 ]
 *
 * Sentinels:
 *   - `generations[i] = 0` for never-used slots, and INITIAL_GENERATION on
 *     the first use. Generation grows by 1 on every destroy.
 *     A free slot holds `~next`, the complement of its next generation, so
 *     it is negative and agrees with no id. An `EntityID`'s generation
 *     field matches `generations[index]` iff it's still alive.
 *   - `archetypes[i] = -1` (UNASSIGNED) when the slot hasn't been placed
 *     into an archetype, or when the entity is destroyed.
 *   - `rows[i]      = -1` (`UNASSIGNED`) on a destroy, or when not placed.
 *   - `rows[i]      = -2` (`UNPLACED_DISABLED`) when not placed and disabled.
 *
 * Field width: i32 (signed) on the TS side so `-1` round-trips through
 * `Int32Array` without unsigned coercion. A module reads i32 too. The bit
 * pattern is identical to u32 `0xFFFFFFFF` for the `UNASSIGNED` case, and
 * for a valid archetype id (bounded by `MAX_INDEX`) the sign bit
 * is never set, so signed and unsigned interpretation agree.
 *
 * Region placement: between command ring and descriptor region so the
 * offset is stable across descriptor growth and column-region growth (same
 * property the command ring gets). When retired slots push `length` past
 * `capacity`, `growEntityIndex` moves the region to the tail and republishes
 * `entity_index_off`.
 *
 * A module reads the region with the symmetric reader: the header first,
 * then the two i32 arrays it names.
 */

/** Fixed bytes of the region header (length, capacity, two pad u32s for
 * 16-byte alignment of the i32 arrays that follow). */
export const ENTITY_INDEX_HEADER_BYTES = 16;

/** Bytes per slot: three i32 columns. */
export const ENTITY_INDEX_BYTES_PER_SLOT = 12;

/** Byte offsets within the region header. Locked by the
 * `entity_index.test.ts` golden bytes. Any change here is a
 * `SIM_ABI_VERSION` bump. */
export const ENTITY_INDEX_HEADER_OFFSETS = {
	length: 0,
	capacity: 4,
	// Was padding. A region of an older version reads 0 here.
	limit: 8
	// 12..16: pad to 16-byte alignment so the i32 arrays start aligned.
} as const;

/** Default initial slot count when the engine creates a Store. It is
 * `MAX_INDEX + 1`, the whole `EntityID` 20-bit index range (see `entity.ts`),
 * so the region pre-sizes to the entire addressable entity space and
 * `createEntity` can never run out under the default. That reservation is
 * virtual memory only. Physical pages allocate lazily, through an OS page
 * fault on first touch, so a small workload keeps a small resident footprint
 * whatever the reservation is.
 *
 * A caller can pass a smaller `CreateColumnStoreOptions.entityIndexCapacity`
 * for a tighter reservation. On-demand growth through `growColumnStore` would
 * let the default drop. */
export const ENTITY_INDEX_DEFAULT_CAPACITY = 1 << 20;

/** Total region bytes for `capacity` slots: header + 3 i32 columns. */
export function entityIndexRegionBytes(capacity: number): number {
	if (capacity < 0 || !Number.isInteger(capacity)) {
		throw new EntityIndexError(
			`entity index capacity must be a non-negative integer (got ${capacity})`
		);
	}
	return ENTITY_INDEX_HEADER_BYTES + capacity * ENTITY_INDEX_BYTES_PER_SLOT;
}

/** Byte offset of the generations column within the region. */
export function entityIndexGenerationsOff(regionOff: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES;
}

/** Byte offset of the archetype-id column. */
export function entityIndexArchetypesOff(regionOff: number, capacity: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES + capacity * 4;
}

/** Byte offset of the row column. */
export function entityIndexRowsOff(regionOff: number, capacity: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES + capacity * 8;
}

export class EntityIndexError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EntityIndexError";
	}
}

/** Initialise the region header at `regionOff`. Sets `length=0` and
 * `capacity=<arg>`. The i32 arrays past the header are left untouched
 * (callers normally allocate the region on a fresh, zero-initialised
 * SAB. Generation 0 marks a never-used slot, archetype and row
 * sentinels of 0 are caught by `length=0` so no read reaches them). */
export function initEntityIndexRegion(view: DataView, regionOff: number, capacity: number): void {
	if (capacity < 0 || !Number.isInteger(capacity)) {
		throw new EntityIndexError(
			`entity index capacity must be a non-negative integer (got ${capacity})`
		);
	}
	view.setUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.length, 0, true);
	view.setUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.capacity, capacity, true);
	view.setUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.limit, 0, true);
}

/** Copy the index at `from` in `source` into the fresh region at `to` in `view`, which can
 * have more slots. */
export function copyEntityIndex(view: DataView, to: number, source: DataView, from: number): void {
	const length = entityIndexLength(source, from);
	const [capacity, oldCapacity] = [
		entityIndexCapacity(view, to),
		entityIndexCapacity(source, from)
	];
	setEntityIndexLength(view, to, length);
	view.setUint32(to + ENTITY_INDEX_HEADER_OFFSETS.limit, entityIndexLimit(source, from), true);
	const target = new Uint8Array(view.buffer, view.byteOffset);
	const copy = (at: number, old: number): void =>
		target.set(new Uint8Array(source.buffer, source.byteOffset + old, length * 4), at);
	copy(entityIndexGenerationsOff(to), entityIndexGenerationsOff(from));
	copy(entityIndexArchetypesOff(to, capacity), entityIndexArchetypesOff(from, oldCapacity));
	copy(entityIndexRowsOff(to, capacity), entityIndexRowsOff(from, oldCapacity));
}

/** Read the region's current length (high-water index, ≤ capacity). */
export function entityIndexLength(view: DataView, regionOff: number): number {
	return view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.length, true);
}

/** Read the region's current capacity (backing-array length). */
export function entityIndexCapacity(view: DataView, regionOff: number): number {
	return view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.capacity, true);
}

/** Read the most entities that can be alive at one time. */
export function entityIndexLimit(view: DataView, regionOff: number): number {
	return (
		view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.limit, true) ||
		entityIndexCapacity(view, regionOff)
	);
}

/** Update the region's length (called from the engine's Store on every
 * entity allocation that pushes `entityHighWater` past its previous
 * value). */
export function setEntityIndexLength(view: DataView, regionOff: number, length: number): void {
	view.setUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.length, length, true);
}

/** Materialise the three Int32Array views over the region's column data
 * for use by the engine's Store. The views live as long as the
 * SharedArrayBuffer hasn't been reallocated, refresh on `view_stamp`
 * bump (the engine's `_onBufferResized` callback).
 *
 * Three separate views (not a single struct-of-arrays object) because
 * the engine's hot paths benefit from each being a direct typed-array
 * read. V8 specialises `arr[i] = v` aggressively for typed arrays. */
export function createEntityIndexViews(
	buffer: ArrayBufferLike,
	regionOff: number,
	capacity: number
): {
	readonly generations: Int32Array;
	readonly archetypes: Int32Array;
	readonly rows: Int32Array;
} {
	// boundary: TypedArray interop. The region was sized to fit
	// `capacity` slots × 3 i32 columns. The SAB is the source of truth.
	return {
		generations: new Int32Array(buffer, entityIndexGenerationsOff(regionOff), capacity),
		archetypes: new Int32Array(buffer, entityIndexArchetypesOff(regionOff, capacity), capacity),
		rows: new Int32Array(buffer, entityIndexRowsOff(regionOff, capacity), capacity)
	};
}
