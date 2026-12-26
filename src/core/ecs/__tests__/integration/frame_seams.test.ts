import { describe, expect, it } from "vitest";
import { ECS, type ECSOptions } from "../../ecs";
import { SCHEDULE } from "../../phase";
import { eventKey } from "../../event";
import { runEveryNTicks } from "../../run_condition";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import { snapshots } from "../../../../plugins/snapshots";
import { observers } from "../../../../plugins/observers";
import { events } from "../../../../plugins/events";
import { relations } from "../../../../plugins/relations";

const STEP = 1 / 64;

function makeWorld(options: ECSOptions = {}) {
	return ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		...options,
		plugins: [snapshots(), observers(), events(), relations()]
	});
}
type World = ReturnType<typeof makeWorld>;

function system(world: World, phase: SCHEDULE, fn: (ctx: SystemContext, dt: number) => void) {
	const sys = world.registerSystem({ exclusive: true, reads: [], writes: [], fn });
	world.addSystems(phase, sys);
	return sys;
}

describe("seam: host to frame", () => {
	for (const bad of [NaN, -1, -STEP, Infinity, -Infinity]) {
		// contract: WORLD-2
		it(`update(${bad}) throws and leaves the world and its clock as they were`, () => {
			const world = makeWorld();
			let steps = 0;
			let frames = 0;
			system(world, SCHEDULE.FIXED_UPDATE, () => void steps++);
			system(world, SCHEDULE.UPDATE, () => void frames++);
			world.startup();
			world.update(STEP * 1.5);
			const alpha = world.fixedAlpha;

			expect(() => world.update(bad)).toThrow(/dt must be/);
			expect([steps, frames, world.fixedAlpha]).toEqual([1, 1, alpha]);

			world.update(STEP);
			expect([steps, frames]).toEqual([2, 2]);
		});
	}

	it("update(0) is a legal frame that takes no fixed step", () => {
		const world = makeWorld();
		let steps = 0;
		let frames = 0;
		system(world, SCHEDULE.FIXED_UPDATE, () => void steps++);
		system(world, SCHEDULE.UPDATE, () => void frames++);
		world.startup();
		world.update(0);
		expect([steps, frames]).toEqual([0, 1]);
	});

	it("a host write between frames is visible to the first phase of the next frame", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0 });
		const seen: number[] = [];
		system(world, SCHEDULE.PRE_UPDATE, (ctx) => void seen.push(ctx.getField(e, P, "x")));
		world.startup();
		for (let i = 1; i <= 3; i++) {
			world.setField(e, P, "x", i);
			world.update(STEP);
		}
		expect(seen).toEqual([1, 2, 3]);
	});
});

describe("seam: frame to fixed loop", () => {
	it("runs floor(time / step) fixed steps, frame by frame", () => {
		const world = makeWorld();
		let steps = 0;
		system(world, SCHEDULE.FIXED_UPDATE, () => void steps++);
		world.startup();
		let time = 0;
		for (const n of [0.5, 0.5, 0.25, 1.75, 3, 0, 0.75, 0.25]) {
			time += n;
			world.update(n * STEP);
			expect(steps).toBe(Math.floor(time));
			expect(world.fixedAlpha).toBe(time - Math.floor(time));
		}
	});

	it("each fixed step sees the structural changes of the step before it", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const q = world.query(P);
		const counts: number[] = [];
		system(world, SCHEDULE.FIXED_UPDATE, (ctx) => {
			counts.push(q.entityCount);
			ctx.commands.add(ctx.commands.spawn(), P, { x: counts.length });
		});
		world.startup();
		world.update(STEP * 3);
		expect(counts).toEqual([0, 1, 2]);
	});
});

describe("seam: system to system, and phase to phase", () => {
	// contract: DEFER-1
	it("a field write is visible at once, a command only after the phase", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const Q = world.registerComponent({ y: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0 });
		const seen: unknown[] = [];
		system(world, SCHEDULE.PRE_UPDATE, (ctx) => {
			ctx.setField(e, P, "x", 5);
			ctx.commands.add(e, Q, { y: 9 });
		});
		system(world, SCHEDULE.PRE_UPDATE, (ctx) => {
			seen.push(ctx.getField(e, P, "x"), ctx.hasComponent(e, Q));
		});
		system(world, SCHEDULE.UPDATE, (ctx) => {
			seen.push(ctx.hasComponent(e, Q), ctx.getField(e, Q, "y"));
		});
		world.startup();
		world.update(STEP);
		expect(seen).toEqual([5, false, true, 9]);
	});

	it("moves between archetypes keep every field of every row", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32", y: "i32" });
		const Q = world.registerComponent({ z: "i32" });
		const ids: EntityID[] = [];
		for (let i = 0; i < 50; i++) {
			const e = world.spawn();
			world.addComponent(e, P, { x: i, y: -i });
			ids.push(e);
		}
		let frame = 0;
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ids.forEach((e, i) => {
				if (i % 3 !== frame % 3) return;
				if (ctx.hasComponent(e, Q)) ctx.commands.remove(e, Q);
				else ctx.commands.add(e, Q, { z: i * 100 + frame });
			});
		});
		world.startup();
		const z = new Map<number, number>();
		for (frame = 0; frame < 9; frame++) {
			world.update(STEP);
			ids.forEach((e, i) => {
				if (i % 3 === frame % 3) {
					if (z.has(i)) z.delete(i);
					else z.set(i, i * 100 + frame);
				}
				expect([world.getField(e, P, "x"), world.getField(e, P, "y")]).toEqual([i, 0 - i]);
				expect(world.hasComponent(e, Q)).toBe(z.has(i));
				if (z.has(i)) expect(world.getField(e, Q, "z")).toBe(z.get(i));
			});
		}
	});
});

describe("seam: flush to observers and events", () => {
	it("each committed transition is reported exactly once, in its own frame", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const log: string[] = [];
		let frame = 0;
		world.observe(P, {
			onAdd: (e) => void log.push(`${frame}+${e}`),
			onRemove: (e) => void log.push(`${frame}-${e}`),
			access: { reads: [P] }
		});
		const a = world.spawn();
		const b = world.spawn();
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (frame === 0) ctx.commands.add(a, P, { x: 1 }).add(b, P, { x: 2 });
			if (frame === 1) ctx.commands.remove(a, P);
			if (frame === 2) ctx.commands.despawn(b);
		});
		world.startup();
		for (; frame < 4; frame++) world.update(STEP);
		expect(log).toEqual([`0+${a}`, `0+${b}`, `1-${a}`, `2-${b}`]);
	});

	it("each reader gets an event exactly once", () => {
		const world = makeWorld();
		const K = eventKey<{ n: number }>("K");
		world.events.register(K, ["n"]);
		const seen: number[][] = [];
		let frame = 0;
		system(world, SCHEDULE.PRE_UPDATE, (ctx) => {
			seen.push([ctx.readEvents(K).length]);
			ctx.emit(K, { n: frame });
		});
		system(world, SCHEDULE.POST_UPDATE, (ctx) => {
			const r = ctx.readEvents(K);
			seen[frame].push(r.length, r.n[0]);
		});
		world.startup();
		for (; frame < 3; frame++) world.update(STEP);
		expect(seen).toEqual([
			[0, 1, 0],
			[0, 1, 1],
			[0, 1, 2]
		]);
	});

	it("an event from a frame that threw is not read by the next frame", () => {
		const world = makeWorld();
		const K = eventKey<{ n: number }>("K");
		world.events.register(K, ["n"]);
		const seen: number[] = [];
		let bad = true;
		system(world, SCHEDULE.PRE_UPDATE, (ctx) => void seen.push(ctx.readEvents(K).length));
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (!bad) return;
			bad = false;
			ctx.emit(K, { n: 1 });
			throw new Error("boom");
		});
		world.startup();
		expect(() => world.update(STEP)).toThrow("boom");
		world.update(STEP);
		expect(seen).toEqual([0, 0]);
	});
});

describe("seam: capture and restore", () => {
	function counted() {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32", t: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0, t: 0 });
		return { world, P, e };
	}

	function replayMatches(world: World, read: () => unknown, dt: number, lead: number): void {
		for (let i = 0; i < lead; i++) world.update(dt);
		const frame = world.snapshots.capture();
		const run = () => {
			const out: unknown[] = [];
			for (let i = 0; i < 7; i++) {
				world.update(dt);
				out.push([read(), world.snapshots.stateHash()]);
			}
			return out;
		};
		const first = run();
		world.snapshots.restore(frame);
		expect(run()).toEqual(first);
	}

	// contract: RESTORE-8
	it("a replay takes its fixed steps on the same frames", () => {
		const { world, P, e } = counted();
		system(world, SCHEDULE.FIXED_UPDATE, (ctx) => {
			ctx.setField(e, P, "x", ctx.getField(e, P, "x") + 1);
		});
		world.startup();
		replayMatches(world, () => world.getField(e, P, "x"), STEP * 0.625, 3);
	});

	// contract: RESTORE-8
	it("restore returns fixedAlpha to its captured value", () => {
		const { world } = counted();
		system(world, SCHEDULE.FIXED_UPDATE, () => {});
		world.startup();
		world.update(STEP * 0.25);
		const bytes = world.snapshots.capture();
		world.update(STEP * 0.5);
		world.snapshots.restore(bytes);
		expect(world.fixedAlpha).toBe(0.25);
	});

	it("a replay sees the same ecsTick", () => {
		const { world, P, e } = counted();
		system(world, SCHEDULE.UPDATE, (ctx) => ctx.setField(e, P, "t", ctx.ecsTick));
		world.startup();
		replayMatches(world, () => world.getField(e, P, "t"), STEP, 3);
	});

	// contract: PHASE-10
	it("a replay runs a runEveryNTicks system on the same frames", () => {
		const { world, P, e } = counted();
		const sys = world.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => ctx.setField(e, P, "x", ctx.getField(e, P, "x") + 1)
		});
		world.addSystems(SCHEDULE.UPDATE, { system: sys, runIf: [runEveryNTicks(3)] });
		world.startup();
		replayMatches(world, () => world.getField(e, P, "x"), STEP, 4);
	});

	it("a capture before the first frame replays from tick 0", () => {
		const { world, P, e } = counted();
		system(world, SCHEDULE.UPDATE, (ctx) => ctx.setField(e, P, "t", ctx.ecsTick + 100));
		world.startup();
		replayMatches(world, () => world.getField(e, P, "t"), STEP, 0);
	});

	it("a capture mounts on a second world, with its clock", () => {
		const build = () => {
			const w = counted();
			system(w.world, SCHEDULE.UPDATE, (ctx) => ctx.setField(w.e, w.P, "t", ctx.ecsTick));
			system(w.world, SCHEDULE.FIXED_UPDATE, (ctx) => {
				ctx.setField(w.e, w.P, "x", ctx.getField(w.e, w.P, "x") + 1);
			});
			w.world.startup();
			return w;
		};
		const a = build();
		const b = build();
		for (let i = 0; i < 5; i++) a.world.update(STEP * 0.625);
		b.world.snapshots.restore(a.world.snapshots.capture());
		for (let i = 0; i < 7; i++) {
			a.world.update(STEP * 0.625);
			b.world.update(STEP * 0.625);
			expect(b.world.snapshots.stateHash()).toBe(a.world.snapshots.stateHash());
		}
	});

	// contract: DEFER-19
	it("capture throws while a command is pending, and works after flush", () => {
		const { world, P, e } = counted();
		const Q = world.registerComponent({ y: "i32" });
		const warm = world.spawn();
		world.addComponent(warm, P, { x: 0, t: 0 });
		world.addComponent(warm, Q, { y: 0 });
		let once = true;
		world.observe(P, {
			granularity: "entity",
			onSet: (id, ctx) => {
				if (once) ctx.commands.add(id, Q, { y: 5 });
				once = false;
			},
			access: { reads: [P], writes: [Q] }
		});
		system(world, SCHEDULE.UPDATE, (ctx) => ctx.setField(e, P, "x", 1));
		world.startup();
		world.update(STEP);
		expect(() => world.snapshots.capture()).toThrow(/pending/);
		world.flush();
		const bytes = world.snapshots.capture();
		world.removeComponent(e, Q);
		world.snapshots.restore(bytes);
		expect(world.getField(e, Q, "y")).toBe(5);
	});

	it("restore drops every command that the abandoned frame queued", () => {
		const { world, P, e } = counted();
		const Q = world.registerComponent({ y: "i32" });
		const warm = world.spawn();
		world.addComponent(warm, P, { x: 0, t: 0 });
		world.addComponent(warm, Q, { y: 0 });
		let bad = false;
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (!bad) return;
			bad = false;
			ctx.commands.add(e, Q, { y: 9 });
			ctx.commands.remove(warm, Q);
			ctx.commands.disable(e);
			ctx.commands.despawn(warm);
			throw new Error("boom");
		});
		world.startup();
		world.update(STEP);
		const bytes = world.snapshots.capture();
		const hash = world.snapshots.stateHash();
		bad = true;
		expect(() => world.update(STEP)).toThrow("boom");
		world.snapshots.restore(bytes);
		world.update(STEP);
		expect(world.snapshots.stateHash()).toBe(hash);
		expect([world.hasComponent(e, Q), world.isDisabled(e), world.isAlive(warm)]).toEqual([
			false,
			false,
			true
		]);
	});

	it("restore drops the events that the abandoned frame emitted", () => {
		const { world } = counted();
		const K = eventKey<{ n: number }>("K");
		world.events.register(K, ["n"]);
		world.startup();
		const bytes = world.snapshots.capture();
		world.events.emit(K, { n: 1 });
		world.snapshots.restore(bytes);
		expect(world.events.read(K).length).toBe(0);
	});

	// contract: CHANGE-4
	it("an onSet observer does not report a write that restore undid", () => {
		const { world, P, e } = counted();
		const seen: number[] = [];
		world.observe(P, {
			granularity: "entity",
			onSet: (id) => void seen.push(id as number),
			access: { reads: [P] }
		});
		world.startup();
		world.update(STEP);
		seen.length = 0;
		const bytes = world.snapshots.capture();
		world.setField(e, P, "x", 5);
		world.snapshots.restore(bytes);
		world.update(STEP);
		expect(seen).toEqual([]);
	});

	it("a refused restore changes nothing, the clock included", () => {
		const { world, P, e } = counted();
		system(world, SCHEDULE.FIXED_UPDATE, () => {});
		world.startup();
		world.update(STEP * 0.5);
		const bytes = world.snapshots.capture();
		world.setField(e, P, "x", 7);
		world.update(STEP * 0.25);
		const hash = world.snapshots.stateHash();
		for (const cut of [1, 8, 40]) {
			expect(() => world.snapshots.restore(bytes.slice(0, bytes.length - cut))).toThrow();
		}
		expect(world.snapshots.stateHash()).toBe(hash);
		expect(world.fixedAlpha).toBe(0.75);
	});
});

describe("seam: a frame that throws", () => {
	function cappedFlush() {
		const world = ECS.create({ memory: { maxBytes: 400_000 }, plugins: [] });
		const P = world.registerComponent({
			a: "f64",
			b: "f64",
			c: "f64",
			d: "f64",
			e: "f64",
			f: "f64",
			g: "f64",
			h: "f64"
		});
		const q = world.query(P);
		expect(q.entityCount).toBe(0);
		const ids: EntityID[] = [];
		const sys = world.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				if (ids.length > 0) return;
				for (let i = 0; i < 8000; i++) {
					const id = ctx.commands.spawn();
					ids.push(id);
					ctx.commands.add(id, P, { a: i, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: i });
				}
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		expect(() => world.update(STEP)).toThrow();
		const landed = ids.filter((id) => world.hasComponent(id, P));
		expect(landed.length).toBeGreaterThan(0);
		return { world, P, q, landed };
	}

	// contract: QUERY-10
	it("a cached query agrees with the entities after a flush hits the memory cap", () => {
		const { world, P, q, landed } = cappedFlush();
		const matched: EntityID[] = [];
		q.forEachEntity((id) => void matched.push(id));
		expect(matched.length).toBe(landed.length);
		expect(matched).toEqual(landed);
		landed.forEach((id, i) => expect(world.getField(id, P, "h")).toBe(i));
	});

	it("an add that landed before the cap error is not applied again", () => {
		const { world, P, landed } = cappedFlush();
		world.setField(landed[0], P, "a", 999);
		try {
			world.update(STEP);
		} catch {}
		expect(world.getField(landed[0], P, "a")).toBe(999);
	});

	it.fails("a system that throws leaves none of its writes or commands", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const Q = world.registerComponent({ y: "i32" });
		const ids = [0, 1, 2, 3].map(() => {
			const e = world.spawn();
			world.addComponent(e, P, { x: 0 });
			return e;
		});
		let bad = true;
		system(world, SCHEDULE.UPDATE, (ctx) => {
			ids.forEach((e, i) => {
				if (bad && i === 2) throw new Error("boom");
				ctx.setField(e, P, "x", ctx.getField(e, P, "x") + 1);
				if (bad) ctx.commands.add(e, Q, { y: 9 });
			});
		});
		world.startup();
		expect(() => world.update(STEP)).toThrow("boom");
		bad = false;
		world.update(STEP);
		expect(ids.map((e) => world.getField(e, P, "x"))).toEqual([1, 1, 1, 1]);
		expect(ids.map((e) => world.hasComponent(e, Q))).toEqual([false, false, false, false]);
	});

	it("a fixed step that throws and is retried counts once", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 0 });
		let bad = true;
		system(world, SCHEDULE.FIXED_UPDATE, (ctx) => {
			ctx.setField(e, P, "x", ctx.getField(e, P, "x") + 1);
			if (bad) {
				bad = false;
				throw new Error("boom");
			}
		});
		world.startup();
		expect(() => world.update(STEP)).toThrow("boom");
		world.update(0);
		expect(world.getField(e, P, "x")).toBe(1);
	});

	// contract: DEFER-16
	it("every committed add reaches the observer when one callback throws", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const seen: EntityID[] = [];
		const ids: EntityID[] = [];
		let bad = true;
		world.observe(P, {
			onAdd: (e) => {
				seen.push(e);
				if (bad && seen.length === 2) {
					bad = false;
					throw new Error("boom");
				}
			},
			access: { reads: [P] }
		});
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (ids.length > 0) return;
			for (let i = 0; i < 4; i++) {
				const e = ctx.commands.spawn();
				ids.push(e);
				ctx.commands.add(e, P, { x: i });
			}
		});
		world.startup();
		expect(() => world.update(STEP)).toThrow("boom");
		world.update(STEP);
		expect(seen).toEqual(ids.filter((e) => world.hasComponent(e, P)));
	});
});

describe("seam: command order inside one phase", () => {
	it("remove then add leaves the component, with the new value", () => {
		const world = makeWorld();
		const P = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, P, { x: 1 });
		let on = true;
		system(world, SCHEDULE.UPDATE, (ctx) => {
			if (on) ctx.commands.remove(e, P).add(e, P, { x: 7 });
			on = false;
		});
		world.startup();
		world.update(STEP);
		expect(world.hasComponent(e, P)).toBe(true);
		expect(world.getField(e, P, "x")).toBe(7);
	});
});

describe("seam: a restore over commands that wait", () => {
	// contract: DEFER-19
	it("drops a command that an observer queued after the last flush", () => {
		const world = ECS.create({ deterministic: true, plugins: [snapshots(), observers()] });
		const P = world.registerComponent({ x: "i32" });
		const Q = world.registerComponent({ y: "i32" });
		const e = world.spawn(world.template(P({ x: 1 })));
		world.observe(P, {
			onSet: (id, ctx) => void ctx.commands.add(id, Q, { y: 5 }),
			granularity: "entity",
			access: { reads: [P], writes: [Q] }
		});
		world.startup();
		world.update(STEP);
		const save = world.snapshots.capture();
		world.setField(e, P, "x", 2);
		world.update(STEP);
		world.snapshots.restore(save);
		world.update(STEP);
		expect([world.getField(e, P, "x"), world.hasComponent(e, Q)]).toEqual([1, false]);
	});
});
