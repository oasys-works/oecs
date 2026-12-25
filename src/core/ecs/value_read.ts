/***
 * Value read, the DEV guard for the time that a getter of the caller runs.
 *
 * The buffers and rows that take the values are shared, and they are half
 * written while the getter runs. So a getter may read a world and not change
 * one.
 ***/

import { ECS_ERROR, ECSError } from "./utils/error";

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
