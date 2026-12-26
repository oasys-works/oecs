/***
 * The options of a world, and the checks of what a caller passes to it.
 *
 * `ecs.ts` calls every function here. No function here holds a world: each one
 * works on its arguments alone. `ecs_memory.ts` holds the type of the `memory`
 * option.
 ***/

import type { StoreRegionSpec } from "../store";
import type { Template } from "./store";
import type { ECSMemoryOptions } from "./ecs_memory";
import { ECSError, ECS_ERROR } from "./utils/error";

// contract: WORLD-7
export const ECS_OPTION_KEYS: ReadonlySet<string> = new Set([
	"fixedTimestep",
	"maxFixedSteps",
	"onWarn",
	"memory",
	"regions",
	"bindingsRegionBytes",
	"deterministic",
	"plugins"
]);

export interface ECSOptions {
	fixedTimestep?: number;
	maxFixedSteps?: number;
	/** Sink for dev-mode engine diagnostics (currently the schedule's
	 * dropped-ordering-edge warning). Defaults to `console.warn`. Mirrors the
	 * `FrameTraceSink` seam's injectable style, no global logger. */
	onWarn?: (message: string) => void;
	/** How the world's memory is sized and backed. Two independent axes, two
	 * independent fields, every combination of them is legal.
	 *
	 * How big: `entities` (with optional `archetypes` to shape the derivation)
	 * or `maxBytes`, or both. Give both when you know
	 * both: the count sizes the columns and the entity index, the cap is yours.
	 *
	 * What backs it: `backing`, `"heap"` (default, a plain fixed ArrayBuffer),
	 * `"shared"` (a SharedArrayBuffer, for worker offload or a WASM backend),
	 * `{ wasm }` (the buffer is a WebAssembly.Memory) or `{ allocator }` (the
	 * expert escape hatch, in-place-typed).
	 *
	 * `columnCapacity` pins the rows per archetype column on any combination.
	 * Omitted ⇒ heap backing, a fixed reservation of all that a world can use
	 * (2 GiB), and 1024-row columns.
	 * The resolved plan is exposed as `ECS.memoryPlan`. */
	memory?: ECSMemoryOptions;
	/** Consumer-declared SAB regions, forwarded to `Store`. Each
	 * `StoreRegionSpec` carries an opaque `region_id`, a precomputed byte size,
	 * and an `init` closure. The engine lays them out generically and exposes
	 * them through `regionHandle(id)` and `regionOffset(id)`. A consumer
	 * supplies the specs. The engine ships no region of its own. Replaces the
	 * eight game-named region options
	 * (`terrain_map_radius`, `spatial_grid_*`, `army_*`, `flow_field_*`,
	 * `actionRingCapacitySlots`) the ECS used to carry. */
	regions?: readonly StoreRegionSpec[];
	/** Byte size of the opt-in bindings region, forwarded to `Store`.
	 * A consumer that attaches a WASM `ComputeBackend` passes its own size,
	 * computed from its own binding manifest, so the host can publish the
	 * `(component_id, field_id)` ids the accelerated systems read. Omitted or
	 * 0 ⇒ no region, and a pure-TS world pays
	 * nothing for the WASM seam. The size is a runtime input, not an engine ABI
	 * constant. It is de-welded from the generated ABI. */
	bindingsRegionBytes?: number;
	/** Opt into the **determinism surface**, forwarded to
	 * `Store`. Default `false`. When `false`, the canonical-ordering methods
	 * (`stateHash`, `snapshotSparse`, `restoreSparse`) throw
	 * `DETERMINISM_DISABLED`. When `true`, today's replay and hash behavior is
	 * reproduced bit-for-bit. Determinism is the implementer's choice. A host
	 * that verifies a replay opts in. A host that rolls back with diffs, and
	 * never re-runs the frame, leaves it off. The flag gates only that
	 * surface: memory-safety
	 * invariants (the in-place SAB allocator) and the `enabled_count`
	 * partition are always-on regardless. */
	deterministic?: boolean;
}

// contract: WORLD-2
export function validateFixedTimestep(value: number): number {
	if (!(value > 0) || !Number.isFinite(value)) {
		throw new ECSError(
			ECS_ERROR.INVALID_FIXED_TIMESTEP,
			`fixedTimestep must be a finite number > 0, got ${value}`
		);
	}
	return value;
}

// contract: WORLD-2
export function validateDeltaTime(value: number): void {
	if (!(value >= 0) || value === Infinity) {
		throw new ECSError(
			ECS_ERROR.INVALID_DELTA_TIME,
			`update: dt must be a finite number >= 0, got ${value}`
		);
	}
}

// contract: WORLD-2
export function validateMaxFixedSteps(value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new ECSError(
			ECS_ERROR.INVALID_MAX_FIXED_STEPS,
			`maxFixedSteps must be an integer >= 1, got ${value}`
		);
	}
	return value;
}

// contract: DEV-2
export function assertTemplate(value: unknown, op: string): void {
	if (
		typeof value === "object" &&
		value !== null &&
		typeof (value as Template).archetypeId === "number"
	) {
		return;
	}
	const isDef = typeof value === "function";
	const isBundle =
		typeof value === "object" && value !== null && "values" in (value as Record<string, unknown>);
	const got = isDef
		? "a component definition"
		: isBundle
			? "a bundle"
			: Array.isArray(value)
				? "an array"
				: `a ${typeof value}`;
	const fix =
		isDef || isBundle
			? `Use \`ecs.spawnBundle(...)\` for components with no template, or build a template first with \`ecs.template(Pos({ x: 0 }), Vel)\`.`
			: Array.isArray(value)
				? `\`ecs.template\` takes callable bundles, not an array of entries. Write \`ecs.template(Pos({ x: 0 }), Vel)\`.`
				: `Build the template with \`ecs.template(...)\` first.`;
	throw new ECSError(
		ECS_ERROR.INVALID_TEMPLATE,
		`${op}: expected a template from ecs.template(...), but got ${got}. ${fix}`,
		{ op, got }
	);
}
