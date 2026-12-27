/***
 * Assertions and casts for branded values.
 *
 * They throw the `AssertionError` of `error.ts`. The brands are in `brand.ts`.
 ***/

import { TYPE_ERROR, AssertionError } from "./error";
import { DEV } from "../dev_flag";

export const isNonNegativeInteger = (v: number): boolean => Number.isInteger(v) && v >= 0;

export const isNotNull = (v: unknown): boolean => v !== null;

export function assertNonNull<T>(value: T): asserts value is NonNullable<T> {
	if (DEV && value == null)
		throw new AssertionError(
			TYPE_ERROR.ASSERTION_FAIL_NON_NULLABLE,
			"value must not be null or undefined"
		);
}

export function assert<T, Result extends T = T>(
	value: T,
	condition: (v: T) => v is Result,
	errMessage: string
): asserts value is Result {
	if (DEV && !condition(value)) {
		throw new AssertionError(
			TYPE_ERROR.ASSERTION_FAIL_CONDITION,
			`Expected value to meet condition: ${errMessage}`
		);
	}
}

export function validateAndCast<T, Result extends T = T>(
	value: T,
	validator: (v: T) => boolean,
	errMessage: string
): Result {
	if (DEV && !validator(value)) {
		throw new AssertionError(
			TYPE_ERROR.VALIDATION_FAIL_CONDITION,
			`Expected value to meet validation: ${errMessage}`
		);
	}
	return value as Result;
}

export function unsafeCast<T>(value: unknown): T {
	return value as T;
}

// contract: ERROR-5
export function assertNever(value: never, label: string): never {
	throw new AssertionError(
		TYPE_ERROR.ASSERTION_FAIL_UNREACHABLE,
		`Unhandled ${label}: ${String(value)}`
	);
}
