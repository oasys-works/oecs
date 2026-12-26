/***
 * SnapshotService, the capture and the restore of a world and of its sparse half.
 *
 * It collects the sections of a save and loads them again. The frame and the host
 * state are in `resume.ts`, the dense rows in `dense_rows.ts`, the events in
 * `saved_events.ts` and the visit order in `visit_order.ts`. It reaches the world
 * through `SnapshotHost` and the `EntityAllocator`, and `Store` calls it through
 * `SnapshotHooks`.
 *
 * The sparse section is [u32 sparseLen][u32 relLen][sparse][relations]. The bytes of
 * `captureSparse` have a u32 generation for each member behind it.
 ***/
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
import { wellFormed } from "../../core/ecs/utils/names";

interface CheckedSparse {
	readonly sparse: Uint8Array;
	readonly relations: Uint8Array;
	readonly members: readonly Uint32Array[];
}

const GENERATION_BYTES = 4;

// contract: RESTORE-11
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
	private readonly _allocator: EntityAllocator;

	constructor(host: SnapshotHost, allocator: EntityAllocator) {
		this._host = host;
		this._allocator = allocator;
	}

	public snapshotSparse(): Uint8Array {
		const sections = this._sparseSections();
		const stores = this._host.sparseStores();
		const gens = this._host.generations();
		const count = stores.reduce((sum, store) => sum + store.size, 0);
		const out = new Uint8Array(sections.length + count * GENERATION_BYTES);
		out.set(sections);
		const view = new DataView(out.buffer);
		let at = sections.length;
		// contract: RESTORE-11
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
		const out = new Uint8Array(8 + sparse.length + rel.length);
		const view = new DataView(out.buffer);
		view.setUint32(0, sparse.length, true);
		view.setUint32(4, rel.length, true);
		out.set(sparse, 8);
		out.set(rel, 8 + sparse.length);
		return out;
	}

	// contract: RESTORE-1
	public restoreSparse(bytes: Uint8Array): void {
		const { sections, generations } = splitGenerations(bytes);
		const checked = this._checkSparse(sections);
		this._checkMembersAlive(checked.members, generations);
		this._applySparse(checked, null);
	}

	// contract: RESTORE-11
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
			// contract: SPARSE-3
			for (let s = 0; s < stores.length; s++) stores[s].orderMembers(order.members[s]);
		this._rebuildRelationIndices(checked.relations, order);
	}

	private _rebuildRelationIndices(relBytes: Uint8Array, order: VisitOrder | null): void {
		const gens = this._host.generations();
		const createId = (idx: number): EntityID => createEntityId(idx, gens[idx]);
		const rels = this._host.relationStores();
		// contract: RELATION-12
		restoreRelations(rels, relBytes, createId);
		for (let r = 0; r < rels.length; r++) {
			rels[r].rebuildReverse(createId);
			// contract: RELATION-5
			if (order !== null) rels[r].applySourceOrder(order.sources[r]);
			// contract: RELATION-9
			rels[r].dropDeadTargets(this._host.isAlive);
		}
	}

	public snapshot(): Uint8Array {
		// contract: RESTORE-12
		this._host.publishRowCounts();
		const dense = new Uint8Array(columnStoreBytesView(this._host.columnStore()));
		const sparse = this._sparseSections();
		const host = serializeHostState(this._collectHostState());
		const storages = this._host.storages();
		const sections: StorageSection[] = [];
		for (let i = 0; i < storages.length; i++) {
			const provider = storages[i];
			// contract: RESTORE-6
			if (provider.capture === undefined) continue;
			sections.push({ name: provider.name, bytes: provider.capture() });
		}
		// contract: RELATION-5, SPARSE-3
		const order = serializeVisitOrder({
			members: this._host.sparseStores().map((store) => store.indices),
			sources: this._host.relationStores().map((rel) => rel.sourceOrder())
		});
		const saved = this._host.captureEvents();
		const events = saved === null ? undefined : serializeSavedEvents(saved);
		const storage = serializeStorageSections(sections);
		return frameWorldSnapshot(dense, sparse, host, storage, order, events);
	}

	private _matchStorageSections(
		storage: Uint8Array | null
	): { provider: StorageProvider; bytes: Uint8Array }[] {
		const entries = storage === null ? [] : parseStorageSections(storage);
		const storages = this._host.storages();
		const live: StorageProvider[] = [];
		for (let i = 0; i < storages.length; i++) {
			// contract: RESTORE-6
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
		// contract: RESTORE-4
		let same = entries.length === live.length;
		for (let i = 0; same && i < live.length; i++)
			// contract: EVENT-21
			same = entries[i].name === wellFormed(live[i].name);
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
			// contract: RESTORE-1, RESTORE-2, RESTORE-5
			if (provider.validate !== undefined) {
				try {
					provider.validate(entries[i].bytes);
				} catch (err) {
					if (err instanceof ECSRestoreError) throw err;
					const why = err instanceof Error ? err.message : String(err);
					throw new ECSRestoreError(`storage '${provider.name}' refused its section: ${why}`);
				}
			}
			matched.push({ provider, bytes: entries[i].bytes });
		}
		return matched;
	}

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
			// contract: RESTORE-7
			freeIndices: this._allocator.snapshotFreeIndices(),
			archetypeRows,
			// contract: PHASE-10, RESTORE-8
			clock: this._host.frameClock()
		};
	}

	// contract: RESTORE-1
	public restore(bytes: Uint8Array): void {
		const sections = unframeWorldSnapshot(bytes);
		const host = parseHostState(sections.host, sections.hasClock, sections.hasSteps);
		const saved = readSavedRows(sections.dense, host, this._host.entityLimit(), this._host);
		const regions = this._matchRegions(saved.regions);
		const sparse = this._checkSparse(sections.sparse);
		const order =
			sections.order === null ? null : this._checkOrder(parseVisitOrder(sections.order), sparse);
		const events =
			sections.events === null ? null : parseSavedEvents(sections.events, sections.hasSteps);
		const storageSections = this._matchStorageSections(sections.storage);

		// contract: RESTORE-1, RESTORE-3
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
		// contract: RESTORE-3
		this._host.regionBytes().forEach((live, i) => live.set(regions[i]));
		this._host.setTick(host.tick);
		// contract: PHASE-10, RESTORE-8
		Object.assign(this._host.frameClock(), host.clock);
		this._host.invalidateCaches();

		this._applySparse(sparse, order);
		this._host.restoreEvents(events);

		// contract: RESTORE-5
		for (let i = 0; i < storageSections.length; i++) {
			storageSections[i].provider.restore!(storageSections[i].bytes);
		}
	}

	private _loadRows(saved: SavedRows, ids: readonly number[]): void {
		const archs = this._host.archetypes();
		// contract: ARCH-2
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
			// contract: RESTORE-3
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

	// contract: RESTORE-4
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

	// contract: RESTORE-9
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

	private _checkSparse(bytes: Uint8Array): CheckedSparse {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes.byteLength < 8) {
			throw new SparseRestoreError(
				`sparse snapshot truncated: need 8 header bytes, have ${bytes.byteLength}`
			);
		}
		const sparseLen = view.getUint32(0, true);
		const relLen = view.getUint32(4, true);
		// contract: RESTORE-2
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
