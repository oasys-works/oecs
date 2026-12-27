import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemContext } from "../../system_context";
import { bytesAllocatedIn } from "../memory_helpers";

describe("adds and removes of the same components in one flush", () => {
	const make = (count: number, body: (ctx: SystemContext, w: ReturnType<typeof setup>) => void) => {
		const w = setup(count);
		w.world.addSystems(
			SCHEDULE.UPDATE,
			w.world.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => body(ctx, w) })
		);
		w.world.startup();
		return w;
	};
	const setup = (count: number) => {
		const world = new ECS();
		const comps = [0, 1, 2, 3].map(() => world.registerComponent({ v: "i32" }));
		const ids: EntityID[] = Array.from({ length: count }, () => world.spawn());
		return { world, comps, ids };
	};

	// contract: DEFER-7
	it("leaves each pair as its last command says", () => {
		let seed = 3;
		const below = (n: number) => {
			seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
			return (seed >> 8) % n;
		};
		const model = new Map<string, number>();
		const { world, comps, ids } = make(300, (ctx, w) => {
			const commands = 1 + below(1500);
			for (let k = 0; k < commands; k++) {
				const i = below(w.ids.length);
				const c = below(4);
				if (below(2) === 0) {
					ctx.commands.add(w.ids[i], w.comps[c], { v: k });
					model.set(`${i}/${c}`, k);
				} else {
					ctx.commands.remove(w.ids[i], w.comps[c]);
					model.delete(`${i}/${c}`);
				}
			}
		});
		for (let frame = 0; frame < 40; frame++) {
			world.update(0);
			const got = new Map<string, number>();
			for (let i = 0; i < ids.length; i++)
				for (let c = 0; c < 4; c++)
					if (world.hasComponent(ids[i], comps[c]))
						got.set(`${i}/${c}`, world.getField(ids[i], comps[c], "v"));
			expect([...got].sort()).toEqual([...model].sort());
		}
	});

	it("does not allocate for each command", async () => {
		const { world } = make(1000, (ctx, { ids, comps }) => {
			for (const e of ids) {
				ctx.commands.remove(e, comps[0]);
				ctx.commands.add(e, comps[0], { v: 1 });
			}
		});
		for (let i = 0; i < 200; i++) world.update(0);
		const calls = 50;
		const bytes = await bytesAllocatedIn(["_settleCommandOrder", "keyOf", "find"], () => {
			for (let i = 0; i < calls; i++) world.update(0);
		});
		expect(bytes / calls).toBeLessThan(2000);
	});
});
