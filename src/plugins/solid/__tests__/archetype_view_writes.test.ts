/**
 * An archetype view reports each write that comes after its last publish,
 * whatever wrote it. The effects need the client build of solid-js, which the
 * `node` condition doesn't pick.
 */
import { createEffect, createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { ECS, SCHEDULE, type SystemContext } from "../../../index";
import { observers } from "../../observers";
import { snapshots } from "../../snapshots";
import { solid } from "../index";

vi.mock("solid-js", () => import("solid-js/dist/solid.js" as string));

const STEP = 1 / 60;

function build(order: "solid first" | "observers first" = "observers first") {
	const plugins =
		order === "observers first"
			? ([snapshots(), observers(), solid()] as const)
			: ([snapshots(), solid(), observers()] as const);
	const ecs = ECS.create({
		plugins: plugins as unknown as readonly [
			ReturnType<typeof snapshots>,
			ReturnType<typeof observers>,
			ReturnType<typeof solid>
		]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const e = ecs.spawn(ecs.template(P({ x: 1 }), Q({ x: 1 })));
	let body: ((ctx: SystemContext) => void) | null = null;
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const now = body;
				body = null;
				now?.(ctx);
			}
		})
	);
	ecs.startup();
	ecs.update(STEP);
	const run = (fn: (ctx: SystemContext) => void) => {
		body = fn;
		ecs.update(STEP);
	};
	const frames = (n: number) => {
		for (let i = 0; i < n; i++) ecs.update(STEP);
	};
	/** A view of `x`, with the number of rows it projected. */
	const view = (def: typeof P, granularity: "entity" | "archetype") => {
		const got = { projected: 0 };
		const cells = ecs.solid.component(
			def,
			(row) => {
				got.projected++;
				return row.field("x");
			},
			{ granularity }
		);
		return Object.assign(got, { x: () => cells.cell(e)() });
	};
	return { ecs, P, Q, e, run, frames, view };
}

/** A quiet world must not publish. */
function expectQuiet(w: ReturnType<typeof build>, v: { projected: number }) {
	w.frames(2);
	const settled = v.projected;
	w.frames(4);
	expect(v.projected).toBe(settled);
}

describe("an archetype view", () => {
	// contract: SOLID-4
	it("publishes what a command of onSet wrote one time", () => {
		const w = build();
		const v = w.view(w.P, "archetype");
		w.ecs.observe(w.Q, {
			granularity: "entity",
			access: { reads: [w.Q], writes: [w.P] },
			onSet: (id, ctx) => void ctx.commands.add(id, w.P, { x: 9 })
		});
		w.frames(2);
		w.ecs.setField(w.e, w.Q, "x", 2);
		w.frames(1);
		expect(v.x()).toBe(9);
		const { projected } = v;
		w.frames(2);
		expect(v.projected).toBe(projected);
	});

	// contract: PHASE-8
	it("that a system makes brings no write of its own back to that system", () => {
		const w = build();
		const changed = w.ecs.query(w.P).changed(w.P);
		const heard: boolean[] = [];
		const run = (act: (ctx: SystemContext) => void) =>
			w.run((ctx) => {
				let seen = false;
				changed.forEachArchetype(() => void (seen = true));
				heard.push(seen);
				act(ctx);
			});
		run((ctx) => {
			w.view(w.P, "archetype");
			ctx.setField(w.e, w.P, "x", 7);
		});
		run(() => {});
		w.ecs.setField(w.e, w.P, "x", 8);
		run(() => {});
		expect(heard).toEqual([false, false, true]);
	});
});

describe("SAFE-69 a view reports each write after its last publish", () => {
	for (const granularity of ["entity", "archetype"] as const) {
		describe(`${granularity} granularity`, () => {
			// contract: SOLID-4
			it("a host write right after the view is made", () => {
				const w = build();
				const v = w.view(w.P, granularity);
				w.ecs.setField(w.e, w.P, "x", 7);
				w.frames(1);
				expect(v.x()).toBe(7);
				w.ecs.setField(w.e, w.P, "x", 8);
				w.frames(1);
				expect(v.x()).toBe(8);
				expectQuiet(w, v);
			});

			// contract: SOLID-3
			it("wakes no reader when the value stays the same", () => {
				const w = build();
				const v = w.view(w.P, granularity);
				const seen: unknown[] = [];
				createRoot(() => createEffect(() => void seen.push(v.x())));
				const shown = seen.length;
				const { projected } = v;
				w.ecs.setField(w.e, w.P, "x", 1);
				w.frames(1);
				expect(v.projected).toBeGreaterThan(projected);
				expect(seen.length).toBe(shown);
				w.ecs.setField(w.e, w.P, "x", 2);
				w.frames(1);
				expect(seen.at(-1)).toBe(2);
			});

			it("a write in the system that made the view, after it made it", () => {
				const w = build();
				let v!: ReturnType<typeof w.view>;
				w.run((ctx) => {
					v = w.view(w.P, granularity);
					ctx.setField(w.e, w.P, "x", 7);
				});
				w.frames(1);
				expect(v.x()).toBe(7);
				expectQuiet(w, v);
			});

			it("a write in an effect", () => {
				const w = build();
				const p = w.view(w.P, granularity);
				const q = w.view(w.Q, granularity);
				createRoot(() => createEffect(() => w.ecs.setField(w.e, w.Q, "x", p.x()!)));
				w.frames(1);
				w.run((ctx) => void ctx.setField(w.e, w.P, "x", 42));
				w.frames(1);
				expect(q.x()).toBe(42);
				expectQuiet(w, q);
			});

			// contract: SOLID-4
			it("a write in an effect to the component that woke it", () => {
				const w = build();
				const v = w.view(w.P, granularity);
				createRoot(() => createEffect(() => void (v.x()! > 5 && w.ecs.setField(w.e, w.P, "x", 5))));
				w.run((ctx) => void ctx.setField(w.e, w.P, "x", 9));
				w.frames(1);
				expect([v.x(), w.ecs.getField(w.e, w.P, "x")]).toEqual([5, 5]);
				expectQuiet(w, v);
			});

			for (const order of ["solid first", "observers first"] as const) {
				it(`a write in an onSet observer, ${order}`, () => {
					const w = build(order);
					w.ecs.observe(w.P, {
						access: { reads: [w.P], writes: [w.Q] },
						granularity: "entity",
						onSet: (id, ctx) => void ctx.setField(id, w.Q, "x", ctx.getField(id, w.P, "x"))
					});
					const q = w.view(w.Q, granularity);
					w.frames(1);
					w.run((ctx) => void ctx.setField(w.e, w.P, "x", 42));
					w.frames(1);
					expect(q.x()).toBe(42);
					expectQuiet(w, q);
				});

				it(`an archetype observer that writes what it and the view watch, ${order}`, () => {
					const w = build(order);
					w.ecs.observe(w.P, {
						access: { reads: [w.P], writes: [w.P] },
						onSet: (_, ctx) =>
							void ctx.setField(w.e, w.P, "x", Math.min(5, ctx.getField(w.e, w.P, "x")))
					});
					const v = w.view(w.P, granularity);
					w.frames(1);
					w.run((ctx) => void ctx.setField(w.e, w.P, "x", 42));
					w.frames(1);
					expect(v.x()).toBe(5);
					expectQuiet(w, v);
				});
			}

			it("an effect's write reaches an archetype observer that already looked", () => {
				const w = build("observers first");
				const heard: number[] = [];
				w.ecs.observe(w.Q, {
					access: { reads: [w.Q] },
					onSet: (_, ctx) => void heard.push(ctx.getField(w.e, w.Q, "x"))
				});
				const p = w.view(w.P, granularity);
				createRoot(() => createEffect(() => w.ecs.setField(w.e, w.Q, "x", p.x()!)));
				w.frames(2);
				heard.length = 0;
				w.run((ctx) => void ctx.setField(w.e, w.P, "x", 42));
				w.frames(3);
				expect(heard).toEqual([42]);
			});

			it("a host write after a settle hook threw", () => {
				const w = build("solid first");
				const v = w.view(w.P, granularity);
				let fail = false;
				w.ecs.observe(w.Q, {
					access: { reads: [w.Q] },
					onSet: () => {
						if (fail) throw new Error("boom");
					}
				});
				w.frames(2);
				fail = true;
				expect(() => w.run((ctx) => void ctx.setField(w.e, w.Q, "x", 2))).toThrow("boom");
				fail = false;
				w.ecs.setField(w.e, w.P, "x", 9);
				w.frames(1);
				expect(v.x()).toBe(9);
				expectQuiet(w, v);
			});
		});
	}
});
