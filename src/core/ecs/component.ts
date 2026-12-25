/***
 * Component. Schema definition and phantom-typed handles.
 *
 * Components are defined as records mapping field names to typed array tags:
 *
 *   const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
 *   const Energy = ecs.registerComponent({ current: "i32", max: "i32" });
 *
 * Or via array shorthand (defaults to "f64"):
 *
 *   const Vel = ecs.registerComponent(["vx", "vy"] as const);
 *
 * At runtime, a ComponentDef<S> is only a ComponentID (branded number).
 * The generic S is erased but carried at compile-time, enabling
 * type-safe column access: the mutable arch.getColumnMut(Pos, "x", tick) returns
 * Float64Array, arch.getColumnMut(Energy, "current", tick) returns Int32Array.
 * The read-only arch.getColumnRead(...) returns a `ReadonlyColumn` view.
 *
 * Tag components (empty schema) participate in archetype matching
 * but store no data:
 *
 *   const Frozen = ecs.registerTag();
 *   ecs.addComponent(e, Frozen);    // no values needed
 *
 ***/

import {
	Brand,
	validateAndCast,
	isNonNegativeInteger,
	type TypedArrayTag
} from "../../type_primitives";

export type ComponentID = Brand<number, "component_id">;
export const asComponentId = (value: number) =>
	validateAndCast<number, ComponentID>(
		value,
		isNonNegativeInteger,
		"ComponentID must be a non-negative integer"
	);

/** Core schema type: maps field names to typed array tags. */
export type ComponentSchema = Readonly<Record<string, TypedArrayTag>>;

/** Compile-time tag → TypedArray mapping. */
export type TagToTypedArray = {
	f32: Float32Array;
	f64: Float64Array;
	i8: Int8Array;
	i16: Int16Array;
	i32: Int32Array;
	u8: Uint8Array;
	u16: Uint16Array;
	u32: Uint32Array;
};

/** Maps schema fields to their value object: { x: number, y: number }. */
export type FieldValues<S extends ComponentSchema> = {
	readonly [K in keyof S]: number;
};

/**
 * Values argument tuple for attaching a component of schema `S`, empty for a
 * tag, a single optional partial-values map otherwise. A tag schema
 * (`Record<string, never>`) would otherwise degenerate: `keyof` an
 * index-signature record is `string`, so `Partial<FieldValues<…>>` collapses to
 * `Record<string, number>` and `Frozen({ anything: 1 })` compiles. The
 * conditional forbids values on tags outright. A schema-erased `ComponentDef`
 * falls into the valued branch, so untyped call sites keep the loose shape.
 */
export type ValuesArg<S extends ComponentSchema> =
	S extends Record<string, never> ? [] : [values?: Partial<FieldValues<S>>];

/**
 * `FieldValues` for APIs where the values object is required and complete
 * (`addComponent`'s valued overload, the host-seam `SpawnEntry`). Guards the
 * same tag degeneracy as `ValuesArg`: a tag accepts only the empty object
 * (`Record<string, never>`, every property typed `never`), so
 * `addComponent(e, Frozen, { x: 1 })` is a compile error while the
 * tag-overload-less call sites can still pass `{}`.
 */
export type CompleteFieldValues<S extends ComponentSchema> =
	S extends Record<string, never> ? Record<string, never> : FieldValues<S>;

/**
 * Trailing-argument tuple for the attach surfaces (`ctx.commands.add`'s
 * explicit-values form, `ctx.addSparse`): a tag takes no values argument, a valued schema requires a
 * complete one. Encodes the former tag and valued overload pair as one signature,
 * which the typed system seam needs, its `def` parameter is a single
 * declared-access-constrained type param, and per-schema overloads would
 * re-introduce the tag-vs-valued split on top of it.
 */
export type AttachValuesArg<S extends ComponentSchema> =
	S extends Record<string, never> ? [] : [values: CompleteFieldValues<S>];

/** Maps schema fields to their specific typed array columns. */
export type ColumnsForSchema<S extends ComponentSchema> = {
	readonly [K in keyof S]: ReadonlyColumn;
};

/**
 * Mutable sibling of `ColumnsForSchema`, the field-keyed column group handed
 * back by `forEachColumns`'s `cols.mut(def)` (no `readonly`, since the whole point
 * is in-place writes). The change-tick is stamped once when the group is
 * resolved, so the per-row loop is plain typed-array indexing.
 */
export type MutableColumnsForSchema<S extends ComponentSchema> = {
	[K in keyof S]: TagToTypedArray[S[K]];
};

// Phantom slot carrying the schema outside the call signature (see ComponentDef).
declare const __schema: unique symbol;
declare const __storage: unique symbol;

export type StorageKind = "dense" | "sparse";

/**
 * A component handle. **Callable**: `Pos({ x, y })` produces a `Bundle` (omitted
 * fields zero-fill at attach), so one varargs shape, `spawn(Pos({x,y}),
 * Vel({vx:1}), IsEnemy)`, replaces the older incompatible attach shapes. A bare
 * `Pos` (uncalled) still stands in for a tag, or for all-zero values, wherever a
 * `BundleOrDef` is accepted.
 *
 * The numeric component id lives on `.id` (registration order). Consumers treat
 * the def as an opaque handle. Internal code reads `def.id` where it needs the
 * raw id. The call signature's `S` makes `ComponentDef<{x:"f64"}>` distinct from
 * `ComponentDef<{vx:"f64"}>`.
 *
 * The optional `[__schema]` slot never exists at runtime. It re-states `S` in a
 * covariant tuple position so that a tag def type is not a universal assignment
 * sink. Through the call signature alone every def is assignable to
 * `ComponentDef<Record<string, never>>` (the tag callable takes no required
 * args and any `Bundle` satisfies its return), which would let one tag in a
 * system's declared-access union admit every component at compile time
 * (`DeclaredRead` and friends in system.ts). With the slot, a
 * valued schema is not assignable to the tag schema (`"f64" ⊀ never`), while
 * schema erasure (`ComponentDef<S>` → bare `ComponentDef`) still works because
 * every schema is assignable to `ComponentSchema`.
 *
 * Build one with `createComponentDef`. Never construct by hand.
 */
export interface ComponentDef<
	S extends ComponentSchema = ComponentSchema,
	K extends StorageKind = StorageKind
> {
	(...values: ValuesArg<S>): Bundle<S, K>;
	readonly id: ComponentID;
	readonly [__schema]?: [S];
	readonly [__storage]?: K;
}

export type DenseComponentDef<S extends ComponentSchema = ComponentSchema> = ComponentDef<
	S,
	"dense"
>;

export type SparseComponentDef<S extends ComponentSchema = ComponentSchema> = ComponentDef<
	S,
	"sparse"
>;

// Equal to STORE_DESCRIPTOR_COMPONENT_LIMIT, so no sparse id is a mask bit.
export const SPARSE_ID_BASE = 128;

export function isSparseDef(def: ComponentHandle): def is SparseComponentDef {
	return (def.id as number) >= SPARSE_ID_BASE;
}

export function sparseIdOf(def: SparseComponentDef): number {
	return (def.id as number) - SPARSE_ID_BASE;
}

// The inner test drops `any`, which every branch would accept.
export type SparseIn<D> =
	D extends SparseComponentDef<any> ? ([D] extends [DenseComponentDef<any>] ? never : D) : never;

export type DenseOnly<
	D,
	M extends string = "a sparse component has no columns, use forEachEntity with a cursor"
> = [SparseIn<D>] extends [never] ? unknown : [M];

export type HasDense<D> = DenseOnly<D, "ask hasSparse about a sparse component">;

/**
 * Recover a def's schema type: `SchemaOf<typeof Pos>` is `{x:"f64", y:"f64"}`.
 * The typed `SystemContext` methods (system.ts) constrain their `def`
 * parameter to the system's declared-access union and use this to type the
 * field argument, in place of taking `ComponentDef<S>` directly.
 */
export type SchemaOf<D> = D extends ComponentDef<infer S extends ComponentSchema> ? S : never;

/**
 * `unknown` if `D` is one of the query's declared terms, else an error tuple,
 * the query-seam sibling of system.ts's `DeclaredRead`.
 * `Query.forEachColumns`'s cursor and `ArchetypeView`'s column
 * accessors intersect this into their `def` parameter so fetching a component
 * that is not a term of the iterating query fails to compile (previously
 * caught only by the dev-mode access check, and only when the system's
 * declaration was itself wrong). Same encoding rules as the system asserts:
 * stable `D extends ComponentDef<any>` constraints keep instantiations
 * mutually assignable, and the conditional keys on the signature's own `D`.
 */
export type DeclaredQueryTerm<Defs extends readonly ComponentDef<any>[], D> = [D] extends [
	Defs[number]
]
	? unknown
	: ["component is not a term of this query, add it with .and(...)", D];

/** Options bag accepted by `registerComponent`. */
export interface ComponentRegisterOptions<K extends StorageKind = StorageKind> {
	/** `"sparse"` keeps values by entity index, so its memory follows the highest index. */
	readonly storage?: K;
	/** Debug label for diagnostics, errors then read `'Pos' (component 5)`
	 * instead of `component 5`. Never affects behaviour, layout, or hashing. */
	readonly name?: string;
}

/**
 * Schema-erased component handle, only the `.id`. Internal, schema-agnostic
 * code (access checks, dirty-set notes, field-id lookup) takes this instead of
 * `ComponentDef`: the callable signature makes `ComponentDef<S>` *invariant* in
 * `S` (a generic `ComponentDef<S>` is not assignable to `ComponentDef`), but
 * every `ComponentDef<S>` is assignable to `ComponentHandle` because it carries
 * `.id`. Use it wherever only the id is read.
 */
export type ComponentHandle = { readonly id: ComponentID; readonly [__storage]?: StorageKind };

// ── Callable bundles ───────────────────────────────────────────
// A `Bundle` pairs a component def with the values to write. A `BundleOrDef` is
// therefore `Bundle | ComponentDef`, both objects now (the def is a callable),
// so the runtime tells them apart with a `typeof === "function"` test (a bare
// callable def vs a plain `{def, values}` bundle object).

// Shared frozen empty, assignable to `Partial<FieldValues<S>>` for any S (the
// empty object type has no index signature, so it satisfies all-optional props).
const NO_VALUES = Object.freeze({});

/**
 * Mint a callable `ComponentDef` for a freshly-registered component id. The
 * returned function produces a `Bundle` when called (`Pos({x,y})`) and carries
 * its numeric id on a non-enumerable `.id`, invisible to a spread and to `JSON`.
 * The single cast bridges the function value to the branded handle type, the
 * `.id` is installed at runtime by `defineProperty` (the branded-ID boundary).
 */
export function createComponentDef<S extends ComponentSchema, K extends StorageKind = StorageKind>(
	id: ComponentID
): ComponentDef<S, K> {
	const def = ((values?: Partial<FieldValues<S>>): Bundle<S, K> => ({
		def,
		values: values ?? NO_VALUES
	})) as unknown as ComponentDef<S, K>;
	Object.defineProperty(def, "id", { value: id, enumerable: false });
	return def;
}

export interface Bundle<
	S extends ComponentSchema = ComponentSchema,
	K extends StorageKind = StorageKind
> {
	readonly def: ComponentDef<S, K>;
	// Partial, an omitted field zero-fills at attach (`writeFields`'s `?? 0`),
	// so a bundle need not carry every field.
	readonly values: Partial<FieldValues<S>>;
}

/** Either a populated bundle or a bare def, a tag with all fields zero. */
export type BundleOrDef<S extends ComponentSchema = ComponentSchema> = Bundle<S> | ComponentDef<S>;

/** Re-validate one bundle-or-def item against its own def's schema. A bare def
 * (the callable) passes as-is. A bundle is re-stated as `Bundle<S>` for its
 * def's `S`, so a hand-written `{ def, values }` literal whose fields don't
 * match the def is rejected, closing the raw-literal leak that `bundle(Pos,…)`
 * and `Pos(…)` never had (those validate at their own call site). Per-element
 * mapper for `StrictBundles`. */
export type StrictBundle<T> = T extends ComponentDef
	? T
	: T extends { def: ComponentDef<infer S, infer K> }
		? Bundle<S, K>
		: never;

/** Mapped tuple over a bundle-or-def varargs list, each element re-checked
 * against its own def's schema. The SolidJS-`on` per-element pattern (pull the
 * tuple apart, map every element), over callable bundles instead of
 * `{ def, values }` entry-objects. The one strictness mechanism shared by
 * `spawnBundle`, `addComponents`, and `template`. */
export type StrictBundles<Items extends readonly BundleOrDef[]> = {
	[K in keyof Items]: StrictBundle<Items[K]>;
};

/** Recover the def tuple from a bundle-or-def varargs list, so `template(...)`
 * still returns `Template<[Pos, Vel]>`, the typed key set that `spawn`'s
 * `overrides` (`TemplateOverrides`) maps over. Also a per-element tuple map. */
export type DefsOf<Items extends readonly BundleOrDef[]> = {
	[K in keyof Items]: Items[K] extends { def: infer D extends ComponentDef }
		? D
		: Items[K] extends ComponentDef
			? Items[K]
			: never;
};

/** Pair a component def with field values to attach. Omitted fields zero-fill.
 * A tag def takes no values (see `ValuesArg`). */
export function bundle<S extends ComponentSchema, K extends StorageKind>(
	def: ComponentDef<S, K>,
	...values: ValuesArg<S>
): Bundle<S, K> {
	return { def, values: (values as [Partial<FieldValues<S>>?])[0] ?? NO_VALUES };
}

/** Extract the def from a `BundleOrDef`. A bare def is the callable. A bundle
 * is a plain object. */
export function bundleDef(item: BundleOrDef): ComponentDef {
	return typeof item === "function" ? item : item.def;
}

/** Extract the values from a `BundleOrDef` (a bare def contributes no values). */
export function bundleValues(item: BundleOrDef): Readonly<Record<string, number>> {
	return typeof item === "function" ? NO_VALUES : (item.values as Readonly<Record<string, number>>);
}

/**
 * Compile-time readonly view of a typed array column. Blocks index writes at
 * the type layer.
 *
 * **Advisory, not a runtime barrier:** the value behind this type is the live
 * mutable backing `TypedArray` (`Archetype.getColumnRead` returns
 * `.buf as unknown as ReadonlyColumn`), so a deliberate cast can still write
 * through. For mutation use the mutable `Archetype.getColumnMut` (tick-bumping).
 * Enforced by the escape-hatch lint, not the runtime.
 */
export interface ReadonlyColumn {
	readonly [index: number]: number;
	readonly length: number;
}

/**
 * Compile-time readonly view of a Uint32Array. Blocks index writes at the type
 * layer. **Advisory, not a runtime barrier**, same caveat as `ReadonlyColumn`:
 * the underlying value is the live mutable buffer.
 */
export interface ReadonlyUint32Array {
	readonly [index: number]: number;
	readonly length: number;
}
