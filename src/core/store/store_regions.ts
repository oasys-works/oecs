/**
 * Store regions. The list of the rings and the entity index, in the order of their
 * places behind the header.
 *
 * Each entry knows how to size, start and measure its region. `column_store.ts`
 * makes the regions with the list, and `layout_ops.ts` carries them through a move.
 */

import { COMMAND_RING_HEADER_OFFSETS, commandRingBytes, initCommandRing } from "./command_ring";
import {
	ENTITY_INDEX_HEADER_OFFSETS,
	entityIndexRegionBytes,
	initEntityIndexRegion
} from "./entity_index";
import { EVENT_RING_HEADER_OFFSETS, eventRingBytes, initEventRing } from "./event_ring";
import { ACTION_RING_HEADER_OFFSETS, actionRingBytes, initActionRing } from "./action_ring";
import type { ColumnStore, CreateColumnStoreOptions } from "./column_store";
import { STORE_HEADER_OFFSETS } from "./header";
import { readHeaderRegionTable } from "./region_table";

export type StoreRegionOffsetField =
	| "command_ring_off"
	| "entity_index_off"
	| "event_ring_off"
	| "action_ring_off";

export type MutableColumnStoreOptions = {
	-readonly [K in keyof CreateColumnStoreOptions]: CreateColumnStoreOptions[K];
};

export interface MechanismRegionSpec {
	readonly name: string;
	readonly headerOff: StoreRegionOffsetField;
	readonly sizeFromOptions: (options: CreateColumnStoreOptions) => number;
	readonly init: (view: DataView, off: number, options: CreateColumnStoreOptions) => void;
	readonly regionBytes: (view: DataView, off: number) => number;
	readonly readOptions: (view: DataView, off: number, out: MutableColumnStoreOptions) => void;
}

// contract: STORE-17
export const STORE_PREFIX_REGIONS: readonly MechanismRegionSpec[] = [
	{
		name: "command_ring",
		headerOff: "command_ring_off",
		sizeFromOptions: (o) =>
			o.commandRingCapacitySlots !== undefined ? commandRingBytes(o.commandRingCapacitySlots) : 0,
		init: (view, off, o) => initCommandRing(view, off, o.commandRingCapacitySlots!),
		regionBytes: (view, off) =>
			commandRingBytes(view.getUint32(off + COMMAND_RING_HEADER_OFFSETS.capacity_slots, true)),
		readOptions: (view, off, out) => {
			out.commandRingCapacitySlots = view.getUint32(
				off + COMMAND_RING_HEADER_OFFSETS.capacity_slots,
				true
			);
		}
	},
	{
		name: "entity_index",
		headerOff: "entity_index_off",
		sizeFromOptions: (o) =>
			o.entityIndexCapacity !== undefined ? entityIndexRegionBytes(o.entityIndexCapacity) : 0,
		init: (view, off, o) => initEntityIndexRegion(view, off, o.entityIndexCapacity!),
		regionBytes: (view, off) =>
			entityIndexRegionBytes(view.getUint32(off + ENTITY_INDEX_HEADER_OFFSETS.capacity, true)),
		readOptions: (view, off, out) => {
			out.entityIndexCapacity = view.getUint32(off + ENTITY_INDEX_HEADER_OFFSETS.capacity, true);
		}
	},
	{
		name: "event_ring",
		headerOff: "event_ring_off",
		sizeFromOptions: (o) =>
			o.eventRingCapacitySlots !== undefined ? eventRingBytes(o.eventRingCapacitySlots) : 0,
		init: (view, off, o) => initEventRing(view, off, o.eventRingCapacitySlots!),
		regionBytes: (view, off) =>
			eventRingBytes(view.getUint32(off + EVENT_RING_HEADER_OFFSETS.capacity_slots, true)),
		readOptions: (view, off, out) => {
			out.eventRingCapacitySlots = view.getUint32(
				off + EVENT_RING_HEADER_OFFSETS.capacity_slots,
				true
			);
		}
	},
	{
		name: "action_ring",
		headerOff: "action_ring_off",
		sizeFromOptions: (o) =>
			o.actionRingCapacitySlots !== undefined ? actionRingBytes(o.actionRingCapacitySlots) : 0,
		init: (view, off, o) => initActionRing(view, off, o.actionRingCapacitySlots!),
		regionBytes: (view, off) =>
			actionRingBytes(view.getUint32(off + ACTION_RING_HEADER_OFFSETS.capacity_slots, true)),
		readOptions: (view, off, out) => {
			out.actionRingCapacitySlots = view.getUint32(
				off + ACTION_RING_HEADER_OFFSETS.capacity_slots,
				true
			);
		}
	}
];

export function storeRegionBytes(
	store: Pick<ColumnStore, "buffer" | "view" | "storeBase">
): Uint8Array[] {
	const { buffer, view, storeBase } = store;
	const out: Uint8Array[] = [];
	for (const region of STORE_PREFIX_REGIONS) {
		if (region.name === "entity_index") continue;
		const off = view.getUint32(STORE_HEADER_OFFSETS[region.headerOff], true);
		// contract: STORE-1
		if (off !== 0) out.push(new Uint8Array(buffer, storeBase + off, region.regionBytes(view, off)));
	}
	for (const { byteOffset, byteLength } of readHeaderRegionTable(view))
		out.push(new Uint8Array(buffer, storeBase + byteOffset, byteLength));
	return out;
}
