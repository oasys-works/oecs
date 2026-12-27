/***
 * Entity ids. Packs a slot and its generation into one number, and holds the
 * errors for an id that is not usable.
 *
 * `entity_allocator.ts` issues the ids.
 ***/

import { Brand, unsafeCast } from "../../type_primitives";
import { ECS_ERROR, ECSError } from "./utils/error";
import { TOTAL_PACKED_BITS } from "./utils/constants";
import { DEV } from "../../dev_flag";

declare const storedEntity: unique symbol;

/** An id that was usable once. The entity can be dead by now, so `isAlive`
 * stands between it and every call that takes an `EntityID`. */
export type StoredEntity = number & { readonly [storedEntity]: true };

/** An id that is usable now. It is also a `StoredEntity`. */
export type EntityID = StoredEntity & Brand<number, "entity_id">;

/**
 * Compile-time readonly view of a `Uint32Array` whose elements are packed
 * `EntityID`s, `Archetype.entityIds` returns this, so `ids[i]` is already
 * branded and consumers don't re-brand by hand. Blocks index writes at the
 * type layer.
 *
 * **Advisory, not a runtime barrier**, same caveat as `ReadonlyColumn`: the
 * underlying value is the live mutable buffer, and indexing past
 * `totalCount - 1` reads stale slots (the brand can't catch that).
 */
export interface ReadonlyEntityIDArray {
	readonly [index: number]: EntityID;
	readonly length: number;
}

// contract: ENTITY-1
export const INDEX_BITS = 20;
export const INDEX_MASK = (1 << INDEX_BITS) - 1;
export const MAX_INDEX = INDEX_MASK;
export const GENERATION_BITS = TOTAL_PACKED_BITS - INDEX_BITS;
export const MAX_GENERATION = (1 << GENERATION_BITS) - 1;

// contract: ENTITY-2
export const RETIRED_GENERATION = MAX_GENERATION;
export const MAX_LIVE_GENERATION = MAX_GENERATION - 1;

// contract: ENTITY-19
export const FIRST_WORN_GENERATION = 1 << (30 - INDEX_BITS);

export const MAX_ENTITY_ID = (MAX_GENERATION << INDEX_BITS) | MAX_INDEX;

export const createEntityId = (index: number, generation: number): EntityID => {
	if (DEV) {
		if (index < 0 || index > MAX_INDEX) {
			throw new ECSError(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		}

		if (generation < 0 || generation > MAX_GENERATION) {
			throw new ECSError(ECS_ERROR.EID_MAX_GEN_OVERFLOW);
		}
	}
	return unsafeCast<EntityID>((generation << INDEX_BITS) | index);
};

export const getEntityIndex = (id: StoredEntity): number => id & INDEX_MASK;

// contract: ENTITY-1
export const getEntityGeneration = (id: StoredEntity): number => (id as number) >> INDEX_BITS;

// contract: ENTITY-1
const isEntityIdShape = (id: unknown): boolean =>
	((id as number) | 0) === id && (id as number) >= 0;

export const entityNotAliveError = (op: string, id: EntityID, detail?: string): ECSError => {
	if (!isEntityIdShape(id))
		return new ECSError(
			ECS_ERROR.ENTITY_NOT_ALIVE,
			`${op}: ${String(id)} is not an entity id${detail ? `, ${detail}` : ""}. A read past the end of an array and a call that found nothing both give such a value. Pass an id that spawn returned`,
			{ entity: id, op }
		);
	return new ECSError(
		ECS_ERROR.ENTITY_NOT_ALIVE,
		`${op}: entity ${id} (index ${getEntityIndex(id)}, generation ${getEntityGeneration(
			id
		)}) is not alive${detail ? `, ${detail}` : ""}. It was destroyed, never created, or the handle is stale. Guard with isAlive() first`,
		{ entity: id, index: getEntityIndex(id), generation: getEntityGeneration(id), op }
	);
};

// contract: RELATION-22
export const undefinedTargetError = (op: string): ECSError =>
	entityNotAliveError(`${op} target`, undefined as unknown as EntityID);

export const assertEntityId = (op: string, id: StoredEntity): void => {
	if (!isEntityIdShape(id)) throw entityNotAliveError(op, id as EntityID);
};
