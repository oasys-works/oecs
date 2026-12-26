/** SAFE-86: a layout listener that leaves in its own call takes nothing from the others. */

import { describe, expect, it } from "vitest";
import { ECS } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";

function build() {
	const ecs = new ECS({ memory: { columnCapacity: 1, maxBytes: 4 << 20 } });
	const heard: string[] = [];
	const listen = (name: string, then?: () => void) =>
		ecs.subscribeLayout({
			setLayout: () => {
				heard.push(name);
				then?.();
			}
		});
	let next = 0;
	const publish = () => {
		heard.length = 0;
		const C = ecs.registerComponent({ x: "i32" }, { name: `C${next++}` });
		ecs.spawnBundle(C({ x: 1 }));
		const seen = heard.slice();
		return seen;
	};
	return { ecs, listen, publish };
}

describe("subscribeLayout", () => {
	it("control: every listener hears each publication", () => {
		const { listen, publish } = build();
		for (const name of ["a", "b", "c"]) listen(name);
		const seen = publish();
		expect(seen.length).toBeGreaterThanOrEqual(3);
		expect(seen.slice(0, 3)).toEqual(["a", "b", "c"]);
	});

	// contract: BACKEND-4
	it("a listener that leaves in its own call", () => {
		const { listen, publish } = build();
		let leave = () => {};
		listen("a");
		leave = listen("b", () => leave());
		listen("c");
		expect(publish().slice(0, 3)).toEqual(["a", "b", "c"]);
		expect(publish()).not.toContain("b");
	});

	// contract: BACKEND-4
	it("a listener that removes the next one", () => {
		const { listen, publish } = build();
		let leave = () => {};
		listen("a", () => leave());
		leave = listen("b");
		listen("c");
		expect(publish()).toContain("c");
		expect(publish()).not.toContain("b");
	});

	// contract: BACKEND-4
	it("a listener that was removed hears nothing more, also in the same publication", () => {
		const { listen, publish } = build();
		let leave = () => {};
		listen("a", () => leave());
		leave = listen("b");
		expect(publish()).not.toContain("b");
	});

	// contract: BACKEND-4
	it("one listener that is subscribed twice leaves once for each call", () => {
		const { ecs, publish } = build();
		let calls = 0;
		const listener = { setLayout: () => void calls++ };
		const first = ecs.subscribeLayout(listener);
		ecs.subscribeLayout(listener);
		first();
		first();
		calls = 0;
		publish();
		expect(calls).toBeGreaterThan(0);
	});
});

describe("onTransact", () => {
	const saved = (leaves: boolean) => {
		const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [snapshots()] });
		const calls: string[] = [];
		const hook = (name: string, then?: () => void) =>
			ecs.onTransact(() => {
				calls.push(name);
				then?.();
				return () => {};
			});
		let leave = () => {};
		hook("a");
		leave = hook("b", () => leaves && leave());
		hook("c");
		ecs.startup();
		ecs.transact(0);
		return calls;
	};

	// contract: PLUGIN-11
	it("a hook that leaves in its own call", () => {
		expect(saved(true)).toEqual(["a", "b", "c"]);
	});

	it("control: a hook that stays", () => {
		expect(saved(false)).toEqual(["a", "b", "c"]);
	});
});
