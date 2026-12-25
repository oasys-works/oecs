/***
 * The snapshot plugin. Capture a live world, mount one back.
 *
 * Install it to give a world `capture` and `restore` and their sparse halves.
 * A world that does not install it keeps `ecs.snapshots.stateHash()` and
 * `ecs.snapshots.deterministic`, which are properties of the world itself, and
 * carries none of the serialization, framing or fail-closed validation code.
 *
 * The determinism opt-in is separate and still required: `capture` and
 * `restore` throw `DETERMINISM_DISABLED` on a world built without
 * `{ deterministic: true }`, installed or not. Installing the plugin grants
 * the surface. It does not grant canonical ordering.
 *
 * Cold path. Every method here serializes or validates a whole world.
 ***/

import { SnapshotService } from "./snapshot_service";
import { Transaction } from "./transaction";
import { ECSSnapshots } from "../../core/ecs/facades";
import type { Plugin, PluginHost } from "../../core/ecs/plugin";

/** The world surface this plugin adds. `ecs.snapshots` is already an
 * `ECSSnapshots`, and this widens it: an intersection of the two is the
 * subclass, so an installed world reaches `capture` and a bare one does not. */
export interface SnapshotsPlugin {
	readonly snapshots: ECSSnapshotsFull;
	/** `update(dt)`, except that a frame that throws leaves the world as it was
	 * before the call, and then the error is thrown again. Works on every world,
	 * with or without `deterministic`. State outside the world, and a value that
	 * a resource holds and a system changes in place, needs `ecs.onTransact`.
	 *
	 * @example
	 * try {
	 *   ecs.transact(dt);
	 * } catch (err) {
	 *   report(err); // the world is at the last good frame
	 * }
	 */
	transact(dt: number): void;
}

/** `ECSSnapshots` plus the capture and restore surface. */
export class ECSSnapshotsFull extends ECSSnapshots {
	/** Capture the full live world (the dense bytes, the sparse stores and
	 * relations, the host-side bookkeeping, and the waiting events with the
	 * position of each reader) to one self-contained byte buffer that `restore`
	 * can mount back onto a live, ticking world. It captures no resource and no
	 * change-detection baseline. */
	public capture(): Uint8Array {
		return this._store.snapshot();
	}

	/** Load a `capture()` buffer into this live world and keep ticking. A refused
	 * buffer changes nothing. The world must register the same components, in the
	 * same order, and have the same `memory.entities`. If it has other systems or
	 * other events, the saved events are dropped, and dev warns. Ids from before
	 * the restore can name other entities after it, see `ecs.onRestore`. */
	public restore(bytes: Uint8Array): void {
		this._store.restore(bytes);
	}

	/** Serialize the sparse stores and the relations to a self-contained buffer,
	 * the sparse half of a world snapshot, canonical entity-index order.
	 * Pairs with `restoreSparse`. */
	public captureSparse(): Uint8Array {
		return this._store.snapshotSparse();
	}

	/** Repopulate the sparse stores and the relation indices from
	 * `captureSparse` bytes. Sparse components must already be registered in the
	 * same order. Throws `SparseRestoreError` on a shape or identity
	 * mismatch, and when an entity with data in `bytes` is gone. */
	public restoreSparse(bytes: Uint8Array): void {
		this._store.restoreSparse(bytes);
	}
}

/** The snapshot plugin, for `ECS.create({ plugins: [snapshots()] })`. */
export function snapshots(): Plugin<SnapshotsPlugin> {
	return {
		name: "snapshots",
		install(host: PluginHost): SnapshotsPlugin {
			const store = host.store;
			store.installSnapshots(new SnapshotService(store.snapshotHost(), store.entityAllocator));
			const transaction = new Transaction(store.snapshotHost(), store.entityAllocator);
			return {
				snapshots: new ECSSnapshotsFull(store),
				transact: (dt) => transaction.run(() => host.world.update(dt))
			};
		}
	};
}
