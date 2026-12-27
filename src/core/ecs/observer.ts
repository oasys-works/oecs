/***
 * The observer seam. What a caller passes to `ecs.observe`, and the two interfaces
 * between the world and the observers plugin.
 *
 * `store.ts` implements `ObserverHost`, and the registry in
 * `src/plugins/observers` implements `ObserverHooks`.
 ***/

import type { ArchetypeView } from "./archetype_types";
import type { ChangeFeed } from "./change_feed";
import type { EntityID, StoredEntity } from "./entity";
import type { FrameTraceSink } from "./frame_trace";
import type { Heard, ReaderPosition } from "./heard";
import type { SystemContext } from "./system_context";
import type { SystemAccessDeclaration, SystemDescriptor } from "./system";

export interface ObserverHost extends ChangeFeed {
	readonly trace: FrameTraceSink | null;
	simulating: boolean;
	reportsSet(cid: number, eid: EntityID): boolean;
	reportsSparseSet(sid: number, eid: EntityID): boolean;
	heard: Heard | null;
	beginRun(): void;
	openHeardFlush(): Heard | null;
	closeHeardFlush(heard: Heard): void;
	endRun(end: number, reader: ReaderPosition): number;
}

export interface ObserverHooks {
	descriptors(): SystemDescriptor[];
	dispatchSet(run: number): void;
}

/** Per-entity observer callback (onAdd, onRemove, onDisable and onEnable, and
 * per-entity onSet). */
export type ObserverFn = (entityId: EntityID, ctx: SystemContext) => void;
/** The onRemove callback. A despawn calls it after the entity died. */
// contract: ENTITY-18
export type RemoveObserverFn = (entityId: StoredEntity, ctx: SystemContext) => void;
/** Archetype-granular onSet callback, fires once per changed archetype-column.
 * The consumer iterates `arch.entityCount` rows itself. */
export type ArchetypeObserverFn = (arch: ArchetypeView, ctx: SystemContext) => void;

interface ObserverConfigBase {
	onAdd?: ObserverFn;
	onRemove?: RemoveObserverFn;
	onDisable?: ObserverFn;
	onEnable?: ObserverFn;
	access?: Partial<SystemAccessDeclaration> & { readonly exclusive?: boolean };
	yieldExisting?: boolean;
	name?: string;
}

/** Per-entity onSet: `onSet(eid, ctx)` fires once per changed entity, drained
 * from the opt-in per-row dirty list (registering this enables dirty tracking
 * for the component, the dirty list + dedup bit). */
export interface EntitySetObserverConfig extends ObserverConfigBase {
	onSet: ObserverFn;
	granularity: "entity";
}

/** Archetype-granular onSet (default): `onSet(arch, ctx)` fires once per
 * changed archetype-column (the change tick), in canonical archetype order. Free
 * write path. */
export interface ArchetypeSetObserverConfig extends ObserverConfigBase {
	onSet: ArchetypeObserverFn;
	granularity?: "archetype";
}

/** Structural-only observer, no onSet. */
export interface StructuralObserverConfig extends ObserverConfigBase {
	onSet?: undefined;
	granularity?: undefined;
}

export type ObserverConfig =
	| StructuralObserverConfig
	| EntitySetObserverConfig
	| ArchetypeSetObserverConfig;

/** Handle returned by `ecs.observe(...)`. `dispose()` unregisters. Safe to
 * call more than once. */
export interface ObserverHandle {
	dispose(): void;
	/** `using h = ecs.observe(C, {...})`, explicit-resource-management sugar
	 * over {@link dispose} (TC39 `Symbol.dispose`). */
	[Symbol.dispose](): void;
}
