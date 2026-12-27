/***
 * Two ready-made relations, IsA and ChildOf.
 *
 * Each is a free function that registers an ordinary exclusive relation
 * through ecs.relations. The engine has no other code for them.
 ***/

import type { ECS } from "../../core/ecs/ecs";
import type { OnDeleteTarget, RelationDef, TargetUnder } from "../../core/ecs/relation";
import type { RelationsPlugin } from "./index";

type RelationalWorld = ECS<RelationsPlugin> & RelationsPlugin;

/** Options for a built-in relation. `exclusive` and `multi` are fixed (always
 * exclusive, required for the chain and tree traversal helpers), so only the
 * target-deletion cleanup policy is tunable. */
export interface BuiltinRelationOptions<P extends OnDeleteTarget = OnDeleteTarget> {
	/** What happens to a relation's sources when a target is destroyed.
	 * Defaults per relation (see each registrar). */
	readonly onDeleteTarget?: P;
}

/**
 * Register an **`IsA(instance → exemplar)`** relation, a thin instance-of link.
 *
 * - "all instances of exemplar E" is `ecs.relations.sourcesOf(E, IsA)`.
 * - the IsA chain (`instance → exemplar → …`) is walked with
 *   `ecs.relations.ancestorsOf(instance, IsA)`, `rootOf` and `cascadeOf(exemplar, IsA)`.
 * - **No component inheritance**. IsA records the link only. Materialization of
 *   an instance from its exemplar stays a spawn-time copy on the template path,
 *   deliberately decoupled. An exemplar is a real entity and not a `Template`,
 *   because a non-entity template cannot be a relation target.
 *
 * Default `onDeleteTarget: "clear"`, destroying an exemplar drops its
 * instances' IsA link but leaves the instances alive (the thin analog of
 * flecs's `IsA`-remove, since there is no inherited data to strip). Pass
 * `"delete"` for strong instance-of (exemplar death cascade-destroys instances).
 */
// contract: RELATION-21
export function registerIsA<P extends OnDeleteTarget = "clear">(
	ecs: RelationalWorld,
	opts?: BuiltinRelationOptions<P>
): RelationDef<"exclusive", TargetUnder<P>>;
export function registerIsA(
	ecs: RelationalWorld,
	opts?: BuiltinRelationOptions
): RelationDef<"exclusive"> {
	return ecs.relations.register({
		exclusive: true,
		onDeleteTarget: opts?.onDeleteTarget ?? "clear"
	});
}

/**
 * Register a **`ChildOf(child → parent)`** relation, a thin hierarchy link.
 *
 * - a parent's children are `ecs.relations.sourcesOf(parent, ChildOf)`.
 * - the hierarchy is walked with `ecs.relations.ancestorsOf(child, ChildOf)` (up to the
 *   root), `rootOf`, and `cascadeOf(root, ChildOf)` (down, breadth-first,
 *   parents before children).
 * - unlike flecs's `ChildOf`, this does **not** scope names or lookup, the engine
 *   has no name registry. It is purely the structural parent link.
 *
 * Default `onDeleteTarget: "delete"`, destroying a parent cascade-destroys
 * its whole subtree (flecs's default). Pass `"clear"` to let children survive as
 * roots, or `"keep"` to leave a dangling `targetOf`.
 */
// contract: RELATION-21
export function registerChildOf<P extends OnDeleteTarget = "delete">(
	ecs: RelationalWorld,
	opts?: BuiltinRelationOptions<P>
): RelationDef<"exclusive", TargetUnder<P>>;
export function registerChildOf(
	ecs: RelationalWorld,
	opts?: BuiltinRelationOptions
): RelationDef<"exclusive"> {
	return ecs.relations.register({
		exclusive: true,
		onDeleteTarget: opts?.onDeleteTarget ?? "delete"
	});
}
