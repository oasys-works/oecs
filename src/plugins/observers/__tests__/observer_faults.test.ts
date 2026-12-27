/** An error of one observer, an entity that is gone, and an archetype with no enabled entity. */
import { describe, expect, it } from "vitest";
import type { EntityID } from "../../../index";
import {
	boom,
	PHASE,
	smallWorld,
	thrownBy
} from "../../../core/ecs/__tests__/fixtures/small_world";

describe("an observer that throws", () => {
	/** `a` throws. `b` runs after it and flushes a command. */
	function scene(inner: () => void = () => {}) {
		const { ecs, P, Q, all } = smallWorld();
		const e = ecs.spawnBundle(P({ x: 0 }));
		const log: string[] = [];
		let bad = false;
		ecs.observe(P, { ...all, onSet: () => void (bad && boom("first")) });
		ecs.observe(P, {
			...all,
			onSet: (_arch, ctx) => {
				if (!bad) return;
				ctx.commands.add(e, Q, { y: 1 });
				log.push(`flush: ${thrownBy(() => ctx.flush())}`);
			}
		});
		ecs.observe(P, { ...all, onSet: () => void log.push("last") });
		ecs.observe(Q, {
			...all,
			onAdd: () => {
				log.push("added");
				inner();
			}
		});
		ecs.startup();
		ecs.update(0);
		log.length = 0;
		bad = true;
		ecs.setField(e, P, "x", 1);
		const thrown = thrownBy(() => ecs.update(0));
		bad = false;
		return { ecs, log, thrown };
	}

	// contract: DEFER-16
	it("isn't thrown again by a flush inside another observer", () => {
		const { log, thrown } = scene();
		expect(log).toEqual(["added", "flush: no error", "last"]);
		expect(thrown).toBe("first");
	});

	// contract: DEFER-16
	it("control: that flush throws an error of its own", () => {
		const { log, thrown } = scene(() => boom("inner"));
		expect(log).toEqual(["added", "flush: inner", "last"]);
		expect(thrown).toBe("first");
	});

	it("leaves nothing for the next update", () => {
		const { ecs, log } = scene(() => boom("inner"));
		log.length = 0;
		expect(thrownBy(() => ecs.update(0))).toBe("no error");
	});

	// contract: DEFER-16
	it("that catches the error of its own flush has not failed", () => {
		const { ecs, P, Q, S, on, all } = smallWorld();
		const e = ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
		const seen: boolean[] = [];
		ecs.observe(Q, { ...all, onAdd: () => boom("inner") });
		ecs.observe(P, {
			...all,
			granularity: "entity",
			onSet: (_e, ctx) => {
				seen.push(ctx.sparseChanged(S, e));
				ctx.commands.add(e, Q, { y: 1 });
				thrownBy(() => ctx.flush());
				ctx.commands.remove(e, Q);
			}
		});
		ecs.trackRows(S);
		on(PHASE.UPDATE, () => void ecs.setField(e, P, "x", 1));
		ecs.startup();
		ecs.setField(e, S, "s", 1);
		for (let i = 0; i < 3; i++) expect(thrownBy(() => ecs.update(0))).toBe("no error");
		// A run that failed would get the same change again.
		expect(seen).toEqual([true, false, false]);
	});
});

describe("yieldExisting", () => {
	const takes: [string, (w: ReturnType<typeof smallWorld>, e: EntityID) => void][] = [
		["despawned", ({ ecs }, e) => void ecs.despawn(e)],
		["disabled", ({ ecs }, e) => void ecs.disable(e)],
		["took the component from", ({ ecs, P }, e) => void ecs.removeComponent(e, P)]
	];

	// contract: OBSERVER-14
	it.each(takes)("skips an entity that an earlier callback %s", (_name, take) => {
		const w = smallWorld();
		const { ecs, P, all } = w;
		const ids = [1, 2, 3].map((x) => ecs.spawnBundle(P({ x })));
		const got: EntityID[] = [];
		ecs.observe(P, {
			...all,
			yieldExisting: true,
			onAdd: (e) => {
				got.push(e);
				if (e === ids[0]) take(w, ids[1]);
			}
		});
		expect(got).toEqual([ids[0], ids[2]]);
	});

	// contract: OBSERVER-14
	it("skips one that a flush in a callback took, and control: gives the rest", () => {
		const { ecs, P, all } = smallWorld();
		const ids = [1, 2, 3].map((x) => ecs.spawnBundle(P({ x })));
		const got: EntityID[] = [];
		ecs.observe(P, {
			...all,
			yieldExisting: true,
			onAdd: (e, ctx) => {
				got.push(e);
				if (e !== ids[1]) return;
				ctx.commands.despawn(ids[2]);
				ctx.flush();
			}
		});
		expect(got).toEqual([ids[0], ids[1]]);
	});
});

describe("onSet of an archetype", () => {
	function scene() {
		const { ecs, P, Q, on, all } = smallWorld();
		const e = ecs.spawnBundle(P({ x: 0 }));
		const beside = ecs.spawnBundle(P({ x: 0 }), Q({ y: 0 }));
		const got: number[] = [];
		ecs.observe(P, { ...all, onSet: (arch) => void got.push(arch.entityCount) });
		ecs.startup();
		ecs.update(0);
		got.length = 0;
		const frame = () => {
			got.length = 0;
			ecs.update(0);
			return [...got];
		};
		return { ecs, P, on, e, beside, frame };
	}

	// contract: OBSERVER-17
	it("skips one with no enabled entity, until one is enabled again", () => {
		const { ecs, P, e, frame } = scene();
		ecs.disable(e);
		ecs.setField(e, P, "x", 5);
		expect([frame(), frame()]).toEqual([[], []]);
		ecs.enable(e);
		expect([frame(), frame()]).toEqual([[1], []]);
	});

	it("control: reports one that still has an enabled entity", () => {
		const { ecs, P, e, frame } = scene();
		const more = ecs.spawnBundle(P({ x: 1 }));
		frame();
		ecs.disable(e);
		ecs.setField(more, P, "x", 5);
		expect([frame(), frame()]).toEqual([[1], []]);
	});

	// contract: OBSERVER-17
	it("skips one that an earlier callback emptied", () => {
		const { ecs, P, all } = smallWorld();
		const e = ecs.spawnBundle(P({ x: 0 }));
		const got: string[] = [];
		let on = false;
		ecs.observe(P, {
			...all,
			onSet: (_arch, ctx) => {
				if (!on) return;
				ctx.commands.disable(e);
				ctx.flush();
			}
		});
		ecs.observe(P, { ...all, onSet: () => void (on && got.push("second")) });
		ecs.startup();
		ecs.update(0);
		on = true;
		ecs.setField(e, P, "x", 1);
		ecs.update(0);
		expect(got).toEqual([]);
	});
});
