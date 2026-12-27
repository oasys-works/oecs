/***
 * Transaction, the copy of the world around one `ecs.transact()`.
 *
 * It holds the copy of each part from one call to the next, and copies the parts that
 * changed. It reads and writes the world through `SnapshotHost`, as
 * `snapshot_service.ts` does. The relations record their own changes, see
 * `../relations/link_sets.ts`.
 ***/

import { DEV } from "../../dev_flag";
import { accessCheck } from "../../core/ecs/access_check";
import { SPARSE_ID_BASE } from "../../core/ecs/component";
import type { EntityAllocator } from "../../core/ecs/entity_allocator";
import type { SavedRows } from "../../core/ecs/archetype";
import type { SavedMembers } from "../../core/ecs/sparse_store";
import { keepPrefix, NO_TICK, putPrefix, unreportedWriteError } from "../../core/ecs/saved_state";
import type { SnapshotHost } from "../../core/ecs/snapshot";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { UNASSIGNED } from "../../core/ecs/utils/constants";

export class Transaction {
	private _active = false;
	private readonly _rows: (SavedRows | undefined)[] = [];
	private readonly _members: (SavedMembers | undefined)[] = [];
	private readonly _regions: Uint8Array[] = [];
	private _slots = NO_TICK;
	private _free: readonly number[] = [];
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
				// contract: RESTORE-19
				for (const rel of this._host.relationStores()) rel.startRecord();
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
			// contract: RESTORE-19
			for (const rel of this._host.relationStores()) rel.endRecord();
			// contract: RESTORE-16
			this._active = false;
		}
	}

	// contract: HASH-12
	private _dropUnreported(): void {
		const host = this._host;
		host.archetypes().forEach((arch, i) => {
			const save = this._rows[i];
			const cid = save === undefined ? null : arch.unreportedIn(save);
			if (cid === null) return;
			this._rows[i] = undefined;
			throw unreportedWriteError(`transact: ${host.componentLabel(cid)}`);
		});
		host.sparseStores().forEach((store, i) => {
			const save = this._members[i];
			if (save === undefined || !store.hasUnreported(save)) return;
			this._members[i] = undefined;
			throw unreportedWriteError(`transact: ${host.componentLabel(SPARSE_ID_BASE + i)}`);
		});
	}

	// contract: RESTORE-13, RESTORE-18
	private _save(): () => unknown[] {
		if (DEV) this._dropUnreported();
		// contract: HASH-10
		this._host.advanceChangeTick();
		const host = this._host;
		const allocator = this._allocator;
		const highWater = allocator.highWater;
		const aliveCount = allocator.aliveCount;
		const archs = host.archetypes();
		const archCount = archs.length;
		const slots = allocator.version;
		let placed = this._slots === slots;
		this._slots = NO_TICK;
		for (let i = 0; i < archCount; i++) {
			if (this._rows[i]?.rowsTick !== archs[i].rowsTick) placed = false;
			this._rows[i] = archs[i].saveRows(this._rows[i]);
		}
		if (!placed) {
			this._archetypes = keepPrefix(this._archetypes, host.entityArchetypes(), highWater);
			this._entityRows = keepPrefix(this._entityRows, host.entityRows(), highWater);
			this._generations = keepPrefix(this._generations, host.generations(), highWater);
			this._free = allocator.snapshotFreeIndices();
		}
		this._slots = slots;
		const free = this._free;
		this._rowCapacities.length = 0;
		// contract: RESTORE-14
		host.rowCapacities(this._rowCapacities);
		const sparse = host.sparseStores();
		const sparseCount = sparse.length;
		for (let i = 0; i < sparseCount; i++)
			this._members[i] = sparse[i].saveMembers(this._members[i]);
		const relationCount = host.relationStores().length;
		const regions = this._regions;
		const live = host.regionBytes();
		for (let i = 0; i < live.length; i++)
			regions[i] = keepPrefix(regions[i], live[i], live[i].length);
		const scheduling = host.saveScheduling();
		const tick = host.tick();
		const clock = { ...host.frameClock() };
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
			const rels = host.relationStores();
			// contract: RELATION-5, RESTORE-19
			for (let r = 0; r < relationCount; r++) rels[r].undoRecord();
			for (let r = relationCount; r < rels.length; r++) rels[r].resetIndices();
			// contract: RESTORE-13
			host.regionBytes().forEach((bytes, i) => putPrefix(bytes, regions[i], bytes.length));
			scheduling();
			host.setTick(tick);
			Object.assign(host.frameClock(), clock);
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
