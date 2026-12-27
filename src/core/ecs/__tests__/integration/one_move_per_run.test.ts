import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";

const XY = { x: "i32", y: "i32" } as const;
const at = (x: number) => ({ x, y: x + 1 });

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { columnCapacity: 2 },
		plugins: [observers(), snapshots()]
	});
	const [A, B, C, D] = ["A", "B", "C", "D"].map((name) => ecs.registerComponent(XY, { name }));
	const T = ecs.registerComponent({}, { name: "T" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const queue: ((ctx: SystemContext) => void)[] = [];
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => queue.shift()?.(ctx)
		})
	);
	const flush = (act: (ctx: SystemContext) => void) => {
		queue.push(act);
		ecs.update(1);
	};
	return { ecs, A, B, C, D, T, S, flush };
}
type World = ReturnType<typeof build>;

const maskOf = ({ ecs }: World, e: EntityID) =>
	ecs.query().archetypes.find((arch) => Array.from(arch.entityIds).includes(e))!;

const ADDS: Record<string, (w: World, ctx: SystemContext, e: EntityID) => void> = {
	"one add of several components": ({ B, C, D }, ctx, e) =>
		void ctx.commands.add(e, B(at(2)), C(at(3)), D(at(4))),
	"adds one after the other": ({ B, C, D }, ctx, e) =>
		void ctx.commands
			.add(e, B(at(2)))
			.add(e, C(at(3)))
			.add(e, D(at(4))),
	"a sparse one, a repeated one and one that is there": ({ A, B, C, D, S }, ctx, e) =>
		void ctx.commands.add(e, B(at(9)), S({ x: 5 }), A(at(1)), C(at(3)), B(at(2)), D(at(4)))
};

describe("a run of queued commands of one entity", () => {
	// contract: ARCH-8
	it.each(Object.keys(ADDS))("%s makes only the last archetype", (name) => {
		const w = build();
		const e = w.ecs.spawnBundle(w.A(at(1)));
		w.ecs.startup();
		const before = w.ecs.archetypeCount;
		w.flush((ctx) => ADDS[name](w, ctx, e));
		expect(w.ecs.archetypeCount - before).toBe(1);
		[w.A, w.B, w.C, w.D].forEach((def, i) => expect(w.ecs.getField(e, def, "y")).toBe(i + 2));
	});

	// contract: ARCH-8
	it("a queued spawn makes only the last archetype", () => {
		const w = build();
		w.ecs.startup();
		const before = w.ecs.archetypeCount;
		let e!: EntityID;
		w.flush((ctx) => {
			e = ctx.commands.spawn(w.A(at(1)), w.T, w.B(at(2)), w.C(at(3)));
		});
		expect(w.ecs.archetypeCount - before).toBe(1);
		[w.A, w.B, w.C].forEach((def, i) => expect(w.ecs.getField(e, def, "y")).toBe(i + 2));
		expect(w.ecs.hasComponent(e, w.T)).toBe(true);
	});

	// contract: ARCH-8
	it("removes one after the other make only the last archetype", () => {
		const w = build();
		const { ecs, A, B, C, D, S, T } = w;
		const e = ecs.spawn(ecs.template(A(at(1)), B(at(2)), C(at(3)), D(at(4)), S({ x: 1 })));
		ecs.startup();
		const before = ecs.archetypeCount;
		w.flush(({ commands }) =>
			commands.remove(e, B).remove(e, S).remove(e, T).remove(e, C).remove(e, B).remove(e, A)
		);
		expect(ecs.archetypeCount - before).toBe(1);
		expect(ecs.getField(e, D, "x")).toBe(4);
		for (const def of [A, B, C]) expect(ecs.hasComponent(e, def)).toBe(false);
		expect(ecs.hasSparse(e, S)).toBe(false);
	});

	// contract: ARCH-8
	it.each(["adds", "removes"])("%s leave the archetypes on the way as they are", (kind) => {
		const w = build();
		const { ecs, A, B, C } = w;
		const near = ecs.template(A(at(1)), B(at(2)));
		const others = Array.from({ length: 2 }, () => ecs.spawn(near));
		const e =
			kind === "adds"
				? ecs.spawnBundle(A(at(1)))
				: ecs.spawn(ecs.template(A(at(1)), B(at(2)), C(at(3))));
		const way = maskOf(w, others[0]);
		const roomOf = () => ecs.columnStore.archetypes.get(way.id as number)!.rowCapacity;
		const room = roomOf();
		const changed = ecs.query(A, B).changed(A);
		const seen: number[] = [];
		ecs.addSystems(
			SCHEDULE.POST_UPDATE,
			ecs.registerSystem({
				reads: [A, B],
				writes: [],
				fn: () => changed.forEachArchetype((arch) => void seen.push(arch.id as number))
			})
		);
		ecs.startup();
		ecs.update(1);
		seen.length = 0;
		w.flush(({ commands }) => {
			if (kind === "adds") commands.add(e, B(at(2)), C(at(3)));
			else commands.remove(e, C).remove(e, B);
		});
		expect(ecs.hasComponent(e, C)).toBe(kind === "adds");
		expect(seen).not.toContain(way.id as number);
		expect(roomOf()).toBe(room);
	});

	it("the rows beside it keep their values when the entity keeps only a tag", () => {
		const w = build();
		const { ecs, A, B, T } = w;
		const ids = [1, 2, 3, 4].map((x) => ecs.spawn(ecs.template(A(at(x)), B(at(10 * x)), T)));
		ecs.startup();
		w.flush(({ commands }) => commands.remove(ids[1], A).remove(ids[1], B));
		expect(ids.map((e) => ecs.tryGetField(e, A, "x"))).toEqual([1, undefined, 3, 4]);
		expect(ids.map((e) => ecs.tryGetField(e, B, "y"))).toEqual([11, undefined, 31, 41]);
		w.flush(({ commands }) => commands.add(ids[1], B(at(7))).add(ids[1], A(at(8))));
		expect(ids.map((e) => ecs.getField(e, A, "x"))).toEqual([1, 8, 3, 4]);
		expect(ids.map((e) => ecs.getField(e, B, "x"))).toEqual([10, 7, 30, 40]);
	});

	it("moves an entity that has only tags, there and back", () => {
		const w = build();
		const { ecs, T } = w;
		const [U, V] = [ecs.registerTag(), ecs.registerTag()];
		const ids = Array.from({ length: 4 }, () => ecs.spawn(ecs.template(T)));
		ecs.startup();
		const held = () =>
			[T, U, V].map((tag) => {
				const of: EntityID[] = [];
				ecs.query(tag).forEachEntity((e) => void of.push(e));
				return of.sort();
			});
		w.flush(({ commands }) => commands.add(ids[1], U).add(ids[1], V).add(ids[1], T));
		expect(held()).toEqual([ids, [ids[1]], [ids[1]]]);
		w.flush(({ commands }) => commands.remove(ids[1], V).remove(ids[1], U));
		expect(held()).toEqual([ids, [], []]);
	});

	// contract: CHANGE-11, ROW-4
	it.each([1, 2, 3, 4])("agrees with a model, across random runs: seed %i", (seed) => {
		let state = seed * 7919;
		const int = (n: number) =>
			(((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32) * n) | 0;
		const w = build();
		const { ecs, S } = w;
		const DEFS = [w.A, w.B, w.C, w.D, S, w.T];
		const valued = (def: (typeof DEFS)[number]) => def !== w.T;
		const log: string[] = [];
		const note = (kind: string, i: number) => (e: unknown) => void log.push(`${kind} ${i} ${e}`);
		for (const [i, def] of DEFS.entries()) {
			const access = { reads: DEFS };
			const onSet = note("set", i);
			const structural = { onAdd: note("add", i), onRemove: note("remove", i) };
			if (def === S) ecs.observe(S, { access, granularity: "entity", onSet });
			else if (def === w.T) ecs.observe(w.T, { access, ...structural });
			else ecs.observe(def as typeof w.A, { access, granularity: "entity", onSet, ...structural });
		}
		ecs.startup();
		const model = new Map<EntityID, Map<number, number>>();
		const has = (e: EntityID, def: (typeof DEFS)[number]) =>
			def === S ? ecs.hasSparse(e, S) : ecs.hasComponent(e, def as typeof w.A);

		for (let frame = 0; frame < 60; frame++) {
			const events: string[] = [];
			log.length = 0;
			if (model.size < 6) model.set(ecs.spawn(), new Map());
			const ids = [...model.keys()];
			for (const e of ids)
				if (int(9) === 0) (ecs.isDisabled(e) ? ecs.enable : ecs.disable).call(ecs, e);
			const off = new Map(ids.map((e) => [e, ecs.isDisabled(e)]));
			ecs.update(1);
			log.length = 0;
			const removing = int(3) === 0;
			w.flush(({ commands }) => {
				for (const e of ids) {
					const had = model.get(e)!;
					const now = new Map(had);
					const again = new Set<number>();
					for (let n = int(6); n > 0; n--) {
						const i = int(DEFS.length);
						const def = DEFS[i];
						if (removing) {
							commands.remove(e, def as typeof w.A);
							now.delete(i);
						} else {
							const x = int(1000);
							if (def === w.T) commands.add(e, w.T);
							else if (def === S) commands.add(e, S({ x }));
							else commands.add(e, (def as typeof w.A)(at(x)));
							if (now.has(i) && def !== w.T) again.add(i);
							now.set(i, x);
						}
					}
					for (const i of now.keys())
						if (!had.has(i) && DEFS[i] !== S) events.push(`add ${i} ${e}`);
					for (const i of had.keys())
						if (!now.has(i) && DEFS[i] !== S) events.push(`remove ${i} ${e}`);
					if (!off.get(e)) for (const i of again) events.push(`set ${i} ${e}`);
					model.set(e, now);
				}
			});
			expect([...log].sort(), `frame ${frame}`).toEqual(events.sort());
			for (const [e, comps] of model) {
				expect(ecs.isDisabled(e), `frame ${frame}`).toBe(off.get(e));
				DEFS.forEach((def, i) => {
					expect(has(e, def), `frame ${frame}, component ${i}`).toBe(comps.has(i));
					if (!comps.has(i) || !valued(def)) return;
					const x = ecs.getField(e, def as typeof w.A, "x");
					expect(x, `frame ${frame}, component ${i}`).toBe(comps.get(i));
				});
			}
		}
	});
});
