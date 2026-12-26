import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import type { RelationDef } from "../../../core/ecs/relation";
import { SCHEDULE } from "../../../core/ecs/phase";
import { relations } from "../index";
import { snapshots } from "../../snapshots";

type Policy = "keep" | "clear" | "delete";

function random(seed: number): (n: number) => number {
	let s = seed;
	return (n) => {
		s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
		return ((s ^ (s >>> 13)) >>> 0) % n;
	};
}

function build(entities = 64) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities },
		plugins: [relations(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const kinds: { def: RelationDef; policy: Policy; multi: boolean }[] = [];
	for (const policy of ["keep", "clear", "delete"] as const) {
		for (const multi of [false, true]) {
			const def = multi
				? ecs.relations.register({ multi: true, onDeleteTarget: policy })
				: ecs.relations.register({ onDeleteTarget: policy });
			kinds.push({ def, policy, multi });
		}
	}
	return { ecs, P, kinds, spawn: () => ecs.spawnBundle(P({ x: 1 })) };
}

class Model {
	readonly alive = new Set<EntityID>();
	readonly links: Map<EntityID, Set<EntityID>>[];
	constructor(readonly kinds: readonly { policy: Policy; multi: boolean }[]) {
		this.links = kinds.map(() => new Map());
	}
	link(k: number, src: EntityID, tgt: EntityID): void {
		const targets = this.kinds[k].multi
			? (this.links[k].get(src) ?? new Set())
			: new Set<EntityID>();
		this.links[k].set(src, targets.add(tgt));
	}
	unlink(k: number, src: EntityID, tgt: EntityID): void {
		const targets = this.links[k].get(src);
		if (targets?.delete(tgt) && targets.size === 0) this.links[k].delete(src);
	}
	destroy(id: EntityID): void {
		if (!this.alive.delete(id)) return;
		for (let k = 0; k < this.kinds.length; k++) {
			this.links[k].delete(id);
			if (this.kinds[k].policy === "keep") continue;
			for (const [src, targets] of this.links[k]) {
				if (!targets.has(id)) continue;
				if (this.kinds[k].policy === "delete") this.destroy(src);
				else this.unlink(k, src, id);
			}
		}
	}
}

function expectSame({ ecs, kinds }: ReturnType<typeof build>, model: Model): void {
	const sorted = (ids: Iterable<EntityID>) => [...ids].sort((a, b) => a - b);
	for (let k = 0; k < kinds.length; k++) {
		const { def } = kinds[k];
		const sources = new Map<EntityID, EntityID[]>();
		for (const e of model.alive) {
			expect(ecs.isAlive(e)).toBe(true);
			const targets = sorted(model.links[k].get(e) ?? []);
			expect(ecs.relations.targetsOf(e, def)).toEqual(targets);
			expect(ecs.relations.has(e, def)).toBe(targets.length > 0);
			for (const t of targets) sources.set(t, [...(sources.get(t) ?? []), e]);
		}
		for (const e of model.alive) {
			expect(ecs.relations.sourcesOf(e, def)).toEqual(sorted(sources.get(e) ?? []));
		}
		expect(ecs.relations.pairsOf(def).length).toBe(
			[...model.links[k].values()].reduce((n, t) => n + t.size, 0)
		);
	}
}

describe("links after a target dies, against a model", () => {
	// contract: RELATION-1, RELATION-5, RELATION-8
	it.each([1, 2, 3, 4, 5, 6, 7, 8])("host and system despawns, seed %i", (seed) => {
		const rnd = random(seed);
		const w = build();
		const { ecs, kinds, spawn } = w;
		const model = new Model(kinds);
		let doomed: EntityID[] = [];
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				reads: [],
				writes: [],
				exclusive: true,
				fn: (ctx) => {
					for (const e of doomed) ctx.commands.despawn(e);
				}
			})
		);
		ecs.startup();
		let saved: { bytes: Uint8Array; alive: EntityID[]; links: [EntityID, EntityID[]][][] } | null =
			null;
		for (let step = 0; step < 250; step++) {
			const live = [...model.alive];
			const pick = (): EntityID => live[rnd(live.length)];
			const k = rnd(kinds.length);
			const op = live.length < 8 ? 0 : rnd(live.length > 45 ? 14 : 12);
			if (op < 2) model.alive.add(spawn());
			else if (op < 8) {
				const [src, tgt] = [pick(), pick()];
				ecs.relations.add(src, kinds[k].def, tgt);
				model.link(k, src, tgt);
			} else if (op === 8) {
				const [src, tgt] = [pick(), pick()];
				ecs.relations.remove(src, kinds[k].def, tgt);
				model.unlink(k, src, tgt);
			} else if (op === 9) {
				saved = {
					bytes: ecs.snapshots.capture(),
					alive: live,
					links: model.links.map((m) => [...m].map(([s, t]) => [s, [...t]]))
				};
			} else if (op === 10 && saved !== null) {
				ecs.snapshots.restore(saved.bytes);
				model.alive.clear();
				for (const e of saved.alive) model.alive.add(e);
				saved.links.forEach((entries, i) => {
					model.links[i].clear();
					for (const [s, t] of entries) model.links[i].set(s, new Set(t));
				});
			} else if (rnd(2) === 0) {
				const e = pick();
				ecs.despawn(e);
				model.destroy(e);
			} else {
				doomed = [...new Set([pick(), pick(), pick()])];
				ecs.update(0);
				for (const e of doomed) model.destroy(e);
			}
			if (step % 5 === 0) expectSame(w, model);
		}
		expectSame(w, model);
	});
});

describe("a clear relation", () => {
	// contract: RELATION-8
	it("cleans a target far past the starting capacity", () => {
		const { ecs, kinds, spawn } = build(20_000);
		const { def } = kinds[2];
		const ids = Array.from({ length: 10_000 }, spawn);
		const [src, tgt] = [ids[0], ids[9_999]];
		ecs.relations.add(src, def, tgt);
		ecs.despawn(tgt);
		expect(ecs.relations.has(src, def)).toBe(false);
	});

	// contract: RELATION-8
	it("cleans a target that was linked before one far past the starting capacity", () => {
		const { ecs, kinds, spawn } = build(20_000);
		const { def } = kinds[2];
		const ids = Array.from({ length: 10_000 }, spawn);
		ecs.relations.add(ids[0], def, ids[1]);
		ecs.relations.add(ids[2], def, ids[9_999]);
		ecs.despawn(ids[1]);
		expect(ecs.relations.has(ids[0], def)).toBe(false);
	});

	// contract: RELATION-8
	it("cleans the entity that reuses a target's slot", () => {
		const { ecs, kinds, spawn } = build();
		const { def } = kinds[2];
		const src = spawn();
		let tgt = spawn();
		for (let i = 0; i < 5; i++) {
			ecs.relations.add(src, def, tgt);
			ecs.despawn(tgt);
			expect(ecs.relations.targetOf(src, def as RelationDef<"exclusive">)).toBeUndefined();
			tgt = spawn();
		}
	});

	it("leaves the same store order in a world and in its restored copy", () => {
		const { ecs, kinds, spawn, P } = build();
		const { def } = kinds[2];
		const ids = Array.from({ length: 12 }, spawn);
		for (const i of [7, 3, 9, 1, 5]) ecs.relations.add(ids[i], def, ids[0]);
		for (const i of [2, 8, 4]) ecs.relations.add(ids[i], def, ids[6]);
		ecs.startup();
		const save = ecs.snapshots.capture();
		const after = (): EntityID[] => {
			ecs.snapshots.restore(save);
			ecs.despawn(ids[0]);
			const seen: EntityID[] = [];
			ecs
				.query(P)
				.andRelation(def)
				.forEachEntity((e) => seen.push(e));
			return seen;
		};
		const first = after();
		expect(first.length).toBe(3);
		expect(after()).toEqual(first);
	});
});
