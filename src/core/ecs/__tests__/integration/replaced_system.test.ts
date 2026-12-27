/** A system that replaces itself in every update takes the slot of an earlier one. */
import { describe, expect, it } from "vitest";
import type { SystemContext, SystemDescriptor } from "../../../../index";
import { boom, PHASE, smallWorld, STEP, thrownBy } from "../fixtures/small_world";

function replaced(phase: string, dt: number) {
	const w = smallWorld();
	let runs = 0;
	let current: SystemDescriptor;
	const body = () => {
		runs++;
		w.ecs.removeSystem(current);
		current = w.on(phase as never, body);
	};
	current = w.on(phase as never, body);
	w.ecs.startup();
	const slots = () => w.ecs["_schedule"]["_lastRunTicks"].length;
	return { ...w, runs: () => runs, slots, frame: () => w.ecs.update(dt) };
}

describe("a system that replaces itself", () => {
	// contract: SYSTEM-5
	it.each([
		["update", PHASE.UPDATE, 0],
		["fixed step", PHASE.FIXED_UPDATE, 3 * STEP]
	])("in every %s takes no more slots", (_name, phase, dt) => {
		const { frame, slots, runs } = replaced(phase, dt);
		for (let i = 0; i < 10; i++) frame();
		const before = slots();
		const ran = runs();
		for (let i = 0; i < 100; i++) frame();
		expect(runs() - ran).toBeGreaterThanOrEqual(100);
		expect(slots()).toBe(before);
	});

	// contract: SYSTEM-5
	it("gives the new one a clock of its own", () => {
		const { ecs, P, on } = smallWorld();
		ecs.spawnBundle(P({ x: 1 }));
		const got: string[] = [];
		const changed = (name: string) => (ctx: SystemContext) => {
			let n = 0;
			ecs
				.query(P)
				.changed(P)
				.forEachArchetype(() => void n++);
			got.push(`${name} ${n}`);
			void ctx;
		};
		let first: SystemDescriptor | null = on(PHASE.UPDATE, (ctx) => {
			changed("first")(ctx);
			if (got.length < 2) return;
			ecs.removeSystem(first!);
			on(PHASE.UPDATE, changed("second"));
		});
		ecs.startup();
		for (let i = 0; i < 4; i++) ecs.update(0);
		expect(got).toEqual(["first 1", "first 0", "second 1", "second 0"]);
		first = null;
	});

	// contract: SYSTEM-5
	it("gives the new one a new clock when transact puts back the frame in which both ran", () => {
		const { ecs, P, on } = smallWorld();
		ecs.spawnBundle(P({ x: 1 }));
		const got: number[] = [];
		let bad = false;
		const old = on(PHASE.UPDATE, () => {});
		on(PHASE.FIXED_UPDATE, () => void (bad && ecs.removeSystem(old)));
		on(PHASE.PRE_UPDATE, () => {
			if (!bad) return;
			on(PHASE.UPDATE, () => {
				let n = 0;
				ecs
					.query(P)
					.changed(P)
					.forEachArchetype(() => void n++);
				got.push(n);
			});
		});
		on(PHASE.POST_UPDATE, () => void (bad && boom()));
		ecs.startup();
		for (let i = 0; i < 3; i++) ecs.update(STEP);
		bad = true;
		expect(thrownBy(() => ecs.transact(STEP))).toBe("boom");
		bad = false;
		for (let i = 0; i < 2; i++) ecs.update(STEP);
		expect(got).toEqual([1, 1, 0]);
	});

	it("in a frame that transact puts back leaves the new one with a new clock", () => {
		const { ecs, P, on } = smallWorld();
		ecs.spawnBundle(P({ x: 1 }));
		const got: number[] = [];
		let bad = false;
		on(PHASE.POST_UPDATE, () => void (bad && boom()));
		const old = on(PHASE.PRE_UPDATE, () => {});
		ecs.startup();
		for (let i = 0; i < 3; i++) ecs.update(0);
		on(PHASE.PRE_UPDATE, () => {
			if (!bad) return;
			ecs.removeSystem(old);
		});
		on(PHASE.UPDATE, () => {
			if (!bad) return;
			on(PHASE.UPDATE, () => {
				let n = 0;
				ecs
					.query(P)
					.changed(P)
					.forEachArchetype(() => void n++);
				got.push(n);
			});
		});
		ecs.update(0);
		bad = true;
		expect(thrownBy(() => ecs.transact(0))).toBe("boom");
		bad = false;
		ecs.update(0);
		ecs.update(0);
		expect(got).toEqual([1, 0]);
	});
});
