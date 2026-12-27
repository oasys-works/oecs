/***
 * System sets and entries. What a caller passes to `addSystems` and
 * `configureSet`.
 *
 * `schedule.ts` keeps the conditions and the order of each set, and
 * `schedule_plan.ts` turns the order into edges between systems.
 ***/

import type { RunCondition } from "./run_condition";
import type { SystemDescriptor } from "./system";

/**
 * An opaque handle for a named group of systems. A set carries a shared
 * run condition and shared ordering that every member inherits. Sets are
 * identified by **object identity**, not by name, create one with
 * `systemSet(name)`, hold the handle, and reuse it across `addSystems`
 * (`SystemEntry.set`) and `Schedule.configureSet`. The `name` is for
 * diagnostics only.
 */
export interface SystemSet {
	readonly name: string;
}

/** Create a `SystemSet` handle. Two calls with the same name are two
 * distinct sets, keep the returned handle and pass it around. */
export function systemSet(name: string): SystemSet {
	return Object.freeze({ name });
}

/** A `before` and `after` ordering target: either a concrete system or a whole set
 * (expanded to its members within the same phase at sort time). */
export type SystemOrderingTarget = SystemDescriptor | SystemSet;

/** Shared configuration applied to a `SystemSet` via `configureSet`.
 * It accumulates across calls. Conditions combine with and, and ordering
 * targets union. */
export interface SystemSetConfig {
	/** Condition(s) every member is gated by (ANDed with each member's own). */
	runIf?: RunCondition | readonly RunCondition[];
	/** Every member runs before each of these targets. */
	before?: readonly SystemOrderingTarget[];
	/** Every member runs after each of these targets. */
	after?: readonly SystemOrderingTarget[];
}

export interface SystemOrdering {
	before?: readonly SystemOrderingTarget[];
	after?: readonly SystemOrderingTarget[];
}

export interface SystemEntry {
	system: SystemDescriptor;
	ordering?: SystemOrdering;
	/** Run condition(s) gating only this system. ANDed with any set conditions
	 * it inherits. A `false` verdict skips the body that tick. */
	runIf?: RunCondition | readonly RunCondition[];
	/** Set membership, the system inherits each set's shared condition and
	 * ordering. */
	set?: SystemSet | readonly SystemSet[];
}

// contract: SYSTEM-10
export function isSystemSet(target: SystemOrderingTarget): target is SystemSet {
	return !("id" in target);
}
