/***
 * Query and QueryBuilder. A query names a set of entities by its terms, and walks
 * the archetypes or the entities that match.
 *
 * `ecs.query` and `QueryBuilder` make one through the resolver that `ECS`
 * implements. The component mask picks the archetypes, and `query_terms.ts` holds
 * every other term. `changed_query.ts` wraps a query, and `chunk_columns.ts` gives
 * the columns to a chunk walk. The walks over entities are in `store.ts` and in the
 * relations plugin.
 ***/

import type { Archetype, ArchetypeView } from "./archetype";
import { allRowsOf } from "./archetype";
import type { EntityID, ReadonlyEntityIDArray } from "./entity";
import {
	isSparseDef,
	sparseIdOf,
	type ComponentDef,
	type ComponentID,
	type DenseOnly
} from "./component";
import type { SparseComponentID } from "./sparse_store";
import type { RelationDef } from "./relation";
import type { MatchedArchetypes } from "./query_registry";
import { BitSet } from "../../type_primitives";
import { ECSError, ECS_ERROR } from "./utils/error";
import { accessCheck } from "./access_check";
import { DEV } from "../../dev_flag";
import {
	ArchetypeFilter,
	HIERARCHY_UNBOUNDED,
	NO_TERMS,
	appendOptional,
	appendRelation,
	appendSparse,
	assertDenseDef,
	deriveTerms
} from "./query_terms";
import type { ArchetypeTerm, HierarchyTerm, QueryTerms } from "./query_terms";
import type { QueryResolver } from "./query_cache";
import { ChunkColumns } from "./chunk_columns";
import { ChangedQuery } from "./changed_query";

const AND = 0;
const NOT = 1;
const OR = 2;
const OPTIONAL = 3;
const CHANGED = 4;
const AND_RELATION = 5;
const NOT_RELATION = 6;
const HIERARCHY = 7;
// contract: QUERY-3
const VERBS = 8;

export class Query<Defs extends readonly ComponentDef[]> {
	// contract: QUERY-1
	private readonly _matched: MatchedArchetypes;
	public readonly defs: Defs;
	private readonly _resolver: QueryResolver;
	public readonly include: BitSet;
	private readonly _exclude: BitSet | null;
	private readonly _anyOf: BitSet | null;
	private _nonEmptyArchetypes: Archetype[] = [];
	private _lastSeenEpoch: number = -1;
	public readonly id: number;
	private _derived: Map<number, Query<any> | ChangedQuery<any>> | null = null;
	// contract: QUERY-4
	private _derivedWhere: WeakMap<ArchetypeTerm, Query<any>> | null = null;
	private _derivedToDepth: Map<RelationDef, Map<number, Query<any>>> | null = null;
	private _derivedDisabled: Query<any> | null = null;
	private readonly _filter: ArchetypeFilter;
	public readonly terms: QueryTerms;
	public readonly includesDisabled: boolean;

	constructor(
		matched: MatchedArchetypes,
		defs: Defs,
		resolver: QueryResolver,
		include: BitSet,
		exclude: BitSet | null,
		anyOf: BitSet | null,
		id: number,
		terms: QueryTerms = NO_TERMS
	) {
		this._matched = matched;
		this.defs = defs;
		this._resolver = resolver;
		this.include = include;
		this._exclude = exclude;
		this._anyOf = anyOf;
		this.id = id;
		this.terms = terms;
		this.includesDisabled = terms.includesDisabled;
		this._filter = new ArchetypeFilter(include, exclude, anyOf, terms);
	}

	private _remember<Q extends Query<any> | ChangedQuery<any>>(key: number, query: Q): Q {
		(this._derived ??= new Map()).set(key, query);
		return query;
	}

	// contract: QUERY-6
	private _assertDenseOnly(method: string): void {
		if (
			this.terms.sparseIncludes.length > 0 ||
			this.terms.sparseExcludes.length > 0 ||
			this.terms.relationIncludes.length > 0 ||
			this.terms.relationExcludes.length > 0 ||
			this.terms.hierarchyTerm !== null
		) {
			throw new ECSError(
				ECS_ERROR.SPARSE_QUERY_DENSE_PATH,
				`Query.${method} walks the dense archetype list alone, and this query carries a term it cannot see: a sparse component, andRelation, notRelation or hierarchy. Iterate it with forEachEntity instead.`
			);
		}
	}

	// contract: QUERY-7
	private _assertNoArchetypeTerm(method: string): void {
		const terms = this.terms.archetypeTerms;
		if (terms.length === 0) return;
		throw new ECSError(
			ECS_ERROR.QUERY_TERM_DENSE_PATH,
			`Query.${method} answers from the dense archetype list, and this query carries the archetype term ${terms[0].name}, which narrows that list. Read the matched archetypes with forEachArchetype instead.`
		);
	}

	// contract: QUERY-6
	private _isDenseOnly(): boolean {
		return (
			this.terms.sparseIncludes.length === 0 &&
			this.terms.sparseExcludes.length === 0 &&
			this.terms.relationIncludes.length === 0 &&
			this.terms.relationExcludes.length === 0 &&
			this.terms.hierarchyTerm === null
		);
	}

	/** First matching entity, or `undefined` when the query matches none, the
	 * singleton read (`player`, `camera`) without hand-rolling a forEachArchetype +
	 * closure capture. The walk stops at its first match. Only a query with
	 * `hierarchy()` walks to the end, because it needs the whole order first.
	 * "First" is iteration order, not spawn order, with more than one match
	 * the pick is arbitrary (use `singleEntity` to assert uniqueness). */
	public firstEntity(): EntityID | undefined {
		if (this._isDenseOnly()) {
			const archs = this.nonEmptyArchs();
			for (let i = 0; i < archs.length; i++) {
				const bound = this.includesDisabled ? archs[i].totalCount : archs[i].enabledCount;
				if (bound > 0) return archs[i].entityIds[0];
			}
			return undefined;
		}
		// contract: QUERY-20
		return this.terms.hierarchyTerm === null ? this._firstMatch(false) : this._walkAll().first;
	}

	private _walkAll(): { first: EntityID | undefined; count: number } {
		let first: EntityID | undefined;
		let count = 0;
		this.forEachEntity((e) => {
			if (count++ === 0) first = e;
		});
		return { first, count };
	}

	// contract: QUERY-20
	private _firstMatch(only: boolean): EntityID | undefined {
		if (DEV) this._assertRelationAccess();
		return this._resolver.firstSparseMatch(this._filter, this.nonEmptyArchs(), only);
	}

	/** The query's one matching entity. Throws `QUERY_NOT_SINGLETON` when the
	 * match count is 0 or >1, in production too, the singleton assertion for
	 * entities that must be unique (player, camera). Use `firstEntity` when the
	 * query can match none. */
	public singleEntity(): EntityID {
		let found: EntityID | undefined;
		let n: number;
		if (this._isDenseOnly()) {
			n = this.entityCount;
			found = this.firstEntity();
		} else {
			// contract: QUERY-20
			if (this.terms.hierarchyTerm === null) found = this._firstMatch(true);
			if (found !== undefined) return found;
			({ first: found, count: n } = this._walkAll());
		}
		if (n !== 1) {
			throw new ECSError(
				ECS_ERROR.QUERY_NOT_SINGLETON,
				`Query.singleEntity requires exactly 1 matching entity, found ${n}`,
				{ count: n }
			);
		}
		return found as EntityID;
	}

	/** Number of matching archetypes (including empty ones). */
	public get archetypeCount(): number {
		// contract: QUERY-6, QUERY-17
		if (DEV) this._assertDenseOnly("archetypeCount");
		// contract: QUERY-7
		if (DEV) this._assertNoArchetypeTerm("archetypeCount");
		return this._matched.archetypes.length;
	}

	/** Total entity count across all matching archetypes, enabled rows only by
	 * default, or all rows when `includeDisabled`. */
	public get entityCount(): number {
		// contract: QUERY-6, QUERY-17
		if (DEV) this._assertDenseOnly("entityCount");
		const archs = this.nonEmptyArchs();
		let total = 0;
		if (this.includesDisabled) {
			for (let i = 0; i < archs.length; i++) total += archs[i].totalCount;
		} else {
			for (let i = 0; i < archs.length; i++) total += archs[i].enabledCount;
		}
		return total;
	}
	/** @internal */
	public get excludeWords(): readonly number[] | null {
		// contract: QUERY-7
		if (DEV) this._assertNoArchetypeTerm("excludeWords");
		return this._exclude === null ? null : this._exclude.words;
	}

	public get archetypes(): readonly ArchetypeView<Defs>[] {
		// contract: QUERY-7
		if (DEV) this._assertNoArchetypeTerm("archetypes");
		if (this.includesDisabled) return this._matched.archetypes.map(allRowsOf);
		return this._matched.archetypes;
	}

	private _carryNondense(base: Query<any>): Query<any> {
		// contract: QUERY-3
		if (this.terms === NO_TERMS) return base;
		// contract: QUERY-5
		return new Query(
			base._matched,
			base.defs,
			this._resolver,
			base.include,
			base._exclude,
			base._anyOf,
			this._resolver.nextQueryId(),
			this.terms
		);
	}

	/** Extend required component set. Returns a new (cached) Query. */
	public and<D extends ComponentDef[]>(...comps: D): Query<[...Defs, ...D]> {
		if (comps.length === 1) {
			const cid = comps[0].id;
			const key = cid * VERBS + AND;
			const cached = this._derived?.get(key);
			if (cached !== undefined) return cached as Query<[...Defs, ...D]>;
			return this._andMiss(comps[0], cid, key) as Query<[...Defs, ...D]>;
		}
		// contract: QUERY-3
		let q: Query<any> = this;
		for (let i = 0; i < comps.length; i++) q = q.and(comps[i]);
		return q as Query<[...Defs, ...D]>;
	}

	/** @internal */
	private _andMiss(def: ComponentDef, cid: number, key: number): Query<any> {
		if (isSparseDef(def)) {
			return this._remember(
				key,
				this._deriveSparse(
					appendSparse(this.terms.sparseIncludes, sparseIdOf(def)),
					this.terms.sparseExcludes
				)
			);
		}
		// contract: QUERY-2
		const newInclude = this.include.copy();
		const newDefs = this.defs.slice() as ComponentDef[];
		if (!newInclude.has(cid)) {
			newInclude.set(cid);
			newDefs.push(def);
		}
		const result = this._carryNondense(
			this._resolver.resolveQuery(newInclude, this._exclude, this._anyOf, newDefs)
		);
		return this._remember(key, result);
	}

	/** Exclude archetypes that have any of these components. */
	public not(...comps: ComponentDef[]): Query<Defs> {
		if (comps.length === 1) {
			const cid = comps[0].id;
			const key = cid * VERBS + NOT;
			const cached = this._derived?.get(key);
			if (cached !== undefined) return cached as Query<Defs>;
			return this._notMiss(comps[0], cid, key);
		}
		// contract: QUERY-3, QUERY-13
		let q: Query<Defs> = this;
		for (let i = 0; i < comps.length; i++) q = q.not(comps[i]);
		return q;
	}

	/** @internal */
	private _notMiss(def: ComponentDef, cid: number, key: number): Query<Defs> {
		if (isSparseDef(def)) {
			return this._remember(
				key,
				this._deriveSparse(
					this.terms.sparseIncludes,
					appendSparse(this.terms.sparseExcludes, sparseIdOf(def))
				)
			);
		}
		// contract: QUERY-2
		const newExclude = this._exclude ? this._exclude.copy() : new BitSet();
		newExclude.set(cid);
		const result = this._carryNondense(
			this._resolver.resolveQuery(this.include, newExclude, this._anyOf, this.defs)
		) as Query<Defs>;
		return this._remember(key, result);
	}

	private _deriveSparse(
		sparseIncludes: readonly SparseComponentID[],
		sparseExcludes: readonly SparseComponentID[]
	): Query<Defs> {
		return new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, { sparseIncludes, sparseExcludes })
		);
	}

	/** Narrow the matched archetypes by an expression, or by a term a plugin
	 * built.
	 *
	 * A chained term asks one flat question of the mask. An expression nests,
	 * so `q.where(or(and(Pos, Vel), Frozen))` says what no chain says. Build it
	 * from the free `and`, `or` and `not`, which take a component definition as
	 * a leaf and each other as a node.
	 *
	 * A plugin supplies its own `ArchetypeTerm` instead, and `where` accepts it
	 * on the same footing.
	 *
	 * It composes both ways. `q.where(t).not(D)` and `q.not(D).where(t)`
	 * are the same set, because the derive threads the terms record forward the
	 * way every other non-dense term is threaded.
	 *
	 * What it costs. One predicate call per archetype, per query, at the
	 * rebuild the store's dirty epoch triggers. A walk over that list pays nothing
	 * more. A walk that a sparse or relation term drives asks once for each
	 * archetype it meets, and the query keeps the answer.
	 *
	 * What it refuses. `archetypeCount`, `archetypes` and `excludeWords` all
	 * answer from the unfiltered dense list, so a term-carrying query refuses
	 * them in a dev build rather than answering too wide.
	 *
	 * Cached per (term, parent query), so a repeated call gives one instance. */
	public where(term: ArchetypeTerm): Query<Defs> {
		// contract: QUERY-4
		const cached = this._derivedWhere?.get(term);
		if (cached !== undefined) return cached as Query<Defs>;
		const result = new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, { archetypeTerms: [...this.terms.archetypeTerms, term] })
		);
		(this._derivedWhere ??= new WeakMap()).set(term, result);
		return result;
	}

	/** Require the `(R, *)` wildcard: match only sources that hold **any**
	 * target under relation `R`. "Has any `(R, *)` pair" is exactly membership in
	 * R's backing sparse store (exclusive `{target}` row and multi tag), so this is a
	 * relation-typed front door over a sparse `and`. It pushes R's backing sparse
	 * id onto `sparseIncludes` and reuses the `forEachEntity` sparse-match path
	 * (insertion order, canonical sorting is reserved for `stateHash` and the
	 * snapshot, and costs much more here for no determinism benefit).
	 * Membership semantics: each source once. Fetch its targets with
	 * `ctx.targetsOf(e, R)`. Requires `relationReads: [R]` (checked at iteration).
	 * Cached per `(parent_id, relation_id)` like the sparse terms. */
	public andRelation(...defs: RelationDef[]): Query<Defs> {
		if (defs.length === 1) return this._andRelationOne(defs[0]);
		// contract: QUERY-3
		let q: Query<Defs> = this;
		for (let i = 0; i < defs.length; i++) q = q._andRelationOne(defs[i]);
		return q;
	}

	private _andRelationOne(def: RelationDef): Query<Defs> {
		const key = (def as unknown as number) * VERBS + AND_RELATION;
		const cached = this._derived?.get(key);
		if (cached !== undefined) return cached as Query<Defs>;
		const sid = this._resolver.relationBackingSparseId(def, "query.andRelation");
		const result = this._deriveRelation(
			appendSparse(this.terms.sparseIncludes, sid as unknown as number),
			this.terms.sparseExcludes,
			appendRelation(this.terms.relationIncludes, def),
			this.terms.relationExcludes
		);
		return this._remember(key, result);
	}

	/** Exclude the `(R, *)` wildcard: drop sources that hold any target
	 * under `R`. Mirror of `andRelation` on the exclude side (pushes R's
	 * backing sparse id onto `sparseExcludes`). */
	public notRelation(...defs: RelationDef[]): Query<Defs> {
		if (defs.length === 1) return this._notRelationOne(defs[0]);
		// contract: QUERY-3
		let q: Query<Defs> = this;
		for (let i = 0; i < defs.length; i++) q = q._notRelationOne(defs[i]);
		return q;
	}

	private _notRelationOne(def: RelationDef): Query<Defs> {
		const key = (def as unknown as number) * VERBS + NOT_RELATION;
		const cached = this._derived?.get(key);
		if (cached !== undefined) return cached as Query<Defs>;
		const sid = this._resolver.relationBackingSparseId(def, "query.notRelation");
		const result = this._deriveRelation(
			this.terms.sparseIncludes,
			appendSparse(this.terms.sparseExcludes, sid as unknown as number),
			this.terms.relationIncludes,
			appendRelation(this.terms.relationExcludes, def)
		);
		return this._remember(key, result);
	}

	private _deriveRelation(
		sparseIncludes: readonly SparseComponentID[],
		sparseExcludes: readonly SparseComponentID[],
		relationIncludes: readonly RelationDef[],
		relationExcludes: readonly RelationDef[]
	): Query<Defs> {
		return new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, {
				sparseIncludes,
				sparseExcludes,
				relationIncludes,
				relationExcludes
			})
		);
	}

	/** Order this query's matched entities in **hierarchy depth order** over the
	 * exclusive relation `R`, parents before children, and (optionally) drop any
	 * deeper than `maxDepth` (flecs `cascade`, bitECS `Hierarchy()`). The
	 * matched set is unchanged, still the dense mask plus the sparse, `(R, *)`
	 * and disabled terms. `.hierarchy(R)` only reorders and depth-limits it, so an entity with
	 * no `R`-parent is a root at depth 0 and still yielded (first). The canonical
	 * order is depth ascending, then **entity index ascending within each depth
	 * band**, a total, insertion-order-independent order (identical across lockstep
	 * peers), produced by an O(K) radix on the entity index, never a comparator sort.
	 *
	 * Iterate with `forEachEntity`: members scatter across archetypes, so there is
	 * no SoA column span, and `forEachArchetype` and `entityCount` reject a hierarchy query (like
	 * a sparse term). Exclusive relations only, which matches the traversal
	 * constraint. A multi relation throws `RELATION_MODE_MISMATCH` at iteration, and a
	 * cycle is a loud `RELATION_CYCLE` in `DEV` (a safe break in production).
	 * Requires `relationReads: [R]` (checked at iteration). Carried through
	 * `and`, `not` and `or` like the sparse terms (`_carryNondense`).
	 *
	 * `Defs` is unchanged, `R` is an ordering, not a required component (like
	 * `not` and `or`). Returns a new (cached) query, one for each depth. */
	public hierarchy(
		relation: RelationDef<"exclusive">,
		maxDepth: number = HIERARCHY_UNBOUNDED
	): Query<Defs> {
		if (DEV) {
			if (this.terms.hierarchyTerm !== null) {
				throw new ECSError(
					ECS_ERROR.HIERARCHY_ALREADY_SET,
					`hierarchy() is already set on this query, a query carries a single depth ordering`
				);
			}
			if (maxDepth !== HIERARCHY_UNBOUNDED && (!Number.isInteger(maxDepth) || maxDepth < 0)) {
				throw new ECSError(
					ECS_ERROR.HIERARCHY_INVALID_MAX_DEPTH,
					`hierarchy() maxDepth must be HIERARCHY_UNBOUNDED or a non-negative integer, got ${maxDepth}`
				);
			}
		}
		if (maxDepth === HIERARCHY_UNBOUNDED) {
			const key = (relation as unknown as number) * VERBS + HIERARCHY;
			const cached = this._derived?.get(key);
			if (cached !== undefined) return cached as Query<Defs>;
			return this._remember(key, this._deriveHierarchy({ relation, maxDepth }));
		}
		// contract: QUERY-3
		const byRelation = (this._derivedToDepth ??= new Map());
		let byDepth = byRelation.get(relation);
		if (byDepth === undefined) byRelation.set(relation, (byDepth = new Map()));
		let result = byDepth.get(maxDepth);
		if (result === undefined)
			byDepth.set(maxDepth, (result = this._deriveHierarchy({ relation, maxDepth })));
		return result as Query<Defs>;
	}

	private _deriveHierarchy(hierarchyTerm: HierarchyTerm): Query<Defs> {
		return new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, { hierarchyTerm })
		);
	}

	private _assertRelationAccess(): void {
		for (let i = 0; i < this.terms.relationIncludes.length; i++) {
			accessCheck.assertRelationRead(this.terms.relationIncludes[i]);
		}
		for (let i = 0; i < this.terms.relationExcludes.length; i++) {
			accessCheck.assertRelationRead(this.terms.relationExcludes[i]);
		}
	}

	/** Iterate every source related to `target` under **any** relation, the
	 * `(*, T)` wildcard, intersected with this query's dense + sparse +
	 * `(R, *)` + disabled predicate, each source yielded once in ascending-EntityID
	 * order (the `sourcesOf` and `sourcesOfAny` convention). `target` is supplied
	 * here rather than as a chained term because it is a runtime `EntityID`: baking
	 * it into a cached `Query` would key the cache on a recycled value and churn
	 * query-ids, and `(*, T)` is the rare or cold shape. Composes with
	 * `andRelation`, sparse and dense terms on the receiver. Reads
	 * every relation's reverse index, so the system must declare
	 * `relationReads: [ANY_RELATION]` (plus `[R]` for any composed `andRelation`).
	 * Cold and structural, not a per-tick hot loop over many targets. */
	public forEachRelatedTo(target: EntityID, cb: (entityId: EntityID) => void): void {
		if (DEV) {
			accessCheck.assertRelationReadAny();
			this._assertRelationAccess();
		}
		this._resolver.forEachTargetMatch(target, this._filter, cb);
	}

	/** Add optional fetch-if-present terms. Does not narrow the matched
	 * set, the dense mask is untouched, so iteration still spans archetypes with
	 * and without each `T`. Read each column per archetype span via
	 * `arch.getOptionalColumnRead(T, field)` (column when present, `undefined`
	 * when absent). `.optional(T)` is the *declaration* that authorizes that fetch:
	 * inside `forEachArchetype`, `getOptionalColumnRead` throws in `DEV` if `T` was
	 * not declared here, the read-side analog of `reads:[T]`, which is also
	 * still required for access coverage (both checks fire, even on the absent
	 * span). The term is carried through `and`, `not` and `or` (see
	 * `_carryNondense`), so it survives composition in any order. Returns a new
	 * (cached) Query.
	 *
	 * `Defs` is unchanged (the optional `T` is not a required component, like
	 * `not` and `or`). Column types come from the accessor's own generics. */
	public optional(...defs: ComponentDef[]): Query<Defs> {
		if (DEV) assertDenseDefs(defs, "optional");
		if (defs.length === 1) return this._optionalOne(defs[0].id);
		// contract: QUERY-3
		let q: Query<Defs> = this;
		for (let i = 0; i < defs.length; i++) q = q._optionalOne(defs[i].id);
		return q;
	}

	private _optionalOne(cid: number): Query<Defs> {
		const key = cid * VERBS + OPTIONAL;
		const cached = this._derived?.get(key);
		if (cached !== undefined) return cached as Query<Defs>;
		return this._remember(key, this._deriveOptional(appendOptional(this.terms.optionalTerms, cid)));
	}

	private _deriveOptional(optionalTerms: readonly ComponentID[]): Query<Defs> {
		return new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, { optionalTerms })
		);
	}

	/** Opt this query back in to disabled entities. By default a query
	 * excludes disabled entities (the iteration bound `arch.entityCount` is the
	 * enabled-row count). The returned (cached) query spans disabled rows too:
	 * `forEachArchetype` gives an archetype whose `arch.entityCount`
	 * reports `length`, and `entityCount` and `forEachEntity` widen accordingly. Does not
	 * touch the dense mask, so it reuses this query's live archetype list and is
	 * carried through `and`, `not` or `or` like the sparse or optional terms. */
	public includeDisabled(): Query<Defs> {
		if (this.includesDisabled) return this;
		if (this._derivedDisabled !== null) return this._derivedDisabled as Query<Defs>;
		const result = new Query<Defs>(
			this._matched,
			this.defs,
			this._resolver,
			this.include,
			this._exclude,
			this._anyOf,
			this._resolver.nextQueryId(),
			deriveTerms(this.terms, { includesDisabled: true })
		);
		this._derivedDisabled = result;
		return result;
	}

	public forEachArchetype(
		cb: ((arch: ArchetypeView<Defs>) => void) & DenseOnly<Defs[number]>
	): void;
	public forEachArchetype(cb: (arch: ArchetypeView<Defs>) => void): void {
		if (this.includesDisabled) {
			this._forEachAllRows(cb);
			return;
		}
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._assertDenseOnly("forEachArchetype");
			accessCheck.enterOptionalScope(this.terms.optionalTerms);
			try {
				const archs = this.nonEmptyArchs();
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					arch.iterDepth++;
					try {
						cb(arch);
					} finally {
						arch.iterDepth--;
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		const archs = this.nonEmptyArchs();
		for (let i = 0; i < archs.length; i++) {
			cb(archs[i]);
		}
	}

	/**
	 * Per-archetype destructured column iteration, the flecs
	 * `run()` model and the koota `useStores` model, and the recommended hot-path default for
	 * mutating systems:
	 *
	 *   q.forEachColumns((cols, count) => {
	 *     const { x, y }   = cols.mut(Pos);   // whole group, tick stamped inside
	 *     const { vx, vy } = cols.read(Vel);  // read-only group
	 *     for (let i = 0; i < count; i++) { x[i] += vx[i] * dt; y[i] += vy[i] * dt; }
	 *   });
	 *
	 * vs the raw path it replaces (per-field `getColumnMut` + manual `ecsTick`
	 * thread + `entityCount` loop). It folds away: per-field fetches (one call
	 * per component), the `getColumnMut` and `getColumnRead` choice (→ `.mut` and `.read`),
	 * the manual tick arg (hidden in `.mut`), and the `.length`-vs-`entityCount`
	 * corruption trap (`count` is `entityCount`). It is also the only mutable
	 * column accessor reachable through the iteration path, the read-only
	 * `ArchetypeView` from `forEachArchetype` deliberately omits the mutable `getColumnMut`.
	 * The SoA inner loop is byte-identical, and the per-archetype group objects
	 * are cached (zero per-archetype allocation). One `ChunkColumns` cursor is
	 * allocated per pass and reused across that pass's archetypes. Honours
	 * `includeDisabled()` exactly like `forEachArchetype` (the bound widens to the
	 * disabled tail). Dense-only like `forEachArchetype`, so a sparse, relation or
	 * hierarchy term throws in `DEV`. Iterate those with `forEachEntity`.
	 */
	public forEachColumns(
		cb: ((cols: ChunkColumns<Defs>, count: number) => void) & DenseOnly<Defs[number]>
	): void;
	public forEachColumns(cb: (cols: ChunkColumns<Defs>, count: number) => void): void {
		const all = this.includesDisabled;
		// contract: QUERY-11
		const view = new ChunkColumns<Defs>();
		view.tick = this._resolver.getChangeTick();
		view.since = this._resolver.getLastRunTick();
		view.resolver = this._resolver;
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._assertDenseOnly("forEachColumns");
			accessCheck.enterOptionalScope(this.terms.optionalTerms);
			try {
				const archs = this.nonEmptyArchs();
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					view["_arch"] = arch;
					// contract: ROW-3
					view.arch = all ? allRowsOf(arch) : arch;
					arch.iterDepth++;
					try {
						cb(view, all ? arch.length : arch.enabledCount);
					} finally {
						arch.iterDepth--;
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		const archs = this.nonEmptyArchs();
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			view["_arch"] = arch;
			// contract: ROW-3
			view.arch = all ? allRowsOf(arch) : arch;
			cb(view, all ? arch.length : arch.enabledCount);
		}
	}

	/**
	 * Early-exit iteration: like `forEachArchetype`, but stops as soon as `cb` returns
	 * `true`, and returns whether any callback did. The predicate analog for
	 * "does any matching row satisfy X?", without it, callers hand-rolled a
	 * `query.archetypes` walk (re-implementing the empty-archetype skip) only
	 * to be able to `return` mid-scan. Deliberately a separate method:
	 * honouring return values on `forEachArchetype`'s existing `=> void` callback
	 * would silently change behaviour for arrow-expression bodies that happen
	 * to return a truthy value.
	 */
	public some(cb: ((arch: ArchetypeView<Defs>) => boolean) & DenseOnly<Defs[number]>): boolean;
	public some(cb: (arch: ArchetypeView<Defs>) => boolean): boolean {
		const all = this.includesDisabled;
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._assertDenseOnly("some");
			accessCheck.enterOptionalScope(this.terms.optionalTerms);
			try {
				const archs = this.nonEmptyArchs();
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					arch.iterDepth++;
					try {
						if (cb(all ? allRowsOf(arch) : arch)) return true;
					} finally {
						arch.iterDepth--;
					}
				}
				return false;
			} finally {
				accessCheck.leaveOptionalScope();
			}
		}
		const archs = this.nonEmptyArchs();
		for (let i = 0; i < archs.length; i++) {
			if (cb(all ? allRowsOf(archs[i]) : archs[i])) return true;
		}
		return false;
	}

	/** @internal */
	// contract: ROW-3
	private _forEachAllRows(cb: (arch: ArchetypeView<Defs>) => void): void {
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._assertDenseOnly("forEachArchetype");
			accessCheck.enterOptionalScope(this.terms.optionalTerms);
			try {
				const archs = this.nonEmptyArchs();
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					arch.iterDepth++;
					try {
						cb(allRowsOf(arch));
					} finally {
						arch.iterDepth--;
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		const archs = this.nonEmptyArchs();
		for (let i = 0; i < archs.length; i++) {
			cb(allRowsOf(archs[i]));
		}
	}

	/** Iterate the entities this query matches, yielding each `EntityID`
	 * (the sparse-membership match path). Use this whenever the query
	 * carries a sparse term. Members are scattered
	 * across archetypes, so there is no SoA column span to hand back, read
	 * fields via `ctx.getField` or a cursor on
	 * the yielded entity. A dense-only query also works here (it walks its
	 * archetypes' entity ids), but prefer `forEachArchetype` for the SoA hot loop.
	 *
	 * The order of a query with a sparse term can change from one walk to the next.
	 * The walk takes the cheapest of the members of the smallest sparse component, the
	 * slots of the entities, and the archetypes. The same world always gives the same
	 * order.
	 *
	 * Iteration is read-mostly: mutating the *driving* sparse component's
	 * membership mid-iteration is unsafe. The walk can drive off the store's live
	 * key array, so **adding** the driving component (the store `push`es a new
	 * key, which the `i < length` loop then visits) and **removing** it (the
	 * store swap-pops, shifting the index list under the walk) both corrupt the
	 * traversal. This is sharper than for dense `forEachArchetype`. `ctx.addSparse` and
	 * `ctx.addRelation` apply immediately (no archetype transition to defer),
	 * so unlike a deferred dense `addComponent` the mutation lands in the live
	 * array at once. Buffer such edits and apply them after the walk. */
	public forEachEntity(cb: (entityId: EntityID) => void): void {
		if (DEV) this._assertRelationAccess();
		if (this.terms.hierarchyTerm !== null) {
			if (DEV) accessCheck.assertRelationRead(this.terms.hierarchyTerm.relation);
			this._resolver.forEachHierarchyMatch(
				this._filter,
				this.nonEmptyArchs(),
				this.terms.hierarchyTerm.relation,
				this.terms.hierarchyTerm.maxDepth,
				cb
			);
			return;
		}
		this._resolver.forEachSparseMatch(this._filter, this.nonEmptyArchs(), cb);
	}

	/** `forEachEntity` in runs. The same entities in the same order, given as a
	 * buffer of ids and a count:
	 *
	 *   q.forEachIds((ids, count) => {
	 *     for (let i = 0; i < count; i++) { p.at(ids[i]); v.at(ids[i]); p.x += v.vx * dt; }
	 *   });
	 *
	 * Use it for a hot loop. A callback for each entity runs through a call site
	 * that all queries share, and V8 does not inline it there. Here the loop is
	 * the caller's own code.
	 *
	 * Read `ids` inside the call only. The buffer is reused. A run is a copy, so
	 * an entity that the callback removes still shows in the rest of its run.
	 * Buffer structural edits and apply them after the walk. */
	public forEachIds(cb: (ids: ReadonlyEntityIDArray, count: number) => void): void {
		if (DEV) this._assertRelationAccess();
		if (this.terms.hierarchyTerm !== null) {
			const ids: EntityID[] = [];
			this.forEachEntity((e) => {
				ids.push(e);
			});
			if (ids.length > 0) cb(ids, ids.length);
			return;
		}
		this._resolver.forEachSparseIds(this._filter, this.nonEmptyArchs(), cb);
	}

	/** @internal */
	// contract: QUERY-10
	public nonEmptyArchs(): Archetype[] {
		const { epoch } = this._matched;
		if (this._lastSeenEpoch !== epoch) this._rebuildNonEmpty(epoch);
		return this._nonEmptyArchetypes;
	}

	/** @internal */
	private _rebuildNonEmpty(epoch: number): void {
		if (this.terms.archetypeTerms.length !== 0) {
			this._rebuildFiltered(epoch);
			return;
		}
		const src = this._matched.archetypes;
		// contract: QUERY-9
		const dst: Archetype[] = [];
		if (this.includesDisabled) {
			for (let i = 0; i < src.length; i++) {
				src[i].queryListsStale = false;
				if (src[i].totalCount > 0) dst.push(src[i]);
			}
		} else {
			for (let i = 0; i < src.length; i++) {
				src[i].queryListsStale = false;
				if (src[i].enabledCount > 0) dst.push(src[i]);
			}
		}
		this._nonEmptyArchetypes = dst;
		this._lastSeenEpoch = epoch;
	}

	/** @internal */
	private _rebuildFiltered(epoch: number): void {
		const src = this._matched.archetypes;
		const terms = this.terms.archetypeTerms;
		const all = this.includesDisabled;
		// contract: QUERY-9
		const dst: Archetype[] = [];
		outer: for (let i = 0; i < src.length; i++) {
			const arch = src[i];
			arch.queryListsStale = false;
			if ((all ? arch.totalCount : arch.enabledCount) === 0) continue;
			for (let t = 0; t < terms.length; t++) {
				if (!terms[t].matches(arch.mask)) continue outer;
			}
			dst.push(arch);
		}
		this._nonEmptyArchetypes = dst;
		this._lastSeenEpoch = epoch;
	}

	/** Require at least one of these components. */
	public or(...comps: ComponentDef[]): Query<Defs> {
		if (DEV) assertDenseDefs(comps, "or");
		if (comps.length === 1) {
			const cid = comps[0].id;
			const key = cid * VERBS + OR;
			const cached = this._derived?.get(key);
			if (cached !== undefined) return cached as Query<Defs>;
			return this._orMiss(cid, key);
		}
		// contract: QUERY-3
		let q: Query<Defs> = this;
		for (let i = 0; i < comps.length; i++) q = q.or(comps[i]);
		return q;
	}

	/** @internal */
	private _orMiss(cid: number, key: number): Query<Defs> {
		// contract: QUERY-2, QUERY-12
		const newAnyOf = this._anyOf ? this._anyOf.copy() : new BitSet();
		newAnyOf.set(cid);
		const result = this._carryNondense(
			this._resolver.resolveQuery(this.include, this._exclude, newAnyOf, this.defs)
		) as Query<Defs>;
		return this._remember(key, result);
	}

	/** Create a ChangedQuery that filters archetypes by change tick.
	 *
	 *  `forEachArchetype` works at archetype grain, not row grain: the store stamps
	 *  `changedTick[cid]` per archetype on any write into that component's
	 *  column (`Archetype.changedTick` in archetype.ts). One changed row trips
	 *  `forEachArchetype` on the whole archetype next tick. For row grain, iterate with
	 *  `forEachColumns` and read `cols.ticksRead(def)`, which needs
	 *  `ecs.trackRows(def)`.
	 *
	 *  A stamp is reported once. The change tick advances before every
	 *  system run, so a stamp made by an earlier system this frame is above
	 *  the reader's last run, and a stamp the reader already saw is not.
	 *
	 *  The returned ChangedQuery is composable. `and`, `not`, `or` and
	 *  `optional` refine it further, so `q.changed(Pos).not(Dead)` works, and
	 *  is the same set as `q.not(Dead).changed(Pos)`. */
	public changed(...defs: ComponentDef[]): ChangedQuery<Defs> {
		if (DEV) assertDenseDefs(defs, "changed");
		if (defs.length === 1) {
			const cid = defs[0].id;
			const key = cid * VERBS + CHANGED;
			const cached = this._derived?.get(key);
			if (cached !== undefined) return cached as ChangedQuery<Defs>;
			return this._changedMiss(cid, key);
		}
		const ids: number[] = new Array(defs.length);
		for (let i = 0; i < defs.length; i++) ids[i] = defs[i].id;
		return new ChangedQuery(this, ids);
	}

	/** @internal */
	private _changedMiss(cid: number, key: number): ChangedQuery<Defs> {
		return this._remember(key, new ChangedQuery<Defs>(this, [cid]));
	}

	/** @internal */
	public lastRunTick(): number {
		return this._resolver.getLastRunTick();
	}

	/** @internal */
	public changeTick(): number {
		return this._resolver.getChangeTick();
	}

	/** @internal */
	public resolver(): QueryResolver {
		return this._resolver;
	}

	/** @internal */
	public assertDenseOnly(op: string): void {
		this._assertDenseOnly(op);
	}
}

function assertDenseDefs(defs: readonly ComponentDef[], api: string): void {
	for (let i = 0; i < defs.length; i++) assertDenseDef(defs[i], api);
}

export function composeQuery<T extends ComponentDef[]>(
	resolver: QueryResolver,
	mask: BitSet,
	defs: T
): Query<T> {
	let sparse = 0;
	for (let i = 0; i < defs.length; i++) {
		if (isSparseDef(defs[i])) sparse++;
		else mask.set(defs[i].id);
	}
	if (sparse === 0) return resolver.resolveQuery(mask, null, null, defs);
	const dense = defs.filter((def) => !isSparseDef(def));
	const query: Query<any> = resolver.resolveQuery(mask, null, null, dense);
	return query.and(...defs.filter(isSparseDef)) as Query<any>;
}

export class QueryBuilder {
	constructor(private readonly _resolver: QueryResolver) {}

	/** Require these components. The first link of the chain takes the same
	 * word as every later link, so `qb.and(Pos).and(Vel)` and `qb.and(Pos, Vel)`
	 * read alike and mean one thing. */
	public and<T extends ComponentDef[]>(...defs: T): Query<T> {
		return composeQuery(this._resolver, new BitSet(), defs);
	}
}
