/***
 * System. What a system is: the config that a caller writes, the descriptor that
 * the engine makes of it, and the types that hold a context to the declared
 * access.
 *
 * `ECS.registerSystem` builds descriptors here. `schedule.ts` orders and runs
 * them, `access_check.ts` reads their declared access, and `system_context.ts`
 * narrows its methods with the types.
 ***/

import { Brand, unsafeCast } from "../../type_primitives";
import { DEV } from "../../dev_flag";
import { ECSError, ECS_ERROR } from "./utils/error";
import type { ComponentDef, SparseComponentDef } from "./component";
import type { EntityID } from "./entity";
import type { RelationDef } from "./relation";
import type { ResourceKey } from "./resource";
import type { AccessDomain } from "./access_domain_types";
import type { SystemContext } from "./system_context";
import type { BackendSystemHandle } from "./compute_backend";
import type { Template } from "./store_types";
import type { Query } from "./query";

export type SystemID = Brand<number, "system_id">;

export const asSystemId = (value: number): SystemID => {
	if (DEV && !(Number.isInteger(value) && value >= 0)) {
		// contract: ERROR-3
		throw new ECSError(
			ECS_ERROR.INVALID_SYSTEM_ID,
			`system id must be an integer >= 0, got ${value}`
		);
	}
	return unsafeCast<SystemID>(value);
};

export type SystemFn = (ctx: SystemContext, deltaTime: number) => void;

/** A pair describing a mid-tick archetype transition.
 * If an entity has every component in `whenHas`, the system may `add`
 * or `remove` the listed components, transitioning the entity to a
 * new archetype. Used to pre-warm the archetype graph. */
export interface SystemTransition {
	readonly whenHas: readonly ComponentDef[];
	readonly add?: readonly ComponentDef[];
	readonly remove?: readonly ComponentDef[];
}

/** The access declaration as authored on a `SystemConfig`. `reads` and
 * `writes` are mandatory, and an empty array is explicit, not a missing
 * annotation. The rarer structural and resource fields are optional, and
 * absent reads as empty, mirroring the relation precedent. `spawns`
 * and `removes` entries accept a `Template` wherever a component list is
 * expected, registration expands it via `_normalizeAccess`. */
export interface SystemAccessConfig {
	/** Components the system reads but does not write. */
	readonly reads: readonly ComponentDef[];
	/** Components the system writes. A write is implicitly also a read. */
	readonly writes: readonly ComponentDef[];
	/** Archetype masks the system spawns entities into. Each entry is the
	 * union of components a spawned entity carries at flush time, an
	 * explicit def list, or a `Template` (expanded at registration). */
	readonly spawns?: readonly (readonly ComponentDef[] | Template)[];
	/** Components removed with `removeComponent`. A `Template` entry expands
	 * to its component list. */
	readonly removes?: readonly (ComponentDef | Template)[];
	/** `true` when the system destroys entities with `despawn`. */
	readonly despawns?: boolean;
	/** Mid-tick archetype transitions. See SystemTransition. */
	readonly transitions?: readonly SystemTransition[];
	/** Resources the system reads. */
	readonly resourceReads?: readonly ResourceKey<any>[];
	/** Resources the system writes. */
	readonly resourceWrites?: readonly ResourceKey<any>[];

	/** Relations the system reads with `targetOf`, `targetsOf` or `sourcesOf`
	 * (`hasRelation` is unchecked, mirroring `hasComponent`). */
	readonly relationReads?: readonly RelationDef[];
	/** Relations the system mutates with `addRelation` or `removeRelation`.
	 * A write implies a read. */
	readonly relationWrites?: readonly RelationDef[];

	/** Plugin access domains the system reads. */
	readonly domainReads?: readonly AccessDomain[];
	/** Plugin access domains the system writes. A write implies a read. */
	readonly domainWrites?: readonly AccessDomain[];
}

/** The normalized access declaration a registered system carries, what
 * `SystemDescriptor` exposes, and what `accessCheck` and prewarm consume. Produced
 * from the authored `SystemAccessConfig` by `_normalizeAccess`: absent
 * optional fields are the shared frozen empties, and every `Template` in
 * `spawns` and `removes` is expanded to its component list. */
export interface SystemAccessDeclaration extends SystemAccessConfig {
	readonly spawns: readonly (readonly ComponentDef[])[];
	readonly removes: readonly ComponentDef[];
	readonly despawns: boolean;
	readonly transitions: readonly SystemTransition[];
	readonly resourceReads: readonly ResourceKey<any>[];
	readonly resourceWrites: readonly ResourceKey<any>[];
}

/** A kernel body a worker can load. A worker cannot receive a closure, so a
 * kernel is addressed by a module and an export name. */
export type ParallelKernel =
	| {
			/** A compiled module. It is structured-clone safe, so one module object
			 * is shared with every worker. It imports the world's memory as
			 * `env.memory`, which the wasm backing supplies. */
			readonly wasm: WebAssembly.Module;
			readonly export: string;
			readonly js?: never;
	  }
	| {
			/** An absolute module URL each worker imports. */
			readonly js: string;
			readonly export: string;
			readonly wasm?: never;
	  };

/** One `(component, field)` pair a kernel takes, with the field name held to
 * the component's own schema. */
export type ParallelColumn<D> =
	D extends SparseComponentDef<any>
		? never
		: D extends ComponentDef<infer S>
			? readonly [D, Extract<keyof S, string>]
			: never;

/**
 * How a system runs across a pool of workers.
 *
 * The kernel receives, per matched archetype, one argument per declared column,
 * then `begin`, `end` and `dt`. A js kernel takes a typed array spanning the
 * whole column and indexes `begin` to `end`. A wasm kernel takes the absolute
 * byte offset of the column's first row and addresses row `r` at
 * `ptr + r * stride`, with the stride it knows from the field type.
 *
 * The workers take the rows in chunks. One worker can therefore get several calls
 * for one archetype, and another worker gets those rows in the next frame. Every
 * row comes once in a frame, so let the result for a row depend on that row alone.
 *
 * A parallel system stays a normal system: the same ordering, the same run
 * conditions, the same sets. Its `fn` runs below the row threshold, on a world
 * with no pool, and on a heap world.
 */
export interface ParallelConfig<D extends ComponentDef<any> = ComponentDef<any>> {
	readonly kernel: ParallelKernel;
	/** The kernel's argument order, one component and field for each. Every
	 * component named must be in `reads` or `writes` and in the query, and every
	 * component in `writes` must appear here. */
	readonly columns: readonly ParallelColumn<D>[];
	/** The total matched row count below which the system runs `fn` on the main
	 * thread. The default is a placeholder, and the caller must tune it. The
	 * crossover is a property of the machine and of the kernel, not of the
	 * engine, so no default is right for every world. */
	readonly minRows?: number;
	/** The query the kernel runs over. Defaults to the first entry of `queries`,
	 * resolved as a require-only query. Pass one built with `not` to get a
	 * require-and-exclude match. */
	readonly query?: Query<any>;
}

export interface SystemConfig extends SystemAccessConfig {
	fn?(ctx: SystemContext, deltaTime: number): void;
	name?: string;
	onAdded?(ctx: SystemContext): void;
	onRemoved?: () => void;
	dispose?: () => void;

	/** Components the system queries (via a captured `ecs.query(...)`), one
	 * group per query.
	 * Optional, when provided, `registerSystem` validates `queries ⊆ reads ∪
	 * writes` in `DEV` (`_assertQueriesDeclared`): a query term
	 * reads each listed component, so this fails fast at registration instead of
	 * at the first iteration's `accessCheck`. */
	queries?: readonly (readonly ComponentDef[])[];

	/** Grant this system full world access. It may read, write, add, remove and
	 * destroy any component, sparse, relation, or resource without declaring
	 * them. `accessCheck` skips its whole span in `DEV`, and a production build
	 * compiles that check out already. Trusted engine or host machinery that
	 * mutates components unknown at registration needs this. The host→ECS
	 * command-apply system is the canonical case, and a save and load or a debug
	 * system is another. It matches Bevy's "exclusive system" in spirit, where
	 * full access also means the system runs alone. This schedule is sequential
	 * today, so here it is purely the access grant. Use it sparingly. A normal
	 * system declares exactly what it touches. */
	exclusive?: boolean;

	/** Opt this system into pluggable-backend execution. When set **and**
	 * a `ComputeBackend` is attached to the ECS, the `Schedule` runs
	 * `backend.run(backendHandle)` in place of `fn`. Otherwise `fn` runs as the
	 * TS fallback (a no-op `fn` ⇒ the system is effectively skipped when no
	 * backend is attached). The handle is opaque to the engine, minted by the
	 * backend. The system still declares its `reads` and `writes` so the access span
	 * around the backend call authorises the shared-memory it touches, and so the
	 * scheduler can order it. See `ComputeBackend`. */
	backendHandle?: BackendSystemHandle;

	/** Opt this system into worker execution. When set **and** a pool is
	 * attached **and** the matched row count clears `parallel.minRows`, the
	 * schedule runs the kernel across the pool in place of `fn`. Otherwise `fn`
	 * runs, and the two must compute the same thing. See `ParallelConfig`. */
	parallel?: ParallelConfig;
}

/**
 * The type-level access record a `SystemContext` is parameterized by. Each
 * field is the union of handle types the system declared for that operation
 * (`never` = declared nothing). The interface itself is the permissive
 * default: every field `any`-typed, `destroy` undetermined.
 */
export interface SystemAccess {
	read: ComponentDef<any>;
	write: ComponentDef<any>;
	add: ComponentDef<any>;
	remove: ComponentDef<any>;
	// contract: ACCESS-12
	destroy: boolean;
	relationRead: RelationDef;
	relationWrite: RelationDef;
	resourceRead: ResourceKey<any>;
	resourceWrite: ResourceKey<any>;
}

/** `unknown` if `D` is in the system's declared read surface, else an error tuple. */
export type DeclaredRead<A extends SystemAccess, D> = [D] extends [A["read"]]
	? unknown
	: ["component is not declared in this system's reads or writes", D];

/** `unknown` if `D` is in the system's declared write surface, else an error tuple. */
export type DeclaredWrite<A extends SystemAccess, D> = [D] extends [A["write"]]
	? unknown
	: ["component is not declared in this system's writes", D];

/** `unknown` if `D` is an authorised addComponent target, else an error tuple. */
export type DeclaredAdd<A extends SystemAccess, D> = [D] extends [A["add"]]
	? unknown
	: ["component is not declared in this system's writes, spawns or transitions.add", D];

/** `unknown` if `D` is an authorised removeComponent target, else an error tuple. */
export type DeclaredRemove<A extends SystemAccess, D> = [D] extends [A["remove"]]
	? unknown
	: ["component is not declared in this system's removes or transitions.remove", D];

/** Relations are one nominal type, so this only distinguishes "declared some
 * relation access" from "declared none", the runtime check owns the rest.
 * Keyed on the call site's inferred `D` (like the component asserts) rather
 * than on `RelationDef` directly: a conditional whose check type is not a
 * signature type parameter resolves under the compiler's variance-annotation
 * validation markers and falsely flags the `out A` declaration (TS2636). */
export type DeclaredRelationRead<A extends SystemAccess, D> = [D] extends [A["relationRead"]]
	? unknown
	: ["no relation is declared in this system's relationReads or relationWrites"];

export type DeclaredRelationWrite<A extends SystemAccess, D> = [D] extends [A["relationWrite"]]
	? unknown
	: ["no relation is declared in this system's relationWrites"];

export type DeclaredResourceRead<A extends SystemAccess, K> = [K] extends [A["resourceRead"]]
	? unknown
	: ["resource key is not declared in this system's resourceReads or resourceWrites", K];

export type DeclaredResourceWrite<A extends SystemAccess, K> = [K] extends [A["resourceWrite"]]
	? unknown
	: ["resource key is not declared in this system's resourceWrites", K];

/** `commands.despawn` argument: blocked (with a readable error) only when
 * the access record proves `despawns` was not declared. */
export type DespawnArg<A extends SystemAccess> = [A["destroy"]] extends [false]
	? { "this system does not declare despawns: true, so despawn is not permitted": never }
	: EntityID;

export type DenseAccessDecl = readonly ComponentDef<any>[];
export type SpawnsAccessDecl = readonly (readonly ComponentDef<any>[] | Template<any>)[];
export type RemovesAccessDecl = readonly (ComponentDef<any> | Template<any>)[];
export type TransitionsAccessDecl = readonly SystemTransition[];
export type RelationsAccessDecl = readonly RelationDef[];
export type ResourcesAccessDecl = readonly ResourceKey<any>[];

type SpawnEntryDefs<E> =
	E extends Template<infer TDefs> ? TDefs[number] : E extends readonly (infer D)[] ? D : never;
type RemoveEntryDefs<E> = E extends Template<infer TDefs> ? TDefs[number] : E;
type TransitionAddDefs<T> = T extends {
	readonly add: readonly (infer D extends ComponentDef<any>)[];
}
	? D
	: never;
type TransitionRemoveDefs<T> = T extends {
	readonly remove: readonly (infer D extends ComponentDef<any>)[];
}
	? D
	: never;

/**
 * Compute the `SystemAccess` record for a set of declared access lists,
 * the type-level `computeSets` (access_check.ts).
 */
// contract: ACCESS-1
export type DeclaredAccess<
	R extends DenseAccessDecl,
	W extends DenseAccessDecl,
	Sp extends SpawnsAccessDecl = readonly never[],
	Rm extends RemovesAccessDecl = readonly never[],
	De extends boolean = false,
	Tr extends TransitionsAccessDecl = readonly never[],
	RR extends RelationsAccessDecl = readonly never[],
	RW extends RelationsAccessDecl = readonly never[],
	QR extends ResourcesAccessDecl = readonly never[],
	QW extends ResourcesAccessDecl = readonly never[]
> = {
	read: R[number] | W[number];
	write: W[number];
	add: W[number] | SpawnEntryDefs<Sp[number]> | TransitionAddDefs<Tr[number]>;
	remove: RemoveEntryDefs<Rm[number]> | TransitionRemoveDefs<Tr[number]>;
	destroy: [De] extends [false] ? false : true;
	relationRead: RR[number] | RW[number];
	relationWrite: RW[number];
	resourceRead: QR[number] | QW[number];
	resourceWrite: QW[number];
};

/**
 * The config shape the typed `registerSystem` overload infers. Structurally a
 * `SystemConfig`, but every declaration list is its own type parameter (one
 * inference site each, inferring a single config-object type parameter breaks
 * contextual typing of `fn`), `queries` is constrained to `reads ∪ writes`
 * (the compile-time declared-access lint), and `fn` and `onAdded` receive the narrowed
 * context. `fn` and `onAdded` use method syntax deliberately: methods relate
 * bivariantly, which is what lets an explicitly-annotated permissive
 * `fn(ctx: SystemContext, dt)` (the escape hatch) keep compiling.
 * `exclusive: true` configs take the dedicated permissive overload instead.
 */
export interface TypedSystemConfig<
	R extends DenseAccessDecl,
	W extends DenseAccessDecl,
	Sp extends SpawnsAccessDecl = readonly never[],
	Rm extends RemovesAccessDecl = readonly never[],
	De extends boolean = false,
	Tr extends TransitionsAccessDecl = readonly never[],
	RR extends RelationsAccessDecl = readonly never[],
	RW extends RelationsAccessDecl = readonly never[],
	QR extends ResourcesAccessDecl = readonly never[],
	QW extends ResourcesAccessDecl = readonly never[],
	A extends SystemAccess = DeclaredAccess<R, W, Sp, Rm, De, Tr, RR, RW, QR, QW>
> {
	readonly reads: R;
	readonly writes: W;
	readonly spawns?: Sp;
	readonly removes?: Rm;
	readonly despawns?: De;
	readonly transitions?: Tr;
	readonly resourceReads?: QR;
	readonly resourceWrites?: QW;
	readonly relationReads?: RR;
	readonly relationWrites?: RW;
	/** Not generic, because `SystemContext` has no domain method to narrow. */
	readonly domainReads?: readonly AccessDomain[];
	readonly domainWrites?: readonly AccessDomain[];
	/** Compile-time mirror of the declared-access lint: every query term ∈ reads ∪ writes. */
	readonly queries?: readonly (readonly (R[number] | W[number])[])[];
	name?: string;
	fn?(ctx: SystemContext<A>, deltaTime: number): void;
	onAdded?(ctx: SystemContext<A>): void;
	onRemoved?(): void;
	dispose?(): void;
	/** `boolean`, not `false`, so a config value typed `SystemConfig` (whose
	 * `exclusive` is `boolean | undefined`) still matches this overload. A
	 * literal `exclusive: true` config matches the dedicated permissive
	 * overload first by declaration order. */
	exclusive?: boolean;
	backendHandle?: BackendSystemHandle;
	/** The column list is held to `reads ∪ writes` at the type layer, the same
	 * mirror `queries` carries, and each field name to its component's schema. */
	readonly parallel?: ParallelConfig<R[number] | W[number]>;
}

export interface SystemDescriptor extends Readonly<SystemConfig> {
	readonly id: SystemID;
	/** @internal */
	readonly routePlan?: object;
	readonly passQuery?: Query<any>;
	/** @internal */
	readonly self?: object;
	readonly spawns: readonly (readonly ComponentDef[])[];
	readonly removes: readonly ComponentDef[];
	readonly despawns: boolean;
	readonly transitions: readonly SystemTransition[];
	readonly resourceReads: readonly ResourceKey<any>[];
	readonly resourceWrites: readonly ResourceKey<any>[];
}

const FROZEN_EMPTY: readonly never[] = Object.freeze([]);

function isTemplate(v: readonly ComponentDef[] | ComponentDef | Template): v is Template {
	return typeof v === "object" && !Array.isArray(v);
}

/** @internal */
// contract: SYSTEM-11
export const copyList = <L extends readonly unknown[] | undefined>(list: L): L =>
	(list === undefined ? list : [...list]) as L;

/** @internal */
// contract: SYSTEM-11
export function _normalizeAccess(config: SystemAccessConfig): SystemAccessDeclaration {
	let spawns: readonly (readonly ComponentDef[])[] = FROZEN_EMPTY;
	if (config.spawns !== undefined && config.spawns.length > 0) {
		spawns = config.spawns.map((entry) => (isTemplate(entry) ? entry.defs : [...entry]));
	}

	let removes: readonly ComponentDef[] = FROZEN_EMPTY;
	if (config.removes !== undefined && config.removes.length > 0) {
		const out: ComponentDef[] = [];
		for (const entry of config.removes) {
			if (isTemplate(entry)) out.push(...entry.defs);
			else out.push(entry);
		}
		removes = out;
	}

	return {
		reads: copyList(config.reads),
		writes: copyList(config.writes),
		spawns,
		removes,
		despawns: config.despawns === true,
		transitions:
			config.transitions?.map(({ whenHas, add, remove }) => ({
				whenHas: [...whenHas],
				add: copyList(add),
				remove: copyList(remove)
			})) ?? FROZEN_EMPTY,
		resourceReads: copyList(config.resourceReads) ?? FROZEN_EMPTY,
		resourceWrites: copyList(config.resourceWrites) ?? FROZEN_EMPTY,
		relationReads: copyList(config.relationReads),
		relationWrites: copyList(config.relationWrites),
		domainReads: copyList(config.domainReads),
		domainWrites: copyList(config.domainWrites)
	};
}

/** @internal */
export function _assertQueriesDeclared(config: SystemConfig): void {
	const groups = config.queries;
	if (groups === undefined || config.exclusive === true) return;

	const declared = new Set<number>();
	for (const def of config.reads) declared.add(def.id);
	for (const def of config.writes) declared.add(def.id);

	const undeclared = new Set<number>();
	for (const group of groups) {
		for (const def of group) {
			if (!declared.has(def.id)) undeclared.add(def.id);
		}
	}
	if (undeclared.size === 0) return;

	const who = config.name !== undefined ? `'${config.name}' ` : "";
	throw new ECSError(
		ECS_ERROR.QUERY_ACCESS_UNDECLARED,
		`system ${who}declares queries over component id(s) [${[...undeclared].join(", ")}] not in ` +
			`reads ∪ writes. A query term reads each listed component, so add the id(s) ` +
			`to 'reads' (or to 'writes' if the system also mutates them).`
	);
}

/** @internal */
export const _INTERNAL_EMPTY_ACCESS: SystemAccessDeclaration = Object.freeze({
	reads: Object.freeze<ComponentDef[]>([]),
	writes: Object.freeze<ComponentDef[]>([]),
	spawns: Object.freeze<readonly ComponentDef[][]>([]),
	removes: Object.freeze<ComponentDef[]>([]),
	despawns: false,
	transitions: Object.freeze<SystemTransition[]>([]),
	resourceReads: Object.freeze<ResourceKey<any>[]>([]),
	resourceWrites: Object.freeze<ResourceKey<any>[]>([]),
	relationReads: Object.freeze<RelationDef[]>([]),
	relationWrites: Object.freeze<RelationDef[]>([]),
	domainReads: Object.freeze<AccessDomain[]>([]),
	domainWrites: Object.freeze<AccessDomain[]>([])
});

/** @internal */
export function _createBareSystemConfig(fn: SystemFn): SystemConfig {
	if (DEV && fn.length >= 3) {
		throw new ECSError(
			ECS_ERROR.SYSTEM_FN_ARITY,
			`registerSystem got a ${fn.length}-parameter function with no query ` +
				`builder. A bare system function is (ctx, dt), and a query system is ` +
				`(q, ctx, dt) with the query builder as the second argument, as in ` +
				`registerSystem((q, ctx, dt) => …, (qb) => qb.and(…)). ` +
				`Without it, q would receive the SystemContext and dt would be undefined.`
		);
	}
	return { ..._INTERNAL_EMPTY_ACCESS, fn };
}

/** @internal */
export function _assertSystemRunnable(config: SystemConfig): void {
	if (config.fn === undefined && config.backendHandle === undefined) {
		throw new ECSError(
			ECS_ERROR.SYSTEM_FN_ARITY,
			`registerSystem: config${config.name ? ` '${config.name}'` : ""} has neither 'fn' nor 'backendHandle'. Provide a system body, or a backend handle for backend execution`
		);
	}
}

/** @internal */
// contract: SYSTEM-11
export function _readSystemConfig(
	config: SystemConfig
): SystemConfig & Record<keyof SystemConfig, unknown> {
	return {
		name: config.name,
		fn: config.fn,
		onAdded: config.onAdded,
		onRemoved: config.onRemoved,
		dispose: config.dispose,
		reads: config.reads,
		writes: config.writes,
		spawns: config.spawns,
		removes: config.removes,
		despawns: config.despawns,
		transitions: config.transitions,
		resourceReads: config.resourceReads,
		resourceWrites: config.resourceWrites,
		relationReads: config.relationReads,
		relationWrites: config.relationWrites,
		domainReads: config.domainReads,
		domainWrites: config.domainWrites,
		queries: config.queries,
		exclusive: config.exclusive,
		backendHandle: config.backendHandle,
		parallel: config.parallel
	};
}

/** @internal */
export function _createSystemDescriptor(
	config: SystemConfig,
	self: object | undefined,
	routePlan: object | undefined,
	passQuery: Query<any> | undefined,
	nextId: number
): SystemDescriptor {
	return Object.freeze({
		...config,
		..._normalizeAccess(config),
		self,
		routePlan,
		passQuery,
		id: asSystemId(nextId)
	});
}
