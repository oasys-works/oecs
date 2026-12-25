import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { eventKey, signalKey } from "../../../core/ecs/event";
import { bytesAllocatedIn, heapAfterGc } from "../../../core/ecs/__tests__/memory_helpers";
import { events } from "..";

function setup() {
	const world = ECS.create({ plugins: [events()] });
	const Hit = eventKey<{ target: number; amount: number }>("Hit");
	const Ping = signalKey("Ping");
	world.events.register(Hit, ["target", "amount"]);
	world.events.registerSignal(Ping);
	world.startup();
	const values = { target: 1, amount: 2 };
	const emit = (n: number): void => {
		for (let i = 0; i < n; i++) world.events.emit(Hit, values);
	};
	return { world, Hit, Ping, emit };
}

describe("Event memory", () => {
	it("emits in warm frames without allocating", async () => {
		const { world, Ping, emit } = setup();
		const cycle = (): void => {
			emit(100);
			world.events.emit(Ping);
			world.update(0);
		};
		for (let i = 0; i < 300; i++) cycle();
		const cycles = 300;
		const bytes = await bytesAllocatedIn(["emit", "emitSignal", "clear"], () => {
			for (let i = 0; i < cycles; i++) cycle();
		});
		expect(bytes / (cycles * 100)).toBeLessThan(1);
	});

	it("emits one signal in a warm frame without allocating", async () => {
		const { world, Ping } = setup();
		const cycle = (): void => {
			world.events.emit(Ping);
			world.update(0);
		};
		for (let i = 0; i < 1000; i++) cycle();
		const cycles = 2000;
		const bytes = await bytesAllocatedIn(["emit", "emitSignal", "clear"], () => {
			for (let i = 0; i < cycles; i++) cycle();
		});
		expect(bytes / cycles).toBeLessThan(8);
	});

	it("gives back the memory of one very large frame", async () => {
		const { world, emit } = setup();
		emit(100);
		world.update(0);
		const before = await heapAfterGc();
		emit(300_000);
		world.update(0);
		// The events are gone when the update after that starts.
		world.update(0);
		expect((await heapAfterGc()) - before).toBeLessThan(2_000_000);
	});

	it("shows a reader only the events since its previous run, however it reads the column", () => {
		const { world, Hit, emit } = setup();
		emit(50);
		expect(world.events.read(Hit).length).toBe(50);
		world.update(0);
		const hits = world.events.read(Hit);
		expect([hits.length, hits.amount.length]).toEqual([0, 0]);

		world.events.emit(Hit, { target: 7, amount: 8 });
		expect(hits.length).toBe(1);
		expect(hits.amount.length).toBe(1);
		expect([...hits.amount]).toEqual([8]);
		expect(hits.target.slice()).toEqual([7]);
		expect(hits.amount[1]).toBeUndefined();
	});
});
