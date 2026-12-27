/***
 * Refs and cursors. An object with one property for each field of a component,
 * which reads and writes the columns at the row of one entity.
 *
 * `Store`, `ecs.ts` and `system_context.ts` make them. The columns come from
 * `archetype.ts` or `sparse_store.ts`.
 *
 *   __cols: columns by the global id of their field name
 *   __row: the row, or the entity slot of a sparse component
 ***/

import type { ComponentSchema } from "./component";
import { PlainValues } from "./value_read";
import type { AnyTypedArray, TypedArrayTag } from "../../type_primitives";
import { ECS_ERROR, ECSError } from "./utils/error";
import { DEV } from "../../dev_flag";
import { INDEX_MASK, type EntityID } from "./entity";
import { readElemOf, writeElemOf } from "./row_kinds";

const ENTITY_INDEX_MASK = INDEX_MASK;

/** Maps component schema to scalar get and set properties: { x: number, y: number }. */
export type ComponentRef<S extends ComponentSchema> = {
	-readonly [K in keyof S]: number;
};

/**
 * Read-only view of a component reference. This is an **advisory** barrier,
 * not a runtime safety boundary: the `readonly` properties block field writes
 * at the type layer, but the shared prototype installs working get and set for
 * both `ref()` and `refRead()`, so a deliberate cast can still write through
 * (and would skip the change-tick bump `ref()` performs). Treat it as "I
 * promise I am only reading". The typechecker holds the promise. Nothing else
 * does: no lint and no runtime check enforces it.
 */
export type ReadonlyComponentRef<S extends ComponentSchema> = {
	readonly [K in keyof S]: number;
};

/** Mutable single-entity cursor: field get and set plus `at(entity)`. */
export type ComponentCursor<S extends ComponentSchema> = {
	-readonly [K in keyof S]: number;
} & CursorSeek;

/**
 * Read-only cursor. **Advisory**, exactly like `ReadonlyComponentRef`: the
 * prototype carries working setters for both variants, so a deliberate cast
 * can still write through, and would skip the change-tick bump the mutable
 * variant performs.
 */
export type ReadonlyComponentCursor<S extends ComponentSchema> = {
	readonly [K in keyof S]: number;
} & CursorSeek;

export interface CursorSeek {
	/**
	 * Point this cursor at `entity`, resolving its archetype and row. Every
	 * subsequent field access reads or writes `entity` until the next `at()`.
	 *
	 * Returns the cursor, so a single-expression read stays one expression:
	 * `ecs.cursor(Pos).at(e).x`. In a loop, prefer calling it as a statement and
	 * reading fields off the cursor, that is the form the allocation-free path
	 * exists for.
	 */
	at(entity: EntityID): this;
}

export type AccessorColumns = AnyTypedArray[];

// contract: REF-1
export interface Accessor {
	__cols: AccessorColumns;
	__row: number;
	__home?: RowHome;
	__entity?: EntityID;
	__arch?: number;
}

export interface RowHome {
	isAt(entity: EntityID, archetype: number, row: number): boolean;
}

// contract: REF-3
export function rememberRow(
	accessor: object,
	home: RowHome,
	entity: EntityID,
	archetype: number
): void {
	const a = accessor as Accessor;
	a.__home = home;
	a.__entity = entity;
	a.__arch = archetype;
}

// contract: REF-5
export const RESERVED_FIELD_NAMES: readonly string[] = [
	"__cols",
	"__row",
	"__home",
	"__entity",
	"__arch"
];

export type CursorBinder = (cursor: Accessor, entity: unknown) => void;

export type SparseCursorCheck = (entity: unknown) => void;

// contract: REF-6
const fieldNameIds = new Map<string, number>();
const fieldNameKinds = new Map<string, TypedArrayTag | null>();
const fieldNamesById: string[] = [];
// contract: REF-1, COMP-8
const ACCESSOR_PROTO: object = Object.create(null);

// contract: REF-6
export function internFieldName(name: string, kind: TypedArrayTag): number {
	let id = fieldNameIds.get(name);
	if (id === undefined) {
		id = fieldNameIds.size;
		fieldNamesById.push(name);
		fieldNameIds.set(name, id);
		fieldNameKinds.set(name, kind);
		Object.defineProperty(ACCESSOR_PROTO, name, ACCESSORS[kind](id, name));
		return id;
	}
	const installed = fieldNameKinds.get(name);
	if (installed !== null && installed !== kind) {
		fieldNameKinds.set(name, null);
		Object.defineProperty(ACCESSOR_PROTO, name, mixedAccessor(id, name));
	}
	return id;
}

export function fieldGids(
	fieldNames: readonly string[],
	fieldTypes: readonly TypedArrayTag[]
): Int32Array {
	const n = fieldNames.length;
	const ids = new Int32Array(n);
	for (let i = 0; i < n; i++) ids[i] = internFieldName(fieldNames[i], fieldTypes[i]);
	return ids;
}

// contract: REF-4
export const NO_COLUMN: AnyTypedArray = new Float64Array(0);

function unpointedError(name: string): ECSError {
	return new ECSError(
		ECS_ERROR.FIELD_NOT_REGISTERED,
		`Field "${name}" was read from a cursor before its first at(entity). Point the cursor at an entity first`,
		{ field: name }
	);
}

function checkedCol(accessor: Accessor, gid: number, name: string): AnyTypedArray {
	const cols = accessor.__cols;
	if (isUnpointed(accessor)) {
		throw unpointedError(name);
	}
	const c = cols[gid];
	// contract: REF-4
	if (c === undefined || c === NO_COLUMN) {
		throw new ECSError(
			ECS_ERROR.FIELD_NOT_REGISTERED,
			`Field "${name}" is not a field of the component this accessor reads. Check the schema passed to registerComponent`,
			{ field: name }
		);
	}
	const home = accessor.__home;
	// contract: REF-3
	if (home && !home.isAt(accessor.__entity!, accessor.__arch!, accessor.__row)) {
		throw new ECSError(
			ECS_ERROR.REF_STALE,
			`Field "${name}" was used through a ref or a cursor of entity ${accessor.__entity}, which left the row since. A flush, a despawn or a component add or remove moves rows. Make a new ref, or call at(entity) again`,
			{ field: name, entity: accessor.__entity }
		);
	}
	return c;
}

type AccessorFactory = (gid: number, name: string) => PropertyDescriptor;

// contract: COMP-7
const ACCESSORS: Record<TypedArrayTag, AccessorFactory> = {
	f64: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Float64Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Float64Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	f32: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Float32Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Float32Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	i32: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int32Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int32Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	u32: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint32Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint32Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	i16: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int16Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int16Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	u16: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint16Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint16Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	i8: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int8Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Int8Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	}),
	u8: (gid, name) => ({
		get(this: Accessor) {
			const cols = this.__cols;
			return ((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint8Array)[this.__row];
		},
		set(this: Accessor, v: number) {
			const cols = this.__cols;
			((DEV ? checkedCol(this, gid, name) : cols[gid]) as Uint8Array)[this.__row] = v;
		},
		enumerable: true,
		configurable: true
	})
};

// contract: COMP-7
const mixedAccessor: AccessorFactory = (gid, name) => ({
	get(this: Accessor) {
		const cols = this.__cols;
		return readElemOf(DEV ? checkedCol(this, gid, name) : cols[gid], this.__row);
	},
	set(this: Accessor, v: number) {
		const cols = this.__cols;
		writeElemOf(DEV ? checkedCol(this, gid, name) : cols[gid], this.__row, v);
	},
	enumerable: true,
	configurable: true
});

// contract: COMP-1
export function plainValues(accessor: object): Record<string, number> {
	const cols = (accessor as Accessor).__cols;
	if (isUnpointed(accessor as Accessor)) throw unpointedError("*");
	const plain = new PlainValues();
	for (let gid = 0; gid < cols.length; gid++) {
		if (cols[gid] === NO_COLUMN) continue;
		const name = fieldNamesById[gid];
		plain[name] = (accessor as Record<string, number>)[name];
	}
	return plain;
}

// contract: COMP-1
export function valuesAfterThrow(values: object, error: unknown): Record<string, number> {
	const cols = (values as Accessor).__cols;
	if (cols === undefined || cols === EMPTY_COLS) throw error;
	return plainValues(values);
}

// contract: REF-1
export function createRef<S extends ComponentSchema>(
	cols: AccessorColumns,
	row: number
): ComponentRef<S> {
	const ref = Object.create(ACCESSOR_PROTO) as Accessor;
	ref.__cols = cols;
	ref.__row = row;
	return ref as unknown as ComponentRef<S>;
}

const CURSOR_RESERVED = "at";

// contract: REF-7
const EMPTY_COLS: AccessorColumns = [];

// contract: REF-7
const NO_ROW = -1;

const isUnpointed = ({ __cols, __row }: Accessor): boolean =>
	__cols === EMPTY_COLS || __row === NO_ROW;

function primeAccessorShapes(): void {
	const other: AccessorColumns = [];
	const ref = Object.create(ACCESSOR_PROTO) as Accessor;
	ref.__cols = EMPTY_COLS;
	ref.__row = 0;
	ref.__cols = other;
	ref.__row = 1;
	const cursor = Object.create(ACCESSOR_PROTO) as Accessor;
	cursor.__cols = EMPTY_COLS;
	cursor.__row = 0;
	Object.defineProperty(cursor, CURSOR_RESERVED, {
		value: function at() {},
		writable: false,
		enumerable: false,
		configurable: false
	});
	cursor.__cols = other;
	cursor.__row = 1;
}

primeAccessorShapes();

// contract: REF-1, REF-5
export function createCursor<S extends ComponentSchema>(
	fieldNames: readonly string[],
	bind: CursorBinder,
	cols: AccessorColumns = EMPTY_COLS
): ComponentCursor<S> {
	for (let i = 0; i < fieldNames.length; i++) {
		if (fieldNames[i] === CURSOR_RESERVED) {
			throw new ECSError(
				ECS_ERROR.FIELD_NOT_REGISTERED,
				`A component with a field named "${CURSOR_RESERVED}" cannot be read through a cursor, ` +
					`the name collides with the cursor's own \`${CURSOR_RESERVED}(entity)\` method. Rename the ` +
					`field, or read this component with getField or ref instead.`,
				{ field: fieldNames[i] }
			);
		}
	}
	const cursor = Object.create(ACCESSOR_PROTO) as Accessor;
	cursor.__cols = cols;
	cursor.__row = 0;
	Object.defineProperty(cursor, CURSOR_RESERVED, {
		value: function at(this: Accessor, entity: unknown) {
			bind(this, entity);
			return this;
		},
		writable: false,
		enumerable: false,
		configurable: false
	});
	return cursor as unknown as ComponentCursor<S>;
}

export interface SparseTickPlane {
	ticks: Float64Array | null;
	changedTick: number;
	stateTick: number;
}

export interface ChangeClock {
	readonly changeTick: number;
}

// contract: REF-1, REF-5, CHANGE-1
export function createSparseCursor<S extends ComponentSchema>(
	fieldNames: readonly string[],
	cols: AccessorColumns,
	check: SparseCursorCheck,
	plane: SparseTickPlane | null = null,
	clock: ChangeClock | null = null
): ComponentCursor<S> {
	for (let i = 0; i < fieldNames.length; i++) {
		if (fieldNames[i] === CURSOR_RESERVED) {
			throw new ECSError(
				ECS_ERROR.FIELD_NOT_REGISTERED,
				`A component with a field named "${CURSOR_RESERVED}" cannot be read through a cursor, ` +
					`the name collides with the cursor's own \`${CURSOR_RESERVED}(entity)\` method. Rename the ` +
					`field, or read this component with getField instead.`,
				{ field: fieldNames[i] }
			);
		}
	}
	const cursor = Object.create(ACCESSOR_PROTO) as Accessor;
	cursor.__cols = cols;
	cursor.__row = NO_ROW;
	const at =
		plane === null
			? function at(this: Accessor, entity: unknown) {
					if (DEV) check(entity);
					this.__row = (entity as number) & ENTITY_INDEX_MASK;
					return this;
				}
			: function at(this: Accessor, entity: unknown) {
					if (DEV) check(entity);
					const index = (entity as number) & ENTITY_INDEX_MASK;
					this.__row = index;
					const now = clock!.changeTick;
					plane.stateTick = now;
					const t = plane.ticks;
					if (t !== null) {
						t[index] = now;
						plane.changedTick = now;
					}
					return this;
				};
	Object.defineProperty(cursor, CURSOR_RESERVED, {
		value: at,
		writable: false,
		enumerable: false,
		configurable: false
	});
	return cursor as unknown as ComponentCursor<S>;
}
