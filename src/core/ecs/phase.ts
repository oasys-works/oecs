/***
 * The names of the phases. The built-in phases, the handle of an added one, and
 * the loop that each belongs to.
 *
 * `schedule.ts` holds the phase behind a handle. The frame trace and the host
 * commands use this file without the schedule. It imports nothing.
 ***/

export enum SCHEDULE {
	PRE_STARTUP = "PRE_STARTUP",
	STARTUP = "STARTUP",
	POST_STARTUP = "POST_STARTUP",
	FIXED_UPDATE = "FIXED_UPDATE",
	PRE_UPDATE = "PRE_UPDATE",
	UPDATE = "UPDATE",
	POST_UPDATE = "POST_UPDATE"
}

/** Which drive runs a phase.
 *
 * `startup` runs once, from `ecs.startup()`. `fixed` runs once per fixed step,
 * inside the accumulator loop. `update` runs once per `ecs.update(dt)`. A
 * phase belongs to one loop for its life, because the loop decides the delta
 * time it receives and how often it runs. */
export type PhaseLoop = "startup" | "fixed" | "update";

/**
 * An opaque handle for one slot in the schedule, returned by `ecs.addPhase`.
 *
 * A phase is identified by **object identity**, not by name, exactly like a
 * `SystemSet`. Two `addPhase` calls with the same name are two phases. The
 * handle belongs to the world that made it, so passing one to another world's
 * `addSystems` is a fault and not silent cross-world scheduling.
 *
 * The seven built-ins have no handle. `SCHEDULE.UPDATE` names one directly,
 * and every place that takes a `SchedulePhase` takes either spelling. A string
 * enum member is already a string, so the built-in needs no wrapper object,
 * and a plugin author reads `after: [SCHEDULE.PRE_UPDATE]` without an import
 * of a handle table.
 */
export interface Phase {
	readonly name: string;
	readonly loop: PhaseLoop;
}

/** Where a new phase sits. `before` and `after` order it against other phases
 * of the same loop, and a target in another loop is dropped. The phases of a
 * loop run in the order of their declaration, and one that another phase waits
 * for moves in front of it. So a phase with neither lands at the tail. */
export interface PhaseConfig {
	readonly loop: PhaseLoop;
	readonly before?: readonly SchedulePhase[];
	readonly after?: readonly SchedulePhase[];
}

/** Either spelling of a phase: a built-in `SCHEDULE` member, or the handle
 * `addPhase` returned. */
export type SchedulePhase = SCHEDULE | Phase;

/** The name a trace event carries for a phase. A built-in spells its `SCHEDULE`
 * member. A phase from `addPhase` spells the name it was given, so the set of
 * values is open and a consumer switching on it needs a default arm. */
export type PhaseName = SCHEDULE | (string & {});

export function phaseLoopOf(phase: SchedulePhase): PhaseLoop {
	if (typeof phase !== "string") return phase.loop;
	switch (phase) {
		case SCHEDULE.PRE_STARTUP:
		case SCHEDULE.STARTUP:
		case SCHEDULE.POST_STARTUP:
			return "startup";
		case SCHEDULE.FIXED_UPDATE:
			return "fixed";
		case SCHEDULE.PRE_UPDATE:
		case SCHEDULE.UPDATE:
		case SCHEDULE.POST_UPDATE:
			return "update";
	}
}

export function phaseNameOf(phase: SchedulePhase): PhaseName {
	return typeof phase === "string" ? phase : phase.name;
}
