/***
 * Resource keys. A key names one value of a world and carries its type.
 *
 * `resource_registry.ts` holds the values. The host reaches them through
 * `ecs.resources`, and a system through its context.
 ***/

import { unsafeCast } from "../../type_primitives";

declare const __resourceValue: unique symbol;

// contract: RESOURCE-3
export type ResourceKey<T> = symbol & { readonly [__resourceValue]: (value: T) => T };

export function resourceKey<T>(name: string): ResourceKey<T> {
	return unsafeCast<ResourceKey<T>>(Symbol(name));
}

/** Recover a key's value type: `ResourceValueOf<typeof TimeRes>` is the Time
 * shape. The typed `SystemContext` resource surface infers the key type (to
 * check it against the declared-access union) and recovers `T` through this,
 * instead of taking `ResourceKey<T>` directly. */
export type ResourceValueOf<K> = K extends ResourceKey<infer T> ? T : never;
