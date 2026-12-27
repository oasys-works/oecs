/**
 * A small `wasm` kernel module, written byte by byte, so the oracle needs no toolchain.
 *
 * It has the steps of `late_kernels.mjs` with the same latch, which is at `LATCH_AT` in
 * the memory of the world, below the store base. `stack` writes the stack pointer of the
 * worker into its rows, so the host sees which region each worker has.
 */
import {
	ARMED,
	GO,
	IDLE,
	FIRST,
	KEYS,
	LATE_VALUE,
	ONWARD,
	STALLED,
	THROW,
	WROTE
} from "./late_kernels.mjs";

export const LATCH_AT = 1024;
/** The end of what the module owns. The stacks of the workers start above it. */
export const HEAP_BASE = 2048;

const I32 = 0x7f;
const F64 = 0x7c;
const VOID = 0x40;
const MOST_PAGES = 65536;

function uleb(n) {
	const out = [];
	do {
		const byte = n & 0x7f;
		n >>>= 7;
		out.push(n === 0 ? byte : byte | 0x80);
	} while (n !== 0);
	return out;
}

function sleb(n) {
	const out = [];
	for (;;) {
		const byte = n & 0x7f;
		n >>= 7;
		const end = (n === 0 && (byte & 0x40) === 0) || (n === -1 && (byte & 0x40) !== 0);
		out.push(end ? byte : byte | 0x80);
		if (end) return out;
	}
}

/** Parts of the code, one after another. */
const code = (...parts) => parts.flat(Infinity);
const name = (text) => [...uleb(text.length), ...Buffer.from(text)];
const list = (items) => code(uleb(items.length), items);
const section = (id, body) => code(id, uleb(body.length), body);

const constant = (n) => [0x41, ...sleb(n)];
const get = (local) => [0x20, ...uleb(local)];
const set = (local) => [0x21, ...uleb(local)];
const LOAD = [0x28, 2, 0];
const STORE = [0x36, 2, 0];
const ADD = 0x6a;
const MUL = 0x6c;
const AND = 0x71;
const OR = 0x72;
const EQZ = 0x45;
const EQ = 0x46;
const NE = 0x47;
const GE = 0x4e;
const SELECT = 0x1b;
const DROP = 0x1a;
const UNREACHABLE = 0x00;
const BLOCK = [0x02, VOID];
const LOOP = [0x03, VOID];
const IF = [0x04, VOID];
const ELSE = 0x05;
const END = 0x0b;
const BR = 0x0c;
const BR_IF = 0x0d;
const RETURN = 0x0f;
const ATOMIC_NOTIFY = [0xfe, 0x00, 2, 0];
const ATOMIC_WAIT = [0xfe, 0x01, 2, 0];
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0];
const ATOMIC_ADD = [0xfe, 0x1e, 2, 0];
const FOREVER = [0x42, 0x7f];

const word = (at) => constant(LATCH_AT + 4 * at);
const read = (at) => code(word(at), ATOMIC_LOAD);
const signal = (at) =>
	code([word(at), constant(1), ATOMIC_ADD, DROP], [word(at), constant(-1), ATOMIC_NOTIFY, DROP]);
/** Block while the word at `at` is 0. */
const waitFor = (at) =>
	code(
		[BLOCK, LOOP, read(at), BR_IF, 1],
		[word(at), constant(0), FOREVER, ATOMIC_WAIT, DROP, BR, 0],
		[END, END]
	);

const [X, Y, BEGIN, LAST, I] = [0, 1, 2, 3, 5];
const at = (column) => code(get(column), get(I), constant(4), MUL, ADD);
/** The body of a kernel: `each` runs once for each row. */
const rows = (each) =>
	code(
		[get(BEGIN), set(I), BLOCK, LOOP],
		[get(I), get(LAST), GE, BR_IF, 1],
		each,
		[get(I), constant(1), ADD, set(I), BR, 0],
		[END, END, END]
	);
const write = (value) => code(at(X), value, STORE);
const x = code(at(X), LOAD);
const y = code(at(Y), LOAD);

const STACK = 0;
const LATE = 1;
const HEAP = 2;
const getGlobal = (g) => [0x23, g];
const setGlobal = (g) => [0x24, g];

const isKey = [read(FIRST), [0, 1, 2].map((k) => [y, word(KEYS + k), LOAD, EQ, OR])];
/** When the latch is set and this row has a key, trap, or wait, write, and tell the host. */
const step = rows(
	code(
		[getGlobal(LATE), EQZ, read(ARMED), constant(IDLE), NE, AND, isKey, AND, IF],
		[read(ARMED), constant(THROW), EQ, IF, UNREACHABLE, END],
		[signal(STALLED), waitFor(GO), constant(1), setGlobal(LATE)],
		[write(constant(LATE_VALUE)), signal(WROTE), read(ONWARD), EQZ, IF, RETURN, END, ELSE],
		write(code(constant(LATE_VALUE), [x, y, ADD, constant(1), ADD], [getGlobal(LATE), SELECT])),
		END
	)
);

const BODIES = {
	step,
	addOne: rows(write(code(x, constant(1), ADD))),
	addY: rows(write(code(x, y, ADD))),
	addTwoY: rows(write(code(x, y, constant(2), MUL, ADD, constant(5), ADD))),
	stack: rows(write(getGlobal(STACK)))
};

/** The module. Each kernel takes two columns. */
export function kernelModule() {
	const names = Object.keys(BODIES);
	const type = code(0x60, list([I32, I32, I32, I32, F64]), 0);
	const memory = code(name("env"), name("memory"), 0x02, 0x03, 1, uleb(MOST_PAGES));
	const globals = [
		[I32, 1, constant(HEAP_BASE), END],
		[I32, 1, constant(0), END],
		[I32, 0, constant(HEAP_BASE), END]
	];
	const exported = [
		...names.map((n, i) => [name(n), 0x00, i]),
		[name("__stack_pointer"), 0x03, STACK],
		[name("__heap_base"), 0x03, HEAP]
	];
	const bodies = names.map((n) => {
		const body = code(list([[1, I32]]), BODIES[n]);
		return [uleb(body.length), body];
	});
	const bytes = code(
		[0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
		section(1, list([type])),
		section(2, list([memory])),
		section(3, list(names.map(() => 0))),
		section(6, list(globals)),
		section(7, list(exported)),
		section(10, list(bodies))
	);
	return new WebAssembly.Module(new Uint8Array(bytes));
}
