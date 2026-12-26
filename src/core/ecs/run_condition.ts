/***
 * Run conditions. The shape of a condition, what it can read, the built-in
 * conditions and the calls that combine them.
 *
 * A caller passes one to `addSystems` or `configureSet`. `schedule.ts` asks it
 * before a system runs, with the `SystemContext` as its context.
 ***/

import type { ComponentDef } from "./component";
import type { EventKey, EventReader, EventShape } from "./event";
import type { ResourceKey } from "./resource";
import type { RelationDef } from "./relation";
import type { AccessDomain } from "./access_domain_types";
import type { Query } from "./query";
import { DEV } from "../../dev_flag";
import { ECSError, ECS_ERROR } from "./utils/error";

/**
 * The read-only slice of `SystemContext` a run condition is handed. Deliberately
 * narrow, a condition can read the ECS tick, resources and events, but has no path to
 * mutate the world or read component columns directly (component reads go
 * through a captured `Query`). `SystemContext` structurally satisfies this, so
 * the schedule passes the live context unchanged.
 */
export interface ConditionContext {
	/** Current ECS tick, the deterministic clock built-ins key off. */
	readonly ecsTick: number;
	/** The number of the fixed step in the fixed loop, from 0, and `ecsTick` elsewhere. */
	readonly loopTick: number;
	/** Read a resource value (checked against `resourceReads` in `DEV`). */
	getResource<T>(key: ResourceKey<T>): T;
	/** Membership probe for a resource, unchecked, mirrors `hasComponent`. */
	hasResource<T>(key: ResourceKey<T>): boolean;
	/** The events that the gated system would get now. It uses none of them up. A
	 * condition of a set reads for each member of the set. */
	readEvents<S extends EventShape<S>>(key: EventKey<S>): EventReader<S>;
}

/**
 * A per-tick gate. `evaluate` returns `true` to run the gated system(s), `false`
 * to skip them this tick. `reads` and `resourceReads` declare the predicate's
 * read surface for `accessCheck` (dev) and the future parallel scheduler's
 * read-edge graph. Both are optional (absent reads as empty).
 */
export interface RunCondition {
	/** Human-readable label, surfaced in dev access-violation diagnostics. */
	readonly name: string;
	/** Pure, deterministic predicate. See the two hard rules in the file header. */
	readonly evaluate: (ctx: ConditionContext) => boolean;
	/** Components the predicate reads (via a captured query). Forward-looking
	 *  metadata, `ConditionContext` exposes no direct column read, so this is
	 *  not runtime-checkable today, but it is the read-edge a parallel scheduler
	 *  will consume. */
	readonly reads?: readonly ComponentDef[];
	/** Resources the predicate reads. Validated at runtime in `DEV` when the
	 *  condition evaluates inside `accessCheck.enterCondition`. */
	readonly resourceReads?: readonly ResourceKey<any>[];
	/** Relations the predicate reads, as a system declares them. Checked in `DEV`. */
	readonly relationReads?: readonly RelationDef[];
	/** Plugin access domains the predicate reads. Checked in `DEV`. */
	readonly domainReads?: readonly AccessDomain[];
}

/**
 * Run the gated system(s) only while a resource equals `expected` (strict `===`,
 * so reference identity for objects). The canonical gate for a feature flag or
 * a game phase. Flip `ecs.resources.set(key, …)` and the whole group toggles.
 */
export function runIfResourceEq<T>(key: ResourceKey<T>, expected: T): RunCondition {
	if (DEV && typeof expected === "object" && expected !== null) {
		console.warn(
			`runIfResourceEq('${(key as unknown as symbol).description ?? "?"}'): 'expected' is an object, and the comparison is reference identity. The gate fires only while the resource holds this exact instance. Prefer a primitive phase value.`
		);
	}
	return {
		name: `runIfResourceEq(${(key as unknown as symbol).description ?? "?"})`,
		resourceReads: [key],
		evaluate: (ctx) => ctx.getResource(key) === expected
	};
}

/**
 * Run the gated system(s) once every `n` ticks, on ticks congruent to `offset`
 * mod `n`. In the fixed loop a tick is a fixed step, and elsewhere an update.
 * Keyed off the clocks of the world, so it carries no private
 * state and replays bit-identically. `offset` is a **phase shift taken mod `n`**
 * (default `0` ⇒ fires on tick 0, n, 2n, …, `offset` and `offset + n` are the
 * same phase, and a negative offset wraps), normalized once here into `[0, n)`.
 * `n` must be a positive integer and `offset` an integer.
 *
 * The normalization isn't cosmetic: `(loopTick - offset) % n` with a raw
 * `offset ≥ n` (or negative) leans on JS's signed `%` yielding `-0` for a
 * negative multiple (and `-0 === 0`) to stay congruent, correct, but load-
 * bearing on a quirk. Folding `offset` into `[0, n)` up front makes the folded offset
 * explicit: the per-tick dividend `loopTick - phase` may still be negative
 * (when `loopTick < phase`), but with `phase ∈ [0, n)` it is never a *negative
 * multiple* of `n`. It lands in `[-(n-1), -1]`, which holds no multiple of `n`,
 * so `%` never produces `-0` and the check needs no signed-zero reliance.
 */
// contract: PHASE-10
export function runEveryNTicks(n: number, offset = 0): RunCondition {
	if (DEV && (!Number.isInteger(n) || n < 1)) {
		throw new ECSError(
			ECS_ERROR.INVALID_RUN_CONDITION,
			`runEveryNTicks: n must be a positive integer, got ${n}`
		);
	}
	if (DEV && !Number.isInteger(offset)) {
		throw new ECSError(
			ECS_ERROR.INVALID_RUN_CONDITION,
			`runEveryNTicks: offset must be an integer, got ${offset}`
		);
	}
	const phase = ((offset % n) + n) % n;
	return {
		name: `runEveryNTicks(${n}${phase !== 0 ? `, +${phase}` : ""})`,
		// contract: PHASE-10
		evaluate: (ctx) => (ctx.loopTick - phase) % n === 0
	};
}

/**
 * Run the gated system(s) only when a query matches at least one (enabled)
 * entity, flecs `runIf` over a query. The query is captured at config time, and
 * its component defs are declared as `reads`. `entityCount` is a membership sum
 * over matching archetypes and reads no column, so it trips no `accessCheck` read.
 *
 * The query must be **dense-only**: `entityCount` asserts this in `DEV`
 * (`_assertDenseOnly`), so pass a plain `ecs.query(...)`, a query carrying
 * `.optional(...)` or sparse terms throws. Gate on sparse membership with a
 * custom predicate over `forEachEntity` instead.
 */
export function runIfAnyMatch(query: Query<readonly ComponentDef[]>): RunCondition {
	return {
		name: "runIfAnyMatch",
		reads: query.defs,
		evaluate: () => query.entityCount > 0
	};
}

// contract: ACCESS-6
function mergeDeclares(conds: readonly RunCondition[]): {
	reads?: readonly ComponentDef[];
	resourceReads?: readonly ResourceKey<any>[];
	relationReads?: readonly RelationDef[];
	domainReads?: readonly AccessDomain[];
} {
	const reads: ComponentDef[] = [];
	const resourceReads: ResourceKey<any>[] = [];
	const relationReads: RelationDef[] = [];
	const domainReads: AccessDomain[] = [];
	for (const c of conds) {
		if (c.reads) reads.push(...c.reads);
		if (c.resourceReads) resourceReads.push(...c.resourceReads);
		if (c.relationReads) relationReads.push(...c.relationReads);
		if (c.domainReads) domainReads.push(...c.domainReads);
	}
	return {
		...(reads.length > 0 ? { reads } : {}),
		...(resourceReads.length > 0 ? { resourceReads } : {}),
		...(relationReads.length > 0 ? { relationReads } : {}),
		...(domainReads.length > 0 ? { domainReads } : {})
	};
}

/** Invert a condition: run exactly when `cond` would skip. */
export function runIfNot(cond: RunCondition): RunCondition {
	return {
		name: `runIfNot(${cond.name})`,
		...mergeDeclares([cond]),
		evaluate: (ctx) => !cond.evaluate(ctx)
	};
}

/** Run only when every condition passes (`&&`, short-circuit). */
export function runIfAll(...conds: RunCondition[]): RunCondition {
	return {
		name: `runIfAll(${conds.map((c) => c.name).join(", ")})`,
		...mergeDeclares(conds),
		evaluate: (ctx) => conds.every((c) => c.evaluate(ctx))
	};
}

/** Run when any condition passes (`||`, short-circuit). */
export function runIfAny(...conds: RunCondition[]): RunCondition {
	return {
		name: `runIfAny(${conds.map((c) => c.name).join(", ")})`,
		...mergeDeclares(conds),
		evaluate: (ctx) => conds.some((c) => c.evaluate(ctx))
	};
}
