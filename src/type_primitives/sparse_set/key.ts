import { assertWholeNumber } from "../argument";

const MAX_KEY = 2 ** 32 - 2;

export function assertKey(key: number, call: string): void {
	assertWholeNumber(
		key,
		call,
		"key",
		MAX_KEY,
		"the key is an array index and JavaScript has none above that"
	);
}
