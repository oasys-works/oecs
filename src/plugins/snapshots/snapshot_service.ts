/***
 * SnapshotService, world snapshot and resume orchestration.
 *
 * Owns the serialization, framing, and fail-closed validation of the
 * determinism-gated snapshot surface: the sparse and relation section
 * (`snapshotSparse` and `restoreSparse`), and the full-world capture and mount
 * (`snapshot` and `restore`). The `DETERMINISM_DISABLED` gate stays
 * on `Store`'s public delegations. This service assumes the gate
 * already passed.
 *
 * Boundary: the service reaches other state only
 * through explicit snapshot seams,
 *   - `EntityAllocator` exposes its own snapshot interface
 *     (`snapshotFreeIndices`, `setHighWater` and `restoreHostState`), passed
 *     in whole as the per-collaborator seam
 *   - live-world mutations that belong to the Store (new archetypes, cache
 *     invalidation) stay as Store-owned closures on `SnapshotHost`, so the
 *     service never assigns Store fields.
 */

import type { EntityID } from "../../core/ecs/entity";
import { createEntityId } from "../../core/ecs/entity";
import type { EntityAllocator } from "../../core/ecs/entity_allocator";
import {
	snapshotSparseStores,
	restoreSparseStores,
	assertSparseStores,
	SparseRestoreError
} from "../../core/ecs/sparse_store";
import type {
	ArchetypeRowState,
	HostState,
	SnapshotHooks,
	SnapshotHost
} from "../../core/ecs/snapshot";
import { assertRelations, snapshotRelations, restoreRelations } from "../relations/relation_store";
import { columnStoreBytesView } from "../../core/store";
import { UNASSIGNED } from "../../core/ecs/utils/constants";
import type { StorageProvider } from "../../core/ecs/storage_provider";
import {
	ECSRestoreError,
	frameWorldSnapshot,
	parseHostState,
	parseStorageSections,
	serializeHostState,
	serializeStorageSections,
	unframeWorldSnapshot,
	type StorageSection
} from "./resume";
import { readSavedRows, type SavedRows } from "./dense_rows";
import { parseSavedEvents, serializeSavedEvents } from "./saved_events";
import { parseVisitOrder, serializeVisitOrder, type VisitOrder } from "./visit_order";

/** A `snapshotSparse` buffer that passed its checks, split into its parts. */
interface CheckedSparse {
	readonly sparse: Uint8Array;
	readonly relations: Uint8Array;
	/** The member indices of each sparse store. */
	readonly members: readonly Uint32Array[];
}

const GENERATION_BYTES = 4;

/** Part a `snapshotSparse` buffer into its two sections and the generation of
 * each member. An older buffer has no generations. */
function splitGenerations(bytes: Uint8Array): {
	sections: Uint8Array;
	generations: DataView | null;
} {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = bytes.byteLength < 8 ? 0 : 8 + view.getUint32(0, true) + view.getUint32(4, true);
	if (end === 0 || end >= bytes.byteLength) return { sections: bytes, generations: null };
	return {
		sections: bytes.subarray(0, end),
		generations: new DataView(bytes.buffer, bytes.byteOffset + end, bytes.byteLength - end)
	};
}

export class SnapshotService implements SnapshotHooks {
	private readonly _host: SnapshotHost;
	/** The allocator is its own snapshot seam: a free-list copy on
	 * capture, `setHighWater` and `restoreHostState` on mount. */
	private readonly _allocator: EntityAllocator;

	constructor(host: SnapshotHost, allocator: EntityAllocator) {
		this._host = host;
		this._allocator = allocator;
	}

	/** Serialize the sparse stores **and** relation side data to a self-contained
	 * byte buffer, the sparse half of a world snapshot (the dense half is the
	 * SAB snapshot). Two framed sections: the sparse stores (`snapshotSparseStores`,
	 * where the exclusive relation targets and the multi membership ride) followed
	 * by the relation side data (`snapshotRelations`, multi forward target
	 * sets, which live outside the sparse store). Both are written in canonical
	 * entity-index order, so two worlds with identical contents inserted in
	 * different orders snapshot byte-for-byte the same. The reverse index
	 * is derived and never serialized, `restoreSparse` rebuilds it. */
	public snapshotSparse(): Uint8Array {
		const sections = this._sparseSections();
		const stores = this._host.sparseStores();
		const gens = this._host.generations();
		const count = stores.reduce((sum, store) => sum + store.size, 0);
		const out = new Uint8Array(sections.length + count * GENERATION_BYTES);
		out.set(sections);
		const view = new DataView(out.buffer);
		let at = sections.length;
		for (const store of stores) {
			for (const index of store.canonicalIndices()) {
				view.setUint32(at, gens[index], true);
				at += GENERATION_BYTES;
			}
		}
		return out;
	}

	private _sparseSections(): Uint8Array {
		const sparse = snapshotSparseStores(this._host.sparseStores());
		const rel = snapshotRelations(this._host.relationStores());
		// Frame: u32 sparseLen, u32 relLen, then the two sections back to back.
		const out = new Uint8Array(8 + sparse.length + rel.length);
		const view = new DataView(out.buffer);
		view.setUint32(0, sparse.length, true);
		view.setUint32(4, rel.length, true);
		out.set(sparse, 8);
		out.set(rel, 8 + sparse.length);
		return out;
	}

	/** Repopulate the sparse stores from `snapshotSparse` bytes, replacing all
	 * current sparse data (full-equality round-trip of membership and data), then
	 * rebuild every relation's derived side indices: multi forward sets from the
	 * relation section, and the reverse index for both cardinalities (exclusive
	 * from the newly restored sparse target field, multi from the rebuilt forward
	 * sets). The sparse components and relations must already be registered in
	 * the same order, restore carries data, not the registration (which is
	 * code). Throws `SparseRestoreError` if the snapshot's shape, field identity,
	 * entity-index bounds, or frame length don't validate, before any store
	 * changes. */
	public restoreSparse(bytes: Uint8Array): void {
		const { sections, generations } = splitGenerations(bytes);
		const checked = this._checkSparse(sections);
		this._checkMembersAlive(checked.members, generations);
		this._applySparse(checked, null);
	}

	/** The bytes hold entity slots. A slot whose entity is gone would hand its
	 * data to the next entity there. */
	private _checkMembersAlive(members: readonly Uint32Array[], saved: DataView | null): void {
		const count = members.reduce((sum, list) => sum + list.length, 0);
		if (saved !== null && saved.byteLength !== count * GENERATION_BYTES) {
			throw new SparseRestoreError(
				`sparse snapshot frame mismatch: ${count} members need ${count * GENERATION_BYTES} generation bytes, have ${saved.byteLength}`
			);
		}
		const gens = this._host.generations();
		const archetypes = this._host.entityArchetypes();
		let at = 0;
		for (let s = 0; s < members.length; s++) {
			for (const index of members[s]) {
				const alive = index < this._allocator.highWater && archetypes[index] !== UNASSIGNED;
				const same = saved === null || saved.getUint32(at, true) === gens[index];
				at += GENERATION_BYTES;
				if (alive && same) continue;
				throw new SparseRestoreError(
					`sparse store ${s} holds data for entity slot ${index}, and that entity is gone. ` +
						`Restore the whole world with restore(capture()), or restore before the entity is despawned`
				);
			}
		}
	}

	private _applySparse(checked: CheckedSparse, order: VisitOrder | null): void {
		const stores = this._host.sparseStores();
		restoreSparseStores(stores, checked.sparse);
		if (order !== null)
			for (let s = 0; s < stores.length; s++) stores[s].orderMembers(order.members[s]);
		this._rebuildRelationIndices(checked.relations, order);
	}

	/** Rebuild every relation's derived side indices after the sparse stores have
	 * been restored. `restoreRelations` resets all relations, rebuilds the multi
	 * forward sets and their reverse edges from `relBytes`, and validates shape.
	 * The exclusive reverse index can't be carried in the bytes (it's derivable),
	 * so it's rebuilt here from the backing sparse store: every member row holds
	 * `(source index → target EntityID)`, which is exactly one reverse edge. */
	private _rebuildRelationIndices(relBytes: Uint8Array, order: VisitOrder | null): void {
		const gens = this._host.generations();
		const createId = (idx: number): EntityID => createEntityId(idx, gens[idx]);
		const rels = this._host.relationStores();
		restoreRelations(rels, relBytes, createId);
		// Exclusive relations rebuild their reverse index from the newly restored
		// sparse target field. Multi relations already rebuilt theirs alongside the
		// forward sets in `restoreRelations`. The cardinality split is virtual.
		for (let r = 0; r < rels.length; r++) {
			rels[r].rebuildReverse(createId);
			if (order !== null) rels[r].applySourceOrder(order.sources[r]);
			rels[r].dropDeadTargets(this._host.isAlive);
		}
	}

	/** Capture the full live world to one self-contained byte buffer that
	 * `restore` can load back into a live, ticking world. Six
	 * sections (see `resume.ts`): the dense SAB column bytes, the sparse and
	 * relation bytes, the host-side bookkeeping the SAB omits, the plugin
	 * stores, the visit order, and the waiting events. */
	public snapshot(): Uint8Array {
		// Keep the dense descriptors self-consistent for any bare dense reader.
		// The restore below reconstructs from the host state and a region scan,
		// not from the descriptor row counts.
		this._host.publishRowCounts();
		// columnStoreBytesView returns a view that tracks later writes, copy it so
		// the combined buffer is a stable owned snapshot.
		const dense = new Uint8Array(columnStoreBytesView(this._host.columnStore()));
		const sparse = this._sparseSections();
		const host = serializeHostState(this._collectHostState());
		const storages = this._host.storages();
		const sections: StorageSection[] = [];
		for (let i = 0; i < storages.length; i++) {
			const provider = storages[i];
			if (provider.capture === undefined) continue;
			sections.push({ name: provider.name, bytes: provider.capture() });
		}
		const order = serializeVisitOrder({
			members: this._host.sparseStores().map((store) => store.indices),
			sources: this._host.relationStores().map((rel) => rel.sourceOrder())
		});
		const saved = this._host.captureEvents();
		const events = saved === null ? undefined : serializeSavedEvents(saved);
		const storage = serializeStorageSections(sections);
		return frameWorldSnapshot(dense, sparse, host, storage, order, events);
	}

	/** Match the storage entries to the live stores, in order and by name, and
	 * run each `validate`. Read-only, so a refusal leaves the world as it was. */
	private _matchStorageSections(
		storage: Uint8Array | null
	): { provider: StorageProvider; bytes: Uint8Array }[] {
		const entries = storage === null ? [] : parseStorageSections(storage);
		const storages = this._host.storages();
		const live: StorageProvider[] = [];
		for (let i = 0; i < storages.length; i++) {
			// A store with no section would keep its data from before the
			// restore, and a recycled id would then read a dead entity's data.
			if (storages[i].capture === undefined) {
				throw new ECSRestoreError(
					`storage '${storages[i].name}' supplies no capture, so a restore cannot ` +
						`reset it. Supply capture and restore, or do not restore this world`
				);
			}
			live.push(storages[i]);
		}
		const names = (list: readonly { name: string }[]): string =>
			list.length === 0 ? "none" : list.map((e) => `'${e.name}'`).join(", ");
		let same = entries.length === live.length;
		for (let i = 0; same && i < live.length; i++) same = entries[i].name === live[i].name;
		if (!same) {
			throw new ECSRestoreError(
				`storage mismatch: the snapshot carries stores ${names(entries)}, ` +
					`and this world registered ${names(live)}. Register the same plugin stores, ` +
					`in the same order, before you restore`
			);
		}
		const matched: { provider: StorageProvider; bytes: Uint8Array }[] = [];
		for (let i = 0; i < live.length; i++) {
			const provider = live[i];
			if (provider.validate !== undefined) {
				try {
					provider.validate(entries[i].bytes);
				} catch (err) {
					// The caller catches one error class for each restore layer.
					if (err instanceof ECSRestoreError) throw err;
					const why = err instanceof Error ? err.message : String(err);
					throw new ECSRestoreError(`storage '${provider.name}' refused its section: ${why}`);
				}
			}
			matched.push({ provider, bytes: entries[i].bytes });
		}
		return matched;
	}

	/** Gather the host-side state a snapshot carries alongside the dense and
	 * sparse bytes, see `snapshot()`. The free-list is copied, because it is a
	 * live mutable. */
	private _collectHostState(): HostState {
		const archetypeRows: ArchetypeRowState[] = [];
		const archs = this._host.archetypes();
		for (let i = 0; i < archs.length; i++) {
			const a = archs[i];
			if (!a.isBufferBacked) continue;
			archetypeRows.push({
				archetypeId: a.id as number,
				length: a.length,
				enabledCount: a.enabledCount
			});
		}
		return {
			tick: this._host.tick(),
			entityHighWater: this._allocator.highWater,
			entityAliveCount: this._allocator.aliveCount,
			freeIndices: this._allocator.snapshotFreeIndices(),
			archetypeRows,
			clock: this._host.frameClock()
		};
	}

	/** Load a `snapshot()` buffer into the live world and leave it ready to keep
	 * ticking. Everything that can fail runs before the first write to a row, so a
	 * refused save changes nothing. The live store keeps its backing and its
	 * capacities, and takes the saved rows. */
	public restore(bytes: Uint8Array): void {
		const sections = unframeWorldSnapshot(bytes);
		const host = parseHostState(sections.host, sections.hasClock);
		const saved = readSavedRows(sections.dense, host, this._host.entityLimit(), this._host);
		const regions = this._matchRegions(saved.regions);
		const sparse = this._checkSparse(sections.sparse);
		const order =
			sections.order === null ? null : this._checkOrder(parseVisitOrder(sections.order), sparse);
		const events = sections.events === null ? null : parseSavedEvents(sections.events);
		const storageSections = this._matchStorageSections(sections.storage);

		// One request takes all the memory, so a limit that throws here leaves the
		// world as it was. The loop below only makes room on the heap.
		const ids = this._host.archetypesFor(
			saved.archetypes.map((a) => a.mask),
			saved.archetypes.map((a) => a.ids.length),
			saved.generations.length
		) as number[];
		const archs = this._host.archetypes();
		for (let i = 0; i < ids.length; i++) {
			const arch = archs[ids[i]];
			arch.reserveRows(Math.max(0, saved.archetypes[i].ids.length - arch.length));
		}

		this._loadRows(saved, ids);
		this._allocator.restoreHostState(host.freeIndices, host.entityAliveCount);
		// Read again: the reserve above can move the backing.
		this._host.regionBytes().forEach((live, i) => live.set(regions[i]));
		this._host.setTick(host.tick);
		const clock = this._host.frameClock();
		clock.nextTick = host.clock.nextTick;
		clock.accumulator = host.clock.accumulator;
		this._host.invalidateCaches();

		this._applySparse(sparse, order);
		this._host.restoreEvents(events);

		// Last, so each store reads the restored world.
		for (let i = 0; i < storageSections.length; i++) {
			storageSections[i].provider.restore!(storageSections[i].bytes);
		}
	}

	private _loadRows(saved: SavedRows, ids: readonly number[]): void {
		const archs = this._host.archetypes();
		for (let i = 0; i < archs.length; i++) archs[i].loadRows(undefined);
		for (let i = 0; i < ids.length; i++) {
			const arch = archs[ids[i]];
			const { ids: rows, enabledCount, columns } = saved.archetypes[i];
			arch.restoreHostRows(rows, enabledCount);
			for (let c = 0; c < columns.length; c++) {
				const { buffer, byteOffset } = arch.flatColumns[c].buf;
				new Uint8Array(buffer, byteOffset, columns[c].length).set(columns[c]);
			}
		}

		const issued = saved.generations.length;
		const { entityArchetypes } = saved;
		for (let i = 0; i < issued; i++)
			if (entityArchetypes[i] !== UNASSIGNED) entityArchetypes[i] = ids[entityArchetypes[i]];
		const before = this._allocator.highWater;
		if (before > issued) {
			this._host.entityArchetypes().fill(UNASSIGNED, issued, before);
			this._host.entityRows().fill(UNASSIGNED, issued, before);
		}
		this._host.generations().set(saved.generations);
		this._host.entityArchetypes().set(entityArchetypes);
		this._host.entityRows().set(saved.entityRows);
		this._allocator.setHighWater(issued);
		this._allocator.publishLength();
	}

	private _matchRegions(saved: readonly Uint8Array[]): readonly Uint8Array[] {
		const sizes = (list: readonly Uint8Array[]): string => list.map((r) => r.length).join(", ");
		const live = this._host.regionBytes();
		if (sizes(saved) !== sizes(live)) {
			throw new ECSRestoreError(
				`memory region mismatch: the snapshot holds regions of ${sizes(saved)} bytes, and this ` +
					`world has ${sizes(live)}. Create this world with the regions of the saved one`
			);
		}
		return saved;
	}

	private _checkOrder(order: VisitOrder, sparse: CheckedSparse): VisitOrder {
		const same = (list: Uint32Array, members: Uint32Array): boolean => {
			const a = list.slice().sort();
			const b = members.slice().sort();
			return a.length === b.length && a.every((index, i) => index === b[i]);
		};
		if (
			order.sources.length !== this._host.relationStores().length ||
			order.members.length !== sparse.members.length ||
			!order.members.every((list, s) => same(list, sparse.members[s]))
		) {
			throw new ECSRestoreError("the visit order does not name the members of the sparse section");
		}
		return order;
	}

	/** Read-only validation of a `snapshotSparse` section (the framed
	 * `[sparseLen][relLen][sparse][rel]` buffer) against the live registry.
	 * Throws `SparseRestoreError` on a mismatch. */
	private _checkSparse(bytes: Uint8Array): CheckedSparse {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes.byteLength < 8) {
			throw new SparseRestoreError(
				`sparse snapshot truncated: need 8 header bytes, have ${bytes.byteLength}`
			);
		}
		const sparseLen = view.getUint32(0, true);
		const relLen = view.getUint32(4, true);
		// Exact frame, not a lower bound: a buffer longer than the declared frame
		// must be rejected too, or two buffers differing only in trailing padding
		// would restore identically, the snapshot wouldn't be a canonical
		// encoding.
		if (8 + sparseLen + relLen !== bytes.byteLength) {
			throw new SparseRestoreError(
				`sparse snapshot frame mismatch: header declares 8+${sparseLen}+${relLen}=${8 + sparseLen + relLen} bytes, buffer is ${bytes.byteLength}`
			);
		}
		const sparse = bytes.subarray(8, 8 + sparseLen);
		const relations = bytes.subarray(8 + sparseLen);
		const members = assertSparseStores(this._host.sparseStores(), sparse);
		assertRelations(this._host.relationStores(), relations);
		return { sparse, relations, members };
	}
}
