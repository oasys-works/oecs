import { ECS, eventKey, SCHEDULE } from "../../../index";
import type { SystemContext, SystemDescriptor } from "../../../index";
import type { ObserverConfig } from "../../../core/ecs/observer";
import type { RunCondition } from "../../../core/ecs/run_condition";
import { observers } from "../../observers";
import { relations } from "../../relations";
import { snapshots } from "../../snapshots";
import { events } from "../index";

/** A `dt` that runs one fixed step, and one that runs none for a long time. */
export const STEP = 0.25;
export const SHORT = 2 ** -20;

export const PHASE = SCHEDULE;

/** `fields` names the fields of the second channel. */
export function ruleWorld(fields: readonly string[] = ["n"], second = "L") {
	const warnings: string[] = [];
	const ecs = ECS.create({
		fixedTimestep: STEP,
		deterministic: true,
		memory: { maxBytes: 4 << 20 },
		plugins: [relations(), events(), observers(), snapshots()],
		onWarn: (message) => void warnings.push(message)
	});
	const K = eventKey<{ n: number }>("K");
	const L = eventKey<Record<string, number>>(second);
	ecs.events.register(K, ["n"]);
	ecs.events.register(L, fields);
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });

	/** `now` is the number of the running update, from 1. */
	const w = {
		ecs,
		K,
		L,
		P,
		warnings,
		now: 0,
		emit: (n: number) => ecs.events.emit(K, { n }),
		read: () => [...ecs.events.read(K).n],
		/** The events that the channels still hold. */
		waiting: () => ecs["_store"].events.devBufferedCount(),
		system(phase: SCHEDULE, fn: (ctx: SystemContext) => void, name?: string, runIf?: RunCondition) {
			const system = ecs.registerSystem({
				name,
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx: SystemContext) => fn(ctx)
			});
			ecs.addSystems(phase, runIf === undefined ? system : { system, runIf });
			return system;
		},
		/** A system that lists what each of its runs gets. */
		reader(phase: SCHEDULE = PHASE.UPDATE, open?: (now: number) => boolean, name?: string) {
			const runs: number[][] = [];
			const system: SystemDescriptor = w.system(
				phase,
				(ctx) => void runs.push([...ctx.readEvents(K).n]),
				name,
				open && { name: "gate", evaluate: () => open(w.now) }
			);
			return { runs, system };
		},
		/** A system that emits `value(now)` in each update that gives one. */
		emitter(phase: SCHEDULE, value: (now: number) => number | undefined) {
			return w.system(phase, (ctx) => {
				const n = value(w.now);
				if (n !== undefined) ctx.emit(K, { n });
			});
		},
		observe: (config: ObserverConfig) =>
			ecs.observe(P, { access: { exclusive: true }, ...config } as never),
		update(dt = SHORT, times = 1) {
			for (let i = 0; i < times; i++) {
				w.now++;
				ecs.update(dt);
			}
		},
		/** The message of the error that an update throws. */
		failed(dt = SHORT, run: (dt: number) => void = (d) => ecs.update(d)) {
			w.now++;
			try {
				run(dt);
			} catch (error) {
				return (error as Error).message;
			}
			return "no error";
		}
	};
	return w;
}

export type RuleWorld = ReturnType<typeof ruleWorld>;
