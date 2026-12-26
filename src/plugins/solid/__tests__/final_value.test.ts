/** SAFE-148 and SAFE-151: a view shows the end of the update, and follows a frame that is put back. */

import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../index";
import { observers } from "../../observers";
import { snapshots } from "../../snapshots";
import { solid } from "../index";

const GRAINS = ["entity", "archetype"] as const;
type Grain = (typeof GRAINS)[number];
const WATCHERS = ["none", ...GRAINS] as const;
const ORDERS = ["solid first", "observers first"] as const;

function makeWorld(order: (typeof ORDERS)[number], watcher: (typeof WATCHERS)[number]) {
	let failSettle = false;
	const late = {
		name: "late",
		install(host: { onSettle(fn: () => void): void }) {
			host.onSettle(() => {
				if (failSettle) throw new Error("late");
			});
			return {};
		}
	};
	const options = { memory: { maxBytes: 4 << 20 } };
	const ecs = (
		order === "solid first"
			? ECS.create({ ...options, plugins: [snapshots(), solid(), observers(), late] })
			: ECS.create({ ...options, plugins: [snapshots(), observers(), late, solid()] })
	) as ReturnType<typeof typed>;
	const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
	const Q = ecs.registerComponent({ v: "f64" }, { name: "Q" });
	const ids = [1, 2, 3].map((x) => ecs.spawnBundle(P({ x })));
	const source = ecs.spawnBundle(Q({ v: 0 }));
	const state = {
		body: undefined as ((ctx: SystemContext) => void) | undefined,
		onP: undefined as ((ctx: SystemContext) => void) | undefined,
		onQ: undefined as ((ctx: SystemContext) => void) | undefined
	};
	let heard: EntityID[] = [];
	const access = { reads: [P, Q], writes: [P], adds: [P], removes: [P], despawns: true };
	if (watcher === "entity")
		ecs.observe(P, {
			granularity: "entity",
			access,
			onSet: (e, ctx) => {
				heard.push(e);
				state.onP?.(ctx);
			}
		});
	if (watcher === "archetype")
		ecs.observe(P, {
			granularity: "archetype",
			access,
			onSet: (arch, ctx) => {
				for (let i = 0; i < arch.entityCount; i++) heard.push(arch.entityIds[i]);
				state.onP?.(ctx);
			}
		});
	ecs.observe(Q, { granularity: "entity", access, onSet: (_e, ctx) => state.onQ?.(ctx) });
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => state.body?.(ctx) })
	);
	const projected: EntityID[] = [];
	const open = (grain: Grain, seedExisting = true) => {
		const view = ecs.solid.component(
			P,
			(row) => {
				projected.push(row.eid);
				return row.field("x");
			},
			{ granularity: grain, seedExisting }
		);
		const one = ecs.solid.singleton(P, ids[0], ["x"], { seedExisting });
		return {
			cells: () => ids.map((e) => view.cell(e)()),
			keys: () => [...view.keys()].sort((a, b) => a - b),
			one: () => one.value.x,
			dispose: () => {
				view.dispose();
				one.dispose();
			}
		};
	};
	const world = () =>
		ids.map((e) =>
			ecs.isAlive(e) && ecs.hasComponent(e, P) ? ecs.getField(e, P, "x") : undefined
		);
	const update = () => {
		heard = [];
		projected.length = 0;
		ecs.update(0);
		return heard.sort((a, b) => a - b);
	};
	const undo = (body: (ctx: SystemContext) => void, atSettle: boolean) => {
		failSettle = atSettle;
		state.body = (ctx) => {
			body(ctx);
			if (!atSettle) throw new Error("late");
		};
		expect(() => ecs.transact(0)).toThrow("late");
		failSettle = false;
		state.body = undefined;
	};
	return {
		ecs,
		P,
		Q,
		ids,
		source,
		state,
		open,
		world,
		update,
		undo,
		projected,
		fail: (on: boolean) => (failSettle = on)
	};
}
declare function typed(): ReturnType<
	typeof ECS.create<
		[ReturnType<typeof snapshots>, ReturnType<typeof solid>, ReturnType<typeof observers>]
	>
>;
type World = ReturnType<typeof makeWorld>;

const WRITES: Record<string, (w: World, ctx: SystemContext) => void> = {
	setField: (w, ctx) => ctx.setField(w.ids[0], w.P, "x", 50),
	updateField: (w, ctx) => void ctx.updateField(w.ids[0], w.P, "x", (x) => x + 49),
	"cols.ticksMut": (w, ctx) =>
		w.ecs.query(w.P).forEachColumns((cols) => {
			cols.mut(w.P).x[0] = 50;
			cols.ticksMut(w.P)[0] = ctx.changeTick;
		}),
	despawn: (w, ctx) => {
		ctx.commands.despawn(w.ids[0]);
		ctx.flush();
	},
	"remove and add": (w, ctx) => {
		ctx.commands.remove(w.ids[0], w.P);
		ctx.flush();
		ctx.commands.add(w.ids[0], w.P, { x: 50 });
		ctx.flush();
	}
};

describe.each(ORDERS)("V1, %s", (order) => {
	describe.each(WATCHERS)("an onSet observer on the component: %s", (watcher) => {
		describe.each(GRAINS)("the %s view", (grain) => {
			// contract: CHANGE-9
			it.each(Object.keys(WRITES))("shows a %s of a later observer", (name) => {
				const w = makeWorld(order, watcher);
				w.ecs.startup();
				w.update();
				const view = w.open(grain);
				w.update();
				w.ecs.setField(w.source, w.Q, "v", 1);
				w.ecs.setField(w.ids[1], w.P, "x", 20);
				w.state.onQ = (ctx) => WRITES[name](w, ctx);
				w.update();
				w.state.onQ = undefined;
				expect(w.world()[0]).toBe(name === "despawn" ? undefined : 50);
				expect(view.cells()).toEqual(w.world());
				expect(view.one()).toBe(name === "despawn" ? 0 : 50);
				w.update();
				expect(w.projected).toEqual([]);
				expect(view.cells()).toEqual(w.world());
			});

			it("control: publishes nothing in an update without a change", () => {
				const w = makeWorld(order, watcher);
				w.ecs.startup();
				w.update();
				w.open(grain);
				for (let i = 0; i < 3; i++) {
					w.update();
					expect(w.projected).toEqual([]);
				}
				w.ecs.setField(w.ids[2], w.P, "x", 30);
				w.update();
				expect(w.projected).toEqual(grain === "entity" ? [w.ids[2]] : w.ids);
				w.update();
				expect(w.projected).toEqual([]);
			});
		});
	});

	describe.each(GRAINS)("an observer of the %s grain that writes its own component", (watcher) => {
		// contract: SOLID-1
		it.each(GRAINS)("the %s view shows the value", (grain) => {
			const w = makeWorld(order, watcher);
			w.ecs.startup();
			w.update();
			const view = w.open(grain);
			w.update();
			w.ecs.setField(w.ids[1], w.P, "x", 20);
			w.state.onP = (ctx) => ctx.setField(w.ids[0], w.P, "x", 50);
			w.update();
			w.state.onP = undefined;
			expect(view.cells()).toEqual([50, 20, 3]);
			expect(view.one()).toBe(50);
		});

		// contract: CHANGE-9
		it("hears the same with and without views", () => {
			const run = (views: boolean) => {
				const w = makeWorld(order, watcher);
				w.ecs.startup();
				w.update();
				if (views) for (const grain of GRAINS) w.open(grain);
				w.update();
				w.ecs.setField(w.ids[1], w.P, "x", 20);
				w.state.onP = (ctx) => ctx.setField(w.ids[0], w.P, "x", 50);
				const heard = [w.update()];
				w.state.onP = undefined;
				w.ecs.setField(w.source, w.Q, "v", 1);
				w.state.onQ = (ctx) => ctx.setField(w.ids[2], w.P, "x", 60);
				heard.push(w.update());
				w.state.onQ = undefined;
				heard.push(w.update(), w.update());
				return heard;
			};
			expect(run(true)).toEqual(run(false));
		});
	});

	it.each([1e6, 2 ** 32 - 50])("the views follow the world from the change tick %s on", (start) => {
		const w = makeWorld(order, "entity");
		w.ecs.startup();
		w.update();
		const views = GRAINS.map((grain) => w.open(grain));
		(w.ecs as never as { _store: { changeTick: number } })._store.changeTick = start;
		for (let i = 0; i < 40; i++) {
			w.ecs.setField(w.ids[0], w.P, "x", i);
			w.update();
			for (const view of views) expect([view.cells()[0], view.one()]).toEqual([i, i]);
		}
	});

	// contract: SOLID-1
	it.each(GRAINS)("the %s view shows an update that an observer ended with an error", (grain) => {
		const w = makeWorld(order, "entity");
		w.ecs.startup();
		w.update();
		const view = w.open(grain);
		w.ecs.setField(w.source, w.Q, "v", 1);
		w.state.onQ = (ctx) => {
			ctx.setField(w.ids[0], w.P, "x", 50);
			throw new Error("planned");
		};
		expect(() => w.update()).toThrow("planned");
		expect(view.cells()).toEqual([50, 2, 3]);
	});
});

describe.each(ORDERS)("V2, %s", (order) => {
	describe.each(WATCHERS)("an onSet observer on the component: %s", (watcher) => {
		describe.each(GRAINS)("a %s view that is made in a frame that is put back", (grain) => {
			describe.each([false, true])("which ends after the views published: %s", (atSettle) => {
				// contract: SOLID-8
				it.each([false, true])("follows the world, the component tracked before: %s", (tracked) => {
					const w = makeWorld(order, watcher);
					if (tracked) w.ecs.trackRows(w.P);
					w.ecs.startup();
					w.update();
					w.ecs.setField(w.ids[2], w.P, "x", 33);
					let view!: ReturnType<World["open"]>;
					w.undo((ctx) => {
						ctx.setField(w.ids[0], w.P, "x", 100);
						ctx.commands.despawn(w.ids[1]);
						ctx.commands.spawn(w.P({ x: 4 }));
						ctx.flush();
						view = w.open(grain);
						ctx.setField(w.ids[2], w.P, "x", 300);
					}, atSettle);
					expect(w.world()).toEqual([1, 2, 33]);
					expect(view.cells()).toEqual([1, 2, 33]);
					expect(view.keys()).toEqual(w.ids);
					expect(view.one()).toBe(1);
					w.ecs.setField(w.ids[0], w.P, "x", 10);
					w.ecs.setField(w.ids[2], w.P, "x", 30);
					w.update();
					expect(view.cells()).toEqual([10, 2, 30]);
					expect(view.one()).toBe(10);
					w.update();
					expect(w.projected).toEqual([]);
				});
			});
		});
	});

	// contract: SOLID-8
	it.each(GRAINS)("a %s view without a seed stays empty", (grain) => {
		const w = makeWorld(order, "none");
		w.ecs.startup();
		w.update();
		let view!: ReturnType<World["open"]>;
		w.undo(() => (view = w.open(grain, false)), false);
		expect([view.keys(), view.one()]).toEqual([[], 0]);
	});

	it.each(GRAINS)("control: a %s view from before the frame follows the world", (grain) => {
		const w = makeWorld(order, "entity");
		w.ecs.startup();
		w.update();
		const view = w.open(grain);
		for (const atSettle of [false, true]) {
			w.undo((ctx) => ctx.setField(w.ids[0], w.P, "x", 100), atSettle);
			expect(view.cells()).toEqual([1, 2, 3]);
		}
		w.ecs.setField(w.ids[0], w.P, "x", 10);
		w.update();
		expect([view.cells(), view.one()]).toEqual([[10, 2, 3], 10]);
	});

	it("an onSet observer that is made in the frame hears the next write", () => {
		const w = makeWorld(order, "none");
		w.ecs.trackRows(w.P);
		w.ecs.startup();
		w.update();
		w.ecs.setField(w.ids[0], w.P, "x", 5);
		const heard: EntityID[] = [];
		w.undo(() => {
			w.ecs.observe(w.P, {
				granularity: "entity",
				access: { reads: [w.P] },
				onSet: (e) => void heard.push(e)
			});
		}, false);
		w.ecs.setField(w.ids[0], w.P, "x", 6);
		w.update();
		expect(heard).toEqual([w.ids[0]]);
	});
});
