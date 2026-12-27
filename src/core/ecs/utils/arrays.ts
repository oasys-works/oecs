/***
 * Helpers for scratch arrays and for sorted ids.
 *
 * The store, the sparse stores and the events, relations and observers plugins
 * share them.
 ***/

// contract: ENTITY-1
const INDEX_MASK = (1 << 20) - 1;

export function bucketPush<T>(map: Map<number, T[]>, key: number, value: T): void {
	const bucket = map.get(key);
	if (bucket !== undefined) {
		bucket.push(value);
	} else {
		map.set(key, [value]);
	}
}

export const MAX_KEPT_ENTRIES = 1 << 14;

// contract: PRIMITIVE-9
export function emptyArray(array: unknown[]): void {
	if (array.length > MAX_KEPT_ENTRIES) {
		array.length = 0;
		return;
	}
	for (let i = array.length; i > 0; i--) array.pop();
}

// contract: PRIMITIVE-9
export function shrinkArray(array: unknown[], count: number): void {
	if (array.length - count > MAX_KEPT_ENTRIES) {
		array.length = count;
		return;
	}
	for (let i = array.length; i > count; i--) array.pop();
}

export function withCapacity(scratch: Uint32Array, count: number): Uint32Array {
	if (scratch.length >= count) return scratch;
	return new Uint32Array(Math.max(count, scratch.length * 2));
}

export const INSERTION_SORT_LIMIT = 24;

export function sortPrefix(array: Uint32Array, count: number): void {
	if (count > INSERTION_SORT_LIMIT) {
		array.subarray(0, count).sort();
		return;
	}
	for (let i = 1; i < count; i++) {
		const value = array[i];
		let j = i - 1;
		while (j >= 0 && array[j] > value) {
			array[j + 1] = array[j];
			j--;
		}
		array[j + 1] = value;
	}
}

export function sortIds<T extends number>(ids: T[]): T[] {
	const count = ids.length;
	if (count > INSERTION_SORT_LIMIT) {
		const sorted = Uint32Array.from(ids).sort();
		for (let i = 0; i < count; i++) ids[i] = sorted[i] as T;
		return ids;
	}
	for (let i = 1; i < count; i++) {
		const value = ids[i];
		let j = i - 1;
		while (j >= 0 && ids[j] > value) {
			ids[j + 1] = ids[j];
			j--;
		}
		ids[j + 1] = value;
	}
	return ids;
}

// contract: PRIMITIVE-10
export function radixSortByIndex(
	eids: number[] | Uint32Array,
	out: Uint32Array,
	c0: Int32Array,
	c1: Int32Array,
	K: number = eids.length
): Uint32Array {
	if (K < 2) return out;
	if (out.length < K) {
		let n = out.length;
		while (n < K) n *= 2;
		out = new Uint32Array(n);
	}
	c0.fill(0);
	c1.fill(0);
	for (let k = 0; k < K; k++) {
		const v = eids[k] & INDEX_MASK;
		c0[v & 1023]++;
		c1[(v >> 10) & 1023]++;
	}
	for (let i = 1; i < 1024; i++) {
		c0[i] += c0[i - 1];
		c1[i] += c1[i - 1];
	}
	for (let k = K - 1; k >= 0; k--) {
		const v = eids[k];
		out[--c0[v & INDEX_MASK & 1023]] = v;
	}
	for (let k = K - 1; k >= 0; k--) {
		const v = out[k];
		eids[--c1[((v & INDEX_MASK) >> 10) & 1023]] = v;
	}
	return out;
}
