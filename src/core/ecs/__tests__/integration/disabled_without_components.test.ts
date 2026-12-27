import { describe, expect, it } from "vitest";
import {
	ECS,
	HostCommandRecorder,
	installHostCommands,
	replayCommandLog,
	SCHEDULE,
	spawnEntry,
	type EntityID,
	type HostCommandSink,
	type Query,
	type SystemContext
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { Editor } from "../../../../plugins/editor";
import { createEntityId } from "../../entity";

const STEP = 1 / 60;

function build(recorder?: HostCommandSink, started = true) {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), observers(), relations()]
	});
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const Mark = ecs.registerTag({ name: "Mark" });
	const Next = ecs.registerComponent({ n: "i32" }, { name: "Next" });
	const Spark = ecs.registerComponent({ s: "i32" }, { name: "Spark", storage: "sparse" });
	const Glow = ecs.registerTag({ name: "Glow", storage: "sparse" });
	const Child = ecs.relations.register();
	const queue = installHostCommands(ecs, recorder && { recorder });
	const editor = new Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field as never));
	let body: ((ctx: SystemContext) => void) | null = null;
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
			}
		})
	);
	const frame = (fn: (ctx: SystemContext) => void = () => {}) => {
		body = fn;
		ecs.update(STEP);
	};
	const failFrame = (fn: (ctx: SystemContext) => void) => {
		body = (ctx) => {
			fn(ctx);
			ctx.flush();
			throw new Error("stop");
		};
		expect(() => ecs.transact(STEP)).toThrow("stop");
	};
	const make = (n: number) => ecs.spawnBundle(Pos({ x: n }), Spark({ s: n * 10 }), Glow);
	if (started) ecs.startup();
	return { ecs, Pos, Mark, Next, Spark, Glow, Child, queue, editor, frame, failFrame, make };
}

type World = ReturnType<typeof build>;

/** `off` is disabled and `on` is not, and both have no dense component left. */
function bare() {
	const w = build();
	const [on, off] = [w.make(1), w.make(2)];
	w.ecs.disable(off);
	w.ecs.removeComponent(on, w.Pos).removeComponent(off, w.Pos);
	return { ...w, on, off };
}

const found = (walk: (cb: (e: EntityID) => void) => void) => {
	const out: EntityID[] = [];
	walk((e) => void out.push(e));
	return out.sort((a, b) => a - b);
};

const idsOf = (q: Query<any>) =>
	found((cb) =>
		q.forEachIds((ids, n) => {
			for (let i = 0; i < n; i++) cb(ids[i]);
		})
	);

/** Each id that is alive. A query gives no entity with no component. */
function living(ecs: World["ecs"]): EntityID[] {
	const { generations, highWater } = ecs["_store"].entityAllocator;
	const out: EntityID[] = [];
	for (let i = 0; i < highWater; i++) {
		const id = createEntityId(i, Math.max(0, generations[i]));
		if (ecs.isAlive(id)) out.push(id);
	}
	return out;
}

const REMOVALS: [string, (w: World, es: EntityID[]) => void][] = [
	["removeComponent", (w, es) => es.forEach((e) => w.ecs.removeComponent(e, w.Pos))],
	["removeComponents", (w, es) => es.forEach((e) => w.ecs.removeComponents(e, w.Pos, w.Spark))],
	[
		"removeComponent of the last tag",
		(w, es) =>
			es.forEach((e) =>
				w.ecs.addComponent(e, w.Mark).removeComponent(e, w.Pos).removeComponent(e, w.Mark)
			)
	],
	[
		"ctx.commands.remove",
		(w, es) => w.frame((ctx) => es.forEach((e) => ctx.commands.remove(e, w.Pos)))
	],
	[
		"ctx.commands.remove of the last tag",
		(w, es) => {
			for (const e of es) w.ecs.addComponent(e, w.Mark).removeComponent(e, w.Pos);
			w.frame((ctx) => es.forEach((e) => ctx.commands.remove(e, w.Mark)));
		}
	],
	[
		"the host queue",
		(w, es) => {
			for (const e of es) w.queue.remove(e, w.Pos);
			w.frame();
		}
	],
	[
		"the editor",
		(w, es) => {
			for (const e of es) w.editor.remove(e, w.Pos);
			w.frame();
		}
	]
];

const ADDS: [string, (w: World, es: EntityID[]) => void][] = [
	["addComponent", (w, es) => es.forEach((e) => w.ecs.addComponent(e, w.Next, { n: 5 }))],
	["addComponent of a tag", (w, es) => es.forEach((e) => w.ecs.addComponent(e, w.Mark))],
	["addComponents", (w, es) => es.forEach((e) => w.ecs.addComponents(e, w.Next({ n: 5 }), w.Mark))],
	[
		"addComponents with a sparse one",
		(w, es) => es.forEach((e) => w.ecs.addComponents(e, w.Next({ n: 5 }), w.Spark({ s: 1 })))
	],
	[
		"ctx.commands.add",
		(w, es) => w.frame((ctx) => es.forEach((e) => ctx.commands.add(e, w.Next({ n: 5 }))))
	],
	[
		"ctx.commands.add of a tag",
		(w, es) => w.frame((ctx) => es.forEach((e) => ctx.commands.add(e, w.Mark)))
	],
	[
		"the host queue",
		(w, es) => {
			for (const e of es) w.queue.add(e, w.Next, { n: 5 });
			w.frame();
		}
	]
];

describe("SAFE-17 an entity keeps its disabled state without a component", () => {
	for (const [removal, remove] of REMOVALS) {
		// contract: ROW-4
		it.each(ADDS)(`${removal}, then %s`, (_, add) => {
			const w = build();
			const { ecs, make } = w;
			const [on, off, last] = [make(1), make(2), make(3)];
			ecs.disable(off).disable(last);
			remove(w, [on, off, last]);
			expect([on, off, last].map((e) => ecs.isDisabled(e))).toEqual([false, true, true]);
			add(w, [on, off, last]);
			expect([on, off, last].map((e) => ecs.isDisabled(e))).toEqual([false, true, true]);
			const def = ecs.hasComponent(on, w.Next) ? w.Next : w.Mark;
			const q = ecs.query(def);
			expect([q.entityCount, q.includeDisabled().entityCount]).toEqual([1, 3]);
			expect(found((cb) => q.forEachEntity(cb))).toEqual([on]);
			ecs.enable(off);
			expect(found((cb) => q.forEachEntity(cb))).toEqual([on, off].sort((a, b) => a - b));
			if (def === w.Next) expect(ecs.getField(last, w.Next, "n")).toBe(5);
		});
	}

	// contract: ROW-4
	it("a replacement in one frame keeps the state", () => {
		const w = build();
		const [on, off] = [w.make(1), w.make(2)];
		w.ecs.disable(off);
		w.frame((ctx) => {
			for (const e of [on, off]) ctx.commands.remove(e, w.Pos).add(e, w.Next({ n: 1 }));
		});
		expect([on, off].map((e) => w.ecs.isDisabled(e))).toEqual([false, true]);
	});

	it("a batch removal refuses disabled rows and keeps the state", () => {
		const { ecs, make, Pos } = build();
		const [on, off] = [make(1), make(2)];
		ecs.disable(off);
		let id: Parameters<typeof ecs.batchRemoveComponent>[0] | undefined;
		ecs.query(Pos).forEachArchetype((arch) => void (id = arch.id));
		expect(() => ecs.batchRemoveComponent(id!, Pos)).toThrow(/disabled/);
		expect([on, off].map((e) => ecs.isDisabled(e))).toEqual([false, true]);
		ecs.enable(off);
		ecs.batchRemoveComponent(id!, Pos);
		expect([on, off].map((e) => ecs.isDisabled(e))).toEqual([false, false]);
	});

	it.each([
		["ecs", (w: World, e: EntityID) => void w.ecs.enable(e)],
		["ctx.commands", (w: World, e: EntityID) => w.frame((ctx) => void ctx.commands.enable(e))],
		[
			"the host queue",
			(w: World, e: EntityID) => {
				w.queue.enable(e);
				w.frame();
			}
		],
		[
			"the editor",
			(w: World, e: EntityID) => {
				w.editor.enable(e);
				w.frame();
			}
		]
	])("%s enables an entity with no component", (_, enable) => {
		const w = bare();
		enable(w, w.off);
		expect(w.ecs.isDisabled(w.off)).toBe(false);
		w.ecs.addComponent(w.off, w.Next, { n: 1 });
		expect([w.ecs.isDisabled(w.off), w.ecs.query(w.Next).entityCount]).toEqual([false, 1]);
	});

	it("a second disable changes nothing", () => {
		const { ecs, off } = bare();
		ecs.disable(off);
		expect(ecs.isDisabled(off)).toBe(true);
	});

	it.each([
		["ecs.despawn", (w: World, es: EntityID[]) => es.forEach((e) => w.ecs.despawn(e))],
		[
			"ctx.commands.despawn",
			(w: World, es: EntityID[]) => w.frame((ctx) => es.forEach((e) => ctx.commands.despawn(e)))
		]
	])("the next entity of the slot is enabled after %s", (_, despawn) => {
		const w = build();
		const { ecs, make, Pos, Next } = w;
		const old = [1, 2, 3].map(make);
		for (const e of old) ecs.disable(e).removeComponent(e, Pos);
		despawn(w, old);
		expect(ecs.entityCount).toBe(0);
		const fresh = [ecs.spawn(), ecs.spawnBundle(), ecs.spawn(ecs.template(Next({ n: 1 })))];
		expect(fresh.map((e) => ecs.isDisabled(e))).toEqual([false, false, false]);
		ecs.addComponent(fresh[0], Next, { n: 1 }).addComponent(fresh[1], Next, { n: 1 });
		expect(fresh.map((e) => ecs.isDisabled(e))).toEqual([false, false, false]);
		expect(ecs.query(Next).entityCount).toBe(3);
	});

	// contract: ROW-5, ENTITY-7
	it("a query over a sparse component skips it, and includeDisabled does not", () => {
		const { ecs, on, off, Spark, Glow, Mark, Pos } = bare();
		ecs.addComponent(ecs.spawn(), Glow);
		const both = [on, off].sort((a, b) => a - b);
		const queries = [
			ecs.query(Spark),
			ecs.query(Spark, Glow),
			ecs.query(Spark).not(Mark),
			ecs.query(Spark, Glow).not(Pos)
		];
		const Other = ecs.registerTag({ storage: "sparse" });
		queries.push(ecs.query(Spark).not(Other));
		for (const q of queries) {
			const all = q.includeDisabled();
			expect([found((cb) => q.forEachEntity(cb)), idsOf(q)]).toEqual([[on], [on]]);
			expect([found((cb) => all.forEachEntity(cb)), idsOf(all)]).toEqual([both, both]);
		}
	});

	it("a query over a relation skips it, and includeDisabled does not", () => {
		const { ecs, on, off, Child, Pos } = bare();
		const root = ecs.spawnBundle(Pos({ x: 0 }));
		ecs.relations.add(on, Child, root);
		ecs.relations.add(off, Child, root);
		const both = [on, off].sort((a, b) => a - b);
		const q = ecs.query();
		const linked = q.andRelation(Child);
		expect(found((cb) => linked.forEachEntity(cb))).toEqual([on]);
		expect(found((cb) => linked.includeDisabled().forEachEntity(cb))).toEqual(both);
		expect(found((cb) => q.forEachRelatedTo(root, cb))).toEqual([on]);
		expect(found((cb) => q.includeDisabled().forEachRelatedTo(root, cb))).toEqual(both);
		expect(found((cb) => linked.hierarchy(Child).forEachEntity(cb))).toEqual([on]);
		expect(found((cb) => linked.includeDisabled().hierarchy(Child).forEachEntity(cb))).toEqual(
			both
		);
	});

	it("an observer hears an enable of a component, and no toggle from a removal or an add", () => {
		const w = build();
		const { ecs, make, Pos, frame } = w;
		const log: string[] = [];
		const name = new Map<number, string>();
		ecs.observe(Pos, {
			onAdd: (e) => void log.push(`add ${name.get(e)}`),
			onRemove: (e) => void log.push(`remove ${name.get(e)}`),
			onDisable: (e) => void log.push(`disable ${name.get(e)}`),
			onEnable: (e) => void log.push(`enable ${name.get(e)}`),
			access: { reads: [Pos] }
		});
		const [a, b] = [make(1), make(2)];
		name.set(a, "a").set(b, "b");
		frame((ctx) => void ctx.commands.disable(a).disable(b));
		frame((ctx) => void ctx.commands.remove(a, Pos).remove(b, Pos));
		frame((ctx) => void ctx.commands.enable(b));
		frame((ctx) => void ctx.commands.add(a, Pos({ x: 1 })).add(b, Pos({ x: 1 })));
		frame((ctx) => void ctx.commands.enable(a).enable(b));
		expect(log).toEqual([
			"disable a",
			"disable b",
			"remove a",
			"remove b",
			"add a",
			"add b",
			"enable a"
		]);
	});

	// contract: HASH-7
	it("the hash tells it from an enabled one", () => {
		const { ecs, off, Pos } = bare();
		const disabled = ecs.snapshots.stateHash();
		ecs.enable(off);
		const enabled = ecs.snapshots.stateHash();
		expect(disabled).not.toBe(enabled);
		ecs.addComponent(off, Pos, { x: 1 });
		ecs.disable(off).removeComponent(off, Pos);
		expect(ecs.snapshots.stateHash()).toBe(disabled);
	});

	it.each([
		["the same world", false],
		["a new world", true]
	])("a save loads into %s", (_, fresh) => {
		const w = bare();
		const hash = w.ecs.snapshots.stateHash();
		const save = w.ecs.snapshots.capture();
		w.ecs.enable(w.off);
		const { ecs, Next, Spark } = fresh ? build() : w;
		ecs.snapshots.restore(save);
		expect(ecs.snapshots.stateHash()).toBe(hash);
		expect([ecs.isDisabled(w.on), ecs.isDisabled(w.off)]).toEqual([false, true]);
		expect(found((cb) => ecs.query(Spark).forEachEntity(cb))).toEqual([w.on]);
		ecs.addComponent(w.off, Next, { n: 1 });
		expect([ecs.isDisabled(w.off), ecs.query(Next).entityCount]).toEqual([true, 0]);
	});

	it("a failed transact puts the state back", () => {
		const w = bare();
		const { ecs, on, off, Pos, Next, Spark, failFrame, make } = w;
		const third = make(3);
		ecs.disable(third);
		const hash = ecs.snapshots.stateHash();
		const check = () => {
			expect([on, off, third].map((e) => ecs.isDisabled(e))).toEqual([false, true, true]);
			expect(ecs.snapshots.stateHash()).toBe(hash);
			expect(found((cb) => ecs.query(Spark).forEachEntity(cb))).toEqual([on]);
		};
		failFrame((ctx) => void ctx.commands.enable(off).remove(third, Pos));
		check();
		failFrame((ctx) => void ctx.commands.add(off, Next({ n: 1 })));
		check();
		failFrame((ctx) => void ctx.commands.despawn(off));
		check();
	});

	it("a replay of a command log ends in the same state", () => {
		const recorder = new HostCommandRecorder(1);
		const live = build(recorder);
		const ids: EntityID[] = [];
		for (const x of [1, 2])
			live.queue.spawn([spawnEntry(live.Pos, { x })], (e) => void ids.push(e));
		live.frame();
		const [on, off] = ids;
		live.queue.disable(off).remove(on, live.Pos);
		live.frame();
		live.queue.remove(off, live.Pos);
		live.frame();
		const again = build(undefined, false);
		replayCommandLog(again.ecs, again.queue, recorder.log());
		for (const { ecs } of [live, again])
			expect([ecs.isDisabled(on), ecs.isDisabled(off)]).toEqual([false, true]);
		expect(again.ecs.snapshots.stateHash()).toBe(live.ecs.snapshots.stateHash());
	});

	it("an undo of a removal does not disable an entity that something else enabled", () => {
		const { ecs, editor, frame, make, Pos } = build();
		const [e, control] = [make(1), make(2)];
		ecs.disable(e).disable(control);
		editor.transaction((tx) => tx.remove(e, Pos).remove(control, Pos));
		frame();
		ecs.enable(e);
		editor.undo();
		frame();
		expect([ecs.hasComponent(e, Pos), ecs.isDisabled(e)]).toEqual([true, false]);
		expect([ecs.hasComponent(control, Pos), ecs.isDisabled(control)]).toEqual([true, true]);
	});
});

const BARE: [string, (w: World) => EntityID][] = [
	["a bare spawn", (w) => w.ecs.spawn()],
	["an empty bundle", (w) => w.ecs.spawnBundle()],
	["an empty template", (w) => w.ecs.spawn(w.ecs.template())],
	["spawnMany of an empty template", (w) => w.ecs.spawnMany(w.ecs.template(), 2)[1]],
	["only sparse components", (w) => w.ecs.spawnBundle(w.Spark({ s: 1 }), w.Glow)],
	[
		"only a relation",
		(w) => {
			const e = w.ecs.spawn();
			w.ecs.relations.add(e, w.Child, w.ecs.spawnBundle(w.Pos({ x: 0 })));
			return e;
		}
	],
	[
		"a lost last component",
		(w) => {
			const e = w.make(1);
			w.ecs.removeComponent(e, w.Pos);
			return e;
		}
	]
];

const TOGGLES: [string, (w: World, e: EntityID, disable: boolean) => void][] = [
	["ecs", (w, e, disable) => void (disable ? w.ecs.disable(e) : w.ecs.enable(e))],
	[
		"ctx.commands",
		(w, e, disable) =>
			w.frame((ctx) => void (disable ? ctx.commands.disable(e) : ctx.commands.enable(e)))
	],
	[
		"the host queue",
		(w, e, disable) => {
			if (disable) w.queue.disable(e);
			else w.queue.enable(e);
			w.frame();
		}
	],
	[
		"the editor",
		(w, e, disable) => {
			if (disable) w.editor.disable(e);
			else w.editor.enable(e);
			w.frame();
		}
	]
];

describe("disable takes an entity with no component", () => {
	for (const [kind, spawn] of BARE) {
		// contract: ENTITY-7
		it.each(TOGGLES)(`${kind}, through %s`, (_, toggle) => {
			const w = build();
			const { ecs, Next } = w;
			const [e, control] = [spawn(w), spawn(w)];
			const hash = ecs.snapshots.stateHash();
			toggle(w, e, true);
			expect([ecs.isDisabled(e), ecs.isDisabled(control)]).toEqual([true, false]);
			expect(ecs.snapshots.stateHash()).not.toBe(hash);
			toggle(w, e, true);
			expect(ecs.isDisabled(e)).toBe(true);
			toggle(w, e, false);
			expect(ecs.isDisabled(e)).toBe(false);
			expect(ecs.snapshots.stateHash()).toBe(hash);

			toggle(w, e, true);
			ecs.addComponent(e, Next, { n: 5 }).addComponent(control, Next, { n: 6 });
			const q = ecs.query(Next);
			expect(found((cb) => q.forEachEntity(cb))).toEqual([control]);
			expect(q.includeDisabled().entityCount).toBe(2);
			expect([ecs.isDisabled(e), ecs.getField(e, Next, "n")]).toEqual([true, 5]);
			ecs.enable(e);
			expect(q.entityCount).toBe(2);
		});
	}

	it.each([false, true])("disable and a removal in one flush, observed %s", (observed) => {
		const w = build();
		const { ecs, Pos, make, frame, queue } = w;
		const log: string[] = [];
		if (observed) {
			ecs.observe(Pos, {
				onRemove: () => void log.push("remove"),
				onDisable: () => void log.push("disable"),
				onEnable: () => void log.push("enable"),
				access: { reads: [Pos] }
			});
		}
		const es = [1, 2, 3, 4].map(make);
		frame((ctx) => {
			ctx.commands.disable(es[0]).remove(es[0], Pos);
			ctx.commands.remove(es[1], Pos).disable(es[1]);
		});
		queue.disable(es[2]).remove(es[2], Pos).remove(es[3], Pos).disable(es[3]);
		frame();
		expect(es.map((e) => ecs.isDisabled(e))).toEqual([true, true, true, true]);
		expect(log).toEqual(observed ? ["remove", "remove", "remove", "remove"] : []);
	});

	it("a spawn and a disable in one frame", () => {
		const w = build();
		const ids: EntityID[] = [];
		w.frame((ctx) => {
			ids.push(ctx.commands.spawn(), ctx.commands.spawn(w.Spark({ s: 1 })));
			for (const e of ids) ctx.commands.disable(e);
		});
		expect(ids.map((e) => w.ecs.isDisabled(e))).toEqual([true, true]);
	});

	// contract: ENTITY-7
	it("every walk skips it, and includeDisabled gives it", () => {
		const { ecs, Spark, Glow, Child, Mark, Pos, make } = build();
		const root = ecs.spawnBundle(Pos({ x: 0 }));
		const placed = make(3);
		const [on, off] = [1, 2].map((s) => ecs.spawnBundle(Spark({ s }), Glow));
		for (const e of [on, off, placed]) ecs.relations.add(e, Child, root);
		const every = [on, off, placed].sort((a, b) => a - b);
		const enabled = [on, placed].sort((a, b) => a - b);
		const walks = (all: boolean) => {
			const of = (q: Query<any>) => (all ? q.includeDisabled() : q);
			const Other = Mark;
			return [
				...[
					ecs.query(Spark),
					ecs.query(Glow),
					ecs.query(Spark, Glow),
					ecs.query(Spark).not(Other)
				].flatMap((q) => [found((cb) => of(q).forEachEntity(cb)), idsOf(of(q))]),
				found((cb) => of(ecs.query()).forEachRelatedTo(root, cb)),
				found((cb) => of(ecs.query().andRelation(Child)).forEachEntity(cb)),
				found((cb) => of(ecs.query().andRelation(Child)).hierarchy(Child).forEachEntity(cb))
			];
		};
		for (const got of [...walks(false), ...walks(true)]) expect(got).toEqual(every);
		ecs.disable(off);
		for (const got of walks(false)) expect(got).toEqual(enabled);
		for (const got of walks(true)) expect(got).toEqual(every);
		ecs.enable(off);
		for (const got of walks(false)) expect(got).toEqual(every);
	});

	it("a sparse onSet does not report it, as with an entity that has a row", () => {
		const { ecs, Spark, make, frame } = build();
		const seen: EntityID[] = [];
		ecs.observe(Spark, {
			onSet: (e: EntityID) => void seen.push(e),
			granularity: "entity",
			access: { reads: [Spark] }
		} as never);
		const placed = make(1);
		const [on, off] = [1, 2].map((s) => ecs.spawnBundle(Spark({ s })));
		frame();
		ecs.disable(placed).disable(off);
		frame();
		seen.length = 0;
		for (const e of [placed, on, off]) ecs.setField(e, Spark, "s", 9);
		frame();
		expect(seen).toEqual([on]);
	});

	// contract: ROW-5
	it.each([
		["the same world", false],
		["a new world", true]
	])("a save loads into %s", (_, fresh) => {
		const w = build();
		const [on, off] = [w.ecs.spawn(), w.ecs.spawnBundle(w.Spark({ s: 1 }))];
		w.ecs.disable(off);
		const hash = w.ecs.snapshots.stateHash();
		const save = w.ecs.snapshots.capture();
		w.ecs.enable(off);
		expect(w.ecs.snapshots.stateHash()).not.toBe(hash);
		const { ecs, Spark } = fresh ? build() : w;
		ecs.snapshots.restore(save);
		expect(idsOf(ecs.query(Spark))).toEqual([]);
		expect(ecs.snapshots.stateHash()).toBe(hash);
		expect([ecs.isDisabled(on), ecs.isDisabled(off)]).toEqual([false, true]);
	});

	it("a failed transact puts the state back", () => {
		const { ecs, failFrame, Spark } = build();
		const [on, off] = [1, 2].map((s) => ecs.spawnBundle(Spark({ s })));
		const clean = ecs.snapshots.stateHash();
		failFrame((ctx) => void ctx.commands.disable(on).disable(off));
		expect([ecs.isDisabled(on), ecs.isDisabled(off)]).toEqual([false, false]);
		expect([ecs.snapshots.stateHash(), idsOf(ecs.query(Spark)).length]).toEqual([clean, 2]);
		ecs.disable(off);
		const hash = ecs.snapshots.stateHash();
		failFrame((ctx) => {
			ctx.commands.enable(off);
			ctx.flush();
			ecs.snapshots.stateHash();
		});
		expect([ecs.isDisabled(on), ecs.isDisabled(off)]).toEqual([false, true]);
		expect([idsOf(ecs.query(Spark)), ecs.snapshots.stateHash()]).toEqual([[on], hash]);
	});

	it.each(BARE)("undo and redo of a disable and a despawn, %s", (_, spawn) => {
		const w = build();
		const { ecs, editor, queue, frame, Spark } = w;
		let e = spawn(w);
		const sparse = ecs.hasSparse(e, Spark);
		const before = ecs.entityCount;
		const step = (act: () => void) => {
			act();
			frame();
		};
		step(() => editor.disable(e));
		step(() => editor.undo());
		expect(ecs.isDisabled(e)).toBe(false);
		step(() => editor.redo());
		expect(ecs.isDisabled(e)).toBe(true);
		const old = new Set(living(ecs));
		step(() => editor.despawn(e));
		expect(ecs.entityCount).toBe(before - 1);
		old.delete(e);
		for (let round = 0; round < 2; round++) {
			step(() => editor.undo());
			const back = living(ecs).filter((id) => !old.has(id));
			expect(back).toHaveLength(1);
			e = back[0];
			expect([ecs.isDisabled(e), ecs.hasSparse(e, Spark)]).toEqual([true, sparse]);
			step(() => editor.redo());
			expect([ecs.isAlive(e), ecs.entityCount]).toEqual([false, before - 1]);
		}
		void queue;
	});

	it("a replay of a command log ends in the same state", () => {
		const recorder = new HostCommandRecorder(1);
		const live = build(recorder);
		const ids: EntityID[] = [];
		live.queue.spawn([], (e) => void ids.push(e));
		live.queue.spawn([spawnEntry(live.Spark, { s: 1 })], (e) => void ids.push(e));
		live.frame();
		live.queue.disable(ids[1]);
		live.frame();
		const again = build(undefined, false);
		replayCommandLog(again.ecs, again.queue, recorder.log());
		for (const { ecs } of [live, again])
			expect(ids.map((e) => ecs.isDisabled(e))).toEqual([false, true]);
		expect(again.ecs.snapshots.stateHash()).toBe(live.ecs.snapshots.stateHash());
	});
});

describe("SAFE-17 a hash of a disabled entity with no component", () => {
	// contract: ROW-5
	it("stays the same when it is asked twice", () => {
		const { ecs, off } = bare();
		const first = ecs.snapshots.stateHash();
		expect(ecs.snapshots.stateHash()).toBe(first);
		ecs.enable(off);
		expect(ecs.snapshots.stateHash()).not.toBe(first);
	});
});
