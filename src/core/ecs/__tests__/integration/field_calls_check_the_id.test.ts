import { describe, expect, it, vi } from "vitest";
import {
	ECS,
	ECS_ERROR,
	getEntityIndex,
	SCHEDULE,
	type ComponentDef,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { DEV } from "../../../../dev_flag";

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1, columnCapacity: 4, maxBytes: 4 << 20 },
		plugins: [snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const add = (x: number) => ecs.spawnBundle(P({ x }), S({ x }));
	const first = add(1);
	const old = add(2);
	ecs.despawn(old);
	const heir = add(3);
	const gone = add(4);
	ecs.despawn(gone);
	let job: (ctx: SystemContext) => void = () => {};
	const fn = (ctx: SystemContext) => job(ctx);
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn })
	);
	ecs.startup();
	const inSystem = (run: (ctx: SystemContext) => void) => {
		job = run;
		ecs.update(1 / 60);
	};
	return { ecs, P, S, first, old, heir, gone, inSystem };
}
type World = ReturnType<typeof build>;
type Fields = Pick<ECS, "getField" | "setField" | "updateField" | "tryGetField">;
type X = ComponentDef<{ x: "i32" }>;

const BAD: Record<string, (w: World) => unknown> = {
	undefined: () => undefined,
	null: () => null,
	NaN: () => NaN,
	zero: () => 0,
	"a fraction": () => 0.5,
	"a fraction of a live id": (w) => w.first + 0.5,
	"a negative live id": (w) => -w.first,
	"a live id as text": (w) => String(w.first),
	"a live id plus 2^32": (w) => w.first + 2 ** 32,
	"an id whose slot was reused": (w) => w.old,
	"a despawned id": (w) => w.gone,
	"an id whose slot was never used": (w) => w.first + 500
};
const CALLS: Record<string, (on: Fields, id: EntityID, def: X) => unknown> = {
	getField: (on, id, def) => on.getField(id, def, "x"),
	setField: (on, id, def) => on.setField(id, def, "x", 99),
	updateField: (on, id, def) => on.updateField(id, def, "x", (x) => x + 99)
};
const HOSTS: Record<string, (w: World, run: (on: Fields) => void) => void> = {
	ecs: (w, run) => run(w.ecs),
	ctx: (w, run) => w.inSystem((ctx) => run(ctx as unknown as Fields))
};
const notAlive = expect.objectContaining({ category: ECS_ERROR.ENTITY_NOT_ALIVE });

describe.each(Object.keys(HOSTS))("%s", (host) => {
	describe.each(["dense", "sparse"] as const)("with a %s component", (storage) => {
		const defOf = (w: World) => (storage === "dense" ? w.P : w.S) as unknown as X;
		// Runs outside the assertion too, so a system that never ran cannot pass.
		const during = (w: World, run: (on: Fields) => void) => {
			const ran = vi.fn(run);
			HOSTS[host](w, ran);
			expect(ran).toHaveBeenCalledTimes(1);
		};

		// contract: ENTITY-12
		it.each(Object.keys(CALLS))("%s refuses each bad id and changes nothing", (call) => {
			for (const [name, idOf] of Object.entries(BAD)) {
				const w = build();
				const values = () =>
					[w.first, w.heir].map((e) => [w.ecs.getField(e, w.P, "x"), w.ecs.getField(e, w.S, "x")]);
				const before = values();
				const id = idOf(w) as EntityID;
				during(w, (on) => {
					const hash = w.ecs.snapshots.stateHash();
					expect(() => CALLS[call](on, id, defOf(w)), name).toThrow(notAlive);
					expect(w.ecs.snapshots.stateHash(), name).toBe(hash);
				});
				expect(values(), name).toEqual(before);
			}
		});

		it("updateField does not call its function for a bad id", () => {
			const w = build();
			const fn = vi.fn((x: number) => x);
			during(w, (on) => {
				expect(() => on.updateField(w.old, defOf(w), "x", fn)).toThrow(notAlive);
			});
			expect(fn).not.toHaveBeenCalled();
		});

		// contract: ENTITY-12
		it("control: the ids are what they say, and live ones work", () => {
			const w = build();
			expect(getEntityIndex(w.old)).toBe(getEntityIndex(w.heir));
			expect(w.old).not.toBe(w.heir);
			during(w, (on) => {
				const def = defOf(w);
				expect([on.getField(w.first, def, "x"), on.getField(w.heir, def, "x")]).toEqual([1, 3]);
				on.setField(w.heir, def, "x", 7);
				expect(on.updateField(w.heir, def, "x", (x) => x + 1)).toBe(8);
				expect([on.getField(w.first, def, "x"), on.getField(w.heir, def, "x")]).toEqual([1, 8]);
				expect(on.tryGetField(w.old, def, "x")).toBe(undefined);
			});
		});
	});
});

describe("a dead id in production", () => {
	// contract: ENTITY-12
	it.runIf(!DEV)("a read and a write of a field throw", () => {
		const { ecs, P, S, gone } = build();
		for (const def of [P, S])
			for (const call of [
				() => ecs.getField(gone, def, "x"),
				() => ecs.setField(gone, def, "x", 2)
			])
				expect(call).toThrow(expect.objectContaining({ category: ECS_ERROR.ENTITY_NOT_ALIVE }));
	});
});
