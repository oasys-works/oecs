/** Kernels that say which pass ran, and with what. */
export const FIRST = 11;
export const SECOND = 22;
export function first(x, begin, end) {
	x.fill(FIRST, begin, end);
}

export function second(x, begin, end) {
	x.fill(SECOND, begin, end);
}

export function addOne(x, begin, end) {
	for (let i = begin; i < end; i++) x[i] += 1;
}

export function addToBoth(a, b, begin, end) {
	for (let i = begin; i < end; i++) {
		a[i] += 1;
		b[i] += 10;
	}
}

export function writeLength(x, begin, end) {
	x.fill(x.length, begin, end);
}

export function writeDelta(x, begin, end, dt) {
	x.fill(dt, begin, end);
}

/** The first half of the columns are the sources, and the second half takes their values. */
export function copyHalf(...args) {
	const [begin, end] = args.slice(-3);
	const half = (args.length - 3) / 2;
	for (let c = 0; c < half; c++) for (let i = begin; i < end; i++) args[half + c][i] = args[c][i];
}

export function writeAndThrow(x, begin, end) {
	x.fill(FIRST, begin, end);
	throw new Error("after the write");
}

export function spin() {
	for (;;);
}
