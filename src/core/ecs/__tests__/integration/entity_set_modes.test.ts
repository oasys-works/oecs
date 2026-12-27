/**
 * An entity `onSet` reports the same entities whatever its drain reads: the
 * dirty list, or the tick plane after a chunk loop took `cols.ticksMut` or the
 * list passed its cap.
 */
import { describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	installHostCommands,
	type ComponentDef,
	type EntityID,
	type SystemContext
} from "../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";
import { openAccess } from "../test_helpers";

const MODES = ["list", "scan first", "scan last", "cap first", "cap last"] as const;
type Mode = (typeof MODES)[number];
type Name = "P" | "Q" | "S" | "T";
type Body = (w: World, ctx: SystemContext) => void;
type World = ReturnType<typeof build>;

function build(mode: Mode) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1024, maxBytes: 4 << 20 },
		plugins: [observers(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const T = ecs.registerTag();
	const Decoy = ecs.registerTag();
	const queue = installHostCommands(ecs);
	const access = openAccess([P, Q, S, T]);
	const decoys = Array.from({ length: 80 }, () =>
		ecs.spawnBundle(P({ x: 0, y: 0 }), Q({ x: 0 }), Decoy)
	);
	const isDecoy = new Set<EntityID>(decoys);

	let heard: string[] = [];
	const w = {
		ecs,
		P,
		Q,
		S,
		T,
		queue,
		access,
		bodies: [] as Body[],
		callback: undefined as ((id: EntityID, ctx: SystemContext) => void) | undefined,
		/** Run a frame and return what each observer heard, in order. */
		frame(...bodies: Body[]): string[] {
			w.bodies = bodies;
			ecs.update(0);
			return w.take();
		},
		undone(...bodies: Body[]): string[] {
			w.bodies = [
				...bodies,
				(_, ctx) => {
					ctx.flush();
					throw new Error("undo");
				}
			];
			expect(() => ecs.transact(0)).toThrow("undo");
			return w.take();
		},
		take(): string[] {
			const out = heard;
			heard = [];
			return out;
		}
	};
	for (const [name, def] of [
		["P", P],
		["Q", Q],
		["S", S]
	] as [string, ComponentDef][])
		for (const nth of [1, 2])
			ecs.observe(def, {
				granularity: "entity",
				access,
				onSet: (id, ctx) => {
					if (isDecoy.has(id)) return;
					heard.push(`${name}${nth} ${id}`);
					if (nth === 1) w.callback?.(id, ctx);
				}
			});
	ecs.observe(P, { access, onAdd: () => {}, onRemove: () => {} });

	const all = ecs.query(P, Q, Decoy);
	const switchMode = (when: "first" | "last") =>
		ecs.registerSystem({
			...access,
			name: when,
			fn: (ctx) => {
				if (mode === `scan ${when}`)
					all.forEachColumns((cols) => {
						cols.ticksMut(P);
						cols.ticksMut(Q);
					});
				if (mode === `cap ${when}`)
					for (const id of decoys) {
						ctx.setField(id, P, "x", 1);
						ctx.setField(id, Q, "x", 1);
					}
			}
		});
	ecs.addSystems(SCHEDULE.PRE_UPDATE, switchMode("first"));
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			...access,
			name: "body",
			fn: (ctx) => {
				for (const body of w.bodies) body(w, ctx);
			}
		})
	);
	ecs.addSystems(SCHEDULE.POST_UPDATE, switchMode("last"));
	ecs.startup();
	w.frame();
	return w;
}

const twice = (name: Name, ...ids: EntityID[]) =>
	[1, 2].flatMap((nth) => ids.map((id) => `${name}${nth} ${id}`));

for (const mode of MODES) {
	describe(`an entity onSet, drained by ${mode}`, () => {
		function pair() {
			const w = build(mode);
			const { ecs, P, Q, S } = w;
			const make = () => ecs.spawnBundle(P({ x: 1, y: 1 }), Q({ x: 1 }), S({ x: 1 }));
			const e = make();
			const other = make();
			w.frame();
			return { ...w, frame: w.frame, e, other, w };
		}

		// contract: CHANGE-8
		it("hears a write before a remove and an add, one time", () => {
			const { ecs, w, P, e, frame } = pair();
			ecs.setField(e, P, "x", 5);
			ecs.removeComponent(e, P).addComponent(e, P({ x: 9 }));
			expect(frame()).toEqual(twice("P", e));
			expect(frame()).toEqual([]);

			const again: Body = (_, ctx) => {
				for (let i = 0; i < 3; i++) {
					ctx.setField(e, P, "x", i);
					ctx.commands.remove(e, P);
					ctx.flush();
					ctx.commands.add(e, P({ x: i }));
					ctx.flush();
				}
			};
			expect(frame(again)).toEqual(twice("P", e));
			expect(frame()).toEqual([]);

			ecs.setField(e, P, "x", 5);
			ecs.removeComponents(e, P, w.Q).addComponents(e, P({ x: 9 }), w.Q({ x: 1 }));
			ecs.setField(e, P, "x", 6);
			expect(frame()).toEqual(twice("P", e));
			expect(frame()).toEqual([]);
		});

		// contract: CHANGE-5
		it("gives a write back when its frame is undone", () => {
			const { ecs, w, P, e, other, frame } = pair();
			ecs.setField(e, P, "x", 5);
			ecs.removeComponent(e, P).addComponent(e, P({ x: 9 }));
			const cycle: Body = (_, ctx) => {
				ctx.setField(other, P, "x", 5);
				ctx.commands.remove(other, P);
				ctx.flush();
				ctx.commands.add(other, P({ x: 1 }));
			};
			w.undone(cycle);
			expect(frame()).toEqual(twice("P", e));
			expect(frame()).toEqual([]);
		});

		// contract: CHANGE-8
		it("hears a write to a sparse component before a remove and an add, one time", () => {
			const { ecs, w, S, e, other, frame } = pair();
			ecs.setField(e, S, "x", 5);
			ecs.removeComponent(e, S).addComponent(e, S({ x: 9 }));
			const again: Body = (_, ctx) => {
				for (let i = 0; i < 3; i++) {
					ctx.setField(other, S, "x", i);
					ctx.removeSparse(other, S);
					ctx.commands.add(other, S({ x: i }));
					ctx.flush();
				}
			};
			w.undone(again);
			expect(frame()).toEqual(twice("S", e));
			expect(frame(again)).toEqual(twice("S", other));
			expect(frame()).toEqual([]);
		});

		for (const name of ["P", "S"] as const) {
			it(`hears nothing of ${name} for a remove and an add without a write`, () => {
				const { ecs, w, e, frame } = pair();
				const def = w[name] as typeof w.Q;
				ecs.removeComponent(e, def).addComponent(e, def({ x: 9 }));
				expect(frame()).toEqual([]);
				expect(
					frame((_, ctx) => {
						ctx.commands.remove(e, def);
						ctx.flush();
						ctx.commands.add(e, def({ x: 1 }));
					})
				).toEqual([]);
			});

			it(`hears nothing of ${name} when the entity left it, is disabled or is dead`, () => {
				const { ecs, w, e, other, frame } = pair();
				const def = w[name] as typeof w.Q;
				ecs.setField(e, def, "x", 5);
				ecs.removeComponent(e, def);
				ecs.setField(other, def, "x", 5);
				ecs
					.removeComponent(other, def)
					.addComponent(other, def({ x: 1 }))
					.disable(other);
				expect(frame()).toEqual([]);
				ecs.addComponent(e, def({ x: 9 }));
				expect(frame()).toEqual([]);

				ecs.setField(e, def, "x", 5);
				ecs.removeComponent(e, def).despawn(e);
				const next = ecs.spawnBundle(def({ x: 1 }));
				expect((next as number) & 0xfffff).toBe((e as number) & 0xfffff);
				expect(frame()).toEqual([]);
			});

			// contract: CHANGE-4
			it(`forgets a write to ${name} before a restore`, () => {
				const { ecs, w, e, frame } = pair();
				const def = w[name] as typeof w.Q;
				const saved = ecs.snapshots.capture();
				ecs.setField(e, def, "x", 5);
				ecs.removeComponent(e, def).addComponent(e, def({ x: 9 }));
				ecs.snapshots.restore(saved);
				expect(frame()).toEqual([]);
			});

			// contract: CHANGE-9
			it(`skips an entity that an earlier callback took ${name} from, disabled or despawned`, () => {
				for (const how of ["remove", "disable", "despawn"] as const) {
					const { ecs, w, e, other, frame } = pair();
					const def = w[name] as typeof w.Q;
					w.callback = (id, ctx) => {
						if (id !== e) return;
						if (how === "remove") ctx.commands.remove(other, def);
						else ctx.commands[how](other);
						ctx.flush();
					};
					ecs.setField(e, def, "x", 5);
					ecs.setField(other, def, "x", 5);
					expect([how, frame()]).toEqual([how, twice(name, e)]);
				}
			});

			// contract: CHANGE-9
			it(`leaves an entity that a callback on ${name} enables for the next frame`, () => {
				const { ecs, w, e, other, frame } = pair();
				const def = w[name] as typeof w.Q;
				w.callback = (id, ctx) => {
					if (id !== e) return;
					ctx.commands.enable(other);
					ctx.flush();
				};
				ecs.setField(e, def, "x", 5);
				ecs.setField(other, def, "x", 5);
				ecs.disable(other);
				const ofName = () => frame().filter((line) => line.startsWith(name));
				expect(ofName()).toEqual(twice(name, e));
				w.callback = undefined;
				expect(ofName()).toEqual(twice(name, other));
				expect(ofName()).toEqual([]);
			});
		}

		it("hears each entity whose column a batch took away and gave back", () => {
			const { ecs, w, P, T, e, other, frame } = pair();
			for (const id of [e, other]) ecs.setField(id, P, "x", 5);
			const home = () => ecs.query(w.Q, T).archetypes[0].id;
			ecs.addComponent(e, T).addComponent(other, T);
			ecs.batchRemoveComponent(home(), P);
			for (const id of [e, other]) ecs.addComponent(id, P({ x: 1, y: 1 }));
			expect(frame()).toEqual(twice("P", e, other));
			expect(frame()).toEqual([]);
		});
	});
}

describe("a sparse component that kept row ticks before it had an observer", () => {
	// contract: CHANGE-13
	it("gives the first observer no write from before it", () => {
		for (const storage of ["dense", "sparse"] as const) {
			const ecs = ECS.create({ plugins: [observers()] });
			const C =
				storage === "dense"
					? ecs.registerComponent({ x: "i32" })
					: ecs.registerComponent({ x: "i32" }, { storage });
			ecs.trackRows(C);
			const e = ecs.spawnBundle(C({ x: 1 }));
			ecs.startup();
			ecs.setField(e, C, "x", 2);
			ecs.update(0);
			const heard: EntityID[] = [];
			const observe = () =>
				ecs.observe(C, {
					granularity: "entity",
					access: { reads: [C] },
					onSet: (id) => void heard.push(id)
				});
			const first = observe();
			ecs.update(0);
			expect([storage, heard]).toEqual([storage, []]);
			first.dispose();
			ecs.setField(e, C, "x", 3);
			observe();
			ecs.update(0);
			expect([storage, heard]).toEqual([storage, []]);
			ecs.setField(e, C, "x", 4);
			ecs.update(0);
			expect([storage, heard]).toEqual([storage, [e]]);
		}
	});
});

describe("a random history", () => {
	const PER_SEED = 12;

	function compare(seed: number, withCallback: boolean): void {
		let state = Math.imul(seed, 0x9e3779b1) | 1;
		const int = (n: number) => {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			return (state >>> 0) % n;
		};
		const worlds = MODES.map(build);
		const ids: EntityID[] = [];
		const each = (op: (w: World) => void) => worlds.forEach(op);
		const holds = (w: World, id: EntityID, name: Name) =>
			name === "S" ? w.ecs.hasSparse(id, w.S) : w.ecs.hasComponent(id, w[name] as typeof w.Q);
		const valued = (w: World, name: Name) => w[name] as typeof w.Q;
		const pick = () => {
			const alive = ids.filter((id) => worlds[0].ecs.isAlive(id));
			return alive[int(alive.length)];
		};
		const spawn = () => {
			const made = worlds.map((w) => w.ecs.spawnBundle(w.P({ x: 1 }), w.S({ x: 1 })));
			expect(new Set(made).size).toBe(1);
			ids.push(made[0]);
		};

		const host = () => {
			const id = pick();
			const name = (["P", "Q", "S", "T"] as const)[int(4)];
			const kind = int(8);
			if (id === undefined || kind === 0) return spawn();
			if (kind === 1) return each((w) => w.ecs.despawn(id));
			if (kind === 2) return each((w) => w.ecs.disable(id));
			if (kind === 3) return each((w) => w.ecs.enable(id));
			if (kind === 4) return each((w) => w.ecs.removeComponent(id, w[name]));
			if (kind === 5 || name === "T")
				return each((w) =>
					name === "T"
						? w.ecs.addComponent(id, w.T)
						: w.ecs.addComponent(id, valued(w, name)({ x: 2 }))
				);
			each((w) => {
				if (holds(w, id, name)) w.ecs.setField(id, valued(w, name), "x", kind);
			});
		};

		const step = (): Body => {
			const id = pick();
			const name = (["P", "P", "Q", "S"] as const)[int(4)];
			const kind = int(9);
			return (w, ctx) => {
				if (id === undefined || !ctx.isAlive(id)) return;
				const def = valued(w, name);
				if (kind === 0) ctx.commands.despawn(id);
				else if (kind === 1) ctx.commands.disable(id);
				else if (kind === 2) ctx.commands.enable(id);
				else if (kind === 3) ctx.commands.remove(id, def);
				else if (kind === 4) ctx.commands.add(id, def({ x: 3 }));
				else if (kind === 5) ctx.markChanged(id, def);
				else if (kind === 6) ctx.flush();
				else if (holds(w, id, name)) ctx.setField(id, def, "x", kind);
			};
		};

		for (let t = 0; t < PER_SEED; t++) {
			for (let n = int(8); n > 0; n--) host();
			const bodies = Array.from({ length: int(10) }, step);
			const inCallback = withCallback ? step() : undefined;
			const undo = int(8) === 0;
			const heard = worlds.map((w) => {
				let left = 1;
				w.callback =
					inCallback &&
					((_, ctx) => {
						if (left-- <= 0) return;
						inCallback(w, ctx);
						ctx.flush();
					});
				return undo ? w.undone(...bodies) : w.frame(...bodies);
			});
			for (let i = 1; i < MODES.length; i++)
				expect([seed, t, MODES[i], heard[i]]).toEqual([seed, t, MODES[i], heard[0]]);
		}
	}

	// contract: OBSERVER-2
	it("gives every mode the same reports in the same order", () => {
		for (let seed = 1; seed <= 60; seed++) compare(seed, false);
	});

	it("gives every mode the same reports when a callback changes the world", () => {
		for (let seed = 1; seed <= 60; seed++) compare(seed, true);
	});
});
