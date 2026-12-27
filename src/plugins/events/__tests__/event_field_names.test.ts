/**
 * The names an event field can have. The reader is one object with the columns
 * and the count `length`, so a field can't take that name.
 */
import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, eventKey, isEcsError, SCHEDULE } from "../../../index";
import type { EventKey, EventSchema } from "../../../core/ecs/event";
import { EventRegistry } from "../event_registry";
import { events } from "../index";

const world = () => ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [events()] });

/** Registers `[field, "x"]`, and reads what a frame with one emit gives, three times. */
function threeFrames(field: string) {
	const ecs = world();
	const Cut = eventKey<Record<string, number>>("Cut");
	ecs.events.register(Cut, [field, "x"]);
	const seen: unknown[] = [];
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			reads: [],
			writes: [],
			fn: (ctx) => {
				ctx.emit(Cut, Object.fromEntries([[field, 7] as const, ["x", 1] as const]));
				const cuts = ctx.readEvents(Cut);
				seen.push([cuts.length, [...cuts[field]], [...cuts.x]]);
			}
		})
	);
	ecs.startup();
	for (let i = 0; i < 3; i++) ecs.update(0);
	return seen;
}

function refusal(call: () => void) {
	try {
		call();
	} catch (error) {
		if (isEcsError(error)) return [error.category, error.context?.field];
		throw error;
	}
	return "accepted";
}

describe("the name of an event field", () => {
	it.each(["len", "size", "constructor", "toString", "hasOwnProperty", "0", ""])(
		'control: "%s" holds one event in each frame',
		(field) => {
			expect(threeFrames(field)).toEqual(Array(3).fill([1, [7], [1]]));
		}
	);

	// contract: EVENT-22
	it.each(["length", "__proto__"])('"%s" is refused by each way to register', (field) => {
		const refused = [ECS_ERROR.FIELD_NOT_REGISTERED, field];
		const registry = new EventRegistry();
		const key = eventKey<Record<string, number>>("Cut");
		for (const fields of [[field], [field, "x"], ["x", field]]) {
			expect(refusal(() => world().events.register(key, fields))).toEqual(refused);
			expect(refusal(() => registry.registerByKey<EventSchema>(Symbol("Cut"), fields))).toEqual(
				refused
			);
			expect(refusal(() => registry.register<EventSchema>(fields))).toEqual(refused);
		}
	});

	// contract: EVENT-14, EVENT-22
	it.each(["length", "__proto__"])(
		'a refused "%s" leaves the key and the channels free',
		(field) => {
			const ecs = world();
			const Cut = eventKey<Record<string, number>>("Cut");
			const Hit = eventKey<{ damage: number }>("Hit");
			expect(refusal(() => ecs.events.register(Cut, [field]))).not.toBe("accepted");
			ecs.events.register(Cut, ["len"]);
			ecs.events.register(Hit, ["damage"]);
			ecs.events.emit(Cut, { len: 7 });
			ecs.events.emit(Hit, { damage: 3 });
			expect([...ecs.events.read(Cut).len]).toEqual([7]);
			expect([...ecs.events.read(Hit).damage]).toEqual([3]);
		}
	);
});

/** Compiled, and never run. */
export function types(ecs: ReturnType<typeof world>, loose: string[]) {
	interface Rope {
		length: number;
		x: number;
	}
	// @ts-expect-error a field can't be named `length`
	eventKey<{ length: number; x: number }>("Rope");
	// @ts-expect-error the same for an interface
	eventKey<Rope>("Rope");
	// @ts-expect-error the same for `__proto__`
	eventKey<{ __proto__: number }>("Rope");

	const Any: EventKey<Record<string, number>> = eventKey("Rope");
	// @ts-expect-error the same in the list of a key without a schema
	ecs.events.register(Any, ["length", "x"]);
	ecs.events.register(Any, ["len", "x"]);
	ecs.events.register(Any, loose);
	const Cut = eventKey<{ len: number; x: number }>("Cut");
	ecs.events.register(Cut, ["len", "x"]);
	ecs.events.read(Cut).len[0].toFixed();
}
