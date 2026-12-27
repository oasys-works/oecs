import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";
import { SCHEDULE } from "../../phase";
import type { SystemContext } from "../../system_context";
import { bytesAllocatedIn, heapAfterGc } from "../memory_helpers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";

const PER_FRAME = 100;

function setup() {
	const world = ECS.create({ plugins: [relations(), snapshots()] });
	const Pos = world.registerComponent({ x: "f64" });
	const Mark = world.registerTag();
	let body: (ctx: SystemContext) => void = () => {};
	world.addSystems(
		SCHEDULE.UPDATE,
		world.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => body(ctx) })
	);
	const Owns = world.relations.register({ onDeleteTarget: "delete" });
	world.startup();
	const spawn = (n: number): EntityID[] =>
		Array.from({ length: n }, () => world.spawn(world.template(Pos({ x: 0 }))));
	const frame = (fn: (ctx: SystemContext) => void): void => {
		body = fn;
		world.update(0);
		body = () => {};
	};
	return { world, Pos, Mark, Owns, spawn, frame };
}

describe("Deferred queue memory", () => {
	// contract: PRIMITIVE-9
	it("queues commands in warm frames without allocating", async () => {
		const { world, Pos, Mark, spawn, frame } = setup();
		const ids = spawn(PER_FRAME);
		const doomed: EntityID[] = [];
		const values = { x: 1 };
		const cycle = (): void => {
			frame((ctx) => {
				for (let i = 0; i < PER_FRAME; i++) {
					ctx.commands.add(ids[i], Pos, values);
					ctx.commands.add(ids[i], Mark);
					ctx.commands.disable(ids[i]);
					doomed[i] = ctx.commands.spawn(Pos(values));
				}
			});
			frame((ctx) => {
				for (let i = 0; i < PER_FRAME; i++) {
					ctx.commands.remove(ids[i], Mark);
					ctx.commands.enable(ids[i]);
					ctx.commands.despawn(doomed[i]);
				}
			});
		};
		for (let i = 0; i < 100; i++) cycle();

		const cycles = 1000;
		const bytes = await bytesAllocatedIn(
			["queueAdd", "queueRemove", "queueDestroy", "queueToggle"],
			() => {
				for (let i = 0; i < cycles; i++) cycle();
			}
		);

		expect(world.entityCount).toBe(PER_FRAME);
		expect(bytes / (cycles * PER_FRAME)).toBeLessThan(1);
	});

	// contract: PRIMITIVE-9
	it("applies commands in warm frames without allocating a list of archetypes", async () => {
		const { world, Mark, spawn, frame } = setup();
		const [e] = spawn(2);
		const cycle = (): void => {
			frame((ctx) => void ctx.commands.add(e, Mark));
			frame((ctx) => void ctx.commands.remove(e, Mark));
		};
		for (let i = 0; i < 500; i++) cycle();

		const cycles = 2000;
		const bytes = await bytesAllocatedIn(["_flushAdds", "_flushRemoves"], () => {
			for (let i = 0; i < cycles; i++) cycle();
		});

		expect(world.hasComponent(e, Mark)).toBe(false);
		expect(bytes / cycles).toBeLessThan(8);
	});

	it("lets go of the caller's values once they are applied", async () => {
		const { Pos, spawn, frame } = setup();
		const [e] = spawn(1);
		const ref = (() => {
			const values = { x: 7 };
			frame((ctx) => void ctx.commands.add(e, Pos, values));
			return new WeakRef(values);
		})();
		await heapAfterGc();
		expect(ref.deref()).toBeUndefined();
	});

	it("lets go of the values of an add that a later remove cancels", async () => {
		const { world, Pos, spawn, frame } = setup();
		const [e] = spawn(1);
		const ref = (() => {
			const values = { x: 7 };
			frame((ctx) => {
				ctx.commands.add(e, Pos, values);
				ctx.commands.remove(e, Pos);
			});
			return new WeakRef(values);
		})();
		await heapAfterGc();
		expect(world.hasComponent(e, Pos)).toBe(false);
		expect(ref.deref()).toBeUndefined();
	});

	// contract: PRIMITIVE-9
	it("gives back the memory of one very large frame", async () => {
		const { Pos, spawn, frame } = setup();
		const [e] = spawn(1);
		const values = { x: 1 };
		const burst = (n: number): void =>
			frame((ctx) => {
				for (let i = 0; i < n; i++) {
					ctx.commands.add(e, Pos, values);
					ctx.commands.disable(e);
				}
			});
		burst(100);
		const before = await heapAfterGc();
		burst(300_000);
		expect((await heapAfterGc()) - before).toBeLessThan(2_000_000);
	});

	// contract: PRIMITIVE-9
	it("gives back the buffers of one very large frame that adds and removes one component", async () => {
		const { Mark, spawn, frame } = setup();
		const [e] = spawn(1);
		const burst = (n: number): void =>
			frame((ctx) => {
				for (let i = 0; i < n; i++) ctx.commands.add(e, Mark).remove(e, Mark);
			});
		const buffers = async (): Promise<number> => {
			await heapAfterGc();
			return process.memoryUsage().arrayBuffers;
		};
		burst(100);
		const before = await buffers();
		burst(300_000);
		burst(1);
		// V8 frees array buffers some time after the collection.
		let kept = (await buffers()) - before;
		for (let i = 0; i < 40 && kept >= 500_000; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			kept = (await buffers()) - before;
		}
		expect(kept).toBeLessThan(500_000);
	});
});

describe("Deferred queues after a longer frame", () => {
	// contract: DEFER-18
	it("applies only the commands of the current frame", () => {
		const { world, Pos, Mark, spawn, frame } = setup();
		const ids = spawn(50);
		frame((ctx) => {
			for (const e of ids) ctx.commands.add(e, Mark).disable(e);
		});
		frame((ctx) => {
			for (const e of ids) ctx.commands.remove(e, Mark).enable(e);
		});
		frame((ctx) => {
			ctx.commands.add(ids[0], Mark).disable(ids[1]);
			ctx.commands.add(ids[1], Pos, { x: 9 });
		});
		expect(ids.filter((e) => world.hasComponent(e, Mark))).toEqual([ids[0]]);
		expect(ids.filter((e) => world.isDisabled(e))).toEqual([ids[1]]);
		expect(world.getField(ids[1], Pos, "x")).toBe(9);
	});

	it("keeps call order for an add and a remove of one component", () => {
		const { world, Mark, spawn, frame } = setup();
		const ids = spawn(50);
		frame((ctx) => {
			for (const e of ids) ctx.commands.remove(e, Mark).add(e, Mark);
		});
		world.removeComponent(ids[10], Mark);
		frame((ctx) => {
			ctx.commands.add(ids[0], Mark).remove(ids[0], Mark);
			ctx.commands.remove(ids[1], Mark).add(ids[1], Mark);
			ctx.commands.add(ids[10], Mark);
		});
		expect(ids.filter((e) => !world.hasComponent(e, Mark))).toEqual([ids[0]]);
	});

	it("destroys a whole ownership chain", () => {
		const { world, Owns, spawn, frame } = setup();
		const crowd = spawn(50);
		frame((ctx) => {
			for (const e of crowd) ctx.commands.despawn(e);
		});
		const [root, child, grandchild, other] = spawn(4);
		world.relations.add(child, Owns, root);
		world.relations.add(grandchild, Owns, child);
		frame((ctx) => void ctx.commands.despawn(root));
		expect([root, child, grandchild, other].map((e) => world.isAlive(e))).toEqual([
			false,
			false,
			false,
			true
		]);
	});

	it("drops the commands of a transaction that throws", () => {
		const { world, Mark, spawn, frame } = setup();
		const ids = spawn(50);
		frame((ctx) => {
			for (const e of ids) ctx.commands.add(e, Mark);
		});
		frame((ctx) => {
			for (const e of ids) ctx.commands.remove(e, Mark);
		});
		let fail = true;
		world.addSystems(
			SCHEDULE.UPDATE,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					if (!fail) return;
					for (const e of ids) ctx.commands.add(e, Mark);
					throw new Error("stop");
				}
			})
		);
		expect(() => world.transact(0)).toThrow("stop");
		fail = false;
		world.update(0);
		expect(ids.filter((e) => world.hasComponent(e, Mark))).toEqual([]);
	});
});

describe("Deferred queue memory, the values", () => {
	// contract: PRIMITIVE-9
	it("gives back the buffer of one very large frame that adds fields", async () => {
		const { Pos, spawn, frame } = setup();
		const [e] = spawn(1);
		const values = { x: 1 };
		const burst = (n: number): void =>
			frame((ctx) => {
				for (let i = 0; i < n; i++) ctx.commands.add(e, Pos, values);
			});
		const buffers = async (): Promise<number> => {
			await heapAfterGc();
			return process.memoryUsage().arrayBuffers;
		};
		burst(100);
		const before = await buffers();
		burst(300_000);
		burst(1);
		let kept = (await buffers()) - before;
		for (let i = 0; i < 40 && kept >= 500_000; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			kept = (await buffers()) - before;
		}
		expect(kept).toBeLessThan(500_000);
	});
});

describe("Deferred queues, a removal of a longer frame", () => {
	// contract: DEFER-18
	it("does not come back when a later frame removes less", () => {
		const { world, Pos, Mark, spawn, frame } = setup();
		const ids = spawn(3);
		for (const e of ids) world.addComponent(e, Mark);
		frame((ctx) => {
			for (const e of ids) ctx.commands.remove(e, Pos);
		});
		for (const e of ids) world.addComponent(e, Pos, { x: 1 });
		frame((ctx) => void ctx.commands.remove(ids[0], Mark));
		expect(ids.map((e) => world.hasComponent(e, Pos))).toEqual([true, true, true]);
		expect(ids.map((e) => world.hasComponent(e, Mark))).toEqual([false, true, true]);
	});
});
