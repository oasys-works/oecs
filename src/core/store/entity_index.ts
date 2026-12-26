/**
 * Entity index. The table in the shared store that finds the archetype and the
 * row of an entity.
 *
 * `../ecs/store.ts` writes the archetypes and rows, and
 * `../ecs/entity_allocator.ts` writes the generations. A compiled module reads
 * the same table.
 *
 *   length u32 | capacity u32 | limit u32 | pad u32
 *   generations i32[capacity] | archetypes i32[capacity] | rows i32[capacity]
 */

export const ENTITY_INDEX_HEADER_BYTES = 16;

export const ENTITY_INDEX_BYTES_PER_SLOT = 12;

// contract: STORE-2
export const ENTITY_INDEX_HEADER_OFFSETS = {
	length: 0,
	capacity: 4,
	limit: 8
} as const;

export const ENTITY_INDEX_DEFAULT_CAPACITY = 1 << 20;

export function entityIndexRegionBytes(capacity: number): number {
	if (capacity < 0 || !Number.isInteger(capacity)) {
		throw new EntityIndexError(
			`entity index capacity must be a non-negative integer (got ${capacity})`
		);
	}
	return ENTITY_INDEX_HEADER_BYTES + capacity * ENTITY_INDEX_BYTES_PER_SLOT;
}

export function entityIndexGenerationsOff(regionOff: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES;
}

export function entityIndexArchetypesOff(regionOff: number, capacity: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES + capacity * 4;
}

export function entityIndexRowsOff(regionOff: number, capacity: number): number {
	return regionOff + ENTITY_INDEX_HEADER_BYTES + capacity * 8;
}

export class EntityIndexError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EntityIndexError";
	}
}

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

export function entityIndexLength(view: DataView, regionOff: number): number {
	return view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.length, true);
}

export function entityIndexCapacity(view: DataView, regionOff: number): number {
	return view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.capacity, true);
}

// contract: ENTITY-8
export function entityIndexLimit(view: DataView, regionOff: number): number {
	return (
		view.getUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.limit, true) ||
		entityIndexCapacity(view, regionOff)
	);
}

// contract: ENTITY-6
export function setEntityIndexLength(view: DataView, regionOff: number, length: number): void {
	view.setUint32(regionOff + ENTITY_INDEX_HEADER_OFFSETS.length, length, true);
}

export function createEntityIndexViews(
	buffer: ArrayBufferLike,
	regionOff: number,
	capacity: number
): {
	readonly generations: Int32Array;
	readonly archetypes: Int32Array;
	readonly rows: Int32Array;
} {
	return {
		generations: new Int32Array(buffer, entityIndexGenerationsOff(regionOff), capacity),
		archetypes: new Int32Array(buffer, entityIndexArchetypesOff(regionOff, capacity), capacity),
		rows: new Int32Array(buffer, entityIndexRowsOff(regionOff, capacity), capacity)
	};
}
