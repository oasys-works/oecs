/**
 * AppError. The base of `ECSError` in `core/ecs/utils/error.ts` and of
 * `AssertionError` in `type_primitives/error.ts`.
 */

export abstract class AppError extends Error {
	constructor(
		message: string,
		public readonly isOperational: boolean,
		public readonly context?: Record<string, unknown>
	) {
		super(message);
		// contract: ERROR-1
		this.name = this.constructor.name;
		// contract: ERROR-2
		if (typeof Error.captureStackTrace === "function") {
			Error.captureStackTrace(this, this.constructor);
		}
	}
}
