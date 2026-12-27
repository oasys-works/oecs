/**
 * Kernels that a caller can write by mistake, beside some that only look like one. A worker
 * imports this file by URL.
 */
const add = (x, begin, end) => {
	for (let i = begin; i < end; i++) x[i] += 1;
};

export const right = (x, begin, end, _dt) => add(x, begin, end);
export const noDt = (x, begin, end) => add(x, begin, end);
export const withDefault = (x, begin, end, _dt = 1) => add(x, begin, end);
export const withRest = (x, ...range) => add(x, range[0], range[1]);

export const tooFew = (x) => add(x, 0, 0);
export const tooMany = (x, _y, _z, begin, end, _dt, _more) => add(x, begin, end);

export async function isAsync(x, begin, end, _dt) {
	add(x, begin, end);
}
export async function rejects(_x, _begin, _end, _dt) {
	throw new Error("the async kernel throws");
}
export function givesPromise(x, begin, end, _dt) {
	return Promise.resolve().then(() => add(x, begin, end));
}
