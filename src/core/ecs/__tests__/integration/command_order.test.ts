import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import { observers } from "../../../../plugins/observers";

type Op = "+P" | "-P" | "+Q" | "-Q";
const OPS: readonly Op[] = ["+P", "-P", "+Q", "-Q"];

function sequences(max: number): Op[][] {
	let last: Op[][] = [[]];
	const out: Op[][] = [];
	for (let n = 0; n < max; n++) {
		last = last.flatMap((seq) => OPS.map((op) => [...seq, op]));
		out.push(...last);
	}
	return out;
}

function makeWorld(observed: boolean) {
	const world = ECS.create({ plugins: [observers()] });
	const P = world.registerComponent({ x: "i32" });
	const Q = world.registerTag();
	const log = new Map<EntityID, string[]>();
	const push = (e: EntityID, s: string) => void log.set(e, [...(log.get(e) ?? []), s]);
	if (observed) {
		for (const [def, name] of [
			[P, "P"],
			[Q, "Q"]
		] as const) {
			world.observe(def, {
				onAdd: (e, ctx) => push(e, `+${name}:${ctx.hasComponent(e, def)}`),
				onRemove: (e, ctx) =>
					push(e as EntityID, `-${name}:${ctx.isAlive(e) && ctx.hasComponent(e, def)}`),
				access: { reads: [P, Q] }
			});
		}
	}
	const queue: ((ctx: SystemContext) => void)[] = [];
	const system = () =>
		world.addSystems(
			SCHEDULE.UPDATE,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => queue.shift()?.(ctx)
			})
		);
	system();
	system();
	world.startup();
	return { world, P, Q, log, queue };
}

function run(seq: Op[], w: ReturnType<typeof makeWorld>, ctx: SystemContext, e: EntityID) {
	seq.forEach((op, i) => {
		if (op === "+P") ctx.commands.add(e, w.P, { x: i + 1 });
		else if (op === "-P") ctx.commands.remove(e, w.P);
		else if (op === "+Q") ctx.commands.add(e, w.Q);
		else ctx.commands.remove(e, w.Q);
	});
}

function expected(seq: Op[], name: "P" | "Q", had: boolean) {
	let has = had;
	let removed = false;
	let value = had ? 100 : null;
	seq.forEach((op, i) => {
		if (op[1] !== name) return;
		has = op[0] === "+";
		if (!has) removed = true;
		value = has ? i + 1 : null;
	});
	const events: string[] = [];
	if (had && (removed || !has)) events.push(`-${name}:${has}`);
	if (has && (removed || !had)) events.push(`+${name}:true`);
	return { has, value, events };
}

describe("commands on one component apply in call order", () => {
	for (const observed of [false, true]) {
		// contract: DEFER-7
		it(`every sequence of up to 4 commands on 2 components, observers ${observed}`, () => {
			const w = makeWorld(observed);
			const { world, P, Q, log, queue } = w;
			const cases = sequences(4).flatMap((seq) =>
				[0, 1, 2, 3].flatMap((start) =>
					(start === 0 ? [false] : [false, true]).map((off) => {
						const e = world.spawn();
						if (start & 1) world.addComponent(e, P, { x: 100 });
						if (start & 2) world.addComponent(e, Q);
						if (off) world.disable(e);
						return { seq, start, off, e };
					})
				)
			);
			expect(cases).toHaveLength(340 * 7);
			queue.push((ctx) => cases.forEach((c) => run(c.seq, w, ctx, c.e)));
			world.update(0);
			const got: unknown[] = [];
			const want: unknown[] = [];
			for (const { seq, start, off, e } of cases) {
				const p = expected(seq, "P", (start & 1) !== 0);
				const q = expected(seq, "Q", (start & 2) !== 0);
				const label = `${seq.join(" ")} from ${start}${off ? " disabled" : ""}`;
				want.push([
					label,
					p.has ? p.value : null,
					q.has,
					off,
					observed ? [...p.events, ...q.events].sort() : []
				]);
				got.push([
					label,
					world.hasComponent(e, P) ? world.getField(e, P, "x") : null,
					world.hasComponent(e, Q),
					world.isDisabled(e),
					[...(log.get(e) ?? [])].sort()
				]);
			}
			const wrong = got.flatMap((g, i) =>
				JSON.stringify(g) === JSON.stringify(want[i]) ? [] : [{ got: g, want: want[i] }]
			);
			expect(wrong.length, JSON.stringify(wrong.slice(0, 5))).toBe(0);
		});
	}

	// contract: OBSERVER-3, DEFER-7
	it("a replaced component reports onRemove before onAdd", () => {
		const w = makeWorld(true);
		const e = w.world.spawn();
		w.world.addComponent(e, w.P, { x: 1 });
		w.queue.push((ctx) => run(["-P", "+P"], w, ctx, e));
		w.world.update(0);
		expect(w.log.get(e)).toEqual(["-P:true", "+P:true"]);
	});

	it("the order holds across two systems of one phase", () => {
		const w = makeWorld(false);
		const e = w.world.spawn();
		w.world.addComponent(e, w.P, { x: 1 });
		w.queue.push((ctx) => run(["-P"], w, ctx, e));
		w.queue.push((ctx) => void ctx.commands.add(e, w.P, { x: 9 }));
		w.world.update(0);
		expect(w.world.hasComponent(e, w.P) && w.world.getField(e, w.P, "x")).toBe(9);
	});

	it("a despawn in the same phase wins, and reports one remove", () => {
		const w = makeWorld(true);
		const e = w.world.spawn();
		w.world.addComponent(e, w.P, { x: 1 });
		w.queue.push((ctx) => {
			ctx.commands.despawn(e);
			ctx.commands.remove(e, w.P);
		});
		w.world.update(0);
		expect(w.world.isAlive(e)).toBe(false);
		expect(w.log.get(e)).toEqual(["-P:false"]);
	});

	it("a retried flush keeps the order of commands queued after the failure", () => {
		const w = makeWorld(true);
		const e = w.world.spawn();
		const other = w.world.spawn();
		w.world.addComponent(e, w.P, { x: 1 });
		let bad = true;
		w.world.observe(w.P, {
			onRemove: () => {
				if (bad) {
					bad = false;
					throw new Error("boom");
				}
			},
			access: { reads: [w.P] }
		});
		w.queue.push((ctx) => {
			run(["-P", "+P"], w, ctx, e);
			ctx.commands.add(other, w.P, { x: 3 });
		});
		expect(() => w.world.update(0)).toThrow("boom");
		w.queue.length = 0;
		w.queue.push((ctx) => run(["-P", "+Q", "+P"], w, ctx, e));
		w.world.update(0);
		expect(w.world.getField(e, w.P, "x")).toBe(3);
		expect(w.world.hasComponent(e, w.Q)).toBe(true);
		expect(w.world.getField(other, w.P, "x")).toBe(3);
	});

	it("an add queued after a flush that hit the memory cap beats the remove left behind", () => {
		const world = ECS.create({ memory: { columnCapacity: 64, maxBytes: 4 << 20 } });
		const P = world.registerComponent({ a: "f64", b: "f64", c: "f64", d: "f64" });
		const Q = world.registerComponent({ x: "i32" });
		const e = world.spawn();
		world.addComponent(e, Q, { x: 0 });
		let spare = world.spawn();
		expect(() => {
			for (let i = 0; i < 200_000; i++) {
				world.addComponent(spare, P, { a: 1, b: 2, c: 3, d: 4 });
				spare = world.spawn();
			}
		}).toThrow();
		const queue: ((ctx: SystemContext) => void)[] = [];
		world.addSystems(
			SCHEDULE.PRE_UPDATE,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => queue.shift()?.(ctx)
			})
		);
		world.startup();
		queue.push((ctx) => {
			for (let i = 1; i <= 3; i++) ctx.commands.add(e, Q, { x: i });
			ctx.commands.remove(e, Q);
			ctx.commands.add(spare, P, { a: 1, b: 2, c: 3, d: 4 });
		});
		expect(() => world.update(0)).toThrow();
		world.despawn(spare);
		queue.push((ctx) => void ctx.commands.add(e, Q, { x: 9 }));
		world.update(0);
		expect(world.hasComponent(e, Q) && world.getField(e, Q, "x")).toBe(9);
	});
});
