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
 *   - live-world mutations that belong to the Store (swapping the column
 *     store backing, rebuilding host-side rows, cache invalidation) stay as
 *     Store-owned closures on `SnapshotHost`, so the service never assigns
 *     Store fields.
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
import { snapshotRelations, restoreRelations } from "../relations/relation_store";
import { restoreColumnStore, columnStoreBytesView } from "../../core/store";
import type { StorageProvider } from "../../core/ecs/storage_provider";
import {
	assertDenseMatchesLive,
	ECSRestoreError,
	frameWorldSnapshot,
	parseHostState,
	parseStorageSections,
	serializeHostState,
	serializeStorageSections,
	unframeWorldSnapshot,
	type StorageSection
} from "./resume";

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
	 * entity-index bounds, or frame length don't validate. */
	public restoreSparse(bytes: Uint8Array): void {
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
		// encoding. `!==` also subsumes the old under-declared (truncated)
		// case.
		if (8 + sparseLen + relLen !== bytes.byteLength) {
			throw new SparseRestoreError(
				`sparse snapshot frame mismatch: header declares 8+${sparseLen}+${relLen}=${8 + sparseLen + relLen} bytes, buffer is ${bytes.byteLength}`
			);
		}
		restoreSparseStores(this._host.sparseStores(), bytes.subarray(8, 8 + sparseLen));
		this._rebuildRelationIndices(bytes.subarray(8 + sparseLen, 8 + sparseLen + relLen));
	}

	/** Rebuild every relation's derived side indices after the sparse stores have
	 * been restored. `restoreRelations` resets all relations, rebuilds the multi
	 * forward sets and their reverse edges from `relBytes`, and validates shape.
	 * The exclusive reverse index can't be carried in the bytes (it's derivable),
	 * so it's rebuilt here from the backing sparse store: every member row holds
	 * `(source index → target EntityID)`, which is exactly one reverse edge. */
	private _rebuildRelationIndices(relBytes: Uint8Array): void {
		const gens = this._host.generations();
		const createId = (idx: number): EntityID => createEntityId(idx, gens[idx]);
		const rels = this._host.relationStores();
		restoreRelations(rels, relBytes, createId);
		// Exclusive relations rebuild their reverse index from the newly restored
		// sparse target field. Multi relations already rebuilt theirs alongside the
		// forward sets in `restoreRelations`. The cardinality split is virtual.
		for (let r = 0; r < rels.length; r++) rels[r].rebuildReverse(createId);
	}

	/** Capture the full live world to one self-contained byte buffer that
	 * `restore` can mount back onto a live, ticking world. Four
	 * sections (see `resume.ts`): the dense SAB column bytes, the sparse and
	 * relation bytes, the host-side bookkeeping the SAB omits, and the plugin
	 * stores. */
	public snapshot(): Uint8Array {
		// Keep the dense descriptors self-consistent for any bare dense reader.
		// The restore below reconstructs from the host state and a region scan,
		// not from the descriptor row counts.
		this._host.publishRowCounts();
		// columnStoreBytesView returns a view that tracks later writes, copy it so
		// the combined buffer is a stable owned snapshot.
		const dense = new Uint8Array(columnStoreBytesView(this._host.columnStore()));
		const sparse = this.snapshotSparse();
		const host = serializeHostState(this._collectHostState());
		const storages = this._host.storages();
		const sections: StorageSection[] = [];
		for (let i = 0; i < storages.length; i++) {
			const provider = storages[i];
			if (provider.capture === undefined) continue;
			sections.push({ name: provider.name, bytes: provider.capture() });
		}
		return frameWorldSnapshot(dense, sparse, host, serializeStorageSections(sections));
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

	/** Mount a `snapshot()` buffer onto the live world and leave it ready to keep
	 * ticking. Fails closed on a malformed frame or a registration mismatch
	 * before any live state is touched. */
	public restore(bytes: Uint8Array): void {
		const sections = unframeWorldSnapshot(bytes);
		const host = parseHostState(sections.host, sections.hasClock);

		// --- Fail closed before mutating any live state ---
		// `restoreColumnStore` (below) builds the restored store through the live
		// world's in-place allocator, which reuses the live backing
		// buffer, so it overwrites live column bytes as it copies the snapshot
		// in. A guard run on the materialised store would therefore fire only
		// after the live world was already clobbered. So validate everything that
		// gates the mount straight from the snapshot bytes first: the dense
		// archetype set, the per-column layout, the entity-index capacity, and the
		// sparse-section shape (store count and field identity). The archetype,
		// component and sparse graph is rebuilt from code, not from the snapshot,
		// the same contract as `restoreSparse`. A mismatch leaves the world untouched.
		assertDenseMatchesLive(
			sections.dense,
			this._host.columnStore().archetypes,
			this._host.entityIndexCapacity()
		);
		this._assertSparseMatchesLive(sections.sparse);
		const storageSections = this._matchStorageSections(sections.storage);

		// --- Mount: build the restored dense store (now safe to overwrite the
		//     live backing) and hand it to the Store to adopt (the grow tail: a
		//     view refresh, a high-water recovery and a republish). ---
		// Restore at the live world's base. The snapshot carries none, so a world
		// hosted inside a WASM memory reads a heap world's bytes and the reverse.
		const restored = restoreColumnStore(sections.dense, this._host.bufferAllocator(), {
			storeBase: this._host.columnStore().storeBase
		});
		this._host.mountRestoredDense(restored);

		// --- Reconstruct the host-side rows, the allocator state and the tick ---
		this._host.reconstructHostRows(host);
		this._allocator.restoreHostState(host.freeIndices, host.entityAliveCount);
		this._host.setTick(host.tick);
		const clock = this._host.frameClock();
		clock.nextTick = host.clock.nextTick;
		clock.accumulator = host.clock.accumulator;

		// Every archetype's membership and length only changed, invalidate query
		// caches and force the next descriptor publish.
		this._host.invalidateCaches();

		// Restore the sparse and relation half in place (rebuilds relation reverse
		// indices). Its shape was already validated above, so this only commits data
		// (a registration mismatch would have failed closed before the dense mount).
		this.restoreSparse(sections.sparse);

		// Last, so each store reads the restored world.
		for (let i = 0; i < storageSections.length; i++) {
			storageSections[i].provider.restore!(storageSections[i].bytes);
		}
	}

	/** Read-only validation of a `snapshotSparse` Section (the framed
	 * `[sparseLen][relLen][sparse][rel]` buffer) against the live registry, used
	 * by `restore` to fail closed on a sparse-registration mismatch before the
	 * dense mount commits. Mirrors `restoreSparse`'s frame check, then validates the
	 * sparse-stores sub-section without mutating. A relation-registration difference
	 * surfaces here too: every `registerRelation` adds a backing sparse store, so a
	 * differing relation set changes the sparse store count or its schema. Throws
	 * `SparseRestoreError` on a mismatch. */
	private _assertSparseMatchesLive(bytes: Uint8Array): void {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes.byteLength < 8) {
			throw new SparseRestoreError(
				`sparse snapshot truncated: need 8 header bytes, have ${bytes.byteLength}`
			);
		}
		const sparseLen = view.getUint32(0, true);
		const relLen = view.getUint32(4, true);
		if (8 + sparseLen + relLen !== bytes.byteLength) {
			throw new SparseRestoreError(
				`sparse snapshot frame mismatch: header declares 8+${sparseLen}+${relLen}=${8 + sparseLen + relLen} bytes, buffer is ${bytes.byteLength}`
			);
		}
		assertSparseStores(this._host.sparseStores(), bytes.subarray(8, 8 + sparseLen));
	}
}
