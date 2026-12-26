/**
 * Dev refuses a change that takes a row out of the archetype, or a member out of the
 * sparse component or relation, that a walk is on. Production doesn't check.
 */
import { describe, expect, it } from "vitest";
import { DEV } from "../../../../dev_flag";
import { ECS_ERROR, isEcsError, type EntityID, type SystemContext } from "../../../../index";
import { PHASE, smallWorld } from "../fixtures/small_world";

function world() {
	const w = smallWorld();
	const { ecs, P, Q, S } = w;
	const T = ecs.registerComponent({ t: "i32" }, { name: "T", storage: "sparse" });
	const R = ecs.relations.register({ exclusive: true });
	const M = ecs.relations.register({ multi: true });
	const root = ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
	const other = ecs.spawnBundle(Q({ y: 0 }));
	const ids = [root];
	for (let i = 1; i < 5; i++) {
		const e = ecs.spawnBundle(P({ x: i }), S({ s: i }), T({ t: i }));
		ecs.relations.add(e, R, root);
		ecs.relations.add(e, M, root);
		ecs.relations.add(e, M, other);
		ids.push(e);
	}
	const linked = ecs.spawnBundle(Q({ y: 1 }), S({ s: 9 }));
	ecs.relations.add(linked, M, other);
	const free = ecs.spawnBundle(Q({ y: 2 }));
	ecs.startup();
	return { ...w, T, R, M, root, other, linked, free, ids };
}
type World = ReturnType<typeof world>;
type Each = (e: EntityID) => void;

const code = (run: () => void): string => {
	try {
		run();
	} catch (error) {
		return isEcsError(error) ? error.category : String(error);
	}
	return "no error";
};
const REFUSED = DEV ? ECS_ERROR.STRUCTURAL_DURING_ITERATION : "no error";

const inRuns =
	(walk: (w: World, cb: (ids: ArrayLike<number>, count: number) => void) => void) =>
	(w: World, cb: Each) =>
		walk(w, (ids, count) => {
			for (const id of Array.from(ids).slice(0, count)) cb(id as EntityID);
		});

/** Each of them visits the entities of `ids`, or all but the root. */
const WALKS: Record<string, (w: World, cb: Each) => void> = {
	forEachEntity: ({ ecs, P }, cb) => ecs.query(P).forEachEntity(cb),
	"forEachEntity over disabled ones too": ({ ecs, P }, cb) =>
		ecs.query(P).includeDisabled().forEachEntity(cb),
	"forEachEntity with not(sparse)": ({ ecs, P, T }, cb) => ecs.query(P).not(T).forEachEntity(cb),
	forEachIds: inRuns(({ ecs, P }, cb) => ecs.query(P).forEachIds(cb)),
	"forEachIds with not(sparse)": inRuns(({ ecs, P, T }, cb) => ecs.query(P).not(T).forEachIds(cb)),
	"a sparse forEachEntity": ({ ecs, P, S }, cb) => ecs.query(P, S).forEachEntity(cb),
	"a forEachEntity of three sparse terms": ({ ecs, P, S, T, R }, cb) =>
		ecs.query(P, S, T).andRelation(R).forEachEntity(cb),
	"a sparse forEachIds": inRuns(({ ecs, P, S }, cb) => ecs.query(P, S).forEachIds(cb)),
	"a relation forEachEntity": ({ ecs, P, R }, cb) => ecs.query(P).andRelation(R).forEachEntity(cb),
	"a relation forEachIds": inRuns(({ ecs, P, R }, cb) =>
		ecs.query(P).andRelation(R).forEachIds(cb)
	),
	forEachRelatedTo: ({ ecs, P, root }, cb) => ecs.query(P).forEachRelatedTo(root, cb),
	"a hierarchy forEachEntity": ({ ecs, P, R }, cb) => ecs.query(P).hierarchy(R).forEachEntity(cb),
	"a hierarchy forEachIds": inRuns(({ ecs, P, R }, cb) => ecs.query(P).hierarchy(R).forEachIds(cb)),
	"changed().forEachArchetype": ({ ecs, P }, cb) =>
		ecs
			.query(P)
			.changed(P)
			.forEachArchetype((arch) => {
				for (const id of Array.from(arch.entityIds).slice(0, arch.entityCount)) cb(id as EntityID);
			})
};

/** These collect their entities before the first callback, so every change is safe. */
const SETTLED = ["forEachRelatedTo", "a hierarchy forEachEntity", "a hierarchy forEachIds"];

/** Each takes the row of `e` out of its archetype. */
const MOVES: Record<string, (w: World, e: EntityID) => void> = {
	"ecs.despawn": ({ ecs }, e) => ecs.despawn(e),
	"ecs.addComponent": ({ ecs, Q }, e) => ecs.addComponent(e, Q, { y: 1 }),
	"ecs.removeComponent": ({ ecs, P }, e) => ecs.removeComponent(e, P),
	"ecs.disable": ({ ecs }, e) => ecs.disable(e),
	"ecs.batchAddComponent": ({ ecs, P, Q }) => {
		const at: number[] = [];
		ecs.query(P).forEachArchetype((arch) => void at.push(arch.id as number));
		ecs.batchAddComponent(at[0] as never, Q, { y: 1 });
	},
	"ecs.batchRemoveComponent": ({ ecs, P }) => {
		const at: number[] = [];
		ecs.query(P).forEachArchetype((arch) => void at.push(arch.id as number));
		ecs.batchRemoveComponent(at[0] as never, P);
	}
};
const FLUSHED: Record<string, (w: World, ctx: SystemContext, e: EntityID) => void> = {
	"commands.despawn": (_w, ctx, e) => ctx.commands.despawn(e),
	"commands.add": ({ Q }, ctx, e) => ctx.commands.add(e, Q, { y: 1 }),
	"commands.remove": ({ P }, ctx, e) => ctx.commands.remove(e, P),
	"commands.disable": (_w, ctx, e) => ctx.commands.disable(e)
};

/** Run `act` at the first entity of the walk. */
const first = (walk: (cb: Each) => void, act: Each): string => {
	let done = false;
	return code(() =>
		walk((e) => {
			if (done) return;
			done = true;
			act(e);
		})
	);
};
/** Run `act` with the context of a system. */
function within(w: World, act: (ctx: SystemContext) => void): string {
	w.on(PHASE.UPDATE, act);
	return code(() => w.ecs.update(0));
}

describe.each(Object.keys(WALKS))("%s", (walkName) => {
	const walk = WALKS[walkName];
	const settled = SETTLED.includes(walkName);
	const expected = settled ? "no error" : REFUSED;

	// contract: ROW-11
	it.each(Object.keys(MOVES))("%s of a row it is on", (move) => {
		const w = world();
		expect(
			first(
				(cb) => walk(w, cb),
				(e) => MOVES[move](w, e)
			)
		).toBe(expected);
		if (!DEV || settled) return;
		// The refused call changed nothing, and the walk holds nothing any more.
		expect([w.ecs.query(w.P).entityCount, w.ecs.entityCount]).toEqual([5, 8]);
		expect(w.ecs.query(w.P, w.Q).entityCount).toBe(0);
		w.ecs.despawn(w.root);
		expect(w.ecs.query(w.P).entityCount).toBe(4);
	});

	// contract: ROW-11
	it.each(Object.keys(FLUSHED))("%s and a flush", (command) => {
		const w = world();
		const act = (ctx: SystemContext) => {
			let done = false;
			walk(w, (e) => {
				if (done) return;
				done = true;
				FLUSHED[command](w, ctx, e);
				ctx.flush();
			});
		};
		expect(within(w, act)).toBe(expected);
	});

	// contract: ROW-11
	it("lets the callback add, change others, and queue commands", () => {
		const w = world();
		const { ecs, P, Q, S } = w;
		const run = () =>
			first(
				(cb) => walk(w, cb),
				(e) => {
					const added = ecs.spawnBundle(P({ x: 50 }), S({ s: 50 }));
					ecs.setField(e, P, "x", 7);
					ecs.addComponent(w.other, S, { s: 1 });
					ecs.relations.add(added, w.M, w.root);
					ecs.addComponent(w.free, P, { x: 1 });
					ecs.despawn(w.free);
				}
			);
		expect(run()).toBe("no error");
		const queued = within(w, (ctx) =>
			walk(w, (e) => {
				ctx.commands.despawn(e);
				ctx.commands.spawn(Q({ y: 1 }));
			})
		);
		expect(queued).toBe("no error");
	});

	// contract: ROW-11
	it("holds nothing after a callback that throws", () => {
		const w = world();
		const thrown = code(() =>
			walk(w, () => {
				throw new Error("mine");
			})
		);
		expect(thrown).toContain("mine");
		expect(code(() => w.ids.forEach((e) => w.ecs.addComponent(e, w.Q, { y: 1 })))).toBe("no error");
		expect(code(() => w.ids.forEach((e) => w.ecs.despawn(e)))).toBe("no error");
	});
});

describe("a member of the walked component or relation", () => {
	// contract: QUERY-18
	it("can't leave a sparse component, and can leave another one", () => {
		for (const walk of ["forEachEntity", "forEachIds"] as const) {
			const w = world();
			const { ecs, S, T, ids, linked } = w;
			const act = (run: () => void) => {
				let done = false;
				const once = () => {
					if (!done) run();
					done = true;
				};
				return code(() => ecs.query(S)[walk](once));
			};
			expect(act(() => ecs.removeComponent(ids[2], S))).toBe(REFUSED);
			// Its archetype isn't the one that the walk is on.
			expect(act(() => ecs.despawn(linked))).toBe(REFUSED);
			expect(ecs.isAlive(linked)).toBe(DEV);
			expect(act(() => ecs.removeComponent(ids[3], T))).toBe("no error");
		}
	});

	// contract: QUERY-18
	it("can't leave by a command and a flush", () => {
		const w = world();
		const run = (ctx: SystemContext) =>
			w.ecs.query(w.S).forEachEntity(() => {
				if (!ctx.hasSparse(w.linked, w.S)) return;
				ctx.commands.remove(w.linked, w.S as never);
				ctx.flush();
			});
		expect(within(w, run)).toBe(REFUSED);
	});

	// contract: QUERY-18
	it("can't leave a relation, and can lose one of its targets", () => {
		const w = world();
		const { ecs, M, R, root, other, ids, linked } = w;
		const act = (relation: typeof M | typeof R, run: () => void) =>
			first((cb) => ecs.query().andRelation(relation).forEachEntity(cb), run);
		expect(act(R, () => ecs.relations.remove(ids[2], R))).toBe(REFUSED);
		expect(act(M, () => ecs.relations.remove(linked, M, other))).toBe(REFUSED);
		expect(act(M, () => ecs.relations.remove(ids[1], M))).toBe(REFUSED);
		if (DEV) expect(ecs.relations.targetsOf(ids[1], M)).toEqual([root, other]);
		if (DEV) expect(ecs.relations.targetsOf(linked, M)).toEqual([other]);
		if (DEV) expect(ecs.relations.sourcesOf(root, R)).toEqual(ids.slice(1));
		expect(act(M, () => ecs.relations.remove(ids[3], M, other))).toBe("no error");
		expect(act(M, () => ecs.relations.remove(ids[4], R))).toBe("no error");
	});

	// contract: QUERY-18
	it("can't lose its target to a despawn, and the refused despawn changes nothing", () => {
		const w = world();
		const { ecs, M, R, S, other, linked } = w;
		const hash = ecs.snapshots.stateHash();
		// The death of a target clears the links to it.
		const act = () =>
			first(
				(cb) => ecs.query().andRelation(M).forEachEntity(cb),
				() => ecs.despawn(other)
			);
		expect(act()).toBe(REFUSED);
		if (DEV) expect(ecs.snapshots.stateHash()).toBe(hash);
		else return;
		expect(ecs.relations.targetsOf(linked, M)).toEqual([other]);
		expect(
			first(
				(cb) => ecs.query(S).andRelation(R).forEachEntity(cb),
				() => ecs.despawn(other)
			)
		).toBe("no error");
	});

	// contract: QUERY-18
	it.runIf(DEV)("a refused flush of despawns ends none of them", () => {
		const w = world();
		const { ecs, P, free, ids } = w;
		const hash = ecs.snapshots.stateHash();
		const run = (ctx: SystemContext) =>
			first(
				(cb) => ecs.query(P).forEachEntity(cb),
				() => {
					ctx.commands.despawn(free);
					ctx.commands.despawn(ids[2]);
					ctx.flush();
				}
			);
		let refused = "";
		expect(within(w, (ctx) => void (refused = run(ctx)))).toBe("no error");
		expect(refused).toBe(ECS_ERROR.STRUCTURAL_DURING_ITERATION);
		expect([ecs.isAlive(free), ecs.isAlive(ids[2])]).toEqual([true, true]);
		expect(ecs.snapshots.stateHash()).toBe(hash);
	});

	const WALKS: [string, (w: ReturnType<typeof world>, cb: () => void) => void][] = [
		["forEachArchetype", ({ ecs, P }, cb) => ecs.query(P).forEachArchetype(cb)],
		["forEachColumns", ({ ecs, P }, cb) => ecs.query(P).forEachColumns(cb)],
		["some", ({ ecs, P }, cb) => void ecs.query(P).some(() => (cb(), true))],
		["with disabled rows", ({ ecs, P }, cb) => ecs.query(P).includeDisabled().forEachArchetype(cb)],
		["changed", ({ ecs, P }, cb) => ecs.query(P).changed(P).forEachArchetype(cb)],
		["changed columns", ({ ecs, P }, cb) => ecs.query(P).changed(P).forEachColumns(cb)]
	];
	// contract: QUERY-18
	it.runIf(DEV).each(WALKS)("a refused despawn in %s ends nothing", (_name, walk) => {
		for (const how of ["host", "flush"]) {
			const w = world();
			const { ecs, P, free, ids } = w;
			const Owns = ecs.relations.register({ exclusive: true, onDeleteTarget: "delete" });
			const boss = ecs.spawn();
			for (const e of ids) if (ecs.hasComponent(e, P)) ecs.relations.add(e, Owns, boss);
			const hash = ecs.snapshots.stateHash();
			const attempt = (act: () => void) => first((cb) => walk(w, cb as () => void), act);
			let refused = "";
			if (how === "host") refused = attempt(() => ecs.despawn(boss));
			else
				within(w, (ctx) => {
					refused = attempt(() => {
						ctx.commands.despawn(free).despawn(boss);
						ctx.flush();
					});
				});
			expect([how, refused]).toEqual([how, ECS_ERROR.STRUCTURAL_DURING_ITERATION]);
			expect([ecs.isAlive(free), ecs.isAlive(boss)]).toEqual([true, true]);
			expect(ecs.snapshots.stateHash()).toBe(hash);
		}
	});

	it("control: can leave after the walk, and in a walk of something else", () => {
		const { ecs, P, Q, S, ids } = world();
		const run = () =>
			ecs.query(Q).forEachEntity(() => {
				if (ecs.hasSparse(ids[1], S)) ecs.removeComponent(ids[1], S);
			});
		expect(code(run)).toBe("no error");
		const seen: EntityID[] = [];
		ecs.query(P, S).forEachEntity((e) => void seen.push(e));
		expect(code(() => seen.forEach((e) => ecs.removeComponent(e, S)))).toBe("no error");
		expect(seen).toHaveLength(4);
	});
});

describe("a walk that settles its entities first", () => {
	const names = (w: World, got: EntityID[]) => got.map((e) => w.ids.indexOf(e));

	// contract: RELATION-17
	it("a hierarchy gives the entities and the order from its start", () => {
		const w = world();
		const { ecs, P, R, ids, root } = w;
		const got: EntityID[] = [];
		ecs
			.query(P)
			.hierarchy(R)
			.forEachEntity((e) => {
				got.push(e);
				if (e !== root) return;
				ecs.relations.remove(ids[1], R);
				ecs.relations.add(ids[2], R, ids[4]);
				ecs.despawn(ids[3]);
				ecs.spawnBundle(P({ x: 9 }));
			});
		expect(names(w, got)).toEqual([0, 1, 2, 3, 4]);
	});

	// contract: RELATION-19
	it("forEachRelatedTo can despawn or unlink each source that it gives", () => {
		for (const how of ["despawn", "unlink"] as const) {
			const w = world();
			const { ecs, M, other } = w;
			let n = 0;
			ecs.query().forEachRelatedTo(other, (e) => {
				n++;
				if (how === "despawn") ecs.despawn(e);
				else ecs.relations.remove(e, M);
			});
			expect([how, n, ecs.relations.sourcesOf(other, M)]).toEqual([how, 5, []]);
		}
	});

	// contract: RELATION-19
	it("forEachRelatedTo leaves out a source that left the query before its turn", () => {
		const leave: Record<string, (w: World, e: EntityID) => void> = {
			"a dense component": ({ ecs, P }, e) => ecs.removeComponent(e, P),
			"a sparse component": ({ ecs, S }, e) => ecs.removeComponent(e, S),
			disabled: ({ ecs }, e) => ecs.disable(e)
		};
		for (const [how, act] of Object.entries(leave)) {
			const w = world();
			const { ecs, P, S, T, R, root, ids } = w;
			const got: EntityID[] = [];
			ecs.query(P, S).forEachRelatedTo(root, (e) => {
				got.push(e);
				if (e !== ids[1]) return;
				ecs.relations.remove(ids[2], R);
				ecs.removeComponent(ids[2], T);
				act(w, ids[3]);
			});
			expect([how, names(w, got)]).toEqual([how, [1, 2, 4]]);
		}
	});

	// contract: RELATION-19
	it("forEachRelatedTo never gives a dead id, also when a new entity has its slot", () => {
		const w = world();
		const { ecs, P, root, ids } = w;
		const got: EntityID[] = [];
		let taken: EntityID | undefined;
		ecs.query(P).forEachRelatedTo(root, (e) => {
			got.push(e);
			if (taken !== undefined) return;
			ecs.despawn(ids[3]);
			taken = ecs.spawnBundle(P({ x: 9 }));
		});
		expect((taken as number) & 0xfffff).toBe((ids[3] as number) & 0xfffff);
		expect(names(w, got)).toEqual([1, 2, 4]);
	});
});

// contract: ROW-11
it("a batch call in forEachArchetype and forEachColumns is refused, and changes nothing", () => {
	for (const walk of ["forEachArchetype", "forEachColumns"] as const) {
		const w = world();
		for (const move of ["ecs.batchAddComponent", "ecs.batchRemoveComponent"]) {
			const hash = w.ecs.snapshots.stateHash();
			const act = () => MOVES[move](w, w.root);
			const got = code(() => (w.ecs.query(w.P)[walk] as (cb: () => void) => void)(act));
			expect(got).toBe(REFUSED);
			if (DEV) expect(w.ecs.snapshots.stateHash()).toBe(hash);
			else return;
		}
	}
});

it("a batch call on another archetype, and one that moves nothing, work in a walk", () => {
	const { ecs, P, Q } = world();
	const at = (def: typeof P | typeof Q) => {
		const out: number[] = [];
		ecs.query(def as typeof P).forEachArchetype((arch) => void out.push(arch.id as number));
		return out[0] as never;
	};
	const [ofP, ofQ] = [at(P), at(Q)];
	const run = () =>
		ecs.query(P).forEachArchetype(() => {
			ecs.batchAddComponent(ofP, P, { x: 1 });
			ecs.batchRemoveComponent(ofP, Q);
			ecs.batchAddComponent(ofQ, P, { x: 1 });
		});
	expect(code(run)).toBe("no error");
	expect(ecs.query(P, Q).entityCount).toBe(3);
});
