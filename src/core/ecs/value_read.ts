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
