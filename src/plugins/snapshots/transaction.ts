/***
 * Transaction, the copy of the world around one `ecs.transact()`.
 *
 * It holds the arrays that each copy reuses. It reads and writes the world through
 * `SnapshotHost`, as `snapshot_service.ts` does, and uses the codec of the relations
 * from `../relations/relation_store.ts`.
 ***/

import { DEV } from "../../dev_flag";
import { accessCheck } from "../../core/ecs/access_check";
import { createEntityId, type EntityID } from "../../core/ecs/entity";
import type { EntityAllocator } from "../../core/ecs/entity_allocator";
import type { SavedRows } from "../../core/ecs/archetype";
import type { SavedMembers } from "../../core/ecs/sparse_store";
import { keepPrefix, putPrefix } from "../../core/ecs/saved_state";
import type { SnapshotHost } from "../../core/ecs/snapshot";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { UNASSIGNED } from "../../core/ecs/utils/constants";
import { restoreRelations, snapshotRelations } from "../relations/relation_store";

export class Transaction {
	private _active = false;
	private readonly _rows: SavedRows[] = [];
	private readonly _members: SavedMembers[] = [];
	private readonly _rowCapacities: number[] = [];
	private _archetypes: Int32Array | undefined;
	private _entityRows: Int32Array | undefined;
	private _generations: Int32Array | undefined;

	constructor(
		private readonly _host: SnapshotHost,
		private readonly _allocator: EntityAllocator
	) {}

	public run(frame: () => void): void {
		if (DEV) accessCheck.assertNoValueRead("transact");
		// contract: RESTORE-16
		if (this._active) {
			throw new ECSError(
				ECS_ERROR.TRANSACTION_REFUSED,
				"transact: this world already runs a transaction. Call it between frames"
			);
		}
		// contract: RESTORE-6
		for (const { name, capture } of this._host.storages()) {
			if (capture !== undefined) continue;
			throw new ECSError(
				ECS_ERROR.TRANSACTION_REFUSED,
				`transact: storage '${name}' supplies no capture, so a failed frame could not put it back. Supply capture and restore`,
				{ storage: name }
			);
		}
		this._active = true;
		try {
			const undo = this._save();
			try {
				frame();
			} catch (err) {
				const failed = undo();
				// contract: RESTORE-15
				if (failed.length === 0) throw err;
				throw new AggregateError(
					[err, ...failed],
					"transact: the frame threw, and so did a restore hook. The world is back, and the state of that hook may not be"
				);
			}
		} finally {
			// contract: RESTORE-16
			this._active = false;
		}
	}

	// contract: RESTORE-13
	private _save(): () => unknown[] {
		const host = this._host;
		const allocator = this._allocator;
		const highWater = allocator.highWater;
		const aliveCount = allocator.aliveCount;
		const free = allocator.snapshotFreeIndices();
		this._archetypes = keepPrefix(this._archetypes, host.entityArchetypes(), highWater);
		this._entityRows = keepPrefix(this._entityRows, host.entityRows(), highWater);
		this._generations = keepPrefix(this._generations, host.generations(), highWater);

		const archs = host.archetypes();
		const archCount = archs.length;
		for (let i = 0; i < archCount; i++) this._rows[i] = archs[i].saveRows(this._rows[i]);
		this._rowCapacities.length = 0;
		// contract: RESTORE-14
		host.rowCapacities(this._rowCapacities);
		const sparse = host.sparseStores();
		const sparseCount = sparse.length;
		for (let i = 0; i < sparseCount; i++)
			this._members[i] = sparse[i].saveMembers(this._members[i]);
		const relationCount = host.relationStores().length;
		const relations = snapshotRelations(host.relationStores());
		// contract: RELATION-5
		const sources = host.relationStores().map((rel) => rel.sourceOrder());
		const regions = host.regionBytes().map((bytes) => bytes.slice());
		const scheduling = host.saveScheduling();
		const tick = host.tick();
		const { nextTick, accumulator } = host.frameClock();
		const storages = host.storages().map((s) => [s, s.capture!()] as const);
		const hooks = host.savers().map((save) => save());

		return () => {
			const issued = allocator.highWater;
			host.entityArchetypes().fill(UNASSIGNED, highWater, issued);
			host.entityRows().fill(UNASSIGNED, highWater, issued);
			putPrefix(host.entityArchetypes(), this._archetypes!, highWater);
			putPrefix(host.entityRows(), this._entityRows!, highWater);
			putPrefix(host.generations(), this._generations!, highWater);
			allocator.setHighWater(highWater);
			allocator.publishLength();
			allocator.restoreHostState(free, aliveCount);

			const live = host.archetypes();
			// contract: ARCH-2, STORE-22
			for (let i = 0; i < live.length; i++) live[i].loadRows(undefined);
			// contract: RESTORE-14
			const moved = host.shrinkColumns(this._rowCapacities);
			for (let i = 0; i < archCount; i++) live[i].loadRows(this._rows[i]);
			const stores = host.sparseStores();
			for (let i = 0; i < stores.length; i++)
				stores[i].loadMembers(i < sparseCount ? this._members[i] : undefined);
			const gens = host.generations();
			const createId = (index: number): EntityID => createEntityId(index, gens[index]);
			const rels = host.relationStores();
			for (let r = relationCount; r < rels.length; r++) rels[r].resetIndices();
			// contract: RELATION-12
			restoreRelations(rels.slice(0, relationCount), relations, createId);
			for (let r = 0; r < relationCount; r++) {
				rels[r].rebuildReverse(createId);
				// contract: RELATION-5
				rels[r].applySourceOrder(sources[r]);
			}
			// contract: RESTORE-13
			host.regionBytes().forEach((bytes, i) => bytes.set(regions[i]));
			scheduling();
			host.setTick(tick);
			Object.assign(host.frameClock(), { nextTick, accumulator });
			host.invalidateCaches();

			// contract: RESTORE-15
			const failed: unknown[] = [];
			const attempt = (put: () => void): void => {
				try {
					put();
				} catch (err) {
					failed.push(err);
				}
			};
			if (moved) attempt(host.notifyLayoutMoved);
			for (const [storage, bytes] of storages) attempt(() => storage.restore!(bytes));
			for (const put of hooks) attempt(put);
			return failed;
		};
	}
}
