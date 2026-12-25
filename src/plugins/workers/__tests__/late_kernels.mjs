/** Kernels that miss the join and write afterwards. A kernel reaches nothing but its columns, so
 * the test and the kernel talk through two of them. */
export const STARTED = 1;
export const GO = 2;
export const DONE = 3;
export const LATE = 7777;

export function late(x, said, heard, begin, end) {
	Atomics.store(said, begin, STARTED);
	while (Atomics.load(heard, begin) !== GO);
	for (let i = begin; i < end; i++) x[i] = LATE;
	Atomics.store(said, begin, DONE);
}

export function mark(x, said, heard, begin, end) {
	for (let i = begin; i < end; i++) x[i] = LATE;
}

export function addOne(x, said, heard, begin, end) {
	for (let i = begin; i < end; i++) x[i] += 1;
}

export function throwing() {
	throw new Error("the kernel refuses to run");
}
