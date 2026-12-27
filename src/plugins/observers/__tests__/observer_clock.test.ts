/**
 * The clocks of an observer. `changed()` in a callback compares with that
 * observer's own previous run, and `onSet` hears each write made after the
 * observer last looked, whatever wrote it.
 */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, runEveryNTicks, type EntityID, type SystemContext } from "../../../index";
import { snapshots } from "../../snapshots";
import { observers } from "../index";

const STEP = 1 / 60;
const boom = () => {
	throw new Error("boom");
};

function build() {
	const ecs = ECS.create({ deterministic: true, plugins: [snapshots(), observers()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const tpl = ecs.template(P({ x: 0 }));
	const e = ecs.spawn(tpl);
	const other = ecs.spawn(tpl);
	const target = ecs.spawn(ecs.template(Q({ x: 0 })));
	for (const id of [e, other]) ecs.addComponent(id, S, { x: 0 });
	const access = { reads: [P, Q, S], writes: [P, Q, S] };
	/** How many archetypes of a component changed. */
	const count = (def: typeof P) => {
		let n = 0;
		ecs
			.query(def)
			.changed(def)
			.forEachArchetype(() => void n++);
		return n;
	};
	const on = (
		phase: SCHEDULE,
		fn: (ctx: SystemContext) => void,
		runIf?: ReturnType<typeof runEveryNTicks>
	) =>
		ecs.addSystems(phase, {
			system: ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn }),
			runIf
		});
	const frames = (n: number) => {
		for (let i = 0; i < n; i++) ecs.update(STEP);
	};
	return { ecs, P, Q, S, e, other, target, access, count, on, frames };
}

type World = ReturnType<typeof build>;

/** One way to fire an observer in each frame, twice for the entity grains. */
const CALLBACKS: Record<string, (w: World, look: () => void) => (ctx: SystemContext) => void> = {
	onAdd: (w, onAdd) => {
		w.ecs.observe(w.P, { access: w.access, onAdd });
		return (ctx) => void (ctx.commands.spawn(w.P({ x: 1 })), ctx.commands.spawn(w.P({ x: 2 })));
	},
	onRemove: (w, onRemove) => {
		w.ecs.observe(w.P, { access: w.access, onRemove });
		const ids: EntityID[] = [];
		for (let i = 0; i < 40; i++) ids.push(w.ecs.spawn(w.ecs.template(w.P({ x: 0 }))));
		return (ctx) => void ctx.commands.despawn(ids.pop()!).despawn(ids.pop()!);
	},
	onDisable: (w, onDisable) => {
		w.ecs.observe(w.P, { access: w.access, onDisable });
		const ids: EntityID[] = [];
		for (let i = 0; i < 40; i++) ids.push(w.ecs.spawn(w.ecs.template(w.P({ x: 0 }))));
		return (ctx) => void ctx.commands.disable(ids.pop()!).disable(ids.pop()!);
	},
	onEnable: (w, onEnable) => {
		w.ecs.observe(w.P, { access: w.access, onEnable });
		const ids: EntityID[] = [];
		for (let i = 0; i < 40; i++) ids.push(w.ecs.spawn(w.ecs.template(w.P({ x: 0 }))));
		for (const id of ids) w.ecs.disable(id);
		return (ctx) => void ctx.commands.enable(ids.pop()!).enable(ids.pop()!);
	},
	"onSet by archetype": (w, onSet) => {
		w.ecs.observe(w.P, { access: w.access, onSet });
		return (ctx) => void ctx.setField(w.e, w.P, "x", ctx.ecsTick);
	},
	"onSet by entity": (w, onSet) => {
		w.ecs.observe(w.P, { access: w.access, granularity: "entity", onSet });
		return (ctx) => {
			ctx.setField(w.e, w.P, "x", ctx.ecsTick);
			ctx.setField(w.other, w.P, "x", ctx.ecsTick);
		};
	},
	"onSet of a sparse component": (w, onSet) => {
		w.ecs.observe(w.S, { access: w.access, granularity: "entity", onSet });
		return (ctx) => {
			ctx.setField(w.e, w.S, "x", ctx.ecsTick);
			ctx.setField(w.other, w.S, "x", ctx.ecsTick);
		};
	}
};

describe("SAFE-34 changed() in an observer callback", () => {
	for (const [name, setup] of Object.entries(CALLBACKS)) {
		const run = (extra: "nothing" | "a rare system" | "another observer") => {
			const w = build();
			let frame = 0;
			const hits: [number, number][] = [];
			const fire = setup(w, () => void hits.push([frame, w.count(w.Q)]));
			if (extra === "another observer") {
				w.ecs.observe(w.P, {
					access: { reads: [w.P] },
					onAdd: () => {},
					onRemove: () => {},
					onDisable: () => {},
					onEnable: () => {},
					onSet: () => {}
				});
			}
			if (extra === "a rare system") w.on(SCHEDULE.PRE_UPDATE, () => {}, runEveryNTicks(5));
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (frame === 2 || frame === 5) ctx.setField(w.target, w.Q, "x", frame);
				if (frame !== 5 && frame !== 6) fire(ctx);
			});
			w.ecs.startup();
			for (; frame < 10; frame++) w.frames(1);
			return hits;
		};
		const expected = (perFrame: number) =>
			[0, 1, 2, 3, 4, 7, 8, 9].flatMap((f) =>
				Array.from({ length: perFrame }, () => [f, [0, 2, 7].includes(f) ? 1 : 0])
			);
		for (const extra of ["nothing", "a rare system", "another observer"] as const) {
			// contract: OBSERVER-6
			it(`${name}: compares with its own previous run, with ${extra} beside it`, () => {
				expect(run(extra)).toEqual(expected(name === "onSet by archetype" ? 1 : 2));
			});
		}
	}

	it("ctx.sparseChanged uses the same clock", () => {
		const w = build();
		const hits: boolean[] = [];
		w.ecs.trackRows(w.S);
		w.ecs.observe(w.P, {
			access: w.access,
			onSet: (_, ctx) => void hits.push(ctx.sparseChanged(w.S, w.e))
		});
		w.on(SCHEDULE.PRE_UPDATE, () => {}, runEveryNTicks(3));
		w.on(SCHEDULE.UPDATE, (ctx) => {
			ctx.setField(w.e, w.P, "x", 1);
			if (ctx.ecsTick === 1) ctx.setField(w.e, w.S, "x", 1);
		});
		w.ecs.startup();
		w.frames(6);
		expect(hits).toEqual([false, true, false, false, false, false]);
	});

	it("does not see its own write, and sees one that a later observer makes", () => {
		const w = build();
		const own: number[] = [];
		const theirs: number[] = [];
		const E = w.ecs.registerComponent({ x: "i32" }, { name: "E" });
		w.ecs.addComponent(w.target, E, { x: 0 });
		w.ecs.observe(w.P, {
			// The cycle makes the component order decide, so this one runs first.
			access: { reads: [w.P, w.Q], writes: [w.P, E] },
			granularity: "entity",
			onSet: (_, ctx) => {
				own.push(w.count(w.P));
				theirs.push(w.count(w.Q));
				ctx.setField(w.e, w.P, "x", 1);
			}
		});
		let write = false;
		w.ecs.observe(E, {
			access: { reads: [E], writes: [w.Q] },
			onSet: (_, ctx) => void (write && ctx.setField(w.target, w.Q, "x", 1))
		});
		w.on(SCHEDULE.UPDATE, (ctx) => {
			write = ctx.ecsTick === 2;
			ctx.setField(w.target, E, "x", 1);
			if (ctx.ecsTick === 0) ctx.setField(w.e, w.P, "x", 1);
		});
		w.ecs.startup();
		w.frames(6);
		expect(own).toEqual([1, 0, 0, 0, 0, 0]);
		expect(theirs).toEqual([1, 0, 0, 1, 0, 0]);
	});

	it("counts each round of one flush as a run", () => {
		const w = build();
		const hits: number[] = [];
		w.ecs.observe(w.P, {
			access: { ...w.access, spawns: [[w.P]] },
			onAdd: (id, ctx) => {
				hits.push(w.count(w.Q));
				const x = ctx.getField(id, w.P, "x");
				if (x > 0) ctx.commands.spawn(w.P({ x: x - 1 }));
			}
		});
		w.on(SCHEDULE.UPDATE, (ctx) => {
			ctx.setField(w.target, w.Q, "x", 1);
			ctx.commands.spawn(w.P({ x: 2 }));
		});
		w.ecs.startup();
		w.frames(2);
		expect(hits).toEqual([1, 0, 0, 1, 0, 0]);
	});

	// contract: OBSERVER-6, OBSERVER-7
	it("yieldExisting is a run, on the host and in a system", () => {
		for (const where of ["host", "system"] as const) {
			const w = build();
			const hits: number[] = [];
			const register = () =>
				w.ecs.observe(w.P, {
					access: w.access,
					yieldExisting: true,
					onAdd: () => void hits.push(w.count(w.Q))
				});
			let write = false;
			const seen: number[] = [];
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (where === "system" && ctx.ecsTick === 2) register();
				seen.push(w.count(w.Q));
				if (write) ctx.setField(w.target, w.Q, "x", 1);
				if (ctx.ecsTick > 2) ctx.commands.spawn(w.P({ x: 0 }));
			});
			w.ecs.startup();
			w.frames(2);
			if (where === "host") register();
			w.frames(1);
			expect(hits).toEqual([1, 1]);
			w.frames(1);
			write = true;
			w.frames(1);
			write = false;
			w.frames(1);
			expect(hits).toEqual([1, 1, 0, 1, 0]);
			expect(seen).toEqual([1, 0, 0, 0, 0, 0]);
		}
	});

	// contract: OBSERVER-6
	it("a host write right after yieldExisting is seen by the next run", () => {
		const w = build();
		const hits: number[] = [];
		w.ecs.startup();
		w.frames(2);
		w.ecs.observe(w.P, {
			access: w.access,
			yieldExisting: true,
			onAdd: () => void hits.push(w.count(w.Q))
		});
		w.ecs.setField(w.target, w.Q, "x", 1);
		w.on(SCHEDULE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 0 })));
		w.frames(2);
		expect(hits).toEqual([1, 1, 1, 0]);
	});

	// contract: OBSERVER-6
	it("keeps the change when the callback threw", () => {
		const w = build();
		const hits: number[] = [];
		let fail = false;
		w.ecs.observe(w.P, {
			access: w.access,
			onAdd: () => {
				if (fail) boom();
				hits.push(w.count(w.Q));
			}
		});
		w.on(SCHEDULE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 0 })));
		w.ecs.startup();
		w.frames(2);
		w.ecs.setField(w.target, w.Q, "x", 1);
		fail = true;
		expect(() => w.frames(1)).toThrow("boom");
		fail = false;
		w.frames(2);
		expect(hits).toEqual([1, 0, 1, 0]);
	});

	// contract: OBSERVER-6
	it("goes back with a frame that is rolled back", () => {
		for (const def of ["P", "S"] as const) {
			const w = build();
			const hits: number[] = [];
			let fail = false;
			w.ecs.observe(w[def], {
				access: w.access,
				granularity: "entity",
				onSet: () => void hits.push(w.count(w.Q))
			});
			w.ecs.observe(w.Q, { access: w.access, onSet: () => void (fail && boom()) });
			w.on(SCHEDULE.UPDATE, (ctx) => void ctx.setField(w.e, w[def], "x", 1));
			w.ecs.startup();
			for (let i = 0; i < 3; i++) w.ecs.transact(STEP);
			const before = hits.length;
			w.ecs.setField(w.target, w.Q, "x", 1);
			fail = true;
			expect(() => w.ecs.transact(STEP)).toThrow("boom");
			fail = false;
			w.ecs.transact(STEP);
			w.ecs.transact(STEP);
			expect(hits.slice(before)).toEqual([1, 1, 0]);
		}
	});
});

describe("SAFE-34 an observer inside a system", () => {
	for (const fail of [false, true]) {
		// contract: OBSERVER-7
		it(`leaves the system's clock as it found it${fail ? ", when a callback throws" : ""}`, () => {
			const w = build();
			const before: number[] = [];
			const after: number[] = [];
			w.ecs.observe(w.P, {
				access: w.access,
				onAdd: () => {
					w.count(w.Q);
					if (fail) boom();
				}
			});
			w.on(SCHEDULE.UPDATE, (ctx) => {
				before.push(w.count(w.Q));
				ctx.commands.spawn(w.P({ x: 0 }));
				if (fail) expect(() => ctx.flush()).toThrow("boom");
				else ctx.flush();
				after.push(w.count(w.Q));
				ctx.setField(w.e, w.P, "x", 1);
			});
			w.on(SCHEDULE.POST_UPDATE, (ctx) => {
				if (ctx.ecsTick === 2) ctx.setField(w.target, w.Q, "x", 1);
			});
			w.ecs.startup();
			w.frames(6);
			expect(before).toEqual([1, 0, 0, 1, 0, 0]);
			expect(after).toEqual(before);
		});
	}
});

describe("SAFE-69 onSet hears a write made after it looked", () => {
	// contract: OBSERVER-9
	it("control: an observer that writes what it watches, by archetype, does not hear itself", () => {
		const w = build();
		let fired = 0;
		w.ecs.observe(w.P, {
			access: w.access,
			onSet: (_, ctx) => {
				fired++;
				ctx.setField(w.e, w.P, "x", fired);
			}
		});
		w.ecs.startup();
		w.frames(5);
		expect(fired).toBe(1);
	});

	// contract: OBSERVER-9
	it("by entity, it hears itself in the next update", () => {
		const w = build();
		const heard: number[] = [];
		let frame = 0;
		w.ecs.observe(w.P, {
			access: w.access,
			granularity: "entity",
			onSet: (id, ctx) => {
				heard.push(frame);
				if (frame < 3) ctx.setField(id, w.P, "x", frame);
			}
		});
		w.ecs.startup();
		w.ecs.setField(w.e, w.P, "x", 1);
		for (; frame < 6; frame++) w.frames(1);
		expect(heard).toEqual([0, 1, 2, 3]);
	});

	// contract: OBSERVER-8
	it("by archetype, a new observer first hears of every archetype, whenever it was written", () => {
		const w = build();
		w.ecs.startup();
		w.frames(3);
		const heard: number[] = [];
		let frame = 0;
		w.ecs.observe(w.P, { onSet: () => void heard.push(frame) });
		for (; frame < 4; frame++) w.frames(1);
		expect(heard).toEqual([0]);
	});

	for (const granularity of ["archetype", "entity"] as const) {
		// contract: OBSERVER-9
		it(`by ${granularity}: from an observer that runs later in the same dispatch`, () => {
			const w = build();
			const heard: number[] = [];
			let frame = 0;
			let write = false;
			w.ecs.observe(w.P, {
				// The cycle makes the component order decide, so this one runs first.
				access: w.access,
				granularity,
				onSet: () => void heard.push(frame)
			} as never);
			w.ecs.observe(w.Q, {
				access: w.access,
				onSet: (_: unknown, ctx: SystemContext) => {
					if (write) ctx.setField(w.e, w.P, "x", 9);
				}
			});
			w.on(SCHEDULE.UPDATE, (ctx) => {
				write = frame === 3;
				if (write) ctx.setField(w.target, w.Q, "x", 1);
			});
			w.ecs.startup();
			w.frames(2);
			heard.length = 0;
			for (frame = 2; frame < 9; frame++) w.frames(1);
			expect(heard).toEqual([4]);
		});
	}

	it("hears the next frame's write after an observer wrote the same row", () => {
		for (const def of ["Q", "S"] as const) {
			const w = build();
			const heard: number[] = [];
			let frame = 0;
			const id = def === "Q" ? w.target : w.e;
			w.ecs.observe(w.P, {
				access: { reads: [w.P], writes: [w.Q, w.S] },
				onSet: (_: unknown, ctx: SystemContext) => {
					if (frame === 2) ctx.setField(id, w[def], "x", 2);
				}
			});
			w.ecs.observe(w[def], {
				access: { reads: [w.Q, w.S] },
				granularity: "entity",
				onSet: () => void heard.push(frame)
			});
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (frame === 2) ctx.setField(w.e, w.P, "x", 1);
				if (frame === 3 || frame === 5) ctx.setField(id, w[def], "x", frame);
			});
			w.ecs.startup();
			for (; frame < 8; frame++) w.frames(1);
			expect([def, heard.filter((f) => f >= 2)]).toEqual([def, [2, 3, 5]]);
		}
	});

	it("reports a write by an earlier observer once", () => {
		for (const def of ["Q", "S"] as const) {
			const w = build();
			const heard: number[] = [];
			let frame = 0;
			const id = def === "Q" ? w.target : w.e;
			w.ecs.observe(w.P, {
				access: { reads: [w.P], writes: [w.Q, w.S] },
				onSet: (_: unknown, ctx: SystemContext) => {
					if (frame === 2) ctx.setField(id, w[def], "x", 2);
				}
			});
			w.ecs.observe(w[def], {
				access: { reads: [w.Q, w.S] },
				granularity: "entity",
				onSet: () => void heard.push(frame)
			});
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (frame === 2) ctx.setField(w.e, w.P, "x", 1);
			});
			w.ecs.startup();
			for (; frame < 6; frame++) w.frames(1);
			expect([def, heard.filter((f) => f >= 2)]).toEqual([def, [2]]);
		}
	});

	it("reports a row once when a chunk loop and an earlier observer wrote it", () => {
		const w = build();
		const heard: number[] = [];
		let frame = 0;
		const stamp = () =>
			w.ecs.query(w.Q).forEachColumns((cols, n) => {
				const t = cols.ticksMut(w.Q);
				for (let i = 0; i < n; i++) t[i] = cols.tick;
			});
		w.ecs.observe(w.P, {
			access: { reads: [w.P], writes: [w.Q] },
			onSet: () => void (frame === 2 && stamp())
		});
		w.ecs.observe(w.Q, {
			access: { reads: [w.Q] },
			granularity: "entity",
			onSet: () => void heard.push(frame)
		});
		w.on(SCHEDULE.UPDATE, (ctx) => {
			if (frame === 2) ctx.setField(w.e, w.P, "x", 1);
		});
		w.ecs.startup();
		for (; frame < 6; frame++) w.frames(1);
		expect(heard).toEqual([2]);
	});

	// contract: CHANGE-13
	it("hears a host write in the same window as the registration", () => {
		for (const how of ["dense chunk loop", "sparse, registered again"] as const) {
			const w = build();
			const heard: EntityID[] = [];
			w.ecs.startup();
			w.frames(2);
			const observe = () =>
				w.ecs.observe(how === "dense chunk loop" ? w.Q : w.S, {
					access: w.access,
					granularity: "entity",
					onSet: (id: EntityID) => void heard.push(id)
				});
			if (how === "dense chunk loop") {
				observe();
				w.ecs.query(w.Q).forEachColumns((cols, n) => {
					const t = cols.ticksMut(w.Q);
					for (let i = 0; i < n; i++) t[i] = cols.tick;
				});
			} else {
				observe().dispose();
				observe();
				w.ecs.setField(w.e, w.S, "x", 4);
			}
			w.frames(3);
			expect([how, heard]).toEqual([how, [how === "dense chunk loop" ? w.target : w.e]]);
		}
	});
});
