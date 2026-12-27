/**
 * What an event keeps of the values and the field list that a caller gives. A
 * refused emit changes nothing, and dev names the field.
 */
import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, eventKey, isEcsError, SCHEDULE, signalKey } from "../../../index";
import type { SystemContext } from "../../../index";
import type { EventKey, SignalKey } from "../../../core/ecs/event";
import { DEV } from "../../../dev_flag";
import { events } from "../index";

type Key = EventKey<Record<string, number>>;

function build(fields: string[]) {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [events()] });
	const Hit: Key = eventKey("Hit");
	const Ping = signalKey("Ping");
	ecs.events.register(Hit, fields);
	ecs.events.registerSignal(Ping);
	return { ecs, Hit, Ping };
}

type World = ReturnType<typeof build>;

function refusal(call: () => void) {
	try {
		call();
	} catch (error) {
		return isEcsError(error) ? [error.category, error.message] : error;
	}
	return "accepted";
}

/** The two ways to emit. */
const WAYS: Record<string, (w: World, call: (emit: SystemContext["emit"]) => void) => void> = {
	"ecs.events.emit": ({ ecs }, call) => call(ecs.events.emit.bind(ecs.events)),
	"ctx.emit": ({ ecs }, call) => {
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({ reads: [], writes: [], fn: (ctx) => call(ctx.emit.bind(ctx)) })
		);
		ecs.startup();
		ecs.update(0);
	}
};

describe.each(Object.entries(WAYS))("%s", (_name, inside) => {
	it("control: values for each field, and a signal without values", () => {
		const w = build(["a", "b"]);
		inside(w, (emit) => {
			emit(w.Hit, { a: 1, b: 2 });
			emit(w.Ping);
			const hits = w.ecs.events.read(w.Hit);
			expect([hits.length, [...hits.a], [...hits.b]]).toEqual([1, [1], [2]]);
			expect(w.ecs.events.read(w.Ping).length).toBe(1);
		});
	});

	// contract: EVENT-11
	it.runIf(DEV)("an event with fields and no values is refused, and changes nothing", () => {
		const w = build(["a", "b"]);
		inside(w, (emit) => {
			const refused = refusal(() => emit(w.Hit as unknown as SignalKey));
			expect(refused).toEqual([ECS_ERROR.FIELD_NOT_REGISTERED, expect.stringContaining('"a"')]);
			const hits = w.ecs.events.read(w.Hit);
			expect([hits.length, [...hits.a], [...hits.b]]).toEqual([0, [], []]);
			emit(w.Hit, { a: 1, b: 2 });
			expect([hits.length, [...hits.a], [...hits.b]]).toEqual([1, [1], [2]]);
		});
	});

	it("values for a signal change nothing but its count", () => {
		const w = build(["a"]);
		inside(w, (emit) => {
			emit(w.Ping as unknown as Key, { a: 1 });
			expect(Object.entries(w.ecs.events.read(w.Ping))).toEqual([["length", 1]]);
		});
	});
});

describe("a field with the name of an Object.prototype member", () => {
	const NAMES = ["constructor", "toString", "valueOf", "hasOwnProperty"];

	// contract: EVENT-11
	it.runIf(DEV).each(NAMES)('dev names a missing "%s"', (name) => {
		for (const values of [{}, { x: 1 }, new (class Point {})()]) {
			const w = build([name]);
			const refused = refusal(() => w.ecs.events.emit(w.Hit, values as Record<string, number>));
			expect(refused).toEqual([
				ECS_ERROR.FIELD_NOT_REGISTERED,
				expect.stringContaining(`"${name}"`)
			]);
			expect(w.ecs.events.read(w.Hit).length).toBe(0);
		}
	});

	// contract: EVENT-11
	it.each(NAMES)('control: takes "%s" from every kind of object that has it', (name) => {
		class Fields {}
		Object.defineProperty(Fields.prototype, name, { get: () => 7 });
		class More extends Fields {}
		const bare = Object.create(null) as Record<string, number>;
		bare[name] = 7;
		for (const values of [
			Object.fromEntries([[name, 7]]),
			bare,
			new Fields(),
			// A class has a `constructor` of its own, in front of the inherited one.
			name === "constructor" ? new Fields() : new More(),
			Object.create({ [name]: 7 }),
			new Proxy({ [name]: 7 }, {})
		]) {
			const w = build([name]);
			w.ecs.events.emit(w.Hit, values as Record<string, number>);
			expect([...w.ecs.events.read(w.Hit)[name]]).toEqual([7]);
		}
	});

	it("control: takes a plain name from a class with getters, a base class and a bare proxy", () => {
		class Base {
			get a() {
				return 1;
			}
		}
		class Values extends Base {
			b = 2;
		}
		const proxy = new Proxy({}, { has: () => true, get: (_t, name) => (name === "a" ? 1 : 2) });
		for (const values of [new Values(), proxy]) {
			const w = build(["a", "b"]);
			w.ecs.events.emit(w.Hit, values as unknown as Record<string, number>);
			const hits = w.ecs.events.read(w.Hit);
			expect([...hits.a, ...hits.b]).toEqual([1, 2]);
		}
	});
});

describe("the field list that register() got", () => {
	const CHANGES: Record<string, (fields: string[]) => void> = {
		"control: no change": () => {},
		reverse: (fields) => void fields.reverse(),
		"a shorter list": (fields) => void (fields.length = 1),
		"a longer list": (fields) => void fields.push("c"),
		"another name": (fields) => void (fields[0] = "length")
	};

	// contract: EVENT-13
	it.each(Object.entries(CHANGES))("%s after register changes no event", (_name, change) => {
		const fields = ["a", "b"];
		const w = build(fields);
		change(fields);
		w.ecs.events.emit(w.Hit, { a: 1, b: 2 });
		const hits = w.ecs.events.read(w.Hit);
		expect([hits.length, [...hits.a], [...hits.b]]).toEqual([1, [1], [2]]);
	});
});
