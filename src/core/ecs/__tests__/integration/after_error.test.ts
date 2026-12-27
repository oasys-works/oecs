import { describe, expect, it } from "vitest";
import {
	ECS,
	FrameStepper,
	installHostCommands,
	SCHEDULE,
	spawnEntry,
	uninstallHostCommands,
	type EntityID,
	type StoredEntity,
	type SystemContext
} from "../../../../index";
import { HostCommandDispatcher } from "../../host_commands";
import { pushCommand } from "../../../store/command_ring";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";

const STEP = 1 / 60;
const boom = () => {
	throw new Error("boom");
};

function build(memory?: { entities?: number; columnCapacity?: number; maxBytes?: number }) {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		memory,
		plugins: [snapshots(), observers(), relations()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ y: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const on = (phase: SCHEDULE, fn: (ctx: SystemContext) => void) =>
		ecs.addSystems(phase, ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn }));
	const all = () => {
		const out: EntityID[] = [];
		ecs
			.query(P)
			.includeDisabled()
			.forEachEntity((e) => void out.push(e));
		return out;
	};
	return { ecs, P, Q, S, on, all };
}

const BIG = Object.fromEntries([..."abcdefgh"].map((f) => [f, "i32"])) as Record<string, "i32">;
const ZERO = Object.fromEntries([..."abcdefgh"].map((f) => [f, 0]));

describe("SAFE-47 a command that fails in the flush", () => {
	it.each([
		["a phase flush", false],
		["a flush with an observer", true]
	])(
		"a disable of an entity that lost its last component keeps it disabled, in %s",
		(_, observed) => {
			const { ecs, P, on } = build();
			if (observed) ecs.observe(P, { onDisable: () => {}, access: { reads: [P] } });
			const e = ecs.spawn(ecs.template(P({ x: 1 })));
			const control = ecs.spawn(ecs.template(P({ x: 2 })));
			let first = true;
			let after = 0;
			on(SCHEDULE.UPDATE, (ctx) => {
				if (first) ctx.commands.remove(e, P).disable(e).disable(control);
				first = false;
			});
			on(SCHEDULE.POST_UPDATE, () => void after++);
			ecs.startup();
			for (let i = 0; i < 3; i++) ecs.update(STEP);
			expect(after).toBe(3);
			expect([ecs.isAlive(e), ecs.isDisabled(e), ecs.isDisabled(control)]).toEqual([
				true,
				true,
				true
			]);
		}
	);

	// contract: DEFER-9, DEFER-16
	it.each([
		["with no observer", false],
		["with an observer", true]
	])("the memory cap throws once and leaves no half-made entity, %s", (_, observed) => {
		const { ecs, Q, on } = build({ entities: 10_000, columnCapacity: 16, maxBytes: 700_000 });
		const Big = ecs.registerComponent(BIG, { name: "Big" });
		const added: EntityID[] = [];
		const removed: StoredEntity[] = [];
		if (observed) {
			const access = { reads: [Big] };
			ecs.observe(Big, {
				onAdd: (e) => void added.push(e),
				onRemove: (e) => void removed.push(e),
				access
			});
		}
		const ids: EntityID[] = [];
		let after = 0;
		on(SCHEDULE.UPDATE, (ctx) => {
			if (ids.length > 0) return;
			for (let i = 0; i < 8000; i++) ids.push(ctx.commands.spawn(Q({ y: i }), Big(ZERO)));
		});
		on(SCHEDULE.POST_UPDATE, () => void after++);
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow();
		for (let i = 0; i < 3; i++) ecs.update(STEP);
		expect(after).toBe(3);
		const alive = ids.filter((e) => ecs.isAlive(e));
		expect(alive.length).toBeLessThan(8000);
		expect(ecs.entityCount).toBe(alive.length);
		for (const e of alive) expect(ecs.hasComponent(e, Q) && ecs.hasComponent(e, Big)).toBe(true);
		if (observed) {
			const kept = new Set<StoredEntity>(added);
			for (const e of removed) kept.delete(e);
			expect([...kept].sort((a, b) => a - b)).toEqual(alive.sort((a, b) => a - b));
		}
	});

	// contract: DEFER-9
	it("ecs.flush() drops the queue of a flush that threw", () => {
		const { ecs, P, on } = build();
		const other = build();
		for (let i = 0; i < 40; i++) other.ecs.registerComponent({ z: "i32" }, { name: `Z${i}` });
		const Foreign = other.ecs.registerComponent({ z: "i32" }, { name: "Foreign" });
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		let ctx!: SystemContext;
		on(SCHEDULE.UPDATE, (c) => void (ctx = c));
		ecs.startup();
		ecs.update(STEP);
		let threw = false;
		try {
			ctx.commands.add(e as EntityID, Foreign, { z: 1 });
			ecs.flush();
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
		ecs.flush();
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(1);
	});
});

describe("SAFE-48 an error in the host queue", () => {
	// contract: COMMAND-7, DEFER-9
	it("a throw in onSpawned spawns nothing twice, and the commands behind it still run", () => {
		const { ecs, P, all } = build();
		const q = installHostCommands(ecs);
		ecs.startup();
		q.spawn([spawnEntry(P, { x: 1 })]);
		q.spawn([spawnEntry(P, { x: 2 })], boom);
		q.spawn([spawnEntry(P, { x: 3 })]);
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(q.pendingCount).toBe(1);
		ecs.update(STEP);
		ecs.update(STEP);
		expect(all().map((e) => ecs.getField(e, P, "x"))).toEqual([1, 2, 3]);
		expect(ecs.entityCount).toBe(3);
	});

	// contract: COMMAND-7
	it("a despawn queued before a spawn that finds the world full still happens", () => {
		const { ecs, P } = build({ entities: 64 });
		const q = installHostCommands(ecs);
		ecs.startup();
		const es: StoredEntity[] = [];
		expect(() => {
			for (;;) es.push(ecs.spawn(ecs.template(P({ x: 0 }))));
		}).toThrow(/exhausted/);
		q.despawn(es[0]);
		q.spawn([spawnEntry(P, { x: 9 })]);
		q.despawn(es[1]);
		expect(() => ecs.update(STEP)).toThrow(/exhausted/);
		expect(ecs.isAlive(es[0])).toBe(false);
		ecs.update(STEP);
		expect([ecs.isAlive(es[1]), ecs.entityCount]).toEqual([false, es.length - 2]);
	});

	// contract: COMMAND-7
	it("a despawn before a ring handler that throws still applies", () => {
		const { ecs, P } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		let hits = 0;
		const ring = new HostCommandDispatcher().on(9, () => {
			if (++hits === 1) boom();
		});
		const q = installHostCommands(ecs, { ring });
		ecs.startup();
		q.despawn(e);
		const { view, header } = ecs.columnStore;
		for (let i = 0; i < 2; i++) pushCommand(view, header.commandRingOff, 9, new Uint8Array(15));
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(ecs.isAlive(e)).toBe(false);
		ecs.update(STEP);
		expect(hits).toBe(2);
	});

	// contract: COMMAND-7
	it("gives the error of the command when the flush after it throws too", () => {
		const { ecs, P, Q } = build();
		let flushed = 0;
		ecs.observe(Q, {
			onAdd: () => {
				flushed++;
				throw new Error("in the flush");
			}
		});
		const q = installHostCommands(ecs);
		ecs.startup();
		q.spawn([spawnEntry(Q, { y: 1 })]);
		q.spawn([spawnEntry(P, { x: 1 })], boom);
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(flushed).toBe(1);
	});

	it("control: transact puts the whole queue back", () => {
		const { ecs, P } = build();
		const q = installHostCommands(ecs);
		ecs.startup();
		let bad = true;
		q.spawn([spawnEntry(P, { x: 1 })]);
		q.spawn([spawnEntry(P, { x: 2 })], () => {
			if (bad) boom();
		});
		expect(() => ecs.transact(STEP)).toThrow("boom");
		expect([q.pendingCount, ecs.entityCount]).toEqual([2, 0]);
		bad = false;
		ecs.transact(STEP);
		expect(ecs.entityCount).toBe(2);
	});
});

describe("SAFE-49 the frame after an error", () => {
	// contract: DEFER-10
	it("applies no command of the failed frame, and keeps none of its entities", () => {
		const { ecs, P, Q, S, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		let bad = true;
		on(SCHEDULE.UPDATE, (ctx) => {
			if (!bad) return;
			bad = false;
			ctx.commands.add(e, Q, { y: 1 }).disable(e);
			ctx.commands.spawn(P({ x: 2 }));
			ctx.commands.spawn();
			ctx.commands.add(ctx.commands.spawn(), S, { s: 1 });
			ctx.commands.despawn(e);
			boom();
		});
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(ecs.entityCount).toBe(1);
		ecs.update(STEP);
		expect([ecs.isAlive(e), ecs.hasComponent(e, Q), ecs.isDisabled(e)]).toEqual([
			true,
			false,
			false
		]);
		expect(ecs.entityCount).toBe(1);
	});

	it("keeps the commands of a phase that ended", () => {
		const { ecs, P, on, all } = build();
		let bad = true;
		on(SCHEDULE.PRE_UPDATE, (ctx) => void (bad && ctx.commands.spawn(P({ x: 1 }))));
		on(SCHEDULE.UPDATE, () => {
			if (!bad) return;
			bad = false;
			boom();
		});
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(all().length).toBe(1);
	});

	// contract: DEFER-10
	it("keeps what a command of an onSet observer did in the frame before", () => {
		const { ecs, P, Q, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		ecs.observe(P, {
			onSet: (id, ctx) => void ctx.commands.add(id, Q, { y: 5 }),
			granularity: "entity",
			access: { reads: [P], writes: [Q] }
		});
		let bad = false;
		on(SCHEDULE.PRE_UPDATE, (ctx) => {
			if (!bad) return;
			bad = false;
			ctx.commands.spawn(P({ x: 3 }));
			boom();
		});
		ecs.startup();
		ecs.setField(e, P, "x", 2);
		ecs.update(STEP);
		expect(ecs.hasComponent(e, Q)).toBe(true);
		bad = true;
		expect(() => ecs.update(STEP)).toThrow("boom");
		ecs.update(STEP);
		expect([ecs.getField(e, Q, "y"), ecs.entityCount]).toEqual([5, 1]);
	});

	// contract: PHASE-17
	it("runs a failed fixed step once, and leaves fixedAlpha below 1", () => {
		const { ecs, on } = build();
		let runs = 0;
		on(SCHEDULE.FIXED_UPDATE, () => {
			if (++runs === 1) boom();
		});
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(ecs.fixedAlpha).toBeLessThan(1);
		ecs.update(0);
		expect(runs).toBe(1);
		ecs.update(STEP);
		expect(runs).toBe(2);
	});

	it("a host write after the error reaches changed()", () => {
		const { ecs, P, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		let hits = 0;
		let bad = false;
		const q = ecs.query(P).changed(P);
		on(SCHEDULE.UPDATE, () => {
			hits = 0;
			q.forEachArchetype(() => void hits++);
			if (bad) boom();
		});
		ecs.startup();
		ecs.update(STEP);
		ecs.update(STEP);
		bad = true;
		expect(() => ecs.update(STEP)).toThrow("boom");
		bad = false;
		ecs.setField(e, P, "x", 9);
		ecs.update(STEP);
		expect(hits).toBe(1);
		ecs.update(STEP);
		expect(hits).toBe(0);
	});

	// contract: PHASE-6, DEFER-10
	it("a retried startup() repeats no onAdded and no phase that ended", () => {
		const { ecs, P, on, all } = build();
		let added = 0;
		let bad = true;
		const hooked = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			onAdded: (ctx) => {
				added++;
				ctx.commands.spawn(P({ x: 1 }));
			},
			fn: () => {}
		});
		ecs.addSystems(SCHEDULE.UPDATE, hooked);
		on(SCHEDULE.PRE_STARTUP, (ctx) => void ctx.commands.spawn(P({ x: 2 })));
		on(SCHEDULE.STARTUP, (ctx) => {
			ctx.commands.spawn(P({ x: 3 }));
			if (bad) boom();
		});
		expect(() => ecs.startup()).toThrow("boom");
		bad = false;
		ecs.startup();
		expect(added).toBe(1);
		expect(all().map((e) => ecs.getField(e, P, "x"))).toEqual([1, 2, 3]);
		expect(ecs.entityCount).toBe(3);
	});

	// contract: PHASE-15, DEFER-10
	it("a retried startup() keeps what onAdded queued, when the first phase threw", () => {
		const { ecs, P, on, all } = build();
		let bad = true;
		const first = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			onAdded: (ctx) => void ctx.commands.spawn(P({ x: 1 })),
			fn: () => {}
		});
		const second = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			onAdded: (ctx) => {
				ctx.commands.spawn(P({ x: 2 }));
				if (bad) boom();
			},
			fn: () => {}
		});
		ecs.addSystems(SCHEDULE.UPDATE, first, second);
		on(SCHEDULE.PRE_STARTUP, () => {});
		expect(() => ecs.startup()).toThrow("boom");
		bad = false;
		ecs.startup();
		expect(all().map((e) => ecs.getField(e, P, "x"))).toEqual([1, 2]);
		expect(ecs.entityCount).toBe(2);
	});

	// contract: DEFER-9, DEFER-16
	it("each observer gets each entity once, when one callback throws", () => {
		const { ecs, P, on } = build();
		const calls: [string, EntityID][] = [];
		let bad = true;
		for (const name of ["a", "b"]) {
			ecs.observe(P, {
				onAdd: (e) => {
					calls.push([name, e]);
					if (name === "a" && bad) {
						bad = false;
						boom();
					}
				},
				access: { reads: [P] }
			});
		}
		const ids: EntityID[] = [];
		on(SCHEDULE.UPDATE, (ctx) => {
			if (ids.length < 3) for (let i = 0; i < 3; i++) ids.push(ctx.commands.spawn(P({ x: i })));
		});
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow("boom");
		ecs.despawn(ids[1]);
		ecs.update(STEP);
		for (const name of ["a", "b"])
			expect(calls.filter((c) => c[0] === name).map((c) => c[1])).toEqual(ids);
	});

	// contract: OBSERVER-5
	it.each(["entity", "archetype"] as const)(
		"the first error comes out when two onSet callbacks throw, at the %s grain",
		(granularity) => {
			const { ecs, P } = build();
			const e = ecs.spawn(ecs.template(P({ x: 1 })));
			for (const name of ["first", "second"]) {
				const onSet = () => {
					throw new Error(name);
				};
				ecs.observe(P, { onSet, granularity, access: { reads: [P] } } as never);
			}
			ecs.startup();
			ecs.setField(e, P, "x", 2);
			expect(() => ecs.update(STEP)).toThrow("first");
		}
	);

	// contract: OBSERVER-5
	it.each(["entity", "archetype"] as const)(
		"onSet at the %s grain reports a write once, when one callback throws",
		(grain) => {
			const { ecs, P, S } = build();
			const e = ecs.spawn(ecs.template(P({ x: 1 })));
			const f = ecs.spawn(ecs.template(P({ x: 1 })));
			ecs.addComponent(e, S, { s: 1 });
			const calls: string[] = [];
			let bad = false;
			const hit = (name: string) => {
				calls.push(name);
				if (!bad) return;
				bad = false;
				boom();
			};
			for (const name of ["a", "b"]) {
				if (grain === "entity")
					ecs.observe(P, { onSet: () => hit(name), granularity: "entity", access: { reads: [P] } });
				else
					ecs.observe(P, {
						onSet: () => hit(name),
						granularity: "archetype",
						access: { reads: [P] }
					});
			}
			if (grain === "entity")
				ecs.observe(S, { onSet: () => hit("s"), granularity: "entity", access: { reads: [S] } });
			ecs.startup();
			ecs.update(STEP);
			ecs.update(STEP);
			calls.length = 0;
			ecs.setField(e, P, "x", 2);
			ecs.setField(f, P, "x", 2);
			ecs.setField(e, S, "s", 2);
			bad = true;
			expect(() => ecs.update(STEP)).toThrow("boom");
			const want = grain === "entity" ? ["a", "a", "b", "b", "s"] : ["a", "b"];
			expect(calls).toEqual(want);
			ecs.update(STEP);
			expect(calls).toEqual(want);
		}
	);

	// contract: ACCESS-4
	it("a system with no reads list stops only its own world", () => {
		const bad = build();
		const healthy = build();
		let runs = 0;
		healthy.on(SCHEDULE.UPDATE, () => void runs++);
		healthy.ecs.startup();
		bad.ecs.startup();
		try {
			bad.ecs.addSystems(
				SCHEDULE.UPDATE,
				bad.ecs.registerSystem({ writes: [], fn: () => {} } as never)
			);
			bad.ecs.update(STEP);
		} catch {}
		healthy.ecs.update(STEP);
		healthy.ecs.update(STEP);
		expect(runs).toBe(2);
	});

	it("control: a frame that throws keeps the writes it made", () => {
		const { ecs, P, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		on(SCHEDULE.UPDATE, (ctx) => {
			ctx.setField(e, P, "x", 2);
			boom();
		});
		ecs.startup();
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(ecs.getField(e, P, "x")).toBe(2);
	});
});

describe("SAFE-50 the queue changes inside onSpawned", () => {
	function scene() {
		const w = build();
		const q = installHostCommands(w.ecs);
		const e = w.ecs.spawn(w.ecs.template(w.P({ x: 0 })));
		w.ecs.startup();
		return { ...w, q, e };
	}

	// contract: COMMAND-8
	it("clear() drops the commands behind it, and says how many", () => {
		const { ecs, P, q, e } = scene();
		let dropped = -1;
		q.spawn([], () => void (dropped = q.clear()));
		q.setField(e, P, "x", 5);
		q.setField(e, P, "x", 6);
		ecs.update(STEP);
		ecs.update(STEP);
		expect([dropped, ecs.getField(e, P, "x"), q.pendingCount]).toEqual([2, 0, 0]);
	});

	it("a command added after clear() runs in the next frame", () => {
		const { ecs, P, q, e } = scene();
		q.spawn([], () => {
			q.clear();
			q.setField(e, P, "x", 9);
		});
		q.setField(e, P, "x", 5);
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(0);
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(9);
	});

	it("uninstallHostCommands stops the drain", () => {
		const { ecs, P, q, e } = scene();
		q.spawn([], () => void uninstallHostCommands(ecs, q));
		q.setField(e, P, "x", 5);
		ecs.update(STEP);
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(0);
	});

	it("pendingCount leaves out the command that is running", () => {
		const { ecs, q } = scene();
		const counts: number[] = [];
		q.spawn([], () => void counts.push(q.pendingCount));
		q.spawn([], () => void counts.push(q.pendingCount));
		ecs.update(STEP);
		expect(counts).toEqual([1, 0]);
	});

	// contract: COMMAND-6
	it("control: a command added in the callback runs in the next frame", () => {
		const { ecs, P, q, e } = scene();
		q.spawn([], () => void q.setField(e, P, "x", 7));
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(0);
		ecs.update(STEP);
		expect(ecs.getField(e, P, "x")).toBe(7);
	});
});

describe("SAFE-57 a FrameStepper after an error", () => {
	function scene() {
		const w = build();
		const frames: ((ms: number) => void)[] = [];
		const stepper = new FrameStepper(w.ecs, {
			requestFrame: (cb) => frames.push(cb),
			cancelFrame: () => {}
		});
		return { ...w, stepper, frame: (ms: number) => frames.shift()!(ms), frames };
	}

	// contract: PHASE-12
	it("stops, says so, and play() starts it again", () => {
		const { ecs, on, stepper, frame, frames } = scene();
		let bad = true;
		let runs = 0;
		on(SCHEDULE.UPDATE, () => {
			runs++;
			if (bad) boom();
		});
		ecs.startup();
		stepper.play();
		expect(() => frame(0)).toThrow("boom");
		expect([stepper.isRunning, frames.length]).toEqual([false, 0]);
		bad = false;
		stepper.play();
		frame(16);
		expect([stepper.isRunning, frames.length, runs]).toEqual([true, 1, 2]);
	});

	it("a time that goes back stops it the same way", () => {
		const { ecs, stepper, frame } = scene();
		ecs.startup();
		stepper.play();
		frame(100);
		expect(() => frame(99)).toThrow();
		expect(stepper.isRunning).toBe(false);
	});

	it("control: a callback that calls pause() stops it with no error", () => {
		const { ecs, on, stepper, frame, frames } = scene();
		on(SCHEDULE.UPDATE, () => stepper.pause());
		ecs.startup();
		stepper.play();
		frame(0);
		expect([stepper.isRunning, frames.length]).toEqual([false, 0]);
	});
});

describe("the frame tick after an update that threw", () => {
	// contract: PHASE-17
	it("gives the next update the tick that the failed one had", () => {
		const { ecs, on } = build();
		const ticks: number[] = [];
		on(SCHEDULE.UPDATE, (ctx) => {
			ticks.push(ctx.ecsTick);
			if (ticks.length === 2) boom();
		});
		ecs.startup();
		ecs.update(0);
		expect(() => ecs.update(0)).toThrow("boom");
		ecs.update(0);
		ecs.update(0);
		expect(ticks).toEqual([0, 1, 1, 2]);
	});
});

describe("a startup that throws", () => {
	// contract: DEFER-10
	it("keeps the commands from before it", () => {
		let ctx: SystemContext | undefined;
		const ecs = ECS.create({
			plugins: [
				{
					name: "early",
					install(host) {
						ctx = host.context;
						return {};
					}
				}
			]
		});
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		const body = { exclusive: true, reads: [], writes: [] } as const;
		let bad = true;
		const late = ecs.registerSystem({
			...body,
			fn() {},
			onAdded(own) {
				own.commands.spawn(P({ x: 2 }));
				if (bad) boom();
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, late);
		ctx!.commands.spawn(P({ x: 1 }));
		expect(() => ecs.startup()).toThrow("boom");
		bad = false;
		ecs.startup();
		ecs.flush();
		const xs: number[] = [];
		ecs.query(P).forEachEntity((e) => void xs.push(ecs.getField(e, P, "x")));
		expect(xs).toEqual([1, 2]);
	});
});

describe("a rolled back frame with an update inside it", () => {
	// contract: CHANGE-5
	it("leaves a host write for the next update to report", () => {
		const { ecs, P, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		const q = ecs.query(P);
		const changed = () => {
			let n = 0;
			q.changed(P).forEachArchetype(() => void n++);
			return n;
		};
		let depth = 0;
		on(SCHEDULE.UPDATE, () => {
			if (depth !== 1) return;
			depth = 2;
			ecs.update(0);
			boom();
		});
		ecs.startup();
		ecs.update(0);
		ecs.update(0);
		expect(changed()).toBe(0);
		ecs.setField(e, P, "x", 2);
		depth = 1;
		expect(() => ecs.transact(0)).toThrow("boom");
		depth = 0;
		expect(changed()).toBe(1);
		ecs.update(0);
		expect(changed()).toBe(1);
		ecs.update(0);
		expect(changed()).toBe(0);
	});
});

describe("SAFE-49 the commands of an observer and a frame that throws in its first phase", () => {
	// contract: DEFER-10
	it("applies only the commands from before the frame, one time", () => {
		const { ecs, P, Q, on } = build();
		const e = ecs.spawn(ecs.template(P({ x: 1 })));
		const other = ecs.spawn(ecs.template(P({ x: 1 })));
		let kept: SystemContext | undefined;
		let bad = false;
		on(SCHEDULE.PRE_UPDATE, (ctx) => {
			kept = ctx;
			if (!bad) return;
			bad = false;
			ctx.commands.add(other, Q, { y: 7 }).despawn(other);
			boom();
		});
		ecs.startup();
		ecs.update(STEP);
		kept!.commands.add(e, Q, { y: 5 });
		bad = true;
		expect(() => ecs.update(STEP)).toThrow("boom");
		expect(ecs.hasComponent(e, Q)).toBe(false);
		ecs.update(STEP);
		expect([ecs.isAlive(other), ecs.hasComponent(other, Q), ecs.getField(e, Q, "y")]).toEqual([
			true,
			false,
			5
		]);
	});
});
