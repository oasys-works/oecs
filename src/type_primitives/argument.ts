/** Callers test `DEV`, so production keeps neither the call nor its text. */
export function assertWholeNumber(
	value: number,
	call: string,
	name: string,
	max: number = Infinity,
	reason = ""
): void {
	if (Number.isInteger(value) && value >= 0 && value <= max) return;
	const range = max === Infinity ? "from 0 up" : `from 0 to ${max}, because ${reason}`;
	throw new RangeError(`${call}: ${name} must be a whole number ${range}, got ${String(value)}`);
}
