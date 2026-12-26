import { createEffect, createMemo, createRoot, createSignal, onCleanup } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../index";
import { Store } from "../../../core/ecs/store";
import { solid } from "../index";

// The dev build also warns about a clean-up with no owner.
vi.mock("solid-js", () => import("solid-js/dist/dev.js" as string));

const KINDS = ["component", "fields", "singleton"] as const;
type Kind = (typeof KINDS)[number];

function makeWorld() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [solid()] });
	const Health = ecs.registerComponent({ hp: "i32" }, { name: "Health" });
	const Other = ecs.registerComponent({ hp: "i32" }, { name: "Other" });
	const e = ecs.spawnBundle(Health({ hp: 1 }), Other({ hp: 1 }));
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
	const run = (fn: (ctx: SystemContext) => void) => {
		body = fn;
		ecs.update(0);
	};
	const write = (hp: number) =>
		run((ctx) => {
			ctx.setField(e, Health, "hp", hp);
			ctx.setField(e, Other, "hp", hp);
		});
	const open = (kind: Kind) => {
		if (kind === "singleton") {
			const view = ecs.solid.singleton(Health, e, ["hp"]);
			return { hp: () => view.value.hp, dispose: () => view.dispose() };
		}
		if (kind === "fields") {
			const view = ecs.solid.fields(Health, ["hp"]);
			return { hp: () => view.cell(e)()?.hp, dispose: () => view.dispose() };
		}
		const view = ecs.solid.component(Health, (row) => row.field("hp"));
		return { hp: () => view.cell(e)(), dispose: () => view.dispose() };
	};
	return { ecs, Health, Other, e, run, write, open };
}

/** What the plugin asks of the store for `def`, call by call. */
function asks(cid: number) {
	const spy = vi.spyOn(Store.prototype, "configureObservation");
	return () => spy.mock.calls.filter((call) => call[1] === cid).map((call) => call[2]);
}

const OFF = { add: false, remove: false, disable: false, enable: false, set: false };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SAFE-107 a view ends with its owner", () => {
	for (const kind of KINDS) {
		// contract: SOLID-6, SOLID-11
		it(`${kind}: ends when its root ends`, () => {
			const { Health, write, open } = makeWorld();
			const asked = asks(Health.id);
			const [view, end] = createRoot((dispose) => [open(kind), dispose] as const);
			write(2);
			expect(view.hp()).toBe(2);
			end();
			write(3);
			expect(view.hp()).toBe(2);
			expect(asked().at(-1)).toEqual(OFF);
		});

		// contract: SOLID-11
		it(`${kind}: ends once and is made once when its effect runs again`, () => {
			const { Health, write, open } = makeWorld();
			const asked = asks(Health.id);
			const [again, setAgain] = createSignal(0);
			const made: ReturnType<typeof open>[] = [];
			const end = createRoot((dispose) => {
				createEffect(() => {
					again();
					made.push(open(kind));
				});
				return dispose;
			});
			write(2);
			setAgain(1);
			expect(made).toHaveLength(2);
			expect(asked().map((flags) => flags.add)).toEqual([true, false, true]);
			write(3);
			expect(made.map((view) => view.hp())).toEqual([2, 3]);
			end();
			expect(asked().map((flags) => flags.add)).toEqual([true, false, true, false]);
			write(4);
			expect(made.map((view) => view.hp())).toEqual([2, 3]);
		});

		it(`${kind}: dispose before the owner ends, and twice`, () => {
			const { Health, write, open } = makeWorld();
			const [view, end] = createRoot((dispose) => [open(kind), dispose] as const);
			write(2);
			const asked = asks(Health.id);
			view.dispose();
			view.dispose();
			end();
			expect(asked()).toEqual([OFF]);
			write(3);
			expect(view.hp()).toBe(2);
		});

		it(`${kind}: control, a view with no owner lives until dispose, with no warning`, () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { write, open } = makeWorld();
			const view = open(kind);
			for (let hp = 2; hp < 6; hp++) {
				write(hp);
				expect(view.hp()).toBe(hp);
			}
			view.dispose();
			write(9);
			expect(view.hp()).toBe(5);
			expect(warn).not.toHaveBeenCalled();
		});
	}

	it("ends with its memo, also when a publish makes the memo run again", () => {
		const { ecs, Health, Other, e, write } = makeWorld();
		const [again, setAgain] = createSignal(0);
		let inner = 0;
		const seen: number[] = [];
		const end = createRoot((dispose) => {
			const memo = createMemo(() => {
				again();
				ecs.solid.component(Health, (row) => {
					inner++;
					return row.field("hp");
				});
				return again();
			});
			ecs.solid.component(Other, (row) => {
				setAgain(row.field("hp"));
				seen.push(memo());
				return row.field("hp");
			});
			return dispose;
		});
		inner = 0;
		write(2);
		expect(seen.at(-1)).toBe(2);
		write(3);
		expect(seen.at(-1)).toBe(3);
		inner = 0;
		write(3);
		expect(inner).toBe(1);
		end();
		inner = 0;
		write(4);
		expect(inner).toBe(0);
		expect(ecs.getField(e, Other, "hp")).toBe(4);
	});

	// contract: SOLID-7
	it("a view that its owner ends while it is made projects no other row", () => {
		const { ecs, Health, write } = makeWorld();
		ecs.spawnBundle(Health({ hp: 5 }));
		let runs = 0;
		createRoot((dispose) => {
			ecs.solid.component(Health, () => {
				runs++;
				dispose();
				return 0;
			});
		});
		expect(runs).toBe(1);
		write(2);
		expect(runs).toBe(1);
	});

	it("a view whose creation throws ends with its owner", () => {
		const { ecs, Health, write } = makeWorld();
		let calls = 0;
		const end = createRoot((dispose) => {
			expect(() =>
				ecs.solid.component(Health, () => {
					calls++;
					throw new Error("projection");
				})
			).toThrow("projection");
			return dispose;
		});
		end();
		calls = 0;
		write(2);
		expect(calls).toBe(0);
	});

	it("the owner can end after the world", () => {
		const { ecs, open } = makeWorld();
		const end = createRoot((dispose) => {
			for (const kind of KINDS) open(kind);
			onCleanup(() => ecs.dispose());
			for (const kind of KINDS) open(kind);
			return dispose;
		});
		expect(() => end()).not.toThrow();
		expect(() => ecs.dispose()).not.toThrow();
	});
});

describe("SAFE-107 a view that ends in the middle of a publish", () => {
	const VIEWS = 5;

	/** Five views. In the armed frame, view `by` ends the views in `ends`. */
	function scenario(
		granularity: "entity" | "archetype",
		how: "projection" | "eq",
		by: number,
		ends: readonly number[],
		oneComponent: boolean
	) {
		const w = makeWorld();
		const more = [2, 3].map((hp) => w.ecs.spawnBundle(w.Health({ hp }), w.Other({ hp })));
		const ids: EntityID[] = [w.e, ...more];
		const runs: EntityID[][] = Array.from({ length: VIEWS }, () => []);
		let armed = false;
		const strike = (v: number) => {
			if (!armed || v !== by) return;
			armed = false;
			for (const other of ends) views[other].dispose();
		};
		const views = Array.from({ length: VIEWS }, (_, v) =>
			w.ecs.solid.component(
				oneComponent || v % 2 === 0 ? w.Health : w.Other,
				(row) => {
					runs[v].push(row.eid);
					if (how === "projection") strike(v);
					return row.field("hp");
				},
				{
					granularity,
					eq: (a, b) => {
						if (how === "eq") strike(v);
						return a === b;
					}
				}
			)
		);
		const cells = views.map((view) => ids.map((id) => view.cell(id)));
		const frame = (hp: number) => {
			for (const list of runs) list.length = 0;
			w.run((ctx) => {
				for (const id of ids) {
					ctx.setField(id, w.Health, "hp", hp);
					ctx.setField(id, w.Other, "hp", hp);
				}
			});
		};
		return {
			ids,
			runs,
			frame,
			values: (v: number) => cells[v].map((cell) => cell()),
			arm: () => {
				armed = true;
			}
		};
	}

	for (const granularity of ["entity", "archetype"] as const) {
		for (const how of ["projection", "eq"] as const) {
			for (const oneComponent of [true, false]) {
				for (const [name, ends] of [
					["itself", [2]],
					["an earlier one", [1]],
					["a later one", [3]],
					["itself, two earlier ones and a later one", [0, 1, 2, 3]],
					["all of them", [0, 1, 2, 3, 4]]
				] as const) {
					const where = oneComponent ? "one component" : "two components";
					// contract: SOLID-7
					it(`${granularity}, ${where}: ${how} ends ${name}`, () => {
						const s = scenario(granularity, how, 2, ends, oneComponent);
						s.frame(10);
						for (const list of s.runs) expect(list).toEqual(s.ids);
						s.arm();
						s.frame(20);
						for (let v = 0; v < VIEWS; v++) {
							if (!(ends as readonly number[]).includes(v)) {
								expect(s.runs[v]).toEqual(s.ids);
								expect(s.values(v)).toEqual([20, 20, 20]);
							} else if (v === 2) expect(s.runs[v]).toEqual([s.ids[0]]);
							else if (v > 2) expect(s.runs[v]).toEqual([]);
						}
						s.frame(30);
						for (let v = 0; v < VIEWS; v++) {
							const live = !(ends as readonly number[]).includes(v);
							expect(s.runs[v]).toEqual(live ? s.ids : []);
							if (live) expect(s.values(v)).toEqual([30, 30, 30]);
						}
					});
				}
			}
		}
	}

	// contract: SOLID-7
	it("a view that ends itself for a row that arrives projects no other row", () => {
		const { ecs, Health, run } = makeWorld();
		let runs = 0;
		const view = ecs.solid.component(Health, (row) => {
			runs++;
			if (runs > 1) view.dispose();
			return row.field("hp");
		});
		run((ctx) => {
			ctx.commands.spawn(Health({ hp: 5 }));
			ctx.commands.spawn(Health({ hp: 6 }));
		});
		expect(runs).toBe(2);
	});

	// contract: SOLID-7
	it("a view that ends itself for a row of a column write projects no other row", () => {
		const { ecs, Health, run } = makeWorld();
		ecs.spawnBundle(Health({ hp: 5 }));
		const query = ecs.query(Health);
		let runs = 0;
		let armed = false;
		const view = ecs.solid.component(Health, (row) => {
			runs++;
			if (armed) view.dispose();
			return row.field("hp");
		});
		run(() => {});
		const writeAll = () =>
			run((ctx) =>
				query.forEachColumns((cols, n) => void cols.ticksMut(Health).fill(ctx.changeTick, 0, n))
			);
		runs = 0;
		writeAll();
		expect(runs).toBe(2);
		armed = true;
		runs = 0;
		writeAll();
		expect(runs).toBe(1);
	});

	// contract: SOLID-7
	it("a singleton that a projection ends publishes nothing", () => {
		const { ecs, Health, Other, e, write } = makeWorld();
		let armed = false;
		ecs.solid.component(Health, (row) => {
			if (armed) one.dispose();
			return row.field("hp");
		});
		const one = ecs.solid.singleton(Other, e, ["hp"]);
		const two = ecs.solid.singleton(Other, e, ["hp"]);
		write(2);
		armed = true;
		write(3);
		expect([one.value.hp, two.value.hp]).toEqual([2, 3]);
	});

	it("control: nothing ends, and each view publishes once", () => {
		const s = scenario("entity", "projection", 2, [], true);
		s.arm();
		s.frame(20);
		for (let v = 0; v < VIEWS; v++) {
			expect(s.runs[v]).toEqual(s.ids);
			expect(s.values(v)).toEqual([20, 20, 20]);
		}
	});
});
