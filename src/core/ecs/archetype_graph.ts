/***
 * ArchetypeGraph, archetype topology: mask → archetype resolution and creation,
 * add and remove edge caching, and the inverted component index.
 *
 * Owns the graph state (`archetypes`, the hash-bucketed mask map, the
 * monotonic id counter, `componentIndex`) and the topology operations over
 * it. What it does not own is the storage lifecycle. Three jobs stay on
 * `Store`, reached through the closure host: extending the SAB for a new
 * archetype's column region, materialising the `Archetype` object over the
 * live column store, and fanning a new archetype into registered queries.
 * `SnapshotService`'s mount seam splits storage from orchestration the same
 * way. The
 * graph never touches `_columnStore`.
 *
 * Hot-path notes: `get`, `resolveAdd` and `resolveRemove`
 * are called per structural op. Both resolve paths are edge-cache hits on
 * the steady state (one array index + one property read). `archetypes` and
 * `componentIndex` are exposed as the live arrays so Store's flush loops
 * can hoist them to locals once per flush, the graph is their sole writer,
 * and archetypes are never removed, so a hoisted reference stays valid.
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

/** What the graph needs from `Store`, closure-injected. `extendStore` and
 * `materialize` bind the storage lifecycle (SAB extend + column-store views
 * + grow handler) on the Store side. `fanIntoQueries` binds query-registry
 * state. All are creation-path only, never called on an edge-cache hit. */
export interface ArchetypeGraphHost {
	/** Component field metadata, indexed by ComponentID, for building a new
	 * archetype's column layouts. */
	readonly componentMetas: () => readonly ComponentMeta[];
	/** Row capacity for a new archetype's column region. */
	readonly initialCapacity: () => number;
	/** Extend the SAB with the new archetypes' column regions (one call for
	 * the whole batch, the bulk path's O(N²)→O(N) win). In the same step, make the
	 * room that `room` asks for in archetypes that exist, and `slots` entity slots. */
	readonly extendStore: (specs: ArchetypeSpec[], room?: readonly RowRoom[], slots?: number) => void;
	/** Materialise the `Archetype` over the live column store and attach the
	 * store's grow handler. */
	readonly materialize: (
		id: ArchetypeID,
		ownedMask: BitSet,
		layouts: ArchetypeColumnLayout[]
	) => Archetype;
	/** Push a newly-installed archetype into every registered query whose
	 * masks it satisfies. */
	readonly fanIntoQueries: (archetype: Archetype) => void;
}

/** `rows` more rows for `arch`. */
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

export function insertCanonical(list: Archetype[], archetype: Archetype): void {
	list.splice(
		canonicalPosition(list.length, (i) => list[i], archetype),
		0,
		archetype
	);
}

/** `capacity` doubled until it holds `rows`. */
export function doubledCapacity(capacity: number, rows: number): number {
	if (rows <= capacity) return capacity;
	let doubled = capacity > 0 ? capacity : 1;
	while (doubled < rows) doubled *= 2;
	return doubled;
}

export class ArchetypeGraph {
	/** All archetypes, indexed by `ArchetypeID` (ids are minted monotonically
	 * and never removed). Store's flush loops hoist this array to a local. */
	public readonly archetypes: Archetype[] = [];
	/** The same archetypes in canonical order, by component mask. An id records
	 * when an archetype appeared, and a rewind does not undo that, so everything
	 * a user can see follows this order. */
	public readonly ordered: Archetype[] = [];
	/** Inverted index: ComponentID → the ids of the archetypes that hold it, in
	 * canonical order. Indexed by component id. A new archetype replaces the
	 * bucket and never edits it, so a walk over one stays valid. */
	public readonly componentIndex: ArchetypeID[][] = [];
	// Hash-bucketed lookup: BitSet.hash() → ArchetypeID[] for deduplication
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

	/**
	 * Find or create an archetype for the given component mask.
	 * Also updates the componentIndex and pushes into matching registered queries.
	 *
	 * Hot single-mask path. The bulk batched variant, used by the prewarm
	 * pass at `ecs.startup()`, is `getOrCreateFromMasks`. See `ECS.startup()`
	 * for how it gets called and why.
	 */
	public getOrCreateFromMask(mask: BitSet): ArchetypeID {
		const hash = mask.hash();
		const existingId = this._lookup(mask, hash);
		if (existingId !== null) return existingId;

		const id = asArchetypeId(this.archetypes.length);
		const layouts = this._createLayouts(mask);

		// Extend the SAB to carry the new archetype's column region (Store-side
		// seam: existing archetypes' rows are carried forward and their stale
		// TypedArray views refreshed before any caller can touch them).
		this._host.extendStore([storeSpecFromLayouts(id, mask, layouts, this._host.initialCapacity())]);
		this._install(id, mask, layouts, hash);
		return id;
	}

	/**
	 * Bulk variant of `getOrCreateFromMask`, the archetype prewarm pass.
	 *
	 * Given a set of masks, creates Archetypes for the ones not already
	 * planted, in a single `extendColumnStore` call (instead of one per
	 * archetype). Single-mask creation is O(N) in archetypes-so-far, because
	 * the extend has to copy every existing archetype's live rows forward.
	 * N such calls compound to O(N²). Batching collapses the per-archetype
	 * setup-and-copy down to one pass, the per-startup cost goes from
	 * O(N²) to O(N) for in-tree systems whose archetype
	 * set is known at registration time via `spawns` + `transitions`.
	 *
	 * Masks already in the map are skipped. Returns the resolved
	 * `ArchetypeID` per input mask in input order, callers that don't need
	 * the ids can ignore the return value.
	 *
	 * `rows` is the room for new rows that the archetype of mask `i` needs, and
	 * `slots` the entity slots that the caller needs. The store makes all of it or
	 * nothing.
	 */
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

		// Pass 1: classify, existing vs. new. Existing get their id straight
		// from the lookup. New ones get a fresh id and queued specs.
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
			// Also skip duplicates within the input, the second occurrence
			// of an in-flight mask resolves to the first occurrence's id.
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

		// One extend covers every new archetype's column region, existing
		// rows get copied forward once, not once per new archetype.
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

	/** Hash-bucketed mask → ArchetypeID lookup. Null when the mask isn't planted. */
	private _lookup(mask: BitSet, hash: number): ArchetypeID | null {
		const bucket = this._archetypeMap.get(hash);
		if (bucket === undefined) return null;
		for (let i = 0; i < bucket.length; i++) {
			if (this.archetypes[bucket[i]].mask.equals(mask)) return bucket[i];
		}
		return null;
	}

	/** The columns `mask` gets here, or `null` when it names a component that is
	 * not registered. */
	public layoutsFor(mask: BitSet): ArchetypeColumnLayout[] | null {
		const metas = this._host.componentMetas();
		let known = true;
		mask.forEach((bit) => {
			if (metas[bit] === undefined) known = false;
		});
		return known ? this._createLayouts(mask) : null;
	}

	/** Walk the mask's set bits and resolve each non-tag component to its
	 * layout. Used by both single and bulk archetype-create paths. */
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

	/** Materialise the `Archetype` for `id` (via the host, which binds the
	 * live column store + grow handler), register in the archetype map +
	 * component index, and fan into any matching registered queries.
	 *
	 * Clones `mask` before storing, callers may pass scratch BitSets that
	 * they intend to reuse (e.g. the `addComponents` and `removeComponents`
	 * `_scratchTargetMask`). The Archetype and the archetypeMap bucket
	 * both keep references long-term, so the clone is required for
	 * correctness, and is the previously-implicit guarantee made by the
	 * mask-allocating callers (`copyWithSet`, `copyWithClear`, etc.). */
	private _install(
		id: ArchetypeID,
		mask: BitSet,
		layouts: ArchetypeColumnLayout[],
		hash: number
	): void {
		const ownedMask = mask.copy();
		const archetype = this._host.materialize(id, ownedMask, layouts);
		this.archetypes.push(archetype);
		bucketPush(this._archetypeMap, hash, id);

		// Update the inverted component index. Each bucket is a push-only array,
		// not a Set, because a (component, archetype) pair can be inserted here at
		// most once. There is nothing to dedup. Why it can never duplicate:
		//   1. A mask is a `BitSet`. `forEach` visits each component bit exactly
		//      once, so `id` is pushed once per component within this single call.
		//   2. `_install` is the sole writer of `componentIndex`, and runs
		//      exactly once per archetype id: its only callers
		//      (`getOrCreateFromMask` and `getOrCreateFromMasks`)
		//      mint the next id and pre-check
		//      `_lookup`, so an id is never re-installed.
		//   3. The multiplicity that does exist in the data model, a source with
		//      many relation targets, is held out of the mask, on the
		//      sparse and relation id spaces, precisely because a 128-bit
		//      mask cannot express a duplicate. So it never reaches this index.
		mask.forEach((bit) => {
			const bucket = this.componentIndex[bit as number] ?? [];
			const at = canonicalPosition(bucket.length, (i) => this.archetypes[bucket[i]], archetype);
			const next = bucket.slice();
			next.splice(at, 0, id);
			this.componentIndex[bit as number] = next;
		});
		insertCanonical(this.ordered, archetype);

		// Push new archetype into any registered query whose masks it satisfies
		// (a host seam, the store routes it to `QueryRegistry`). No epoch bump.
		// The new archetype is empty, so any cached
		// `_nonEmptyArchetypes` list is still correct (it skips empty entries
		// when it rebuilds). The first mutation that puts an entity into this
		// archetype will detect the 0→non-zero crossing and bump then. SAB
		// descriptor row_count is also already correct: it was initialised to
		// 0 by `extendColumnStore` at the same moment the arch joined.
		this._host.fanIntoQueries(archetype);
	}

	/** Resolve "add component_id to archetype_id" → target ArchetypeID. Caches the edge. */
	public resolveAdd(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		const current = this.get(archetypeId);
		if (current.mask.has(componentId as number)) return archetypeId;
		const edge = current.getEdge(componentId);
		if (edge?.add != null) return edge.add;
		const targetId = this.getOrCreateFromMask(current.mask.copyWithSet(componentId as number));
		this._cacheEdge(current, this.get(targetId), componentId);
		return targetId;
	}

	/** Resolve "remove component_id from archetype_id" → target ArchetypeID. Caches the edge. */
	public resolveRemove(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		const current = this.get(archetypeId);
		if (!current.mask.has(componentId as number)) return archetypeId;
		const edge = current.getEdge(componentId);
		if (edge?.remove != null) return edge.remove;
		const targetId = this.getOrCreateFromMask(current.mask.copyWithClear(componentId as number));
		this._cacheEdge(this.get(targetId), current, componentId);
		return targetId;
	}

	/** Cache a bidirectional add and remove edge between two archetypes. */
	private _cacheEdge(from: Archetype, to: Archetype, componentId: ComponentID): void {
		// from + component_id → to (add edge)
		const fromEdge: ArchetypeEdge = from.getEdge(componentId) ?? {
			add: null,
			remove: null,
			addMap: null,
			removeMap: null
		};
		fromEdge.add = to.id;
		fromEdge.addMap = createTransitionMap(from, to);
		from.setEdge(componentId, fromEdge);

		// to - component_id → from (remove edge)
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

/** Build a single `ArchetypeSpec` for the SAB shadow from an archetype's
 * heap-side layouts. Tag-only archetypes (no `layouts`) produce a spec
 * with `columns: []`, which `createColumnStore` and `extendColumnStore`
 * handle as a header-only descriptor (no column data region). The SAB
 * component mask is `COMPONENT_MASK_WORDS` 32-bit words copied from the
 * BitSet's first words. Components past bit `STORE_DESCRIPTOR_COMPONENT_LIMIT`
 * cannot be represented here, so `registerComponent` enforces that ceiling,
 * by the time any archetype is built, no component ID can exceed it, so the
 * copy below is lossless. The mask width matches the BitSet's
 * `INITIAL_WORD_COUNT`, so these words never come from a grown BitSet. */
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
