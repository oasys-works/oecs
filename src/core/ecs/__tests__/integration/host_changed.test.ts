/**
 * `changed()` outside `update()`. It reports each write made after the update
 * before the latest one ended, whatever systems the world has.
 */
import { describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	runEveryNTicks,
	type PluginHost,
	type SystemContext
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";

const STEP = 1 / 60;
const boom = () => {
	throw new Error("boom");
};

/** The unrelated systems a world may have. None may change an answer. */
const EXTRAS = {
	"no other system": () => {},
	"an empty system in each phase": (w: World) => {
		for (const phase of [SCHEDULE.FIXED_UPDATE, SCHEDULE.PRE_UPDATE, SCHEDULE.POST_UPDATE])
			w.on(phase, () => {});
	},
	"an empty system that runs now and then": (w: World) =>
		w.on(SCHEDULE.POST_UPDATE, () => {}, runEveryNTicks(3)),
	"observers that fire": (w: World) => {
		const access = { reads: [w.P, w.Q] };
		w.ecs.observe(w.P, { access, onSet: () => {}, onAdd: () => {} });
		w.ecs.observe(w.Q, { access, granularity: "entity", onSet: () => {}, onAdd: () => {} });
		w.ecs.observe(w.S, { granularity: "entity", onSet: () => {} });
	}
} as const;

type World = ReturnType<typeof build>;

function build() {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), observers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	ecs.trackRows(P);
	const e = ecs.spawn(ecs.template(P({ x: 0 })));
	const q = ecs.query(P);
	/** How many archetypes and rows of P changed. */
	const seen = () => {
		let archetypes = 0;
		let chunks = 0;
		let rows = 0;
		q.changed(P).forEachArchetype(() => void archetypes++);
		q.changed(P).forEachColumns(() => void chunks++);
		q.forEachColumns((cols, n) => {
			const t = cols.ticksRead(P);
			for (let i = 0; i < n; i++) if (t[i] > cols.since) rows++;
		});
		expect(chunks).toBe(archetypes);
		return [archetypes, rows];
	};
	const on = (
		phase: SCHEDULE,
		fn: (ctx: SystemContext) => void,
		runIf?: ReturnType<typeof runEveryNTicks>
	) => {
		const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
		ecs.addSystems(phase, { system, runIf });
	};
	const set = (x: number) => ecs.setField(e, P, "x", x);
	const tick = () => ecs.update(STEP);
	return { ecs, P, Q, S, e, seen, on, set, tick };
}

const YES = [1, 1];
const NO = [0, 0];

for (const [name, extra] of Object.entries(EXTRAS)) {
	describe(`SAFE-34 changed() on the host, with ${name}`, () => {
		const make = () => {
			const w = build();
			extra(w);
			return w;
		};

		it("reports a write of the latest update once", () => {
			const w = make();
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (ctx.ecsTick === 3) ctx.setField(w.e, w.P, "x", 1);
			});
			w.ecs.startup();
			w.set(0);
			const got = Array.from({ length: 8 }, () => (w.tick(), w.seen()));
			expect(got).toEqual([YES, NO, NO, YES, NO, NO, NO, NO]);
		});

		// contract: CHANGE-16
		it("reports everything until the first update ends", () => {
			const w = make();
			w.set(1);
			expect(w.seen()).toEqual(YES);
			w.ecs.startup();
			expect(w.seen()).toEqual(YES);
			w.ecs.flush();
			expect(w.seen()).toEqual(YES);
			w.tick();
			expect(w.seen()).toEqual(YES);
			w.tick();
			expect(w.seen()).toEqual(NO);
		});

		// contract: PHASE-9
		it("reports a write between two updates now and after the next update", () => {
			const w = make();
			w.ecs.startup();
			for (let i = 0; i < 4; i++) w.tick();
			expect(w.seen()).toEqual(NO);
			for (let i = 0; i < 4; i++) {
				w.set(i);
				expect(w.seen()).toEqual(YES);
				w.set(-i);
				expect(w.seen()).toEqual(YES);
				w.tick();
				expect(w.seen()).toEqual(YES);
				w.tick();
				expect(w.seen()).toEqual(NO);
			}
		});

		it("a flush on the host loses nothing", () => {
			const w = make();
			w.ecs.startup();
			for (let i = 0; i < 3; i++) w.tick();
			w.set(1);
			w.ecs.flush();
			expect(w.seen()).toEqual(YES);
			w.set(2);
			w.tick();
			expect(w.seen()).toEqual(YES);
			w.tick();
			expect(w.seen()).toEqual(NO);
		});

		for (const where of ["body", "condition", "observer", "settle"] as const) {
			it(`an update that throws in the ${where} loses nothing`, () => {
				const w = make();
				let fail = false;
				w.on(SCHEDULE.PRE_UPDATE, (ctx) => {
					if (fail) ctx.setField(w.e, w.P, "x", 5);
				});
				if (where === "body") w.on(SCHEDULE.UPDATE, () => void (fail && boom()));
				if (where === "condition")
					w.on(SCHEDULE.UPDATE, () => {}, {
						name: "fails",
						evaluate: () => (fail ? boom() : true)
					});
				if (where === "observer") {
					w.ecs.observe(w.Q, { onAdd: boom });
					w.on(SCHEDULE.UPDATE, (ctx) => {
						if (fail) ctx.commands.spawn(w.Q({ x: 1 }));
					});
				}
				if (where === "settle") w.ecs.observe(w.P, { onSet: () => void (fail && boom()) });
				w.ecs.startup();
				for (let i = 0; i < 3; i++) w.tick();
				expect(w.seen()).toEqual(NO);
				for (const read of [true, false]) {
					fail = true;
					expect(w.tick).toThrow("boom");
					fail = false;
					if (read) expect(w.seen()).toEqual(YES);
					w.tick();
					expect(w.seen()).toEqual(YES);
					w.tick();
					expect(w.seen()).toEqual(NO);
				}
				fail = true;
				expect(w.tick).toThrow("boom");
				fail = false;
				w.tick();
				w.tick();
				w.set(9);
				expect(w.seen()).toEqual(YES);
				w.tick();
				expect(w.seen()).toEqual(YES);
				w.tick();
				expect(w.seen()).toEqual(NO);
			});
		}

		it("a rolled back frame leaves the answer as it was", () => {
			const w = make();
			let fail = false;
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (fail) ctx.setField(w.e, w.P, "x", 5);
			});
			w.on(SCHEDULE.POST_UPDATE, () => void (fail && boom()));
			w.ecs.startup();
			w.set(1);
			w.ecs.transact(STEP);
			for (const expected of [YES, NO]) {
				expect(w.seen()).toEqual(expected);
				fail = true;
				expect(() => w.ecs.transact(STEP)).toThrow("boom");
				fail = false;
				expect(w.seen()).toEqual(expected);
				w.ecs.transact(STEP);
			}
			w.set(2);
			fail = true;
			expect(() => w.ecs.transact(STEP)).toThrow("boom");
			fail = false;
			expect(w.seen()).toEqual(YES);
			w.ecs.transact(STEP);
			expect(w.seen()).toEqual(YES);
			w.ecs.transact(STEP);
			expect(w.seen()).toEqual(NO);
		});

		for (const phase of [SCHEDULE.UPDATE, SCHEDULE.FIXED_UPDATE]) {
			// contract: PHASE-9
			it(`a throw in ${phase} does not bring back a write that was reported`, () => {
				const w = make();
				let fail = false;
				w.on(phase, () => void (fail && boom()));
				w.on(phase, (ctx) => {
					if (ctx.ecsTick === 3) ctx.setField(w.e, w.P, "x", 1);
				});
				w.ecs.startup();
				for (let i = 0; i < 4; i++) w.tick();
				expect(w.seen()).toEqual(YES);
				fail = true;
				expect(w.tick).toThrow("boom");
				expect(w.seen()).toEqual(NO);
			});
		}

		it("a restored snapshot counts as changed, now and after the next update", () => {
			const w = make();
			w.ecs.startup();
			const save = w.ecs.snapshots.capture();
			for (let i = 0; i < 4; i++) w.tick();
			expect(w.seen()).toEqual(NO);
			w.ecs.snapshots.restore(save);
			expect(w.seen()).toEqual(YES);
			w.tick();
			expect(w.seen()).toEqual(YES);
			w.tick();
			expect(w.seen()).toEqual(NO);
		});

		it("an update of another world inside a system changes nothing", () => {
			const w = make();
			const other = make();
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (ctx.ecsTick === 3) other.set(1);
				other.tick();
				w.seen();
			});
			w.set(0);
			other.set(0);
			w.ecs.startup();
			other.ecs.startup();
			const got = Array.from({ length: 6 }, () => (w.tick(), [w.seen(), other.seen()]));
			expect(got).toEqual([
				[YES, YES],
				[NO, NO],
				[NO, NO],
				[NO, YES],
				[NO, NO],
				[NO, NO]
			]);
		});
	});
}

describe("SAFE-34 changed() in a plugin hook", () => {
	for (const hook of ["settle", "structural"] as const) {
		// contract: PHASE-16
		it(`a ${hook} hook sees what the host sees after this update`, () => {
			const inside: number[] = [];
			let count = () => 0;
			const reader = {
				name: "reader",
				install(host: PluginHost) {
					const look = () => void inside.push(count());
					if (hook === "settle") host.onSettle(look);
					else host.changes.addStructuralHook(look);
					return {};
				}
			};
			const ecs = ECS.create({ plugins: [reader, observers()] });
			const P = ecs.registerComponent({ x: "i32" });
			const Q = ecs.registerComponent({ x: "i32" });
			const e = ecs.spawn(ecs.template(P({ x: 0 })));
			ecs.observe(Q, { onAdd: () => {} });
			count = () => {
				let n = 0;
				ecs
					.query(P)
					.changed(P)
					.forEachArchetype(() => void n++);
				return n;
			};
			ecs.addSystems(
				SCHEDULE.UPDATE,
				ecs.registerSystem({
					exclusive: true,
					reads: [],
					writes: [],
					fn: (ctx) => void ctx.commands.spawn(Q({ x: 0 }))
				})
			);
			ecs.addSystems(SCHEDULE.UPDATE, {
				system: ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: () => {} }),
				runIf: runEveryNTicks(5)
			});
			ecs.startup();
			const after: number[] = [];
			for (let i = 0; i < 6; i++) {
				if (i === 3) ecs.setField(e, P, "x", 1);
				ecs.update(STEP);
				after.push(count());
			}
			expect(inside).toEqual([1, 0, 0, 1, 0, 0]);
			expect(after).toEqual(inside);
		});
	}
});
