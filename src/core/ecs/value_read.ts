/***
 * Value read. Marks the time in which a getter of the caller gives values.
 *
 * Each call that changes a world asks `assertNoValueRead` first.
 ***/

import { ECS_ERROR, ECSError } from "./utils/error";

// contract: COMP-3
let valueReadDepth = 0;

export function enterValues(): void {
	valueReadDepth++;
}

export function leaveValues(): void {
	valueReadDepth--;
}

export function duringValues(read: () => void): void {
	valueReadDepth++;
	try {
		read();
	} finally {
		valueReadDepth--;
	}
}

// contract: COMP-1, EVENT-11
export function holdsField(values: object, name: string): boolean {
	if (!(name in values)) return false;
	if (!(name in Object.prototype)) return true;
	for (let o: object | null = values; o !== null; o = Object.getPrototypeOf(o) as object | null) {
		const member = Object.getOwnPropertyDescriptor(o, name);
		if (member === undefined) continue;
		if (o === Object.prototype) return false;
		const value: unknown = member.value;
		return !(name === "constructor" && typeof value === "function" && value.prototype === o);
	}
	return true;
}

export function fieldValue(
	values: Readonly<Record<string, number | undefined>>,
	name: string
): number {
	const v = values[name];
	return typeof v === "number" ? v : oddValue(values, name, v);
}

// contract: COMP-1
function oddValue(values: object, name: string, v: unknown): number {
	return v === undefined || v === null || !holdsField(values, name) ? 0 : (v as number);
}

// contract: COMP-8
export const PlainValues = function () {} as unknown as new () => Record<string, number>;
(PlainValues as unknown as { prototype: object }).prototype = Object.create(null) as object;

export function assertNoValueRead(op: string): void {
	if (valueReadDepth > 0) throw changedByGetterError(op);
}

export function changedByGetterError(op: string): ECSError {
	return new ECSError(
		ECS_ERROR.STRUCTURAL_DURING_ITERATION,
		`${op}: a getter of the values changed the world while the engine read them. Compute the values first, then pass them`,
		{ op }
	);
}
