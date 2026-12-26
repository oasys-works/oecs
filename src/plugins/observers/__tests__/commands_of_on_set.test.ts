/** A command that an `onSet` observer queues lands before the update ends. */
import { describe, expect, it } from "vitest";
import type { SystemContext } from "../../../index";
import {
	boom,
	PHASE,
	smallWorld,
	STEP,
	thrownBy
} from "../../../core/ecs/__tests__/fixtures/small_world";

const GRAINS = ["archetype", "entity"] as const;

/** `act` runs in each run of an `onSet` observer of `P`. */
function world(
	granularity: (typeof GRAINS)[number],
	act: (w: ReturnType<typeof smallWorld>, ctx: SystemContext) => void
) {
	const w = smallWorld();
	const target = w.ecs.spawnBundle(w.P({ x: 0 }));
	const onSet = (_: unknown, ctx: SystemContext) => act(w, ctx);
	const access = { ...w.all, granularity, onSet };
	w.ecs.observe(w.P, access as never);
	const touch = (x: number) => w.ecs.setField(target, w.P, "x", x);
	touch(1);
	return { ...w, target, touch };
}

describe.each(GRAINS)("a command of an onSet observer of the grain %s", (grain) => {
	// contract: PLUGIN-10
	it("lands in the same update, so the world can be saved", () => {
		const w = world(grain, ({ Q }, ctx) => void ctx.commands.spawn(Q({ y: 1 })));
		w.ecs.startup();
		for (let i = 1; i < 4; i++) {
			w.touch(i);
			w.ecs.update(0);
			expect(w.ecs.query(w.Q).entityCount).toBe(i);
			const save = w.ecs.snapshots.capture();
			const hash = w.ecs.snapshots.stateHash();
			w.ecs.snapshots.restore(save);
			expect(w.ecs.snapshots.stateHash()).toBe(hash);
		}
	});

	// contract: PLUGIN-10
	it("runs the structural observers in that flush, and lands what they queue", () => {
		const log: string[] = [];
		const w = world(grain, ({ Q }, ctx) => {
			log.push("onSet");
			ctx.commands.spawn(Q({ y: 1 }));
		});
		w.ecs.observe(w.Q, {
			...w.all,
			onAdd: (e, ctx) => {
				log.push("onAdd");
				ctx.commands.add(e, w.S, { s: 1 });
			}
		});
		w.ecs.startup();
		w.ecs.update(0);
		expect(log).toEqual(["onSet", "onAdd"]);
		let both = 0;
		w.ecs.query(w.Q, w.S).forEachEntity(() => both++);
		expect(both).toBe(1);
	});

	// contract: PLUGIN-10
	it("makes news for onSet in the next update, one time", () => {
		const runs: number[] = [];
		let frame = 0;
		const w = world(grain, ({ Q }, ctx) => {
			if (frame === 1) ctx.commands.add(other, Q, { y: 5 });
		});
		const other = w.ecs.spawnBundle(w.Q({ y: 1 }));
		w.ecs.observe(w.Q, {
			...w.all,
			granularity: grain,
			onSet: () => void runs.push(frame)
		} as never);
		w.ecs.startup();
		for (; frame < 5; frame++) {
			w.touch(frame);
			w.ecs.update(0);
		}
		// The archetype grain also reports the spawn.
		expect(runs.filter((at) => at > 0)).toEqual([2]);
		expect(w.ecs.getField(other, w.Q, "y")).toBe(5);
	});

	// contract: PLUGIN-10
	it("is news for a system in the next update, and for the host after this one", () => {
		const w = world(grain, ({ Q }, ctx) => {
			if (w.ecs.query(Q).entityCount === 0) ctx.commands.spawn(Q({ y: 1 }));
		});
		const query = w.ecs.query(w.Q).changed(w.Q);
		const news = () => {
			let seen = false;
			query.forEachArchetype(() => void (seen = true));
			return seen;
		};
		const seen: boolean[] = [];
		w.on(PHASE.UPDATE, () => void seen.push(news()));
		w.ecs.startup();
		const host: boolean[] = [];
		for (let i = 0; i < 3; i++) {
			w.ecs.update(0);
			host.push(w.ecs.query(w.Q).entityCount === 1);
		}
		expect([seen, host]).toEqual([
			[false, true, false],
			[true, true, true]
		]);
	});

	// contract: PLUGIN-10
	it("throws from the update, and the frame ends as when a phase throws", () => {
		let bad = true;
		const w = world(grain, ({ Q }, ctx) => void (bad && ctx.commands.spawn(Q({ y: 1 }))));
		w.ecs.observe(w.Q, { ...w.all, onAdd: () => void (bad && boom("onAdd")) });
		const ticks: number[] = [];
		w.on(PHASE.UPDATE, (ctx) => void ticks.push(ctx.ecsTick));
		w.ecs.startup();
		expect(thrownBy(() => w.ecs.update(0))).toBe("onAdd");
		bad = false;
		w.touch(2);
		w.ecs.update(0);
		// The number of a frame that threw is used again.
		expect(ticks).toEqual([0, 0]);
		w.ecs.snapshots.capture();
	});

	// contract: PLUGIN-10
	it("doesn't land when an onSet observer throws, as when a system throws", () => {
		let bad = true;
		const w = world(grain, ({ Q }, ctx) => void ctx.commands.spawn(Q({ y: 1 })));
		w.ecs.observe(w.P, {
			...w.all,
			granularity: grain,
			onSet: () => void (bad && boom("onSet"))
		} as never);
		w.ecs.startup();
		expect(thrownBy(() => w.ecs.update(0))).toBe("onSet");
		expect(w.ecs.query(w.Q).entityCount).toBe(0);
		bad = false;
		w.touch(2);
		w.ecs.update(0);
		expect(w.ecs.query(w.Q).entityCount).toBe(1);
	});

	it("goes back with a frame that transact puts back", () => {
		let bad = true;
		const w = world(grain, ({ Q }, ctx) => void ctx.commands.spawn(Q({ y: 1 })));
		w.ecs.observe(w.Q, { ...w.all, onAdd: () => void (bad && boom("onAdd")) });
		w.ecs.startup();
		const hash = w.ecs.snapshots.stateHash();
		expect(thrownBy(() => w.ecs.transact(STEP))).toBe("onAdd");
		expect(w.ecs.snapshots.stateHash()).toBe(hash);
		bad = false;
		w.ecs.transact(STEP);
		expect(w.ecs.query(w.Q).entityCount).toBe(1);
	});
});

// contract: PLUGIN-10
it("a command of an onSet observer of a sparse component lands in the same update", () => {
	const w = smallWorld();
	const target = w.ecs.spawnBundle(w.S({ s: 0 }));
	w.ecs.observe(w.S, {
		...w.all,
		granularity: "entity",
		onSet: (_e, ctx) => void ctx.commands.spawn(w.Q({ y: 1 }))
	});
	w.ecs.startup();
	w.ecs.update(0);
	const before = w.ecs.query(w.Q).entityCount;
	w.ecs.setField(target, w.S, "s", 1);
	w.ecs.update(0);
	expect(w.ecs.query(w.Q).entityCount).toBe(before + 1);
	w.ecs.snapshots.capture();
});

it("control: commands that a system queues land at the end of its phase", () => {
	const w = smallWorld();
	w.on(PHASE.POST_UPDATE, (ctx) => void ctx.commands.spawn(w.Q({ y: 1 })));
	w.ecs.startup();
	w.ecs.update(0);
	expect(w.ecs.query(w.Q).entityCount).toBe(1);
	w.ecs.snapshots.capture();
});
