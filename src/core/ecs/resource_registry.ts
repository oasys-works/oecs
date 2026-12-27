/***
 * The resources of a world, by key. `Store` owns one, and `ecs.resources` and
 * `SystemContext` reach it there.
 ***/

import { ECS_ERROR, ECSError } from "./utils/error";

export class ResourceRegistry {
	// contract: RESOURCE-1
	private readonly _values: Map<symbol, unknown> = new Map();

	public register(key: symbol, value: unknown): void {
		if (this._values.has(key)) {
			throw new ECSError(
				ECS_ERROR.RESOURCE_ALREADY_REGISTERED,
				`resource '${key.description ?? "<unnamed>"}' is already registered, remove() it first if you meant to replace it`,
				{ resource: key.description }
			);
		}
		this._values.set(key, value);
	}

	public get(key: symbol): unknown {
		if (!this._values.has(key)) {
			throw new ECSError(
				ECS_ERROR.RESOURCE_NOT_REGISTERED,
				`resource read: '${key.description ?? "<unnamed>"}' is not registered, call ecs.resources.register(key, value) at world setup`,
				{ resource: key.description }
			);
		}
		return this._values.get(key);
	}

	public set(key: symbol, value: unknown): void {
		if (!this._values.has(key)) {
			throw new ECSError(
				ECS_ERROR.RESOURCE_NOT_REGISTERED,
				`resource write: '${key.description ?? "<unnamed>"}' is not registered, call ecs.resources.register(key, value) at world setup`,
				{ resource: key.description }
			);
		}
		this._values.set(key, value);
	}

	public remove(key: symbol): void {
		if (!this._values.has(key)) {
			throw new ECSError(
				ECS_ERROR.RESOURCE_NOT_REGISTERED,
				`resource remove: '${key.description ?? "<unnamed>"}' is not registered, call ecs.resources.register(key, value) at world setup`,
				{ resource: key.description }
			);
		}
		this._values.delete(key);
	}

	// contract: RESOURCE-2
	public save(): () => void {
		const saved = [...this._values];
		return () => {
			this._values.clear();
			for (const [key, value] of saved) this._values.set(key, value);
		};
	}

	public has(key: symbol): boolean {
		return this._values.has(key);
	}
}
