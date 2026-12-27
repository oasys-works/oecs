/**
 * Worlds whose store moves as a whole in the middle of a step.
 *
 * The store describes each archetype in a table of a fixed size. When the table has no room
 * for one more, the engine lays out the whole store again, and each view of the old one is
 * out of date. A step that goes on with such a view loses what it writes. This is rare in a
 * random history, because the table has room for hundreds of archetypes. So `fillTable`
 * leaves room for a few, and the next steps of the history make the rest.
 *
 * `wear` retires all but a few entity slots of a world. So the slot index grows while a few
 * entities live, and then it is among the columns and moves with them.
 */
const PARTS = 12;
const TAGS = 5;
const COLUMN_BYTES = 16;
const HEADER_BYTES = 52;
/** More than the bytes that describe one archetype of a history. */
export const MOST_TABLE_BYTES = 1024;

const SCHEMAS = Array.from({ length: PARTS }, (_, k) =>
	Object.fromEntries(Array.from({ length: 2 ** k }, (__, i) => [`f${i}`, "u8"]))
);

/** Each world of a history registers the same components, also one that never moves. */
export function registerFill(ecs) {
	return {
		parts: SCHEMAS.map((schema, k) => ecs.registerComponent(schema, { name: `Fill${k}` })),
		tags: Array.from({ length: TAGS }, (_, k) =>
			ecs.registerComponent({}, { name: `FillTag${k}` })
		),
		times: 0
	};
}

/** The bytes that the table still has for new archetypes. */
export const tableRoom = ({ columnStore }) =>
	columnStore._regionBytes - columnStore._usedDescriptorBytes;

/** The size of the table, which changes when the store moves as a whole, and whether the slot
 * index is behind it, among the columns. */
export function layoutOf({ columnStore, _store: store }) {
	const table = columnStore._regionBytes;
	const index = store._entityAllocator.generations.byteOffset;
	return { table, out: index > columnStore.storeBase + columnStore.header.layoutDescriptorOff };
}

/** Where a compiled module finds the table and the counts in it, as the header of the ABI says. */
const ABI = {
	archetypes: 16,
	table: 20,
	rows: 20,
	columns: 28,
	enabled: 32,
	first: 40,
	column: 16
};

/** The rows and the enabled rows of each archetype with a column, as a compiled module reads
 * them. An archetype without rows is left out. */
export function countsOf({ columnStore }) {
	const { buffer, storeBase, archetypes } = columnStore;
	const view = new DataView(buffer, storeBase);
	const read = (at) => view.getUint32(at, true);
	const out = [];
	let at = read(ABI.table);
	for (let i = 0; i < archetypes.size; i++) {
		const columns = read(at + ABI.columns);
		const counts = [read(at + ABI.rows), read(at + ABI.enabled)];
		if (columns > 0 && counts.some((n) => n > 0)) out.push(counts.join(" "));
		at += ABI.first + columns * ABI.column;
	}
	return out;
}

/** The bytes of each part that the store uses: its header, the archetypes in the table, the slot
 * index, and every column. The room between them is free, and it can hold old columns. */
export function liveBytes({ columnStore, _store: store }) {
	const { buffer, storeBase, header } = columnStore;
	const table = storeBase + header.layoutDescriptorOff;
	const parts = [new Uint8Array(buffer, storeBase, HEADER_BYTES)];
	parts.push(new Uint8Array(buffer, table, columnStore._usedDescriptorBytes));
	parts.push(store._entityAllocator.generations, store._entityArchetypes, store._entityRows);
	for (const { columnsInOrder } of columnStore.archetypes.values()) {
		for (const { view } of columnsInOrder) parts.push(view);
	}
	return Buffer.concat(
		parts.map((view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
	);
}

export const INDEX_MOVED = "a slot index that moved from among the columns";

/** What happened to the store in one step, as names for the counters of a family. */
export function movesOf(before, after, step) {
	if (before.table === after.table) return [];
	return [`a store that moved in ${step}`, ...(before.out ? [INDEX_MOVED] : [])];
}

/** Make one archetype that leaves about `left` bytes in the table. It takes no entity. */
export function fillTable(ecs, fill, left) {
	const columns = Math.floor((tableRoom(ecs) - left - 64) / COLUMN_BYTES);
	if (!(columns > 0)) return;
	const time = fill.times++;
	const parts = fill.parts.filter((_, k) => (Math.min(columns, 2 ** PARTS - 1) >> k) & 1);
	ecs.template(...parts.map((def) => def({})), ...fill.tags.filter((_, k) => (time >> k) & 1));
}

const WORN = new WeakMap();

/** The slots of a world for at most 2048 entities, and how many of them stay good. */
const SLOTS = 4096;
const GOOD = 6;

/** Use up the slots of `ecs`, which has no entity yet. The first world of a kind does the
 * work, and the others load its save. Without `grown`,
 * the slot index grows only when more than `GOOD` entities live. */
export function wear(lib, kind, ecs, grown = true) {
	kind += grown;
	const known = WORN.get(lib) ?? new Map();
	WORN.set(lib, known);
	if (!known.has(kind)) {
		const template = ecs.template();
		const good = ecs.spawnMany(template, GOOD);
		const slots = ecs._store._entityAllocator;
		const half = (SLOTS - GOOD) / 2;
		do for (const id of ecs.spawnMany(template, half)) ecs.despawn(id);
		while (slots._freeIndices.length + SLOTS - slots.highWater >= half);
		if (slots.generations.length !== SLOTS) throw new Error("the slot index grew too early");
		if (grown) for (const id of ecs.spawnMany(template, half)) ecs.despawn(id);
		for (const id of good) ecs.despawn(id);
		known.set(kind, ecs.snapshots.capture());
	}
	ecs.snapshots.restore(known.get(kind));
}
