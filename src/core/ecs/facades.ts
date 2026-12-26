/***
 * The facades that every world has: `ecs.resources` and `ecs.snapshots`.
 *
 * `ECS` makes one of each and both pass the work to `store.ts`. A facade of a
 * plugin is in the folder of that plugin. The snapshots plugin extends
 * `ECSSnapshots` with capture and restore.
 */

import type { Store } from "./store";
import type { ResourceKey } from "./resource";
import { accessCheck } from "./access_check";
import { pluginMissingError } from "./utils/plugin_error";
import { dispatchTrace } from "./dispatch_trace";
import { unsafeCast } from "../../type_primitives";
import { DEV } from "../../dev_flag";

/** World resources, singleton values keyed by `ResourceKey<T>`. Runtime
 * mutations (`set` and `remove`) are access-checked as resource writes inside
 * a system span. `register` is a one-time world-setup op. */
export class ECSResources {
	private readonly _store: Store;
	/** @internal */
	constructor(store: Store) {
		this._store = store;
	}

	/** Register a resource at world setup. Reading and writing an unregistered
	 * key throws (fail-closed), registration is the explicit "this world has
	 * this singleton" declaration, not a lazy default.
	 *
	 * @example
	 * const GameTime = resourceKey<{ elapsed: number }>("GameTime");
	 * ecs.resources.register(GameTime, { elapsed: 0 });
	 * ecs.resources.get(GameTime).elapsed; // or ctx.getResource(GameTime) inside a system
	 */
	public register<T>(key: ResourceKey<T>, value: NoInfer<T>): void {
		if (DEV && dispatchTrace.isActive()) {
			dispatchTrace.recordResourceRegister(key.description ?? "");
		}
		this._store.resources.register(key, value);
	}

	public get<T>(key: ResourceKey<T>): T {
		if (DEV) {
			accessCheck.assertResourceRead(key);
			if (dispatchTrace.isActive()) {
				dispatchTrace.recordResourceRead(key.description ?? "");
			}
		}
		return unsafeCast<T>(this._store.resources.get(key));
	}

	public set<T>(key: ResourceKey<T>, value: NoInfer<T>): void {
		if (DEV) {
			accessCheck.assertResourceWrite(key);
			if (dispatchTrace.isActive()) {
				dispatchTrace.recordResourceWrite(key.description ?? "");
			}
		}
		this._store.resources.set(key, value);
	}

	/** Drop a resource from the world. Access-checked as a *write*, and it
	 * fails closed on a missing key. Afterwards the key is free to `register`
	 * again, the present → absent → present lifecycle. */
	public remove<T>(key: ResourceKey<T>): void {
		if (DEV) {
			accessCheck.assertResourceWrite(key);
			if (dispatchTrace.isActive()) {
				dispatchTrace.recordResourceRemove(key.description ?? "");
			}
		}
		this._store.resources.remove(key);
	}

	// contract: ACCESS-9
	public has<T>(key: ResourceKey<T>): boolean {
		return this._store.resources.has(key);
	}
}

/** The determinism surface: world snapshot and resume and the
 * canonical state digest. Every member except `deterministic` throws
 * `DETERMINISM_DISABLED` unless the world was constructed with
 * `{ deterministic: true }`. All cold-path, take captures at tick
 * boundaries (between `update()`s). */
export class ECSSnapshots {
	protected readonly _store: Store;
	/** @internal */
	constructor(store: Store) {
		this._store = store;
	}

	/** Whether the determinism surface is enabled. */
	public get deterministic(): boolean {
		return this._store.deterministic;
	}

	/** FNV-1a 32 digest over every archetype's live rows in id order, with the
	 * ids of the entities and the free ids, the canonical "live ECS state
	 * digest". Per-call cost scales with live
	 * entity count, not SAB capacity. */
	public stateHash(): number {
		return this._store.stateHash();
	}
}

// contract: PLUGIN-4
for (const method of ["capture", "restore", "captureSparse", "restoreSparse"]) {
	(ECSSnapshots.prototype as unknown as Record<string, () => never>)[method] = function (): never {
		throw pluginMissingError("snapshots", `ecs.snapshots.${method}`);
	};
}
