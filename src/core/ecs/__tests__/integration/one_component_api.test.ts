// One component API over two storages. The storage is an option at registration,
// and every later call takes either kind of handle.

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import type { SystemConfig } from "../../system";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";
import { SPARSE_ID_BASE } from "../../component";
import { STORE_DESCRIPTOR_COMPONENT_LIMIT } from "../../../store";
import { installHostCommands } from "../../host_commands";
import { deserializeCommandLog, serializeCommandLog } from "../../command_log";

function world() {
	const ecs = new ECS();
	const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
	const Hp = ecs.registerComponent({ now: "i32", max: "i32" }, { storage: "sparse", name: "Hp" });
	const Tag = ecs.registerTag();
	const Mark = ecs.registerTag({ storage: "sparse" });
	return { ecs, Pos, Hp, Tag, Mark };
}

function collect(q: { forEachEntity(cb: (e: EntityID) => void): void }): EntityID[] {
	const out: EntityID[] = [];
	q.forEachEntity((e) => out.push(e));
	return out.sort((a, b) => a - b);
}

function runOnce(ecs: ECS, config: Partial<SystemConfig>): void {
	const s = ecs.registerSystem({ reads: [], writes: [], ...config } as SystemConfig);
	ecs.addSystems(SCHEDULE.UPDATE, s);
	ecs.startup();
	ecs.update(0);
}

describe("registration", () => {
	// contract: SPARSE-1
	it("keeps sparse ids above every packed id", () => {
		const { Pos, Hp, Mark } = world();
		expect(Pos.id).toBe(0);
		expect(Hp.id).toBe(128);
		expect(Mark.id).toBe(129);
	});

	it("does not spend a mask bit on a sparse component", () => {
		const ecs = new ECS();
		for (let i = 0; i < 200; i++) ecs.registerComponent({ v: "u8" }, { storage: "sparse" });
		for (let i = 0; i < 128; i++) ecs.registerComponent({ v: "u8" });
		expect(() => ecs.registerComponent({ v: "u8" })).toThrow(/storage: "sparse"/);
	});

	it("takes the array shorthand with the storage option", () => {
		const ecs = new ECS();
		const C = ecs.registerComponent(["a", "b"], "i32", { storage: "sparse" });
		const e = ecs.spawn();
		ecs.addComponent(e, C, { a: 1, b: 2 });
		expect(C.id).toBe(128);
		expect(ecs.getField(e, C, "b")).toBe(2);
	});

	it("bans floats in a sparse component of a deterministic world", () => {
		const ecs = new ECS({ deterministic: true });
		expect(() => ecs.registerComponent({ v: "f64" }, { storage: "sparse" })).toThrow();
	});
});

describe("host calls", () => {
	it("adds, reads, writes and removes either kind", () => {
		const { ecs, Pos, Hp, Tag, Mark } = world();
		const e = ecs.spawn();
		ecs.addComponent(e, Tag).addComponent(e, Mark);
		expect([ecs.hasComponent(e, Tag), ecs.hasSparse(e, Mark)]).toEqual([true, true]);
		ecs.removeComponent(e, Tag).removeComponent(e, Mark);
		expect([ecs.hasComponent(e, Tag), ecs.hasSparse(e, Mark)]).toEqual([false, false]);
		ecs.addComponent(e, Pos, { x: 1, y: 2 });
		ecs.addComponent(e, Hp({ now: 7 }));
		expect(ecs.getField(e, Hp, "now")).toBe(7);
		expect(ecs.getField(e, Hp, "max")).toBe(0);
		ecs.setField(e, Hp, "max", 9);
		expect(ecs.updateField(e, Hp, "max", (v) => v + 1)).toBe(10);
		// @ts-expect-error, a sparse component has no columns
		expect(() => ecs.refRead(Hp, e)).toThrow(/no archetype columns/);
		expect(ecs.getField(e, Pos, "y")).toBe(2);
		expect(ecs.tryGetField(e, Hp, "max")).toBe(10);
		ecs.removeComponent(e, Hp);
		expect(ecs.tryGetField(e, Hp, "max")).toBeUndefined();
		ecs.despawn(e);
		expect(ecs.hasSparse(e, Hp)).toBe(false);
		expect(ecs.tryGetField(e, Hp, "max")).toBeUndefined();
	});

	it("sends a membership test to the method of its storage", () => {
		const { ecs, Hp } = world();
		const e = ecs.spawn();
		// @ts-expect-error, ask hasSparse about a sparse component
		expect(() => ecs.hasComponent(e, Hp)).toThrow(/Use hasSparse/);
		expect(ecs.hasSparse(e, Hp)).toBe(false);
		expect(ecs.tryGetField(e, Hp, "now")).toBeUndefined();
	});

	// contract: ARCH-4, ARCH-7
	it("batches packed and sparse items in one call", () => {
		const { ecs, Pos, Hp, Tag, Mark } = world();
		const e = ecs.spawn();
		ecs.addComponents(e, Hp({ now: 3, max: 4 }), Pos({ x: 5 }), Mark, Tag);
		expect([
			ecs.hasComponent(e, Pos),
			ecs.hasSparse(e, Hp),
			ecs.hasComponent(e, Tag),
			ecs.hasSparse(e, Mark)
		]).toEqual([true, true, true, true]);
		expect(ecs.getField(e, Pos, "x")).toBe(5);
		ecs.removeComponents(e, Hp, Pos);
		expect([
			ecs.hasComponent(e, Pos),
			ecs.hasSparse(e, Hp),
			ecs.hasComponent(e, Tag),
			ecs.hasSparse(e, Mark)
		]).toEqual([false, false, true, true]);
		const s = ecs.spawn();
		ecs.addComponents(s, Hp({ now: 1 }), Mark);
		ecs.removeComponents(s, Mark);
		expect(ecs.getField(s, Hp, "now")).toBe(1);
		expect(ecs.hasSparse(s, Mark)).toBe(false);
	});

	it("moves one cursor call over either kind", () => {
		const { ecs, Pos, Hp } = world();
		const a = ecs.spawnBundle(Pos({ x: 1 }), Hp({ now: 10 }));
		const b = ecs.spawnBundle(Pos({ x: 2 }), Hp({ now: 20 }));
		const p = ecs.cursorRead(Pos);
		const h = ecs.cursor(Hp);
		for (const e of [a, b]) {
			p.at(e);
			h.at(e);
			h.now += p.x;
		}
		expect([ecs.getField(a, Hp, "now"), ecs.getField(b, Hp, "now")]).toEqual([11, 22]);
	});

	it("throws on a dead entity in dev", () => {
		const { ecs, Hp } = world();
		const e = ecs.spawn();
		ecs.despawn(e);
		expect(() => ecs.addComponent(e, Hp, { now: 1, max: 1 })).toThrow(/not alive|dead/i);
		expect(() => ecs.getField(e, Hp, "now")).toThrow();
	});
});

describe("templates", () => {
	it("spawns a sparse component from a template, with overrides", () => {
		const { ecs, Pos, Hp, Mark } = world();
		const t = ecs.template(Pos({ x: 1 }), Hp({ now: 5, max: 6 }), Mark);
		const a = ecs.spawn(t);
		const b = ecs.spawn(t, { max: 60, x: 2 });
		const many = ecs.spawnMany(t, 100, { now: 50 });
		expect([ecs.getField(a, Hp, "now"), ecs.getField(a, Hp, "max")]).toEqual([5, 6]);
		expect([ecs.getField(b, Hp, "now"), ecs.getField(b, Hp, "max")]).toEqual([5, 60]);
		expect(ecs.getField(b, Pos, "x")).toBe(2);
		for (const e of many) {
			expect(ecs.getField(e, Hp, "now")).toBe(50);
			expect(ecs.getField(e, Hp, "max")).toBe(6);
			expect(ecs.hasSparse(e, Mark)).toBe(true);
		}
		expect(ecs.getField(ecs.spawn(t), Hp, "max")).toBe(6);
	});

	it("spawns from a template with sparse components alone", () => {
		const { ecs, Hp } = world();
		const t = ecs.template(Hp({ now: 5 }));
		const e = ecs.spawn(t, { max: 1 });
		const [m] = ecs.spawnMany(t, 1);
		expect([ecs.getField(e, Hp, "now"), ecs.getField(e, Hp, "max")]).toEqual([5, 1]);
		expect(ecs.getField(m, Hp, "now")).toBe(5);
	});

	// contract: SPAWN-1
	it("refuses an unknown override and one that two components own", () => {
		const { ecs, Pos, Hp } = world();
		const Other = ecs.registerComponent({ x: "i32" }, { storage: "sparse" });
		const t = ecs.template(Pos({ x: 1 }), Hp, Other({ x: 3 }));
		expect(() => ecs.spawn(t, { nope: 1 } as never)).toThrow(/no field "nope"/);
		expect(() => ecs.spawn(t, { x: 1 })).toThrow(/ambiguous/);
	});

	it("fills a slot that a despawned entity left", () => {
		const { ecs, Pos, Hp } = world();
		const t = ecs.template(Pos, Hp({ now: 5 }));
		const a = ecs.spawn(t);
		ecs.setField(a, Hp, "max", 99);
		ecs.despawn(a);
		const b = ecs.spawn(t);
		expect(b).not.toBe(a);
		expect([ecs.getField(b, Hp, "now"), ecs.getField(b, Hp, "max")]).toEqual([5, 0]);
	});
});

describe("queries", () => {
	it("takes either kind in query, and and not", () => {
		const { ecs, Pos, Hp, Mark } = world();
		const a = ecs.spawnBundle(Pos, Hp);
		const b = ecs.spawnBundle(Pos, Hp, Mark);
		const c = ecs.spawnBundle(Pos);
		expect(collect(ecs.query(Pos, Hp))).toEqual([a, b]);
		expect(collect(ecs.query(Hp, Pos))).toEqual([a, b]);
		expect(collect(ecs.query(Pos).and(Hp, Mark))).toEqual([b]);
		expect(collect(ecs.query(Pos).not(Mark))).toEqual([a, c]);
		expect(collect(ecs.query(Pos, Hp).not(Mark))).toEqual([a]);
		expect(collect(ecs.query(Mark))).toEqual([b]);
	});

	it("gives one instance for one set of terms", () => {
		const { ecs, Pos, Hp, Mark } = world();
		expect(ecs.query(Pos, Hp)).toBe(ecs.query(Pos, Hp));
		expect(ecs.query(Pos, Hp)).toBe(ecs.query(Pos).and(Hp));
		expect(ecs.query(Pos).not(Hp, Mark)).toBe(ecs.query(Pos).not(Hp).not(Mark));
	});

	it("does not share a mask-only query with a sparse one", () => {
		const { ecs, Pos, Hp } = world();
		const sparse = ecs.query(Pos, Hp);
		const packed = ecs.query(Pos);
		expect(sparse).not.toBe(packed);
		expect(packed.defs).toEqual([Pos]);
		ecs.spawnBundle(Pos);
		expect(packed.entityCount).toBe(1);
	});

	it("refuses a column loop, and an or, optional or changed over a sparse component", () => {
		const { ecs, Pos, Hp } = world();
		expect(() => (ecs.query(Pos, Hp) as any).forEachColumns(() => {})).toThrow(/forEachEntity/);
		expect(() => ecs.query(Pos).or(Hp as any)).toThrow(/sparse/);
		expect(() => ecs.query(Pos).optional(Hp as any)).toThrow(/sparse/);
		expect(() => ecs.query(Pos).changed(Hp as any)).toThrow(/sparse/);
	});
});

describe("types", () => {
	it("refuses a column loop over a sparse term at compile time", () => {
		const { ecs, Pos, Hp } = world();
		const both = ecs.query(Pos, Hp);
		const typed = (): void => {
			// @ts-expect-error, a sparse component has no columns
			both.forEachColumns(() => {});
			// @ts-expect-error, a sparse component has no columns
			both.forEachArchetype(() => {});
			// @ts-expect-error, a sparse component has no columns
			both.some(() => true);
			// @ts-expect-error, a sparse component has no archetype to batch
			ecs.batchAddComponent(0 as never, Hp, { now: 1, max: 1 });
			// @ts-expect-error, "nope" is not a field
			ecs.getField(0 as EntityID, Hp, "nope");
			ecs.query(Pos).forEachColumns((cols) => void cols.read(Pos).x);
		};
		expect(typed).toBeTypeOf("function");
	});
});

describe("limits", () => {
	it("starts sparse ids where the mask ends", () => {
		expect(SPARSE_ID_BASE).toBe(STORE_DESCRIPTOR_COMPONENT_LIMIT);
	});

	it("holds an entity with sparse components alone", () => {
		const { ecs, Hp, Mark } = world();
		const e = ecs.spawnBundle(Hp({ now: 1 }), Mark);
		const f = ecs.spawnBundle(Mark);
		expect(collect(ecs.query(Hp))).toEqual([e]);
		expect(collect(ecs.query(Mark).not(Hp))).toEqual([f]);
	});

	it("adds eight items, past the composite key, with a sparse one among them", () => {
		const { ecs, Hp } = world();
		const defs = Array.from({ length: 8 }, () => ecs.registerComponent({ v: "i32" }));
		const e = ecs.spawn();
		ecs.addComponents(e, ...defs.map((d, i) => d({ v: i })), Hp({ now: 9 }));
		expect(defs.map((d) => ecs.getField(e, d, "v"))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(ecs.getField(e, Hp, "now")).toBe(9);
	});
});

describe("systems", () => {
	it("checks a sparse component against the same access lists", () => {
		const cases: [
			string,
			Partial<SystemConfig>,
			(c: SystemContext, e: EntityID, H: any) => void
		][] = [
			["reads", { reads: [] }, (c, e, H) => void c.getField(e, H, "now")],
			["writes", { reads: [] }, (c, e, H) => c.setField(e, H, "now", 1)],
			["writes", { reads: [] }, (c, e, H) => void c.cursor(H).at(e)],
			["writes", { reads: [] }, (c, e, H) => void c.addSparse(e, H, { now: 1, max: 1 })],
			["removes", { reads: [] }, (c, e, H) => void c.commands.remove(e, H)]
		];
		for (const [list, , body] of cases) {
			const bad = world();
			const e = bad.ecs.spawnBundle(bad.Hp);
			expect(() => runOnce(bad.ecs, { name: "s", fn: (ctx) => body(ctx, e, bad.Hp) })).toThrow(
				/system 's'.*sparse component 0.*did not declare/
			);
			const good = world();
			const g = good.ecs.spawnBundle(good.Hp);
			runOnce(good.ecs, { [list]: [good.Hp], fn: (ctx) => body(ctx, g, good.Hp) });
		}
	});

	it("refuses a ref over a sparse component from a system", () => {
		const ecs = new ECS();
		const Hp = ecs.registerComponent({ now: "f64" }, { storage: "sparse" });
		const e = ecs.spawn(ecs.template(Hp({ now: 1 })));
		const errors: string[] = [];
		const sys = ecs.registerSystem({
			reads: [Hp],
			writes: [Hp],
			fn(ctx) {
				// @ts-expect-error, a sparse component has no columns
				for (const make of [() => ctx.ref(Hp, e), () => ctx.refRead(Hp as never, e)])
					try {
						make();
					} catch (error) {
						errors.push((error as Error).message);
					}
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(0);
		expect(errors).toHaveLength(2);
		for (const message of errors) expect(message).toMatch(/no archetype columns/);
	});

	it("defers a sparse command to the flush and keeps call order", () => {
		const { ecs, Pos, Hp, Mark } = world();
		const e = ecs.spawnBundle(Pos);
		const f = ecs.spawnBundle(Pos, Mark);
		let during = true;
		let born: EntityID = e;
		runOnce(ecs, {
			writes: [Hp, Mark, Pos],
			removes: [Hp, Mark],
			fn(ctx) {
				ctx.commands.add(e, Hp, { now: 1, max: 1 });
				ctx.commands.add(e, Hp, { now: 2, max: 2 });
				during = ctx.hasSparse(e, Hp);
				ctx.commands.remove(f, Mark);
				ctx.commands.add(f, Mark);
				ctx.commands.add(e, Mark);
				ctx.commands.remove(e, Mark);
				born = ctx.commands.spawn(Pos({ x: 3 }), Hp({ now: 4 }));
			}
		});
		expect(during).toBe(false);
		expect(ecs.getField(e, Hp, "now")).toBe(2);
		expect(ecs.hasSparse(f, Mark)).toBe(true);
		expect(ecs.hasSparse(e, Mark)).toBe(false);
		expect(ecs.getField(born, Hp, "now")).toBe(4);
		expect(ecs.getField(born, Pos, "x")).toBe(3);
	});

	it("settles any order of deferred adds and removes as the last call says", () => {
		let seed = 7;
		const pick = (n: number): number => {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			return (seed >>> 16) % n;
		};
		const ecs = new ECS();
		const defs = [
			ecs.registerComponent({ v: "i32" }),
			ecs.registerComponent({ v: "i32" }),
			ecs.registerComponent({ v: "i32" }, { storage: "sparse" }),
			ecs.registerComponent({ v: "i32" }, { storage: "sparse" })
		];
		const ids = ecs.spawnMany(ecs.template(defs[0]({ v: 0 }), defs[2]({ v: 0 })), 12);
		const model = new Map<string, number>();
		for (const e of ids) model.set(`${e}:0`, 0).set(`${e}:2`, 0);
		const sys = ecs.registerSystem({
			reads: [],
			writes: defs,
			removes: defs,
			fn(ctx: SystemContext) {
				for (let i = 0; i < 60; i++) {
					const e = ids[pick(ids.length)];
					const d = pick(4);
					if (pick(2) === 0) {
						ctx.commands.remove(e, defs[d]);
						model.delete(`${e}:${d}`);
					} else {
						const v = pick(1000);
						ctx.commands.add(e, defs[d], { v });
						model.set(`${e}:${d}`, v);
					}
				}
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		for (let frame = 0; frame < 200; frame++) {
			ecs.update(0);
			for (const e of ids)
				for (let d = 0; d < 4; d++)
					expect(ecs.tryGetField(e, defs[d], "v")).toBe(model.get(`${e}:${d}`));
		}
	});

	it("drops a deferred sparse add for an entity that dies in the same phase", () => {
		const { ecs, Pos, Hp } = world();
		const e = ecs.spawnBundle(Pos);
		runOnce(ecs, {
			writes: [Hp],
			despawns: true,
			fn(ctx) {
				ctx.commands.despawn(e);
				ctx.commands.add(e, Hp, { now: 1, max: 1 });
			}
		});
		expect(ecs.isAlive(e)).toBe(false);
		const next = ecs.spawn();
		expect(ecs.hasSparse(next, Hp)).toBe(false);
	});

	it("settles a sparse command that an observer queues", () => {
		const ecs = ECS.create({ plugins: [observers()] });
		const Pos = ecs.registerComponent({ x: "f64" });
		const Mark = ecs.registerTag({ storage: "sparse" });
		ecs.observe(Pos, {
			access: { reads: [], writes: [Mark] },
			onAdd: (id: EntityID, ctx: SystemContext) => void ctx.commands.add(id, Mark)
		} as never);
		let e: EntityID | undefined;
		runOnce(ecs, {
			writes: [Pos],
			fn(ctx) {
				e = ctx.commands.spawn(Pos({ x: 1 }));
			}
		});
		expect(ecs.hasSparse(e!, Mark)).toBe(true);
	});

	// contract: DEFER-5
	it("applies an immediate sparse add at once", () => {
		const { ecs, Hp } = world();
		const e = ecs.spawn();
		let seen = 0;
		runOnce(ecs, {
			writes: [Hp],
			removes: [Hp],
			fn(ctx) {
				ctx.addSparse(e, Hp, { now: 8, max: 9 });
				seen = ctx.getField(e, Hp, "now") + ctx.getField(e, Hp, "max");
				ctx.removeSparse(e, Hp);
			}
		});
		expect(seen).toBe(17);
		expect(ecs.hasSparse(e, Hp)).toBe(false);
	});

	// contract: SPARSE-1
	it("does not plant an archetype for a sparse spawn or transition", () => {
		const { ecs, Pos, Hp, Tag, Mark } = world();
		const t = ecs.template(Pos, Hp);
		const s = ecs.registerSystem({
			reads: [],
			writes: [],
			spawns: [t, [Tag, Mark]],
			removes: [t],
			transitions: [{ whenHas: [Pos, Hp], add: [Mark, Tag], remove: [Hp] }],
			fn() {}
		});
		ecs.addSystems(SCHEDULE.UPDATE, s);
		ecs.startup();
		const e = ecs.spawnBundle(Pos, Tag, Hp, Mark);
		const packed = ecs.query(Pos, Tag);
		expect(packed.archetypeCount).toBe(1);
		expect(packed.archetypes[0].hasComponent(Pos.id)).toBe(true);
		expect(ecs.hasSparse(e, Mark)).toBe(true);
	});

	it("covers a sparse query term from reads", () => {
		const { ecs, Pos, Hp } = world();
		const cfg = { writes: [], queries: [[Pos, Hp]], fn() {} };
		expect(() => ecs.registerSystem({ reads: [Pos], ...cfg } as never)).toThrow(/queries/);
		expect(() => ecs.registerSystem({ reads: [Pos, Hp], ...cfg } as never)).not.toThrow();
	});
});

describe("around the core", () => {
	it("tracks the rows of a sparse component", () => {
		const { ecs, Hp } = world();
		ecs.trackRows(Hp);
		const e = ecs.spawnBundle(Hp);
		const seen: boolean[] = [];
		const s = ecs.registerSystem({
			reads: [Hp],
			writes: [],
			fn: (ctx) => void seen.push(ctx.sparseChanged(Hp, e))
		});
		ecs.addSystems(SCHEDULE.UPDATE, s);
		ecs.startup();
		ecs.update(0);
		ecs.setField(e, Hp, "now", 3);
		ecs.update(0);
		ecs.update(0);
		expect(seen.slice(1)).toEqual([true, false]);
	});

	it("restores a sparse component from a snapshot", () => {
		const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
		const Hp = ecs.registerComponent({ now: "i32" }, { storage: "sparse" });
		const e = ecs.spawnBundle(Hp({ now: 3 }));
		const bytes = ecs.snapshots.capture();
		const hash = ecs.snapshots.stateHash();
		ecs.setField(e, Hp, "now", 4);
		ecs.snapshots.restore(bytes);
		expect(ecs.getField(e, Hp, "now")).toBe(3);
		expect(ecs.snapshots.stateHash()).toBe(hash);
	});

	it("sets a sparse field from the host queue", () => {
		const { ecs, Hp } = world();
		const e = ecs.spawn();
		ecs.addComponent(e, Hp, { now: 1, max: 9 });
		const commands = installHostCommands(ecs);
		ecs.startup();
		commands.push({ kind: "set_field", eid: e, def: Hp, field: "now", value: 5 });
		ecs.update(0);
		expect(ecs.getField(e, Hp, "now")).toBe(5);
		ecs.removeComponent(e, Hp);
		commands.push({ kind: "set_field", eid: e, def: Hp, field: "now", value: 6 });
		ecs.update(0);
		expect(ecs.hasSparse(e, Hp)).toBe(false);
	});

	it("carries a sparse handle through a command log", () => {
		const { Pos, Hp } = world();
		const log = {
			startup: [],
			ticks: [
				[
					{ kind: "add_component", eid: 1, def: Hp, values: { now: 1, max: 2 } },
					{ kind: "remove_component", eid: 1, def: Pos }
				]
			]
		};
		const back = JSON.parse(
			serializeCommandLog(deserializeCommandLog(serializeCommandLog(log as never)))
		);
		expect(back.ticks[0][0].def).toEqual({ __component_def: 128 });
		expect(back.ticks[0][1].def).toEqual({ __component_def: 0 });
	});
});
