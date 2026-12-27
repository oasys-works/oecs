/***
 * The plugin seam. The shape of a plugin, and the host that it gets when it
 * installs.
 *
 * `ECS.create` in `ecs.ts` makes the host. The plugins of this package are in
 * `src/plugins`, and the core imports none of them. `relation.ts`, `event.ts`,
 * `observer.ts` and `snapshot.ts` hold the parts of the seam that one plugin
 * implements, and `change_feed.ts` the part that several share.
 ***/

import type { Store } from "./store";
import type { ChangeFeed } from "./change_feed";
export type { ChangeFeed } from "./change_feed";
import type { SystemContext } from "./system_context";
import type { ECS } from "./ecs";
import type { RouteDispatch } from "./schedule";
import type { SystemConfig, SystemDescriptor } from "./system";
import type { StorageProvider } from "./storage_provider";
export type { StorageProvider, StorageHashFold } from "./storage_provider";
import { ECSError, ECS_ERROR } from "./utils/error";

/** How a plugin claims the body of a system, and builds what one dispatch of
 * it reads.
 *
 * The world asks the planner about every system it registers. A planner that
 * has nothing to say about one answers `undefined`, and the system keeps its
 * `fn`. Cold: registration only. */
export interface SystemRoutePlanner {
	/** Build what one routed dispatch reads, or `undefined` for a system this
	 * route does not claim. The world freezes the result onto the descriptor as
	 * `routePlan` and never looks inside it, so the plan's shape belongs to the
	 * plugin. The plugin validates its own config here, which is why a world
	 * without the plugin validates none. */
	plan(config: SystemConfig): object | undefined;
	/** @internal */
	release?(plan: object): void;
}

/** What a route holds back from the world after it installs.
 *
 * One call, and the world holds one route. `null` puts every claimed system
 * back on its own `fn`. Cold: an attach and a detach, never a frame. */
export interface RouteControl {
	route(dispatch: RouteDispatch | null): void;
}

/** Where the world's bytes are, for a plugin that reads them directly.
 *
 * A worker, a compute backend and a wasm module all need the same three
 * facts. The memory travels and not its current buffer, because the two grow
 * differently and a reader survives both. */
export interface PluginMemory {
	/** The bytes a foreign reader reaches: the `WebAssembly.Memory` on the
	 * wasm backing, the `SharedArrayBuffer` on the shared backing, `null` on
	 * any other. */
	readonly backing: SharedArrayBuffer | WebAssembly.Memory | null;
	/** What `memory.backing` resolved to. A refusal on a backing the reader
	 * cannot reach names it. */
	readonly backingSource: string;
	/** The byte offset of the store header inside the backing. */
	readonly storeBase: number;
}

/** What one plugin may reach during `install`, and nothing wider.
 *
 * The world hands this record out once, at construction. A member that a bare
 * store cannot answer is a method and not a field, so `storeOnlyHost` below
 * can throw on the ones a store has no answer for. */
export interface PluginHost {
	/** Where the subsystem seams live. A plugin builds its service from a
	 * host record the store hands out, and gives the service back through an
	 * install method. */
	readonly store: Store;
	/** The bare world, for a plugin that registers a system, reads a
	 * field, builds a cursor or reaches a resource. It carries no facade of
	 * any plugin, including the one installing. */
	readonly world: ECS;
	/** The store's change feed, typed to what a consumer of it may touch. */
	readonly changes: ChangeFeed;
	/** The one system context an observer callback receives, shared with the
	 * schedule so an observer sees the same access span a system does. */
	readonly context: SystemContext;
	/** Run `fn` at the tail of every `update()`, after every system of the
	 * frame. `run` is the change tick of the detection point, above every
	 * stamp the frame made. Hooks run in install order. */
	onSettle(fn: (run: number) => void): void;
	/** Contribute the access shapes `startup()` folds into the archetype
	 * closure, so a callback that spawns or transitions gets its target
	 * archetype planted rather than first-touched mid-tick. Read once, at
	 * startup. */
	onPrewarm(fn: () => readonly SystemDescriptor[]): void;
	/** Run `fn` when the world goes away. A plugin that holds a thread, a
	 * timer or a socket ends it here. Hooks run in install order. */
	onDispose(fn: () => void): void;
	/** Where the world's bytes are. A plugin that hands the bytes to a worker
	 * or to a wasm module reads the three facts here. */
	readonly memory: PluginMemory;
	/** Claim the body of the systems this plugin routes, and take back the one
	 * call that turns the route on and off. A world holds one route, so a
	 * second install is a fault. */
	installRoute(planner: SystemRoutePlanner): RouteControl;
	/** Add a store this plugin owns to the destroy purge, `stateHash` and the
	 * world snapshot. Cold. */
	registerStorage(provider: StorageProvider): void;
}

/** An optional subsystem, and the facade surface it contributes.
 *
 * `install` receives the host because that is where the seams live: a plugin
 * builds its service from a host record the store hands out, gives the service
 * back through an install method, and returns its facade.
 *
 * `out X` (declared covariance) is what lets a plugin list be typed
 * `readonly Plugin<object>[]`: `X` appears only in `install`'s return, so
 * covariance is the honest direction and a concrete plugin is usable where
 * any plugin is expected. Left unannotated, the compiler measures `X` from
 * the whole interface and the list bound rejects every real plugin. */
export interface Plugin<out X extends object> {
	/** Names the plugin in a `PLUGIN_NOT_INSTALLED` fault. Matches the
	 * published subpath, so the message can name the import that fixes it. */
	readonly name: string;
	/** The plugins this one reads through, by name. `ECS.create` walks
	 * the plugin list in order, so a dependency has to come first in the list,
	 * and a missing one is a fault at construction. */
	readonly requires?: readonly string[];
	install(host: PluginHost): X;
}

type SurfaceOf<E> = E extends Plugin<infer X> ? X : never;

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
	k: infer I
) => void
	? I
	: never;

/** The combined facade surface of a plugin list. `ECS.create` intersects this
 * with the world, so `ecs.relations` exists exactly when `relations()` is in
 * the list. */
// contract: PLUGIN-9
export type PluginsOf<P extends readonly unknown[]> = UnionToIntersection<SurfaceOf<P[number]>> &
	object;

function worldOnly(what: string): ECSError {
	return new ECSError(
		ECS_ERROR.PLUGIN_NOT_INSTALLED,
		`${what} needs a world, and this plugin was installed on a bare store. ` +
			"Build the world with ECS.create({ plugins: [...] }) instead"
	);
}

// contract: PLUGIN-8
export function storeOnlyHost(store: Store): PluginHost {
	return {
		store,
		changes: store,
		registerStorage: (provider) => store.registerStorage(provider),
		get world(): ECS {
			throw new ECSError(
				ECS_ERROR.PLUGIN_NOT_INSTALLED,
				"this plugin needs a world, and it was installed on a bare store. " +
					"Build the world with ECS.create({ plugins: [...] }) instead"
			);
		},
		onSettle(): void {
			throw new ECSError(
				ECS_ERROR.PLUGIN_NOT_INSTALLED,
				"a settle hook needs a world, and this plugin was installed on a bare store. " +
					"Build the world with ECS.create({ plugins: [...] }) instead"
			);
		},
		get context(): SystemContext {
			throw new ECSError(
				ECS_ERROR.PLUGIN_NOT_INSTALLED,
				"this plugin needs a world, and it was installed on a bare store. " +
					"Build the world with ECS.create({ plugins: [...] }) instead"
			);
		},
		onPrewarm(): void {
			throw worldOnly("a prewarm hook");
		},
		onDispose(): void {
			throw worldOnly("a dispose hook");
		},
		get memory(): PluginMemory {
			throw worldOnly("the world's memory layout");
		},
		installRoute(): RouteControl {
			throw worldOnly("a system dispatch route");
		}
	};
}
