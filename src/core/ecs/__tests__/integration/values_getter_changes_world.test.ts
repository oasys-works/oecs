import { describe, expect, it } from "vitest";
import { ECS, eventKey, SCHEDULE, type EntityID, type SystemContext } from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { events } from "../../../../plugins/events";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { isEcsError } from "../../utils/error";

const STEP = 1 / 60;
const Hit = eventKey<{ x: number; y: number }>("Hit");
type Vec = { x: number; y: number };
const schema = { x: "i32", y: "i32" } as const;

function build() {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), events(), relations()]
	});
	const P = ecs.registerComponent(schema, { name: "P" });
	const Q = ecs.registerComponent(schema, { name: "Q" });
	const Wide = ecs.registerComponent({ x: "i32", y: "i16" }, { name: "Wide" });
	const S = ecs.registerComponent(schema, { name: "S", storage: "sparse" });
	const Z = ecs.registerComponent(schema, { name: "Z", storage: "sparse" });
	const Mark = ecs.registerTag({ name: "Mark" });
	ecs.events.register(Hit, ["x", "y"]);
	const Body = ecs.template(P({ x: 0, y: 0 }));
	const Loose = ecs.template(Mark, Z({ x: 0, y: 0 }));
	const warm = ecs.spawn(Body);
	ecs.addComponent(warm, Q, { x: 0, y: 0 }).removeComponent(warm, Q);
	ecs.addComponents(warm, Q({ x: 0, y: 0 }), Mark).removeComponents(warm, Q, Mark);
	ecs.despawn(warm).despawn(ecs.spawnBundle(P, Q));
	const [e, f, g] = [10, 20, 30].map((x) => {
		const id = ecs.spawn(Body, { x, y: x + 1 });
		ecs.addComponent(id, S, { x: x * 10, y: x * 10 + 1 });
		return id;
	});
	let body: ((ctx: SystemContext) => void) | null = null;
	const seen: number[][] = [];
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const run = body;
				body = null;
				run?.(ctx);
				const hits = ctx.readEvents(Hit);
				for (let i = 0; i < hits.length; i++) seen.push([hits.x[i], hits.y[i]]);
			}
		})
	);
	ecs.startup();
	const save = ecs.snapshots.capture();
	const saveSparse = ecs.snapshots.captureSparse();
	ecs.setField(g, P, "x", 31);
	const frame = (fn: (ctx: SystemContext) => void = () => {}) => {
		body = fn;
		ecs.update(STEP);
	};
	const pairOf = (id: EntityID, def: typeof P): number[] => [
		ecs.getField(id, def, "x"),
		ecs.getField(id, def, "y")
	];
	return {
		ecs,
		P,
		Q,
		Wide,
		S,
		Z,
		Mark,
		Body,
		Loose,
		e,
		f,
		g,
		frame,
		pairOf,
		seen,
		save,
		saveSparse
	};
}

type World = ReturnType<typeof build>;
type Call = (w: World, ctx: SystemContext) => void;

/** `{ x: 1, y: 2 }`, whose read of `y` runs `change` first. */
const values = (change: () => void): Vec => ({
	x: 1,
	get y() {
		change();
		return 2;
	}
});

const src = (w: World) => {
	const ids: number[] = [];
	w.ecs.query(w.P).forEachArchetype((arch) => void ids.push(arch.id));
	return ids[0] as never;
};

const READS: [string, (w: World, ctx: SystemContext, v: Vec) => void][] = [
	["commands.add", (w, ctx, v) => void ctx.commands.add(w.e, w.Q(v))],
	["commands.add of two", (w, ctx, v) => void ctx.commands.add(w.e, w.Mark, w.Q(v))],
	["commands.add, sparse", (w, ctx, v) => void ctx.commands.add(w.e, w.Z(v))],
	["commands.spawn", (w, ctx, v) => void ctx.commands.spawn(w.Q({ x: 5, y: 6 }), w.P(v))],
	["addComponent", (w, _, v) => w.ecs.addComponent(w.e, w.Q(v))],
	["addComponent of a new kind", (w, _, v) => w.ecs.addComponent(w.e, w.Wide(v))],
	["addComponent over a value", (w, _, v) => w.ecs.addComponent(w.e, w.P(v))],
	["addComponent, sparse", (w, _, v) => w.ecs.addComponent(w.e, w.Z(v))],
	["addComponent over a sparse value", (w, _, v) => w.ecs.addComponent(w.e, w.S(v))],
	["addComponents", (w, _, v) => w.ecs.addComponents(w.e, w.Q(v), w.Mark)],
	["addComponents over a value", (w, _, v) => w.ecs.addComponents(w.e, w.P(v))],
	[
		"addComponents, sparse first",
		(w, _, v) => w.ecs.addComponents(w.e, w.S({ x: 5, y: 6 }), w.Q(v))
	],
	[
		"addComponents, sparse last",
		(w, _, v) => w.ecs.addComponents(w.e, w.Q({ x: 5, y: 6 }), w.S(v))
	],
	["spawnBundle", (w, _, v) => void w.ecs.spawnBundle(w.P({ x: 5, y: 6 }), w.Q(v))],
	["spawnBundle of a new kind", (w, _, v) => void w.ecs.spawnBundle(w.Wide(v))],
	["spawnBundle, sparse", (w, _, v) => void w.ecs.spawnBundle(w.S({ x: 5, y: 6 }), w.P(v))],
	["template", (w, _, v) => void w.ecs.template(w.P({ x: 5, y: 6 }), w.Q(v))],
	["spawn with overrides", (w, _, v) => void w.ecs.spawn(w.Body, v)],
	[
		"spawn with sparse overrides",
		(w, _, v) => void w.ecs.spawn(w.Loose as unknown as World["Body"], v)
	],
	["spawnMany with overrides", (w, _, v) => void w.ecs.spawnMany(w.Body, 3, v)],
	["batchAddComponent", (w, _, v) => w.ecs.batchAddComponent(src(w), w.Q, v)]
];

const CHANGES: [string, Call][] = [
	["commands.add", (w, ctx) => void ctx.commands.add(w.f, w.Q({ x: 3, y: 4 }))],
	["commands.spawn", (w, ctx) => void ctx.commands.spawn(w.Q({ x: 3, y: 4 }))],
	["commands.remove", (w, ctx) => void ctx.commands.remove(w.f, w.P)],
	["commands.despawn", (w, ctx) => void ctx.commands.despawn(w.f)],
	["commands.disable", (w, ctx) => void ctx.commands.disable(w.f)],
	["commands.enable", (w, ctx) => void ctx.commands.enable(w.f)],
	["ctx.flush", (_, ctx) => ctx.flush()],
	["spawn", (w) => void w.ecs.spawn()],
	["spawn of a template", (w) => void w.ecs.spawn(w.Body)],
	["spawn with overrides", (w) => void w.ecs.spawn(w.Body, { x: 3 })],
	["spawn of a sparse template", (w) => void w.ecs.spawn(w.Loose)],
	["spawnMany", (w) => void w.ecs.spawnMany(w.Body, 2)],
	["spawnBundle", (w) => void w.ecs.spawnBundle(w.P({ x: 3, y: 4 }), w.S({ x: 3, y: 4 }))],
	["template", (w) => void w.ecs.template(w.Wide({ x: 3, y: 4 }))],
	["despawn of the entity itself", (w) => w.ecs.despawn(w.e)],
	["disable of the entity itself", (w) => w.ecs.disable(w.e)],
	["enable", (w) => w.ecs.enable(w.e)],
	["addComponent", (w) => w.ecs.addComponent(w.f, w.Q({ x: 3, y: 4 }))],
	["addComponent over a value", (w) => w.ecs.addComponent(w.f, w.P({ x: 3, y: 4 }))],
	["addComponent, sparse", (w) => w.ecs.addComponent(w.f, w.Z({ x: 3, y: 4 }))],
	["addComponent over a sparse value", (w) => w.ecs.addComponent(w.f, w.S({ x: 3, y: 4 }))],
	["addComponents", (w) => w.ecs.addComponents(w.f, w.Q({ x: 3, y: 4 }), w.Mark)],
	["removeComponent of the entity itself", (w) => w.ecs.removeComponent(w.e, w.P)],
	["removeComponent, sparse", (w) => w.ecs.removeComponent(w.e, w.S)],
	["removeComponents", (w) => w.ecs.removeComponents(w.e, w.P)],
	["batchAddComponent", (w) => w.ecs.batchAddComponent(src(w), w.Q, { x: 3, y: 4 })],
	["batchRemoveComponent", (w) => w.ecs.batchRemoveComponent(src(w), w.P)],
	["update", (w) => w.ecs.update(STEP)],
	["transact", (w) => w.ecs.transact(STEP)],
	["restore", (w) => w.ecs.snapshots.restore(w.save)],
	["restoreSparse", (w) => w.ecs.snapshots.restoreSparse(w.saveSparse)]
];

/** The rest is for a host, and a system may not call it. */
const isCommand = (name: string) => name.startsWith("commands.") || name.startsWith("ctx.");
function withCtx(w: World, inSystem: boolean, fn: (ctx: SystemContext) => void): void {
	if (inSystem) return w.frame(fn);
	let ctx!: SystemContext;
	w.frame((c) => void (ctx = c));
	fn(ctx);
}

const stateOf = (w: World) => ({
	hash: w.ecs.snapshots.stateHash(),
	count: w.ecs.entityCount,
	archetypes: w.ecs.archetypeCount,
	pending: w.ecs["_store"].hasPendingCommands,
	rows: [w.e, w.f, w.g].map((id) =>
		[w.P, w.Q, w.S, w.Z].flatMap((def) => [
			w.ecs.isDisabled(id),
			w.ecs.tryGetField(id, def as World["P"], "x"),
			w.ecs.tryGetField(id, def as World["P"], "y")
		])
	)
});

const caught = (fn: () => void): unknown => {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
};

const isNamed = (error: unknown) =>
	isEcsError(error) &&
	(error as { category: string }).category === "STRUCTURAL_DURING_ITERATION" &&
	/getter/.test((error as Error).message);

describe.runIf(DEV)("a getter that changes the world while its values are read", () => {
	for (const [read, run] of READS) {
		const inSystem = isCommand(read);
		const changes = CHANGES.filter(([change]) => !inSystem || isCommand(change));
		// contract: COMP-3
		it.each(changes)(`${read} names the mistake of %s`, (_, change) => {
			const w = build();
			withCtx(w, inSystem, (ctx) => {
				ctx.commands.add(w.g, w.Q({ x: 7, y: 8 }));
				const before = stateOf(w);
				const error = caught(() =>
					run(
						w,
						ctx,
						values(() => change(w, ctx))
					)
				);
				expect(isNamed(error), String(error)).toBe(true);
				expect(stateOf(w)).toEqual(before);
			});
			w.frame();
			expect(w.pairOf(w.g, w.Q)).toEqual([7, 8]);
			expect(w.ecs.hasComponent(w.e, w.Q)).toBe(false);
			w.ecs.addComponents(w.e, w.Q({ x: 1, y: 2 }), w.P({ x: 3, y: 4 }));
			expect([w.pairOf(w.e, w.Q), w.pairOf(w.e, w.P)]).toEqual([
				[1, 2],
				[3, 4]
			]);
		});
	}

	it.each(READS)("%s goes on when the getter catches the error", (read, run) => {
		const inSystem = isCommand(read);
		for (const [name, change] of CHANGES) {
			if (inSystem && !isCommand(name)) continue;
			const [w, plain] = [build(), build()];
			withCtx(w, inSystem, (ctx) => {
				const refused = () => {
					expect(isNamed(caught(() => change(w, ctx))), name).toBe(true);
				};
				run(w, ctx, values(refused));
			});
			withCtx(plain, inSystem, (ctx) => run(plain, ctx, { x: 1, y: 2 }));
			w.frame();
			plain.frame();
			expect(stateOf(w), name).toEqual(stateOf(plain));
			expect(w.ecs["_store"].changeTick, name).toBe(plain.ecs["_store"].changeTick);
		}
	});

	it("the error of a refused restore names the restore", () => {
		const w = build();
		const change = () => w.ecs.snapshots.restore(w.save);
		const error = caught(() => w.ecs.addComponent(w.e, w.P(values(change))));
		expect(String(error)).toContain("restore: a getter");
	});

	it("a startup in a getter is named before it makes an archetype", () => {
		const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
		const [P, Q] = [ecs.registerComponent(schema), ecs.registerComponent(schema)];
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({ reads: [], writes: [], spawns: [[P, Q]], fn: () => {} })
		);
		const e = ecs.spawnBundle(P({ x: 0, y: 0 }));
		const archetypes = ecs.archetypeCount;
		const error = caught(() => ecs.addComponent(e, P(values(() => ecs.startup()))));
		expect(isNamed(error), String(error)).toBe(true);
		expect(ecs.archetypeCount).toBe(archetypes);
	});

	// contract: COMP-3
	it("a getter that catches the error gives its value, and the next call works", () => {
		const w = build();
		const refused = () => void caught(() => w.ecs.addComponent(w.f, w.P({ x: 3, y: 4 })));
		w.ecs.addComponent(w.e, w.P(values(refused)));
		w.ecs.addComponent(w.g, w.Q(values(refused)));
		expect([w.pairOf(w.e, w.P), w.pairOf(w.g, w.Q), w.pairOf(w.f, w.P)]).toEqual([
			[1, 2],
			[1, 2],
			[20, 21]
		]);
		w.ecs.addComponent(w.f, w.P({ x: 3, y: 4 }));
		expect(w.pairOf(w.f, w.P)).toEqual([3, 4]);
	});

	it("a change of another world is named too", () => {
		const [w, other] = [build(), build()];
		const change = () => other.ecs.addComponent(other.f, other.P({ x: 3, y: 4 }));
		expect(isNamed(caught(() => w.ecs.addComponent(w.e, w.P(values(change)))))).toBe(true);
	});

	// contract: COMP-3
	it.each([
		["addComponent", (w: World, v: Vec) => void w.ecs.addComponent(w.e, w.Q(v))],
		["addComponents", (w: World, v: Vec) => void w.ecs.addComponents(w.e, w.Mark, w.Q(v))]
	])("%s names a write to a field that moves with the entity", (_, run) => {
		const w = build();
		const error = caught(() =>
			run(
				w,
				values(() => w.ecs.setField(w.e, w.P, "x", 99))
			)
		);
		expect(isNamed(error), String(error)).toBe(true);
		expect([w.pairOf(w.e, w.P), w.ecs.hasComponent(w.e, w.Q)]).toEqual([[99, 11], false]);
	});

	// contract: EVENT-12
	it("emit names an emit on the same channel, and neither event stays", () => {
		const w = build();
		w.frame((ctx) => {
			const inner = () => ctx.emit(Hit, { x: 3, y: 4 });
			expect(isNamed(caught(() => ctx.emit(Hit, values(inner))))).toBe(true);
			ctx.emit(Hit, { x: 5, y: 6 });
		});
		expect(w.seen).toEqual([[5, 6]]);
	});
});

describe("a getter that only reads the world", () => {
	it.each(READS)("%s takes its value", (read, run) => {
		const w = build();
		let looked = 0;
		withCtx(w, isCommand(read), (ctx) => {
			const look = () => {
				looked = w.ecs.getField(w.f, w.P, "x") + w.ecs.refRead(w.P, w.f).y;
				looked += w.ecs.query(w.P).entityCount + w.ecs.cursor(w.P).at(w.f).x;
				ctx.setField(w.f, w.P, "y", 21);
			};
			expect(caught(() => run(w, ctx, values(look)))).toBe(undefined);
		});
		expect(looked).toBeGreaterThan(0);
	});
});

describe("a queue in a getter", () => {
	it("gives the range of the values back when the getter throws", () => {
		const w = build();
		w.frame((ctx) => {
			const queue = w.ecs["_store"]["_deferred"];
			ctx.commands.add(w.g, w.Q({ x: 7, y: 8 }));
			const used = queue["_valueLen"];
			const fail = () => {
				throw new Error("no value");
			};
			expect(() => ctx.commands.add(w.e, w.Q(values(fail)))).toThrow("no value");
			expect(queue["_valueLen"]).toBe(used);
		});
		expect(w.pairOf(w.g, w.Q)).toEqual([7, 8]);
	});

	it.runIf(!DEV)("keeps the values of the two adds apart", () => {
		const w = build();
		w.frame((ctx) => {
			ctx.commands.add(w.g, w.Q({ x: 7, y: 8 }));
			const inner = () => void ctx.commands.add(w.f, w.Q({ x: 3, y: 4 }));
			ctx.commands.add(w.e, w.P(values(inner)));
		});
		expect([w.pairOf(w.e, w.P), w.pairOf(w.f, w.Q), w.pairOf(w.g, w.Q)]).toEqual([
			[1, 2],
			[3, 4],
			[7, 8]
		]);
	});

	it.runIf(!DEV)("an emit in a getter keeps the length of the columns", () => {
		const w = build();
		w.frame((ctx) => {
			ctx.emit(
				Hit,
				values(() => ctx.emit(Hit, { x: 3, y: 4 }))
			);
			ctx.emit(Hit, { x: 5, y: 6 });
		});
		expect(w.seen).toHaveLength(3);
		expect(w.seen[2]).toEqual([5, 6]);
	});
});
