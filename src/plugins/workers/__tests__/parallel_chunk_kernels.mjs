/** Kernels that say which worker ran a row, and in which call. */
import { threadId } from "node:worker_threads";

/** The worker with row 0 stays in that call until every row after it is done, or two
 * seconds have gone. The delta time is the number of rows. */
export function holdTheFirst(done, owner, begin, end, rows) {
	owner.fill(threadId, begin, end);
	const giveUp = Date.now() + 2_000;
	for (let i = end; begin === 0 && i < rows;)
		if (Atomics.load(done, i) === 1) i++;
		else if (Date.now() > giveUp) break;
	for (let i = begin; i < end; i++) Atomics.store(done, i, 1);
}

export function addOneAndLength(x, length, begin, end) {
	for (let i = begin; i < end; i++) {
		x[i] += 1;
		length[i] = end - begin;
	}
}
