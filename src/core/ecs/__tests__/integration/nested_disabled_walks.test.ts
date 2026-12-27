import { describe, expect, it } from "vitest";
import { observers } from "../../../../plugins/observers";
import type { ComponentDef } from "../../component";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";
import { SCHEDULE } from "../../phase";
import type { Query } from "../../query";
import type { SystemContext } from "../../system_context";

type Defs = readonly [ComponentDef<{ x: "f64" }>];
type Walk = (query: Query<Defs>, body: (rows: number) => void) => void;

const WALKS: Record<string, Walk> = {
	forEachArchetype: (q, body) => q.forEachArchetype((arch) => body(arch.entityCount)),
	forEachColumns: (q, body) => q.forEachColumns((_, count) => body(count)),
	some: (q, body) => {
		q.some((arch) => {
			body(arch.entityCount);
			return false;
		});
	},
	"changed().forEachArchetype": (q, body) =>
		q.changed(q.defs[0]).forEachArchetype((arch) => body(arch.entityCount)),
	"changed().forEachColumns": (q, body) =>
		q.changed(q.defs[0]).forEachColumns((_, count) => body(count))
};
const NAMES = Object.keys(WALKS);

function rows(walk: Walk, query: Query<Defs>): number {
	let n = 0;
	walk(query, (count) => {
		n += count;
	});
	return n;
}

function world() {
	const ecs = ECS.create({ plugins: [observers()] });
	const register = () => ecs.registerComponent({ x: "f64" });
	const [Pos, Vel, Other] = [register(), register(), register()];
	const Mark = ecs.registerTag();
	const spawn = (def: typeof Pos): EntityID => ecs.spawnBundle(def({ x: 1 }));
	for (const def of [Pos, Vel]) {
		spawn(def);
		ecs.disable(spawn(def));
	}
	const loose = spawn(Other);
	const pos = ecs.query(Pos);
	const vel = ecs.query(Vel);
	return { ecs, Pos, Vel, Mark, loose, pos, vel, posAll: pos.includeDisabled() };
}

describe("a walk of one query inside a walk of another", () => {
	it.each(NAMES)("control: %s alone counts what its own query matches", (name) => {
		const { pos, posAll } = world();
		expect(rows(WALKS[name], pos)).toBe(1);
		expect(rows(WALKS[name], posAll)).toBe(2);
	});

	describe.each(NAMES)("inside an includeDisabled %s", (outer) => {
		it.each(NAMES)("a default %s skips the disabled rows, in this world and another", (inner) => {
			const here = world();
			const there = world();
			const seen: number[][] = [];
			WALKS[outer](here.posAll, () => {
				seen.push([
					rows(WALKS[inner], here.vel),
					rows(WALKS[inner], here.pos),
					rows(WALKS[inner], there.vel),
					rows(WALKS[inner], here.vel.includeDisabled())
				]);
			});
			expect(seen).toEqual([[1, 1, 1, 2]]);
		});
	});

	describe.each(NAMES)("inside a default %s", (outer) => {
		it.each(NAMES)("an includeDisabled %s spans the disabled rows", (inner) => {
			const { pos, posAll } = world();
			const seen: number[][] = [];
			WALKS[outer](pos, () => {
				seen.push([rows(WALKS[inner], posAll), rows(WALKS[inner], pos)]);
			});
			expect(seen).toEqual([[2, 1]]);
		});
	});

	// contract: ROW-3
	it("keeps each callback's count when both walks give the same archetype", () => {
		const { pos, posAll } = world();
		const seen: number[] = [];
		posAll.forEachArchetype((outer) => {
			seen.push(outer.entityCount);
			pos.forEachArchetype((inner) => seen.push(inner.entityCount, outer.entityCount));
			seen.push(outer.entityCount);
		});
		pos.forEachArchetype((outer) => {
			seen.push(outer.entityCount);
			posAll.forEachArchetype((inner) => seen.push(inner.entityCount, outer.entityCount));
			seen.push(outer.entityCount);
		});
		expect(seen).toEqual([2, 1, 2, 2, 1, 2, 1, 1]);
	});

	it("keeps the counts through three levels", () => {
		const { pos, posAll, vel } = world();
		const seen: number[] = [];
		posAll.forEachArchetype((a) => {
			vel.forEachArchetype((b) => {
				posAll.some((c) => {
					pos.forEachColumns((_, count) => seen.push(count));
					seen.push(c.entityCount);
					return true;
				});
				seen.push(b.entityCount);
			});
			seen.push(a.entityCount);
		});
		expect(seen).toEqual([1, 2, 1, 2]);
	});

	it.each(NAMES)("keeps the counts after a %s callback throws", (name) => {
		const { pos, posAll } = world();
		const boom = (): never => {
			throw new Error("boom");
		};
		const seen: number[] = [];
		posAll.forEachArchetype((arch) => {
			expect(() => WALKS[name](pos, boom)).toThrow("boom");
			seen.push(arch.entityCount, rows(WALKS[name], pos));
			expect(() => WALKS[name](posAll, boom)).toThrow("boom");
			seen.push(arch.entityCount, rows(WALKS[name], pos));
		});
		expect(() => WALKS[name](posAll, boom)).toThrow("boom");
		seen.push(rows(WALKS[name], pos), rows(WALKS[name], posAll));
		expect(seen).toEqual([2, 1, 2, 1, 1, 2]);
	});

	it("keeps the counts after an early exit", () => {
		const { pos, posAll } = world();
		const seen: number[] = [];
		posAll.some((arch) => {
			pos.some((inner) => seen.push(inner.entityCount) > 0);
			seen.push(arch.entityCount);
			return true;
		});
		seen.push(rows(WALKS.forEachArchetype, pos));
		expect(seen).toEqual([1, 2, 1]);
	});

	it("gives an observer that runs inside the walk its own count", () => {
		const { ecs, Pos, Vel, Mark, loose, posAll, vel } = world();
		const seen: number[] = [];
		ecs.observe(Mark, {
			onAdd: () => {
				seen.push(rows(WALKS.forEachColumns, vel));
			},
			access: { reads: [Vel], writes: [] }
		});
		const fn = (ctx: SystemContext) => {
			posAll.forEachArchetype((arch) => {
				ctx.commands.add(loose, Mark);
				ctx.flush();
				seen.push(arch.entityCount);
			});
		};
		const system = ecs.registerSystem({ reads: [Pos], writes: [], exclusive: true, fn });
		ecs.addSystems(SCHEDULE.UPDATE, system);
		ecs.startup();
		ecs.update(1);
		expect(seen).toEqual([1, 2]);
	});

	it("gives a system of another world its own count", () => {
		const here = world();
		const there = world();
		const seen: number[] = [];
		const fn = () => {
			seen.push(rows(WALKS.forEachArchetype, there.vel));
		};
		there.ecs.addSystems(
			SCHEDULE.UPDATE,
			there.ecs.registerSystem({ reads: [there.Vel], writes: [], fn })
		);
		there.ecs.startup();
		here.posAll.forEachArchetype(() => there.ecs.update(1));
		expect(seen).toEqual([1]);
	});

	it("control: the readers of a query never see the walk around them", () => {
		const { pos, posAll } = world();
		const seen: unknown[] = [];
		posAll.forEachArchetype(() => {
			let ids = 0;
			pos.forEachEntity(() => ids++);
			seen.push(pos.entityCount, posAll.entityCount, pos.singleEntity() === pos.firstEntity(), ids);
		});
		expect(seen).toEqual([1, 2, true, 1]);
	});

	it("control: an includeDisabled archetype reads every row it counts", () => {
		const { ecs, Pos, Vel, posAll } = world();
		const seen: unknown[] = [];
		posAll.optional(Vel).forEachArchetype((arch) => {
			const x = arch.getColumnRead(Pos, "x");
			const [same] = arch.getColumnsRead(Pos, "x");
			for (let i = 0; i < arch.entityCount; i++) {
				const e = arch.entityIds[i];
				seen.push([ecs.entityIdAtRow(arch.id, i) === e, ecs.isDisabled(e), x[i], same[i]]);
			}
			seen.push([arch.totalCount, arch.disabledCount]);
			seen.push([arch.hasComponent(Pos.id), arch.hasComponent(Vel.id)]);
			seen.push(arch.getOptionalColumnRead(Vel, "x"));
		});
		expect(seen).toEqual([
			[true, false, 1, 1],
			[true, true, 1, 1],
			[2, 1],
			[true, false],
			undefined
		]);
	});

	describe.each<[string, (q: Query<Defs>) => Pick<Query<Defs>, "forEachColumns">]>([
		["forEachColumns", (q) => q],
		["changed().forEachColumns", (q) => q.changed(q.defs[0])]
	])("cols.arch in %s", (_, form) => {
		it("control: counts the enabled rows in a default walk", () => {
			const { pos } = world();
			const seen: number[][] = [];
			form(pos).forEachColumns((cols, n) => seen.push([n, cols.arch.entityCount]));
			expect(seen).toEqual([[1, 1]]);
		});

		it("counts every row in an includeDisabled walk, also after an inner default walk", () => {
			const { pos, posAll } = world();
			const seen: number[][] = [];
			form(posAll).forEachColumns((outer, n) => {
				seen.push([n, outer.arch.entityCount]);
				form(pos).forEachColumns((inner, m) => {
					seen.push([m, inner.arch.entityCount, outer.arch.entityCount]);
				});
				seen.push([n, outer.arch.entityCount]);
			});
			expect(seen).toEqual([
				[2, 2],
				[1, 1, 2],
				[2, 2]
			]);
		});

		it("keeps the default count around an inner includeDisabled walk", () => {
			const { pos, posAll } = world();
			const seen: number[][] = [];
			form(pos).forEachColumns((outer, n) => {
				form(posAll).forEachColumns((inner, m) => {
					seen.push([m, inner.arch.entityCount, outer.arch.entityCount]);
				});
				seen.push([n, outer.arch.entityCount]);
			});
			expect(seen).toEqual([
				[2, 2, 1],
				[1, 1]
			]);
		});

		// contract: ROW-3
		it("control: has every member that a default walk gives", () => {
			const { pos, posAll } = world();
			const read = (q: Query<Defs>) => {
				const out: Record<string, unknown> = {};
				form(q).forEachColumns(({ arch }) => {
					const names = [
						...Object.keys(pos.archetypes[0]),
						...Object.getOwnPropertyNames(Object.getPrototypeOf(pos.archetypes[0]))
					].filter((name) => name !== "constructor" && name !== "entityCount" && name[0] !== "_");
					for (const name of names) {
						const value = (arch as unknown as Record<string, unknown>)[name];
						out[name] = typeof value === "function" ? "function" : value;
					}
				});
				return out;
			};
			const plain = read(pos);
			expect(Object.keys(plain)).toContain("changedTick");
			expect(read(posAll)).toEqual(plain);
		});

		// contract: ROW-3
		it("control: writes and stamps the real archetype", () => {
			const { ecs, Pos, pos, posAll } = world();
			ecs.trackRows(Pos);
			form(posAll).forEachColumns((cols, n) => {
				cols.tick = 7;
				cols.mut(Pos).x.fill(5, 0, n);
				cols.ticksMut(Pos).fill(9, 0, n);
				expect(cols.arch.changedTick[Pos.id]).toBe(7);
				expect([...cols.arch.rowTicks[Pos.id]!.subarray(0, n)]).toEqual([9, 9]);
				expect(Array.from(cols.ticksRead(Pos)).slice(0, n)).toEqual([9, 9]);
				cols.arch.getColumnMut(Pos, "x", 11)[0] = 6;
			});
			const real = pos.nonEmptyArchs()[0];
			expect(real.changedTick[Pos.id]).toBe(11);
			expect(Array.from(real.getColumnRead(Pos, "x")).slice(0, 2)).toEqual([6, 5]);
		});
	});

	// contract: ROW-3
	it("gives the archetypes of a query its own count, inside and outside a walk", () => {
		const { pos, posAll } = world();
		const counts = () => [pos, posAll].map((q) => q.archetypes[0].entityCount);
		const seen = [counts()];
		posAll.forEachArchetype(() => seen.push(counts()));
		pos.forEachArchetype(() => seen.push(counts()));
		expect(seen).toEqual([
			[1, 2],
			[1, 2],
			[1, 2]
		]);
	});

	// contract: ROW-3
	it("every walk with includeDisabled gives a view that counts the disabled rows", () => {
		const { Pos, posAll } = world();
		const counts: number[] = [];
		const see = (arch: { readonly entityCount: number }) => void counts.push(arch.entityCount);
		posAll.forEachArchetype(see);
		posAll.forEachColumns((cols) => see(cols.arch));
		posAll.some((arch) => (see(arch), false));
		posAll.changed(Pos).forEachArchetype(see);
		posAll.changed(Pos).forEachColumns((cols) => see(cols.arch));
		expect(counts).toEqual([2, 2, 2, 2, 2]);
	});
});
