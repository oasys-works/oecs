/**
 * The kernels of `stale_crews.mjs`. A worker imports this file by URL, so it is a plain module.
 *
 * `count` adds one to each row of its range with an atomic step. So a row that two workers take
 * shows 2, and a row that nobody takes shows 0. The second column says how long a row takes.
 */
export function count(hits, cost, begin, end) {
	for (let i = begin; i < end; i++) {
		for (let left = Atomics.load(cost, i); left > 0; left--) Atomics.load(cost, i);
		Atomics.add(hits, i, 1);
	}
}
