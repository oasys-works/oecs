/** SAFE-144: two worlds with one hash give their entities the same ids, now and later. */

import { describe, expect, it } from "vitest";
import {
	ECS,
	HostCommandRecorder,
	SCHEDULE,
	installHostCommands,
	replayCommandLog
} from "../../../../index";
import type { EntityID } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { maxBytes: 4 << 20 },
		plugins: [snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" });
	const Tag = ecs.registerTag();
	const recorder = new HostCommandRecorder();
	const queue = installHostCommands(ecs, { recorder });
	const boom = { on: false };
	const system = ecs.registerSystem({
		exclusive: true,
		reads: [],
		writes: [],
		fn: (ctx) => {
			if (!boom.on) return;
			ctx.commands.spawn();
			ctx.flush();
			throw new Error("boom");
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, system);
	const spawnP = (x: number) => ecs.spawnBundle(P({ x })) as EntityID;
	const first = spawnP(1);
	const second = spawnP(2);
	return {
		ecs,
		P,
		Tag,
		recorder,
		queue,
		boom,
		first,
		second,
		spawnP,
		hash: () => ecs.snapshots.stateHash()
	};
}

type World = ReturnType<typeof build>;

const CHANGES: Record<string, (w: World) => void> = {
	"an entity that another one replaced": (w) => {
		w.ecs.despawn(w.second);
		w.spawnP(2);
	},
	"an entity without a component": (w) => {
		w.ecs.spawn();
	},
	"an entity without a component that is gone again": (w) => {
		w.ecs.despawn(w.ecs.spawn());
	},
	"the values of two entities, the other way round": (w) => {
		w.ecs.despawn(w.first);
		w.ecs.despawn(w.second);
		const [a, b] = [w.ecs.spawn(), w.ecs.spawn()];
		w.ecs.addComponent(b, w.P, { x: 1 }).addComponent(a, w.P, { x: 2 });
	}
};

describe("SAFE-144, the hash covers the ids", () => {
	it("control: the same calls give the same hash", () => {
		for (const change of Object.values(CHANGES)) {
			const [a, b] = [build(), build()];
			change(a);
			change(b);
			expect(a.hash()).toBe(b.hash());
		}
	});

	it.each(Object.keys(CHANGES))("sees %s", (name) => {
		const [a, b] = [build(), build()];
		CHANGES[name](a);
		expect(a.hash()).not.toBe(b.hash());
	});

	// contract: HASH-6
	it("sees the order of the free slots, because it decides the next ids", () => {
		const [a, b] = [build(), build()];
		for (const id of [a.first, a.second]) a.ecs.despawn(id);
		for (const id of [b.second, b.first]) b.ecs.despawn(id);
		expect(a.hash()).not.toBe(b.hash());
		expect(a.ecs.spawn()).not.toBe(b.ecs.spawn());
	});

	it("control: a save, a failed transact and a repeated call don't change it", () => {
		const w = build();
		CHANGES["an entity that another one replaced"](w);
		w.ecs.startup();
		const before = w.hash();
		expect(w.hash()).toBe(before);
		const save = w.ecs.snapshots.capture();
		w.boom.on = true;
		expect(() => w.ecs.transact(0.01)).toThrow("boom");
		expect(w.hash()).toBe(before);
		CHANGES["an entity without a component"](w);
		expect(w.hash()).not.toBe(before);
		w.ecs.snapshots.restore(save);
		expect(w.hash()).toBe(before);
	});

	it.each(Object.keys(CHANGES))("a replay throws without %s", (name) => {
		const live = build();
		live.ecs.startup();
		live.ecs.update(0.01);
		CHANGES[name](live);
		live.ecs.update(0.01);
		const log = live.recorder.log();
		const plain = build();
		expect(() => replayCommandLog(plain.ecs, plain.queue, log)).toThrow(/tick 1 of the log/);
		const twin = build();
		replayCommandLog(twin.ecs, twin.queue, log, {
			beforeTick: (_tick, index) => {
				if (index === 1) CHANGES[name](twin);
			}
		});
		expect(twin.hash()).toBe(live.hash());
	});
});

describe("SAFE-144, a hash of entities without a row", () => {
	// contract: HASH-6
	it("sees which life of a slot an entity with no component is in", () => {
		const of = (lives: number) => {
			const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
			for (let i = 1; i < lives; i++) ecs.despawn(ecs.spawn());
			const e = ecs.spawn();
			return [ecs.snapshots.stateHash(), e] as const;
		};
		expect(of(1)[1]).not.toBe(of(2)[1]);
		expect(of(1)[0]).not.toBe(of(2)[0]);
		expect(of(2)[0]).toBe(of(2)[0]);
	});

	// contract: HASH-7
	it("sees that the last row of an archetype is disabled", () => {
		const { ecs, second, hash } = build();
		const before = hash();
		ecs.disable(second);
		expect(hash()).not.toBe(before);
		ecs.enable(second);
		expect(hash()).toBe(before);
	});
});
