/** An `observe()` that throws leaves no observer, because nobody has its handle. */
import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, isEcsError, SCHEDULE, type SystemContext } from "../../../index";
import type { ComponentDef } from "../../../core/ecs/component";
import type { ObserverConfig } from "../../../core/ecs/observer";
import { observers } from "../index";

const boom = () => {
	throw new Error("boom");
};

function build() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [observers()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const e = ecs.spawnBundle(P({ x: 1 }));
	ecs.addComponent(e, S({ x: 1 }));
	let job: (ctx: SystemContext) => void = () => {};
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => job(ctx) })
	);
	const frame = (work: (ctx: SystemContext) => void) => {
		job = work;
		ecs.update(0);
	};
	/** What the store collects for a dense component. */
	const flags = (def: ComponentDef) => {
		const { obsAdd, obsRem, obsDisable, obsEnable, trackDirty } =
			ecs["_store"]["_componentMetas"][def.id];
		return { obsAdd, obsRem, obsDisable, obsEnable, trackDirty };
	};
	return { ecs, P, S, e, frame, flags };
}

describe("a yieldExisting callback that throws", () => {
	it("control: one that doesn't throw hears each later add", () => {
		const { ecs, P, frame } = build();
		let calls = 0;
		ecs.observe(P, { yieldExisting: true, onAdd: () => void calls++ });
		ecs.startup();
		for (let i = 0; i < 2; i++) frame((ctx) => void ctx.commands.spawn(P({ x: 2 })));
		expect(calls).toBe(3);
	});

	// contract: OBSERVER-13
	it("leaves no observer, and gives the error once", () => {
		const { ecs, P, frame, flags } = build();
		const before = flags(P);
		let calls = 0;
		const count = () => void calls++;
		expect(() =>
			ecs.observe(P, {
				yieldExisting: true,
				granularity: "entity",
				onAdd: () => {
					calls++;
					boom();
				},
				onRemove: count,
				onDisable: count,
				onEnable: count,
				onSet: count
			})
		).toThrow("boom");
		expect(flags(P)).toEqual(before);
		ecs.startup();
		for (let i = 0; i < 2; i++) {
			frame((ctx) => {
				const e = ctx.commands.spawn(P({ x: 2 }));
				ctx.flush();
				ctx.setField(e, P, "x", 3);
				ctx.commands.disable(e);
			});
			frame((ctx) => void ecs.query(P).forEachEntity((e) => void ctx.commands.despawn(e)));
		}
		expect(calls).toBe(1);
	});

	it("takes nothing from the other observers, nor from one that it made", () => {
		const { ecs, P, frame } = build();
		const log: string[] = [];
		ecs.observe(P, { onAdd: () => void log.push("before") });
		expect(() =>
			ecs.observe(P, {
				yieldExisting: true,
				onAdd: () => {
					ecs.observe(P, { onAdd: () => void log.push("inside") });
					boom();
				}
			})
		).toThrow("boom");
		ecs.observe(P, { onAdd: () => void log.push("after") });
		ecs.startup();
		frame((ctx) => void ctx.commands.spawn(P({ x: 2 })));
		expect(log).toEqual(["before", "inside", "after"]);
	});

	it("leaves none when it is called inside a round", () => {
		const { ecs, P, frame } = build();
		const log: string[] = [];
		ecs.observe(P, {
			onAdd: () => {
				log.push("a");
				if (log.length > 1) return;
				const observe = () =>
					ecs.observe(P, {
						yieldExisting: true,
						onAdd: () => {
							log.push("n");
							boom();
						}
					});
				expect(observe).toThrow("boom");
			}
		});
		ecs.startup();
		for (let i = 0; i < 2; i++) frame((ctx) => void ctx.commands.spawn(P({ x: 2 })));
		expect(log).toEqual(["a", "n", "a"]);
	});
});

describe("a component that this world doesn't have yet", () => {
	const KINDS: Record<
		string,
		{ storage?: "sparse"; config: (hear: () => void) => ObserverConfig }
	> = {
		dense: { config: (onAdd) => ({ onAdd }) },
		"dense, by entity": { config: (onSet) => ({ onSet, granularity: "entity" }) },
		sparse: { storage: "sparse", config: (onSet) => ({ onSet, granularity: "entity" }) }
	};

	// contract: OBSERVER-13
	it.each(Object.entries(KINDS))(
		"%s: the refused observer hears nothing when the id is taken",
		(_name, { storage, config }) => {
			const { ecs, frame } = build();
			const other = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [observers()] });
			const make = (world: Pick<ECS, "registerComponent">, name: string) =>
				world.registerComponent({ x: "i32" }, { name, storage } as {
					name: string;
				}) as ComponentDef<{
					x: "i32";
				}>;
			make(other, "A");
			const Foreign = make(other, "B");
			const log: string[] = [];
			let code: unknown;
			try {
				ecs.observe(Foreign, config(() => void log.push("refused")) as never);
			} catch (error) {
				code = isEcsError(error) && error.category;
			}
			expect(code).toBe(ECS_ERROR.COMPONENT_NOT_REGISTERED);

			const Mine = make(ecs, "Mine");
			expect(Mine.id).toBe(Foreign.id);
			const e = ecs.spawn();
			ecs.addComponent(e, Mine({ x: 1 }));
			ecs.observe(Mine, config(() => void log.push("mine")) as never);
			ecs.startup();
			frame((ctx) => {
				ctx.setField(e, Mine, "x", 5);
				if (storage === undefined) ctx.commands.spawn(Mine({ x: 2 }));
			});
			expect(new Set(log)).toEqual(new Set(["mine"]));
		}
	);
});
