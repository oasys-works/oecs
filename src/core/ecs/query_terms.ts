/***
 * The terms of a query that are not in its component mask: the record that holds
 * them, and the filter that asks all terms about one archetype.
 *
 * `and`, `or` and `not` build the expressions for `Query.where`. `query.ts` derives
 * a record for each new query, and `store.ts` and the relations plugin read it when
 * they walk entities.
 ***/

import type { Archetype } from "./archetype";
import {
	isSparseDef,
	type ComponentDef,
	type ComponentHandle,
	type ComponentID
} from "./component";
import type { SparseComponentID } from "./sparse_store";
import type { RelationDef } from "./relation";
import type { BitSet } from "../../type_primitives";
import { componentDebugName, componentLabel } from "./debug_names";
import { ECSError, ECS_ERROR } from "./utils/error";
import { DEV } from "../../dev_flag";

const NO_SPARSE_TERMS: readonly SparseComponentID[] = Object.freeze([]);

const NO_OPTIONAL_TERMS: readonly ComponentID[] = Object.freeze([]);

const NO_RELATION_TERMS: readonly RelationDef[] = Object.freeze([]);

/** The non-dense query terms, carried as one frozen record.
 *
 * Every term here leaves the dense component mask alone, so a query that
 * carries one still shares its parent's live archetype list. They travel
 * together through each derive (`and`, `not`, `or`) and through each
 * driver seam below, so one parameter replaces the run of positional lists
 * those signatures used to repeat.
 *
 * A query that carries none of them holds `NO_TERMS`. That is why
 * `_carryNondense` decides with one reference comparison, where it used to
 * test each term in turn. The old shape spread one term across a constructor
 * parameter, a carry test and a `new Query` argument, and a term added to two
 * of the three went unnoticed. Add a term by adding a field here and a line to
 * `deriveTerms`.
 *
 * Cold path. Read once per `forEachArchetype` call, never per row. */
/** An archetype-level term a plugin contributes.
 *
 * The engine already answers three archetype questions with a bit mask: hold
 * these, hold none of these, hold one of these. A term answers a fourth in
 * whatever way the plugin wants, over the same input. `or(and(A, B), C)` is
 * one, and so is any predicate over the component mask.
 *
 * Where it runs. Once per archetype, per query, at the rebuild the store's
 * dirty epoch triggers. Never per row, and never per drive. A query that
 * carries no term reaches a rebuild body byte-identical to today's.
 *
 * What the caller guarantees. `matches` is pure and stable: one archetype
 * gives one answer for the life of the world. The archetype list is rebuilt
 * from scratch on each epoch, so an unstable term does not corrupt the list,
 * but it does make the matched set depend on when the epoch last advanced,
 * which nothing else in the query engine does.
 *
 * Cold path. Build the term once and hold it. */
export interface ArchetypeTerm {
	/** Names the term in a dev refusal. Diagnostics only, never a cache key. */
	readonly name: string;
	/** True when an archetype whose component mask is `mask` belongs. */
	// contract: QUERY-8
	matches(mask: BitSet): boolean;
}

const NO_ARCHETYPE_TERMS: readonly ArchetypeTerm[] = Object.freeze([]);

/** One operand of `and`, `or` or `not`. A component definition is a leaf, and
 * holding it is the whole question. Any `ArchetypeTerm` is a node, which is
 * how one combinator nests inside another. */
export type ArchetypeExpr = ComponentDef<any> | ArchetypeTerm;

export function assertDenseDef(def: ComponentHandle, api: string): void {
	if (isSparseDef(def)) {
		throw new ECSError(
			ECS_ERROR.SPARSE_QUERY_DENSE_PATH,
			`${api}: ${componentLabel(def)} has no archetype columns. Pass a component registered without { storage: "sparse" }`,
			{ component: def.id }
		);
	}
}

function exprMatcher(e: ArchetypeExpr, op: string): (mask: BitSet) => boolean {
	if (typeof e === "function") {
		// contract: QUERY-19
		if (DEV) assertDenseDef(e, op);
		const cid = e.id as number;
		return (mask: BitSet): boolean => mask.has(cid);
	}
	return (mask: BitSet): boolean => e.matches(mask);
}

function exprName(e: ArchetypeExpr): string {
	if (typeof e === "function") return componentDebugName(e) ?? `component ${e.id as number}`;
	return e.name;
}

/** Every operand holds. `and()` over nothing matches every archetype, the
 * identity of the conjunction, so a fold over an empty list narrows nothing.
 *
 * Pair it with `where`: `q.where(and(Pos, Vel))`. Prefer `q.and(Pos, Vel)`
 * when the operands are a flat list of definitions, because a dense term sets
 * a mask bit and picks the archetypes, where an expression tests each one.
 *
 * Cold path. Build the expression once and hold it, because `where` caches on
 * the term's identity. */
export function and(...terms: ArchetypeExpr[]): ArchetypeTerm {
	const parts = terms.map((e) => exprMatcher(e, "and"));
	const name = `and(${terms.map(exprName).join(", ")})`;
	return {
		name,
		matches(mask: BitSet): boolean {
			for (let i = 0; i < parts.length; i++) {
				if (!parts[i](mask)) return false;
			}
			// contract: QUERY-14
			return true;
		}
	};
}

/** One operand holds, or more. `or()` over nothing matches no archetype, the
 * identity of the disjunction. Cold path, same caching rule as `and`. */
export function or(...terms: ArchetypeExpr[]): ArchetypeTerm {
	const parts = terms.map((e) => exprMatcher(e, "or"));
	const name = `or(${terms.map(exprName).join(", ")})`;
	return {
		name,
		matches(mask: BitSet): boolean {
			for (let i = 0; i < parts.length; i++) {
				if (parts[i](mask)) return true;
			}
			// contract: QUERY-14
			return false;
		}
	};
}

/** No operand holds. Several operands read as one negated disjunction, which
 * is the same set as the conjunction of each negation, so `not(A, B)` matches
 * exactly what `Query.not(A, B)` matches. `not()` over nothing matches every
 * archetype. Cold path, same caching rule as `and`. */
export function not(...terms: ArchetypeExpr[]): ArchetypeTerm {
	const parts = terms.map((e) => exprMatcher(e, "not"));
	const name = `not(${terms.map(exprName).join(", ")})`;
	return {
		name,
		matches(mask: BitSet): boolean {
			for (let i = 0; i < parts.length; i++) {
				// contract: QUERY-13
				if (parts[i](mask)) return false;
			}
			// contract: QUERY-14
			return true;
		}
	};
}

export interface QueryTerms {
	readonly sparseIncludes: readonly SparseComponentID[];
	readonly sparseExcludes: readonly SparseComponentID[];
	readonly optionalTerms: readonly ComponentID[];
	readonly includesDisabled: boolean;
	readonly relationIncludes: readonly RelationDef[];
	readonly relationExcludes: readonly RelationDef[];
	readonly hierarchyTerm: HierarchyTerm | null;
	readonly archetypeTerms: readonly ArchetypeTerm[];
}

export const NO_TERMS: QueryTerms = Object.freeze({
	sparseIncludes: NO_SPARSE_TERMS,
	sparseExcludes: NO_SPARSE_TERMS,
	optionalTerms: NO_OPTIONAL_TERMS,
	includesDisabled: false,
	relationIncludes: NO_RELATION_TERMS,
	relationExcludes: NO_RELATION_TERMS,
	hierarchyTerm: null,
	archetypeTerms: NO_ARCHETYPE_TERMS
});

// contract: QUERY-5
export function deriveTerms(base: QueryTerms, patch: Partial<QueryTerms>): QueryTerms {
	return Object.freeze({
		sparseIncludes: patch.sparseIncludes ?? base.sparseIncludes,
		sparseExcludes: patch.sparseExcludes ?? base.sparseExcludes,
		optionalTerms: patch.optionalTerms ?? base.optionalTerms,
		includesDisabled: patch.includesDisabled ?? base.includesDisabled,
		relationIncludes: patch.relationIncludes ?? base.relationIncludes,
		relationExcludes: patch.relationExcludes ?? base.relationExcludes,
		hierarchyTerm: patch.hierarchyTerm !== undefined ? patch.hierarchyTerm : base.hierarchyTerm,
		archetypeTerms: patch.archetypeTerms ?? base.archetypeTerms
	});
}

const UNKNOWN = 0;
const YES = 1;
const NO = 2;

export class ArchetypeFilter {
	public readonly terms: QueryTerms;
	private readonly _include: BitSet;
	private readonly _exclude: BitSet | null;
	private readonly _anyOf: BitSet | null;
	// contract: ARCH-2, QUERY-8
	private readonly _verdicts: number[] | null;

	constructor(include: BitSet, exclude: BitSet | null, anyOf: BitSet | null, terms: QueryTerms) {
		this.terms = terms;
		this._include = include;
		this._exclude = exclude;
		this._anyOf = anyOf;
		this._verdicts = terms.archetypeTerms.length === 0 ? null : [];
	}

	// contract: QUERY-16
	public admits(arch: Archetype): boolean {
		const mask = arch.mask;
		return (
			mask.contains(this._include) &&
			(this._exclude === null || !mask.overlaps(this._exclude)) &&
			(this._anyOf === null || mask.overlaps(this._anyOf)) &&
			(this._verdicts === null || this._termsHold(arch, this._verdicts))
		);
	}

	private _termsHold(arch: Archetype, verdicts: number[]): boolean {
		const id = arch.id as number;
		while (verdicts.length <= id) verdicts.push(UNKNOWN);
		if (verdicts[id] === UNKNOWN)
			verdicts[id] = this.terms.archetypeTerms.every((term) => term.matches(arch.mask)) ? YES : NO;
		return verdicts[id] === YES;
	}
}

/** No depth limit on a `.hierarchy(R)` term, yield every matched entity
 * regardless of its depth in the tree. The default `maxDepth`. */
export const HIERARCHY_UNBOUNDED = Number.POSITIVE_INFINITY;

/** A `.hierarchy(R)` depth-ordering term. Records the exclusive relation
 * whose tree defines the order and the (optional) max depth to yield. Stored on
 * the Query and consumed by the `forEachEntity` hierarchy match path. Absent
 * (`null`) for the common case. */
export interface HierarchyTerm {
	/** The exclusive relation whose chain and tree defines the depth ordering. */
	readonly relation: RelationDef;
	/** Inclusive max depth to yield, where a root is 0. The walk skips an entity
	 * deeper than this. `HIERARCHY_UNBOUNDED` for no limit (bitECS `Hierarchy()`
	 * depth arg). */
	readonly maxDepth: number;
}

export function appendSparse(
	terms: readonly SparseComponentID[],
	id: number
): readonly SparseComponentID[] {
	for (let i = 0; i < terms.length; i++) {
		if ((terms[i] as number) === id) return terms;
	}
	return [...terms, id as SparseComponentID];
}

export function appendOptional(terms: readonly ComponentID[], id: number): readonly ComponentID[] {
	for (let i = 0; i < terms.length; i++) {
		if ((terms[i] as number) === id) return terms;
	}
	return [...terms, id as ComponentID];
}

export function appendRelation(
	terms: readonly RelationDef[],
	def: RelationDef
): readonly RelationDef[] {
	for (let i = 0; i < terms.length; i++) {
		if ((terms[i] as number) === (def as number)) return terms;
	}
	return [...terms, def];
}
