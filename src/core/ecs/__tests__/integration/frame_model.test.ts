import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import { snapshots } from "../../../../plugins/snapshots";
import { unframeWorldSnapshot } from "../../../../plugins/snapshots/resume";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";

const STEP = 1 / 64;
const FRAMES = 60;
const SEEDS = 40;
const PHASES = [
	SCHEDULE.FIXED_UPDATE,
	SCHEDULE.PRE_UPDATE,
	SCHEDULE.UPDATE,
	SCHEDULE.POST_UPDATE
] as const;
const DTS = [0, 0.25, 0.5, 1, 1.75, 2.5];

interface Row {
	a: { x: number; y: number } | null;
	b: { z: number } | null;
	tag: boolean;
	off: boolean;
	sparse: number | null;
	parent: EntityID | null;
}

type Model = Map<EntityID, Row>;

function rng(seed: number): (n: number) => number {
	let s = seed | 0;
	return (n) => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
}

const cloneModel = (m: Model): Model => new Map([...m].map(([e, r]) => [e, structuredClone(r)]));
const sorted = (ids: Iterable<EntityID>): number[] => [...ids].map(Number).sort((p, q) => p - q);

function same(got: unknown, want: unknown, where: string): void {
	if (JSON.stringify(got) !== JSON.stringify(want)) expect(got, where).toEqual(want);
}

function simulate(seed: number, observed: boolean) {
	const world = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), observers(), relations()]
	});
	const A = world.registerComponent({ x: "i32", y: "i32" });
	const B = world.registerComponent({ z: "i32" });
	const T = world.registerTag();
	const S = world.registerComponent({ s: "i32" }, { storage: "sparse" });
	const Parent = world.relations.register({ onDeleteTarget: "clear" });
	const qA = world.query(A);
	const qAB = world.query(A, B);
	const qAnotB = world.query(A).not(B);
	const qAll = world.query(A).includeDisabled();

	let model: Model = new Map();
	let clock = { time: 0, steps: 0, tick: 0, runs: 0 };
	let where = "";
	let checks = 0;
	const adds: number[] = [];
	const removes: number[] = [];
	let wantAdds: number[] = [];
	let wantRemoves: number[] = [];

	if (observed) {
		world.observe(A, {
			onAdd: (e) => void adds.push(e as number),
			onRemove: (e) => void removes.push(e as number),
			access: { reads: [A] }
		});
	}

	function verify(): void {
		checks++;
		const want: unknown[] = [];
		const got: unknown[] = [];
		for (const [e, r] of model) {
			want.push([e, true, r.a, r.b, r.tag, r.off, r.sparse, r.parent]);
			const alive = world.isAlive(e);
			const a = alive && world.hasComponent(e, A);
			const b = alive && world.hasComponent(e, B);
			got.push([
				e,
				alive,
				a ? { x: world.getField(e, A, "x"), y: world.getField(e, A, "y") } : null,
				b ? { z: world.getField(e, B, "z") } : null,
				alive && world.hasComponent(e, T),
				alive && world.isDisabled(e),
				alive && world.hasSparse(e, S) ? world.getField(e, S, "s") : null,
				alive ? (world.relations.targetOf(e, Parent) ?? null) : null
			]);
		}
		same(got, want, where);
		const ids = (keep: (r: Row) => unknown) =>
			sorted([...model].filter(([, r]) => keep(r)).map(([e]) => e));
		const run = (q: { forEachEntity(cb: (e: EntityID) => void): void }) => {
			const out: EntityID[] = [];
			q.forEachEntity((e) => void out.push(e));
			return sorted(out);
		};
		same(
			run(qA),
			ids((r) => r.a && !r.off),
			where
		);
		same(
			run(qAB),
			ids((r) => r.a && r.b && !r.off),
			where
		);
		same(
			run(qAnotB),
			ids((r) => r.a && !r.b && !r.off),
			where
		);
		same(
			run(qAll),
			ids((r) => r.a),
			where
		);
		expect(world.entityCount, where).toBe(model.size);
		if (observed) {
			same(sorted(adds as EntityID[]), sorted(wantAdds as EntityID[]), where);
			same(sorted(removes as EntityID[]), sorted(wantRemoves as EntityID[]), where);
			adds.length = removes.length = 0;
			wantAdds = [];
			wantRemoves = [];
		}
	}

	function drive(ctx: SystemContext, phase: number): void {
		verify();
		where = `seed ${seed} tick ${clock.tick} ${PHASES[phase]} run ${clock.runs}`;
		expect(ctx.ecsTick, where).toBe(clock.tick);
		const pick = rng(seed * 7919 + clock.runs * 31 + phase);
		clock.runs++;
		const live = [...model.keys()];
		const structural: (() => void)[] = [];
		const hadA = new Map(live.map((e) => [e, model.get(e)!.a !== null]));
		const replacedA = new Set<EntityID>();
		const removedA = new Set<EntityID>();
		const addA = (e: EntityID, x: number, y: number) =>
			structural.push(() => {
				model.get(e)!.a = { x, y };
				if (removedA.has(e)) replacedA.add(e);
			});
		const removeA = (e: EntityID) =>
			structural.push(() => {
				model.get(e)!.a = null;
				removedA.add(e);
				replacedA.delete(e);
			});
		const toggle: (() => void)[] = [];
		const destroy: (() => void)[] = [];
		const n = 4 + pick(12);
		for (let i = 0; i < n; i++) {
			const v = pick(1 << 30) - (1 << 29);
			const op = pick(13);
			if (op <= 1 || live.length === 0) {
				const e = ctx.commands.spawn(A({ x: v, y: i }));
				model.set(e, { a: null, b: null, tag: false, off: false, sparse: null, parent: null });
				hadA.set(e, false);
				addA(e, v, i);
				continue;
			}
			const e = live[pick(live.length)];
			const r = model.get(e)!;
			if (op === 2) {
				ctx.commands.add(e, A, { x: v, y: i });
				addA(e, v, i);
			} else if (op === 3) {
				ctx.commands.add(e, B, { z: v });
				ctx.commands.add(e, T);
				structural.push(() => {
					r.b = { z: v };
					r.tag = true;
				});
			} else if (op === 4) {
				ctx.commands.remove(e, A);
				removeA(e);
			} else if (op === 5) {
				ctx.commands.remove(e, B);
				structural.push(() => {
					r.b = null;
				});
			} else if (op === 6) {
				const off = pick(2) === 0;
				if (r.tag) {
					if (off) ctx.commands.disable(e);
					else ctx.commands.enable(e);
					toggle.push(() => {
						r.off = off;
					});
				}
			} else if (op === 7) {
				ctx.commands.despawn(e);
				destroy.push(() => {
					if (!model.has(e)) return;
					if (r.a !== null) wantRemoves.push(e as number);
					model.delete(e);
					for (const other of model.values()) if (other.parent === e) other.parent = null;
				});
			} else if (op === 8) {
				if (r.sparse === null) ctx.addSparse(e, S, { s: v });
				else ctx.removeSparse(e, S);
				r.sparse = r.sparse === null ? v : null;
			} else if (op === 9) {
				const target = live[pick(live.length)];
				if (target < e) {
					ctx.addRelation(e, Parent, target);
					r.parent = target;
				}
			} else if (op === 10) {
				ctx.commands.remove(e, A).add(e, A, { x: v, y: i });
				removeA(e);
				addA(e, v, i);
			} else if (op === 11) {
				ctx.commands.add(e, A, { x: v, y: i }).remove(e, A);
				addA(e, v, i);
				removeA(e);
			} else if (r.a !== null) {
				ctx.setField(e, A, "x", v);
				r.a.x = v;
			}
		}
		for (const apply of structural) apply();
		for (const [e, had] of hadA) {
			const has = model.get(e)!.a !== null;
			if (had && (!has || replacedA.has(e))) wantRemoves.push(e as number);
			if (has && (!had || replacedA.has(e))) wantAdds.push(e as number);
		}
		for (const batch of [toggle, destroy]) for (const apply of batch) apply();
	}

	PHASES.forEach((phase, p) => {
		world.addSystems(
			phase,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					if (p === 0) clock.steps++;
					drive(ctx, p);
				}
			})
		);
	});
	world.startup();

	const warm = world.spawn();
	world.addComponent(warm, T);
	world.addComponent(warm, A, { x: 0, y: 0 });
	world.addComponent(warm, B, { z: 0 });
	world.removeComponent(warm, T);
	world.removeComponent(warm, A);
	world.removeComponent(warm, B);
	world.addComponent(warm, B, { z: 0 });
	world.addComponent(warm, T);
	world.removeComponent(warm, B);
	world.removeComponent(warm, T);
	world.addComponent(warm, A, { x: 0, y: 0 });
	world.despawn(warm);

	function frame(i: number): number {
		const dt = DTS[rng(seed ^ (i * 65537))(DTS.length)];
		world.update(dt * STEP);
		clock.time += dt;
		clock.tick++;
		where = `seed ${seed} after frame ${i}`;
		expect(clock.steps, where).toBe(Math.floor(clock.time));
		verify();
		return world.snapshots.stateHash();
	}

	const hashes: number[] = [];
	const captureAt = 1 + rng(seed)(FRAMES - 20);
	let bytes = new Uint8Array(0);
	let savedHash = 0;
	let saved = { model, clock };
	for (let i = 0; i < FRAMES; i++) {
		if (i === captureAt) {
			bytes = world.snapshots.capture();
			savedHash = world.snapshots.stateHash();
			saved = { model: cloneModel(model), clock: { ...clock } };
		}
		hashes.push(frame(i));
	}

	model = saved.model;
	clock = saved.clock;
	world.snapshots.restore(bytes);
	where = `seed ${seed} after restore`;
	verify();
	const { dense: _was, ...saves } = unframeWorldSnapshot(bytes);
	const { dense: _now, ...loaded } = unframeWorldSnapshot(world.snapshots.capture());
	expect(loaded).toEqual(saves);
	expect(world.snapshots.stateHash(), where).toBe(savedHash);
	for (let i = captureAt; i < FRAMES; i++) expect(frame(i), `replay ${i}`).toBe(hashes[i]);
	return checks;
}

describe("frame model: every value, before every phase and after every frame", () => {
	for (const observed of [false, true]) {
		it(`${SEEDS} random worlds, ${observed ? "with" : "without"} structural observers`, () => {
			let checks = 0;
			for (let seed = 1; seed <= SEEDS; seed++) checks += simulate(seed, observed);
			expect(checks).toBeGreaterThan(SEEDS * FRAMES * 4);
		}, 60_000);
	}
});
