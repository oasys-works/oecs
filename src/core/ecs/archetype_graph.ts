/**
 * Archetype graph. The archetypes of a world, the steps between them when a
 * component is added or removed, and the archetypes that hold each component.
 *
 * `Store` owns one. It makes the memory and the `Archetype` objects, and puts a
 * new archetype into the queries, through the host interface below.
 */

import { BitSet, type TypedArrayTag } from "../../type_primitives";
import {
	Archetype,
	asArchetypeId,
	createTransitionMap,
	type ArchetypeColumnLayout,
	type ArchetypeEdge,
	type ArchetypeID
} from "./archetype";
import type { ComponentID } from "./component";
import type { ComponentMeta } from "./store_types";
import { ECS_ERROR, ECSError } from "./utils/error";
import { bucketPush } from "./utils/arrays";
import {
	COMPONENT_MASK_WORDS,
	TYPED_ARRAY_TAG_TO_TYPE_TAG,
	type ArchetypeSpec,
	type ColumnSpec
} from "../store";
import { DEV } from "../../dev_flag";

export interface ArchetypeGraphHost {
	readonly componentMetas: () => readonly ComponentMeta[];
	readonly initialCapacity: () => number;
	readonly extendStore: (specs: ArchetypeSpec[], room?: readonly RowRoom[], slots?: number) => void;
	readonly materialize: (
		id: ArchetypeID,
		ownedMask: BitSet,
		layouts: ArchetypeColumnLayout[]
	) => Archetype;
	readonly fanIntoQueries: (archetype: Archetype) => void;
}

export interface RowRoom {
	readonly arch: Archetype;
	readonly rows: number;
}

function canonicalPosition(
	length: number,
	at: (index: number) => Archetype,
	archetype: Archetype
): number {
	let low = 0;
	let high = length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const order = at(middle).mask.compare(archetype.mask);
		if (DEV && order === 0) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_INDEX_INVARIANT,
				`archetype ${archetype.id as number} holds the same components as archetype ${at(middle).id as number}`
			);
		}
		if (order < 0) low = middle + 1;
		else high = middle;
	}
	return low;
}

// contract: ARCH-1
export function insertCanonical(list: Archetype[], archetype: Archetype): void {
	list.splice(
		canonicalPosition(list.length, (i) => list[i], archetype),
		0,
		archetype
	);
}

export function doubledCapacity(capacity: number, rows: number): number {
	if (rows <= capacity) return capacity;
	let doubled = capacity > 0 ? capacity : 1;
	while (doubled < rows) doubled *= 2;
	return doubled;
}

export class ArchetypeGraph {
	// contract: ARCH-2
	public readonly archetypes: Archetype[] = [];
	// contract: ARCH-1
	public readonly ordered: Archetype[] = [];
	// contract: ARCH-1, ARCH-3
	public readonly componentIndex: ArchetypeID[][] = [];
	private readonly _archetypeMap: Map<number, ArchetypeID[]> = new Map();

	private readonly _host: ArchetypeGraphHost;

	constructor(host: ArchetypeGraphHost) {
		this._host = host;
	}

	public get(id: ArchetypeID): Archetype {
		if (DEV) {
			if (id < 0 || id >= this.archetypes.length) {
				throw new ECSError(ECS_ERROR.ARCHETYPE_NOT_FOUND, `Archetype with ID ${id} not found`);
			}
		}
		return this.archetypes[id];
	}

	public getOrCreateFromMask(mask: BitSet): ArchetypeID {
		const hash = mask.hash();
		const existingId = this._lookup(mask, hash);
		if (existingId !== null) return existingId;

		const id = asArchetypeId(this.archetypes.length);
		const layouts = this._createLayouts(mask);

		// contract: ARCH-5
		this._host.extendStore([storeSpecFromLayouts(id, mask, layouts, this._host.initialCapacity())]);
		this._install(id, mask, layouts, hash);
		return id;
	}

	public getOrCreateFromMasks(
		masks: readonly BitSet[],
		rows?: (i: number, arch: Archetype | null) => number,
		slots = 0
	): ArchetypeID[] {
		const out: ArchetypeID[] = new Array(masks.length);
		const newMasks: BitSet[] = [];
		const newHashes: number[] = [];
		const newLayouts: ArchetypeColumnLayout[][] = [];
		const newIds: ArchetypeID[] = [];
		const outIndices: number[] = [];
		const room: RowRoom[] = [];

		for (let i = 0; i < masks.length; i++) {
			const mask = masks[i];
			const hash = mask.hash();
			const found = this._lookup(mask, hash);
			if (found !== null) {
				out[i] = found;
				const arch = this.archetypes[found];
				if (rows !== undefined) room.push({ arch, rows: rows(i, arch) });
				continue;
			}
			let dup = false;
			for (let j = 0; j < newMasks.length; j++) {
				if (newHashes[j] === hash && newMasks[j].equals(mask)) {
					out[i] = newIds[j];
					dup = true;
					break;
				}
			}
			if (dup) continue;

			const id = asArchetypeId(this.archetypes.length + newMasks.length);
			newMasks.push(mask);
			newHashes.push(hash);
			newLayouts.push(this._createLayouts(mask));
			newIds.push(id);
			out[i] = id;
			outIndices.push(i);
		}

		if (newMasks.length === 0 && room.length === 0 && slots === 0) return out;

		const newSpecs: ArchetypeSpec[] = new Array(newMasks.length);
		const initial = this._host.initialCapacity();
		for (let i = 0; i < newMasks.length; i++) {
			const needed = newLayouts[i].length > 0 ? (rows?.(outIndices[i], null) ?? 0) : 0;
			newSpecs[i] = storeSpecFromLayouts(
				newIds[i],
				newMasks[i],
				newLayouts[i],
				doubledCapacity(initial, needed)
			);
		}

		// contract: ARCH-5
		this._host.extendStore(newSpecs, room, slots);
		for (let i = 0; i < newMasks.length; i++) {
			this._install(newIds[i], newMasks[i], newLayouts[i], newHashes[i]);
		}
		return out;
	}

	public has(mask: BitSet): boolean {
		return this.find(mask) !== null;
	}

	public find(mask: BitSet): Archetype | null {
		const id = this._lookup(mask, mask.hash());
		return id === null ? null : this.archetypes[id];
	}

	private _lookup(mask: BitSet, hash: number): ArchetypeID | null {
		const bucket = this._archetypeMap.get(hash);
		if (bucket === undefined) return null;
		for (let i = 0; i < bucket.length; i++) {
			if (this.archetypes[bucket[i]].mask.equals(mask)) return bucket[i];
		}
		return null;
	}

	public layoutsFor(mask: BitSet): ArchetypeColumnLayout[] | null {
		const metas = this._host.componentMetas();
		let known = true;
		mask.forEach((bit) => {
			if (metas[bit] === undefined) known = false;
		});
		return known ? this._createLayouts(mask) : null;
	}

	// contract: ARCH-6
	private _createLayouts(mask: BitSet): ArchetypeColumnLayout[] {
		const layouts: ArchetypeColumnLayout[] = [];
		const metas = this._host.componentMetas();
		mask.forEach((bit) => {
			const compId = bit as ComponentID;
			const meta = metas[compId as number];
			if (meta && meta.fieldNames.length > 0) {
				layouts.push({
					componentId: compId,
					fieldNames: meta.fieldNames,
					fieldIndex: meta.fieldIndex,
					fieldTypes: meta.fieldTypes,
					fieldGid: meta.fieldGid
				});
			}
		});
		return layouts;
	}

	private _install(
		id: ArchetypeID,
		mask: BitSet,
		layouts: ArchetypeColumnLayout[],
		hash: number
	): void {
		// contract: ARCH-4
		const ownedMask = mask.copy();
		const archetype = this._host.materialize(id, ownedMask, layouts);
		this.archetypes.push(archetype);
		bucketPush(this._archetypeMap, hash, id);

		mask.forEach((bit) => {
			const bucket = this.componentIndex[bit as number] ?? [];
			// contract: ARCH-1, ARCH-3
			const at = canonicalPosition(bucket.length, (i) => this.archetypes[bucket[i]], archetype);
			const next = bucket.slice();
			next.splice(at, 0, id);
			this.componentIndex[bit as number] = next;
		});
		insertCanonical(this.ordered, archetype);

		this._host.fanIntoQueries(archetype);
	}

	public resolveAdd(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		const current = this.get(archetypeId);
		if (current.mask.has(componentId as number)) return archetypeId;
		const edge = current.getEdge(componentId);
		if (edge?.add != null) return edge.add;
		const targetId = this.getOrCreateFromMask(current.mask.copyWithSet(componentId as number));
		this._cacheEdge(current, this.get(targetId), componentId);
		return targetId;
	}

	public resolveRemove(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		const current = this.get(archetypeId);
		if (!current.mask.has(componentId as number)) return archetypeId;
		const edge = current.getEdge(componentId);
		if (edge?.remove != null) return edge.remove;
		const targetId = this.getOrCreateFromMask(current.mask.copyWithClear(componentId as number));
		this._cacheEdge(this.get(targetId), current, componentId);
		return targetId;
	}

	// contract: ARCH-2
	private _cacheEdge(from: Archetype, to: Archetype, componentId: ComponentID): void {
		const fromEdge: ArchetypeEdge = from.getEdge(componentId) ?? {
			add: null,
			remove: null,
			addMap: null,
			removeMap: null
		};
		fromEdge.add = to.id;
		fromEdge.addMap = createTransitionMap(from, to);
		from.setEdge(componentId, fromEdge);

		const toEdge: ArchetypeEdge = to.getEdge(componentId) ?? {
			add: null,
			remove: null,
			addMap: null,
			removeMap: null
		};
		toEdge.remove = from.id;
		toEdge.removeMap = createTransitionMap(to, from);
		to.setEdge(componentId, toEdge);
	}
}

// contract: ARCH-6
function storeSpecFromLayouts(
	archetypeId: ArchetypeID,
	mask: BitSet,
	layouts: ArchetypeColumnLayout[],
	rowCapacity: number
): ArchetypeSpec {
	const columns: ColumnSpec[] = [];
	for (let i = 0; i < layouts.length; i++) {
		const layout = layouts[i];
		const types: TypedArrayTag[] = layout.fieldTypes;
		for (let j = 0; j < types.length; j++) {
			columns.push({
				componentId: layout.componentId as number,
				fieldId: j,
				typeTag: TYPED_ARRAY_TAG_TO_TYPE_TAG[types[j]]
			});
		}
	}
	// contract: COMP-4
	const words = mask.words;
	const componentMask: number[] = new Array(COMPONENT_MASK_WORDS);
	for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
		componentMask[w] = (words[w] ?? 0) >>> 0;
	}
	return {
		archetypeId: archetypeId as number,
		componentMask,
		rowCapacity,
		columns
	};
}
