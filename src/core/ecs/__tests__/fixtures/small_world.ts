import { ECS, SCHEDULE, type SystemContext, type SystemDescriptor } from "../../../../index";
import type { ECSOptions } from "../../ecs_options";
import type { RunCondition } from "../../run_condition";
import type { SchedulePhase } from "../../phase";
import type { SystemSet } from "../../system_set";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";

export const STEP = 0.25;
export const PHASE = SCHEDULE;

export interface Placed {
	name?: string;
	runIf?: RunCondition;
	set?: SystemSet;
	onAdded?: (ctx: SystemContext) => void;
}

/** A world whose systems may touch everything. */
export function smallWorld(options: ECSOptions = {}) {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		memory: { maxBytes: 4 << 20 },
		...options,
		plugins: [relations(), observers(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ y: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const system = (fn: (ctx: SystemContext) => void, { name, onAdded }: Placed = {}) =>
		ecs.registerSystem({ name, exclusive: true, reads: [], writes: [], fn, onAdded });
	const on = (
		phase: SchedulePhase,
		fn: (ctx: SystemContext) => void,
		placed: Placed = {}
	): SystemDescriptor => {
		const added = system(fn, placed);
		const { runIf, set } = placed;
		ecs.addSystems(phase, {
			system: added,
			...(runIf === undefined ? {} : { runIf }),
			...(set === undefined ? {} : { set })
		});
		return added;
	};
	return { ecs, P, Q, S, system, on, all: { access: { exclusive: true } } as const };
}

export type SmallWorld = ReturnType<typeof smallWorld>;

/** The message of the error that `run` throws. */
export function thrownBy(run: () => void): string {
	try {
		run();
	} catch (error) {
		return (error as Error).message;
	}
	return "no error";
}

export const boom = (text = "boom"): never => {
	throw new Error(text);
};
