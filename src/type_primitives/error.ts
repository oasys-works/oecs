/***
 * AssertionError and its categories. `assertions.ts` throws them.
 *
 * It extends the `AppError` of `utils/error.ts`, next to the `ECSError` of the
 * core.
 ***/

import { AppError } from "../utils/error";

export enum TYPE_ERROR {
	ASSERTION_FAIL_CONDITION = "ASSERTION_FAIL_CONDITION",
	VALIDATION_FAIL_CONDITION = "VALIDATION_FAIL_CONDITION",
	ASSERTION_FAIL_NON_NULLABLE = "ASSERTION_FAIL_NON_NULLABLE",
	ASSERTION_FAIL_UNREACHABLE = "ASSERTION_FAIL_UNREACHABLE"
}

// contract: ERROR-3
export class AssertionError extends AppError {
	constructor(
		public readonly category: TYPE_ERROR,
		message: string,
		context?: Record<string, unknown>
	) {
		super(message, false, context);
		// contract: ERROR-1
		this.name = "AssertionError";
	}
}
