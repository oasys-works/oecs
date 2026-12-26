/**
 * The random programs for the primitives of `oecs/primitives`. Each class runs beside a plain
 * model, and the model is a native value or a slow and simple search. The layer holds these rules:
 *
 *   - `SparseSet` and `SparseMap` hold what a native `Set` and `Map` hold,
 *   - a loop over one of them visits each item that is there when its turn comes, one time. An
 *     item that goes before its turn is not visited, and an item that comes during the loop is.
 *     This holds for each delete, clear and add in the body, and for a loop inside a loop,
 *   - a loop with no delete visits the items in the order of the dense list,
 *   - a `BitSet` holds the bits of its words, and equal bits are equal in each method, also
 *     when a word came as an unsigned number and when there is no word at all,
 *   - a growable array holds what a plain array holds, from each start capacity,
 *   - `BinaryHeap` gives a smallest item, and `topologicalSort` gives the one order that a
 *     search over all the nodes finds,
 *   - a development build refuses a bad argument at the call, names it, and changes nothing.
 *
 * A program can hang in the engine. `guard.mjs` stops it, and that is a failure of the seed.
 */
import { Difference, differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { ending } from "./guard.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { rng } from "./spec.mjs";

const SALT = 0x5a17c0de;
const randomFor = (seed) => rng((Math.imul(seed, 0x9e3779b1) ^ SALT) >>> 0);
const chance = (rand, p) => rand() < p;
const upTo = (rand, n) => Math.floor(rand() * n);
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const text = (value) =>
	Object.is(value, -0) ? "-0" : typeof value === "string" ? value : String(value);
const same = (a, b) => a === b || (a !== a && b !== b);
const sameList = (a, b) => a.length === b.length && a.every((value, i) => same(value, b[i]));

const EMPTY = "a start capacity of 0";
const BLANK = "a bit set with no word";
const UNSIGNED = "a word with an unsigned value";
const NESTED = "a loop inside a loop";
const CURRENT = "a delete of the current item";
const EARLIER = "a delete of an item that the loop visited";
const LATER = "a delete of an item that the loop did not visit yet";
const INNER = "a delete in an inner loop";
const WIPED = "a clear in a loop";
const AGAIN = "an item that goes and comes back in a loop";
const ADDED = "an item that a loop adds";
const CHANGED = "a value that changes before the turn of its item";
const LEFT = "a loop that ends early";
const HELD = "a loop that waits while the items change";
const refused = (what) => `a refused ${what}`;

/** What a refused call says must name the argument. */
function refuse(run, names, what, stats) {
	let error = null;
	try {
		run();
	} catch (err) {
		if (err instanceof Difference) throw err;
		error = err;
	}
	stats.checks++;
	if (error === null) differ(`no refusal of ${what}`, `${names[0]} was not refused by ${what}`);
	if (!(error instanceof Error) || !names.some((name) => String(error.message).includes(name)))
		differ(
			`an unnamed refusal of ${what}`,
			`${what} said "${error?.message}", without ${names[0]}`
		);
	stats.saw(refused(what));
}

// ── SparseSet and SparseMap ─────────────────────────────────────────────────
/** The items in the order of the dense list, where the last one fills a gap. */
class Keyed {
	constructor() {
		this.items = [];
		this.values = new Map();
		this.loops = [];
	}

	has(key) {
		return this.values.has(key);
	}

	put(key, value) {
		if (this.has(key)) {
			for (const loop of this.loops) if (loop.due.has(key)) loop.changed = true;
			this.values.set(key, value);
			return false;
		}
		this.items.push(key);
		this.values.set(key, value);
		for (const loop of this.loops) {
			if (loop.over) continue;
			loop.due.add(key);
			loop.added.add(key);
		}
		return true;
	}

	drop(key) {
		if (!this.has(key)) return false;
		const at = this.items.indexOf(key);
		const last = this.items.pop();
		if (at < this.items.length) this.items[at] = last;
		this.values.delete(key);
		for (const loop of this.loops) {
			loop.exact = false;
			loop.due.delete(key);
			loop.gone.add(key);
		}
		return true;
	}

	wipe() {
		while (this.items.length > 0) this.drop(this.items[0]);
	}

	loop() {
		const loop = {
			due: new Set(this.items),
			added: new Set(),
			gone: new Set(),
			seen: [],
			exact: true,
			over: false
		};
		this.loops.push(loop);
		return loop;
	}
}

class KeyedRun {
	constructor(P, { map, ops }, stats) {
		Object.assign(this, { map, ops, stats, model: new Keyed(), hands: [], stack: [], at: "" });
		this.real = map ? new P.SparseMap() : new P.SparseSet();
	}

	play() {
		for (const op of this.ops) {
			this.at = showKeyed(op, this.map);
			this.step(op);
			this.compare();
		}
	}

	name() {
		return this.map ? "SparseMap" : "SparseSet";
	}

	key(of) {
		if (typeof of === "number") return of;
		const loop = this.stack.at(-1);
		if (loop === undefined) return this.model.items.at(of === "first" ? 0 : -1);
		if (of === "current") return loop.seen.at(-1);
		if (of === "before") return loop.seen.findLast((key) => this.model.has(key));
		return [...loop.due].at(of === "first" ? 0 : -1);
	}

	step(op) {
		const { real, model, map, stats } = this;
		stats.ops++;
		switch (op.op) {
			case "put": {
				const key = this.key(op.key);
				if (key === undefined) return;
				const back = this.stack.some(({ gone }) => gone.has(key));
				if (map) real.set(key, op.value);
				else real.add(key);
				if (!model.put(key, op.value)) return;
				if (this.stack.length > 0) stats.saw(back ? AGAIN : ADDED);
				return;
			}
			case "drop": {
				const key = this.key(op.key);
				if (key === undefined) return;
				this.sawDrop(key);
				const got = real.delete(key);
				const want = model.drop(key);
				if (got !== want) differ("the answer of delete", `delete(${key}) gave ${got}, not ${want}`);
				return;
			}
			case "wipe":
				if (this.stack.length > 0 && model.items.length > 0) stats.saw(WIPED);
				real.clear();
				model.wipe();
				return;
			case "bad":
				if (stats.dev) this.refuse(op);
				return;
			case "loop":
				this.loop(op);
				return;
			case "open":
				this.hands.push({ it: turns(real), loop: model.loop() });
				return;
			case "next": {
				const hand = this.hands[op.hand];
				if (hand !== undefined) this.next(hand);
				return;
			}
			default:
				throw new Error(`no step ${op.op}`);
		}
	}

	refuse({ call, value }) {
		const { real, map } = this;
		const calls = {
			put: () => (map ? real.set(value, 1) : real.add(value)),
			has: () => real.has(value),
			drop: () => real.delete(value),
			get: () => real.get(value)
		};
		const names = { put: map ? "set" : "add", has: "has", drop: "delete", get: "get" };
		refuse(calls[call], [text(value)], `${this.name()}.${names[call]}`, this.stats);
	}

	sawDrop(key) {
		if (!this.model.has(key)) return;
		this.stack.forEach((loop, depth) => {
			if (loop.seen.at(-1) === key) this.stats.saw(CURRENT);
			else if (loop.seen.includes(key)) this.stats.saw(EARLIER);
			else this.stats.saw(LATER);
			if (depth > 0) this.stats.saw(INNER);
		});
	}

	visit(loop, key, value) {
		const { model, map, stats } = this;
		stats.checks++;
		if (!loop.due.has(key)) {
			const why = loop.seen.includes(key) ? "a second time" : "but it is not there";
			differ("a visit too many", `the loop visited ${text(key)} ${why}, after ${list(loop.seen)}`);
		}
		if (loop.exact) {
			const want = model.items[loop.seen.length];
			if (key !== want) {
				differ("the order of a loop", `item ${loop.seen.length} was ${text(key)}, not ${want}`);
			}
		}
		if (map && !same(value, model.values.get(key))) {
			const want = model.values.get(key);
			differ("a value in a loop", `the loop gave ${text(value)} for ${key}, not ${text(want)}`);
		}
		if (map && loop.changed) stats.saw(CHANGED);
		loop.due.delete(key);
		loop.seen.push(key);
	}

	end(loop) {
		loop.over = true;
		if (loop.due.size > 0) {
			differ(
				"a visit too few",
				`the loop visited ${list(loop.seen)}, and not ${list([...loop.due])}, which it should`
			);
		}
	}

	loop({ how, body, stop }) {
		const { real, model, map, stack, stats } = this;
		const loop = model.loop();
		if (stack.length > 0) stats.saw(NESTED);
		stack.push(loop);
		const turn = (key, value) => {
			this.visit(loop, key, value);
			for (const op of body[loop.seen.length - 1] ?? []) this.step(op);
			return loop.seen.length - 1 === stop;
		};
		let left = false;
		if (how === "each") real.forEach((key, value) => void turn(key, value));
		else {
			for (const item of real) {
				left = map ? turn(item[0], item[1]) : turn(item);
				if (left) break;
			}
		}
		if (left) stats.saw(LEFT);
		else this.end(loop);
		stack.pop();
		model.loops.splice(model.loops.indexOf(loop), 1);
	}

	next(hand) {
		const { it, loop } = hand;
		const { value, done } = it.next();
		if (loop.over) return;
		if (done) {
			this.end(loop);
			return;
		}
		if (loop.gone.size + loop.added.size > 0) this.stats.saw(HELD);
		if (this.map) this.visit(loop, value[0], value[1]);
		else this.visit(loop, value);
	}

	compare() {
		const { real, model, map, stats } = this;
		stats.checks++;
		if (real.size !== model.items.length)
			differ("the size", `size is ${real.size}, not ${model.items.length}`);
		const got = [...real].map((item) => (map ? item[0] : item));
		if (!sameList(got, model.items))
			differ("the items", `a loop gives ${list(got)}, not ${list(model.items)}`);
		const raw = map ? real.keys : real.values;
		if (this.hands.length === 0 && !sameList(raw, model.items))
			differ("the raw list", `the raw list is ${list(raw)}, not ${list(model.items)}`);
		for (let key = 0; key < KEYS; key++) {
			if (real.has(key) !== model.has(key))
				differ("the answer of has", `has(${key}) gives ${real.has(key)}`);
			if (map && !same(real.get(key), model.values.get(key)))
				differ("the answer of get", `get(${key}) gives ${text(real.get(key))}`);
		}
	}
}

/** A loop that waits between two turns, while the items change. */
function* turns(items) {
	for (const item of items) yield item;
}

const list = (items) => `[${items.map(text).join(", ")}]`;
const KEYS = 9;
const FAR = [100, 4097, 1 << 20];
const BAD_KEYS = [-1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, -7];

function keyedStep(rand, { drops, wipes, bad }, inside) {
	const near = inside ? ["current", "before", "first", "last"] : ["first", "last"];
	const key = () => (chance(rand, 0.06) ? pick(rand, FAR) : upTo(rand, KEYS));
	const aimed = () => (chance(rand, inside ? 0.7 : 0.3) ? pick(rand, near) : key());
	const roll = rand();
	if (bad && roll < 0.3) {
		return {
			op: "bad",
			call: pick(rand, ["put", "has", "drop", "get"]),
			value: pick(rand, BAD_KEYS)
		};
	}
	if (drops && roll < (inside ? 0.6 : 0.3)) return { op: "drop", key: aimed() };
	if (wipes && roll < (inside ? 0.66 : 0.34)) return { op: "wipe" };
	return { op: "put", key: chance(rand, 0.3) ? aimed() : key(), value: upTo(rand, 100) };
}

function keyedLoop(rand, map, options, depth) {
	const body = times(1 + upTo(rand, 7), () =>
		times(chance(rand, 0.6) ? 1 + upTo(rand, 2) : 0, () =>
			depth < 2 && chance(rand, 0.25)
				? keyedLoop(rand, map, options, depth + 1)
				: keyedStep(rand, options, true)
		)
	);
	const how = map && chance(rand, 0.5) ? "each" : "of";
	const stop = how === "of" && chance(rand, 0.2) ? upTo(rand, 5) : null;
	return { op: "loop", how, stop, body };
}

const keyed = (options) => (seed) => {
	const rand = randomFor(seed);
	const map = options.map ?? chance(rand, 0.5);
	const own = { ...options, drops: true, wipes: true };
	const start = times(upTo(rand, 8), () => keyedStep(rand, {}, false));
	const ops = times((options.hands ? 12 : 4) + upTo(rand, 14), () => {
		if (options.hands && chance(rand, 0.6)) {
			return chance(rand, 0.15) ? { op: "open" } : { op: "next", hand: upTo(rand, 2) };
		}
		if (options.loops && chance(rand, 0.4)) return keyedLoop(rand, map, options, 0);
		return keyedStep(rand, own, false);
	}).map((op) => (op.call === "get" && !map ? { ...op, call: "has" } : op));
	return { of: "keyed", map, ops: [...start, ...ops] };
};

function showKeyed(op, map) {
	const key = typeof op.key === "number" ? op.key : `the ${op.key} one`;
	switch (op.op) {
		case "put":
			return map ? `set(${key}, ${op.value})` : `add(${key})`;
		case "drop":
			return `delete(${key})`;
		case "wipe":
			return "clear()";
		case "bad":
			return `${op.call}(${text(op.value)}), a bad key`;
		case "open":
			return "start a generator that loops";
		case "next":
			return `one turn of generator ${op.hand}`;
		default: {
			const turns = op.body
				.map((ops, i) => [i, ops.map((one) => showKeyed(one, map))])
				.filter(([, ops]) => ops.length > 0)
				.map(([i, ops]) => `turn ${i}: ${ops.join("; ")}`);
			const how = op.how === "each" ? "forEach" : "for...of";
			const stop = op.stop === null ? "" : `, break after turn ${op.stop}`;
			return `${how} { ${turns.join(" | ") || "nothing"}${stop} }`;
		}
	}
}

// ── BitSet ──────────────────────────────────────────────────────────────────
const wordsOf = (bits) => {
	let value = 0n;
	for (const bit of bits) value |= 1n << BigInt(bit);
	return value;
};

class BitsRun {
	constructor(P, { start, ops }, stats) {
		Object.assign(this, { P, start, ops, stats, at: "", hashes: new Map() });
	}

	play() {
		const { P, stats } = this;
		this.sets = this.start.map((words) => {
			if (words === null) return { real: new P.BitSet(), bits: new Set() };
			if (words.length === 0) stats.saw(BLANK);
			if (words.some((word) => word > 0x7fffffff)) stats.saw(UNSIGNED);
			const bits = new Set();
			words.forEach((word, i) => {
				for (let b = 0; b < 32; b++) if ((word >>> b) & 1) bits.add(i * 32 + b);
			});
			return { real: new P.BitSet([...words]), bits };
		});
		this.at = "the first look";
		this.compare();
		for (const op of this.ops) {
			this.at = showBits(op);
			stats.ops++;
			this.step(op);
			this.compare();
		}
	}

	step({ op, a, b, bit, call }) {
		const one = this.sets[a];
		const other = this.sets[b];
		switch (op) {
			case "set":
				one.real.set(bit);
				one.bits.add(bit);
				return;
			case "clear":
				one.real.clear(bit);
				one.bits.delete(bit);
				return;
			case "copy":
				this.sets[b] = { real: one.real.copy(), bits: new Set(one.bits) };
				return;
			case "into": {
				const got = one.real.copyInto(other.real);
				if (got !== other.real) differ("the answer of copyInto", "copyInto gave another bit set");
				other.bits = new Set(one.bits);
				return;
			}
			case "with":
				this.sets[b] = { real: one.real.copyWithSet(bit), bits: new Set(one.bits).add(bit) };
				return;
			case "without": {
				const bits = new Set(one.bits);
				bits.delete(bit);
				this.sets[b] = { real: one.real.copyWithClear(bit), bits };
				return;
			}
			default:
				if (this.stats.dev)
					refuse(() => one.real[call](bit), [text(bit)], `BitSet.${call}`, this.stats);
		}
	}

	compare() {
		const { sets, stats } = this;
		const values = sets.map(({ bits }) => wordsOf(bits));
		sets.forEach(({ real, bits }, i) => {
			stats.checks++;
			const got = [];
			real.forEach((bit) => got.push(bit));
			const want = [...bits].sort((x, y) => x - y);
			if (!sameList(got, want))
				differ("the bits", `set ${i} holds ${list(got)}, not ${list(want)}`);
			if (real.isEmpty() !== (bits.size === 0))
				differ("the answer of isEmpty", `isEmpty of ${list(want)} is ${real.isEmpty()}`);
			for (const bit of [...want, ...LOOK])
				if (real.has(bit) !== bits.has(bit))
					differ("the answer of has", `has(${bit}) of ${list(want)} is ${real.has(bit)}`);
			const hash = real.hash();
			const before = this.hashes.get(values[i]);
			if (before !== undefined && before !== hash)
				differ("the hash", `${list(want)} hashed to ${before} and then to ${hash}`);
			this.hashes.set(values[i], hash);
		});
		sets.forEach((one, i) => {
			sets.forEach((other, j) => {
				const [x, y] = [values[i], values[j]];
				const want = {
					equals: x === y,
					overlaps: (x & y) !== 0n,
					contains: (x & y) === y,
					compare: x === y ? 0 : x < y ? -1 : 1
				};
				for (const [call, answer] of Object.entries(want)) {
					const got = one.real[call](other.real);
					const given = call === "compare" ? Math.sign(got) : got;
					if (given === answer) continue;
					const pair = `${list([...one.bits])} and ${list([...other.bits])}`;
					differ(`the answer of ${call}`, `${call} of ${pair} is ${got}, not ${answer}`);
				}
			});
		});
	}
}

const BITS = [0, 1, 5, 30, 31, 32, 33, 63, 64, 95, 127, 128, 160, 255, 256, 300];
const LOOK = [0, 31, 32, 63, 127, 128, 2000];
const BAD_BITS = [-1, 0.5, NaN, Infinity, 2 ** 32, 2 ** 32 + 5, 2 ** 53, -33];
const TOP = [0x80000000, 0xffffffff, 0x80000001, 0xc0000000];

const bitSets =
	({ blank, unsigned, bad }) =>
	(seed) => {
		const rand = randomFor(seed);
		const word = () => {
			if (chance(rand, 0.3)) return 0;
			const value = chance(rand, 0.4) ? pick(rand, TOP) : upTo(rand, 0x100000000);
			return unsigned && chance(rand, 0.7) ? value : value | 0;
		};
		const words = () => {
			if (blank && chance(rand, 0.6)) return [];
			return chance(rand, 0.3) ? null : times(1 + upTo(rand, 5), word);
		};
		const start = [words(), words(), words()];
		if (chance(rand, 0.4) && start[0] !== null && start[0].length > 0) {
			const other = unsigned
				? start[0].map((w) => (chance(rand, 0.5) ? w | 0 : w >>> 0))
				: start[0];
			start[1] = [...other, ...times(upTo(rand, 3), () => 0)];
		}
		const ops = times(3 + upTo(rand, 12), () => {
			const [a, b] = [upTo(rand, 3), upTo(rand, 3)];
			if (bad && chance(rand, 0.3)) {
				const call = pick(rand, ["set", "has", "clear", "copyWithSet", "copyWithClear"]);
				return { op: "bad", a, b, bit: pick(rand, BAD_BITS), call };
			}
			const op = pick(rand, [
				"set",
				"set",
				"set",
				"clear",
				"clear",
				"copy",
				"into",
				"with",
				"without"
			]);
			return { op, a, b, bit: pick(rand, BITS) };
		});
		return { of: "bits", start, ops };
	};

function showBits({ op, a, b, bit, call }) {
	const calls = {
		set: `s${a}.set(${bit})`,
		clear: `s${a}.clear(${bit})`,
		copy: `s${b} = s${a}.copy()`,
		into: `s${a}.copyInto(s${b})`,
		with: `s${b} = s${a}.copyWithSet(${bit})`,
		without: `s${b} = s${a}.copyWithClear(${bit})`,
		bad: `s${a}.${call}(${text(bit)}), a bad bit`
	};
	return calls[op];
}

// ── the growable arrays ─────────────────────────────────────────────────────
const TYPES = {
	Float32: Float32Array,
	Float64: Float64Array,
	Int8: Int8Array,
	Int16: Int16Array,
	Int32: Int32Array,
	Uint8: Uint8Array,
	Uint16: Uint16Array,
	Uint32: Uint32Array
};
const UNKNOWN = Symbol("a slot that no call wrote");
const VALUES = [0, 1, 7, -1, 300, 70000, 1.5, -0, 2 ** 31, NaN];

class ArrayRun {
	constructor(P, { type, start, ops }, stats) {
		Object.assign(this, { type, ops, stats, at: "", model: [] });
		this.Native = TYPES[type];
		this.name = `Growable${type}Array`;
		if (start === 0) stats.saw(EMPTY);
		this.begin = () => {
			this.at = `new ${this.name}(${text(start ?? "")})`;
			const make = () => (start === null ? new P[this.name]() : new P[this.name](start));
			if (!badCount(start)) this.real = make();
			else {
				if (stats.dev) refuse(make, [text(start)], "start capacity", stats);
				this.real = new P[this.name](4);
			}
		};
	}

	play() {
		this.begin();
		this.compare();
		for (const op of this.ops) {
			this.at = showArray(op);
			this.stats.ops++;
			this.step(op);
			this.compare();
		}
	}

	of(value) {
		return new this.Native([value])[0];
	}

	step(op) {
		const { real, model, stats } = this;
		const { length } = model;
		const at = Math.floor((op.at ?? 0) * length);
		const refused = (run, value, what) => {
			if (stats.dev) refuse(run, value, `${what} of a growable array`, stats);
		};
		switch (op.op) {
			case "push":
				real.push(op.value);
				model.push(this.of(op.value));
				return;
			case "pop": {
				if (length === 0) {
					refused(() => real.pop(), ["pop", "empty"], "pop");
					return;
				}
				this.gave("pop", real.pop(), model.pop());
				return;
			}
			case "get":
				if (length > 0) this.gave("getAt", real.getAt(at), model[at]);
				return;
			case "put":
				if (length === 0) return;
				real.setAt(at, op.value);
				model[at] = this.of(op.value);
				return;
			case "swap": {
				if (length === 0) return;
				const got = real.swapRemove(at);
				const want = model[at];
				const last = model.pop();
				if (at < model.length) model[at] = last;
				this.gave("swapRemove", got, want);
				return;
			}
			case "wipe":
				real.clear();
				model.length = 0;
				return;
			case "reserve":
				real.reserve(op.count);
				return;
			case "length":
				real.setLength(op.count);
				while (model.length < op.count) model.push(UNKNOWN);
				model.length = op.count;
				return;
			case "append": {
				const src = new this.Native(op.values);
				real.bulkAppend(src, op.from, op.count);
				model.push(...src.subarray(op.from, op.from + op.count));
				return;
			}
			case "double":
				real.bulkAppend(real.view(), 0, length);
				model.push(...model);
				return;
			case "zeroes":
				real.bulkAppendZeroes(op.count);
				model.push(...times(op.count, () => 0));
				return;
			case "fill":
				real.bulkAppendValue(op.value, op.count);
				model.push(...times(op.count, () => this.of(op.value)));
				return;
			case "badIndex": {
				const index = op.index === "length" ? length : op.index;
				const run = () => (op.call === "setAt" ? real.setAt(index, 1) : real[op.call](index));
				refused(run, [text(index)], op.call);
				return;
			}
			case "badCount": {
				const run = () =>
					op.call === "bulkAppendValue" ? real[op.call](1, op.count) : real[op.call](op.count);
				refused(run, [text(op.count)], op.call);
				return;
			}
			case "badAppend": {
				const src = new this.Native(op.values);
				const names = [op.from, op.count, op.from + op.count, src.length].map(text);
				refused(() => real.bulkAppend(src, op.from, op.count), names, "bulkAppend");
			}
		}
	}

	gave(call, got, want) {
		if (want !== UNKNOWN && !Object.is(got, want))
			differ(`the answer of ${call}`, `${call} gave ${text(got)}, not ${text(want)}`);
	}

	compare() {
		const { real, model, stats } = this;
		stats.checks++;
		if (real.length !== model.length)
			differ("the length", `length is ${text(real.length)}, not ${model.length}`);
		const views = {
			view: [...real.view()],
			loop: [...real],
			buf: [...real.buf.subarray(0, model.length)]
		};
		for (const [what, got] of Object.entries(views)) {
			const ok = got.length === model.length;
			if (ok && model.every((value, i) => value === UNKNOWN || Object.is(value, got[i]))) continue;
			const want = model.map((value) => (value === UNKNOWN ? "?" : text(value)));
			differ("the values", `the ${what} gives ${list(got)}, not [${want.join(", ")}]`);
		}
	}
}

const WEIGHED =
	"push push push push pop get put swap wipe reserve length append append double zeroes fill".split(
		" "
	);
const badCount = (value) => value !== null && !(Number.isInteger(value) && value >= 0);
const BAD_COUNTS = [-1, 1.5, NaN, Infinity];

const arrays =
	({ starts, bad }) =>
	(seed) => {
		const rand = randomFor(seed);
		const type = pick(rand, Object.keys(TYPES));
		const value = () => (chance(rand, 0.6) ? upTo(rand, 100) : pick(rand, VALUES));
		const start = bad && chance(rand, 0.3) ? pick(rand, BAD_COUNTS) : pick(rand, starts);
		const step = () => {
			if (bad && chance(rand, 0.4)) return badArray(rand);
			const op = pick(rand, WEIGHED);
			const values = times(upTo(rand, 7), value);
			const from = upTo(rand, values.length + 1);
			const count = op === "append" ? upTo(rand, values.length - from + 1) : upTo(rand, 20);
			return { op, at: rand(), value: value(), values, from, count };
		};
		const ops = times(3 + upTo(rand, 16), step);
		// One pop of an empty array is a bad call, so the plain families make none.
		let length = 0;
		const kept = ops.filter((op) => {
			if (op.op === "pop" && length === 0 && !bad) return false;
			length = lengthAfter(op, length);
			return length <= 5000;
		});
		return { of: "array", type, start, ops: kept };
	};

function lengthAfter({ op, count }, length) {
	if (op === "push") return length + 1;
	if (op === "pop" || op === "swap") return Math.max(0, length - 1);
	if (op === "wipe") return 0;
	if (op === "length") return count;
	if (op === "double") return length * 2;
	return ["append", "zeroes", "fill"].includes(op) ? length + count : length;
}

function badArray(rand) {
	const kind = pick(rand, ["badIndex", "badIndex", "badCount", "badAppend", "pop"]);
	if (kind === "pop") return { op: "pop" };
	if (kind === "badIndex") {
		const index = pick(rand, ["length", "length", -1, 1e6, 0.5, NaN]);
		return { op: kind, call: pick(rand, ["getAt", "setAt", "swapRemove"]), index };
	}
	if (kind === "badCount") {
		const call = pick(rand, ["reserve", "setLength", "bulkAppendZeroes", "bulkAppendValue"]);
		return { op: kind, call, count: pick(rand, BAD_COUNTS) };
	}
	const values = times(upTo(rand, 4), (i) => i + 1);
	const [from, count] = pick(rand, [
		[0, values.length + 1 + upTo(rand, 3)],
		[values.length, 1],
		[0, -1],
		[-1, 1],
		[0, 0.5]
	]);
	return { op: kind, values, from, count };
}

function showArray(op) {
	const at = `at ${Math.round((op.at ?? 0) * 100)}% of the length`;
	const calls = {
		push: `push(${text(op.value)})`,
		pop: "pop()",
		get: `getAt ${at}`,
		put: `setAt ${at} to ${text(op.value)}`,
		swap: `swapRemove ${at}`,
		wipe: "clear()",
		reserve: `reserve(${op.count})`,
		length: `setLength(${op.count})`,
		append: `bulkAppend([${op.values}], ${op.from}, ${op.count})`,
		double: "bulkAppend of its own view",
		zeroes: `bulkAppendZeroes(${op.count})`,
		fill: `bulkAppendValue(${text(op.value)}, ${op.count})`,
		badIndex: `${op.call}(${text(op.index)}), a bad index`,
		badCount: `${op.call} with the bad count ${text(op.count)}`,
		badAppend: `bulkAppend([${op.values}], ${op.from}, ${op.count}), more than its source has`
	};
	return calls[op.op];
}

// ── BinaryHeap ──────────────────────────────────────────────────────────────
const TIED = "a pop with more than one smallest item";

class HeapRun {
	constructor(P, { ops }, stats) {
		Object.assign(this, { ops, stats, at: "", model: [] });
		this.real = new P.BinaryHeap((a, b) => a.rank - b.rank);
	}

	/** Which of the smallest items comes first is open. */
	least(item, call) {
		const { model } = this;
		const rank = Math.min(...model.map((one) => one.rank));
		const fine =
			model.length === 0 ? item === undefined : model.includes(item) && item.rank === rank;
		if (!fine) differ(`the answer of ${call}`, `${call} gave rank ${item?.rank}, not ${rank}`);
	}

	play() {
		const { real, model, stats } = this;
		for (const op of this.ops) {
			this.at = showHeap(op);
			stats.ops++;
			if (op.op === "push") {
				const item = { rank: op.rank };
				real.push(item);
				model.push(item);
			} else if (op.op === "wipe") {
				real.clear();
				model.length = 0;
			} else {
				const item = real.pop();
				this.least(item, "pop");
				if (model.filter(({ rank }) => rank === item?.rank).length > 1) stats.saw(TIED);
				if (item !== undefined) model.splice(model.indexOf(item), 1);
			}
			stats.checks++;
			this.least(real.peek(), "peek");
			if (real.size !== model.length)
				differ("the size", `size is ${real.size}, not ${model.length}`);
		}
	}
}

const heaps = (seed) => {
	const rand = randomFor(seed);
	const grow = 0.4 + rand() * 0.3;
	const ranks = pick(rand, [3, 12, 1000]);
	const ops = times(5 + upTo(rand, 60), () => {
		if (chance(rand, 0.02)) return { op: "wipe" };
		return chance(rand, grow) ? { op: "push", rank: upTo(rand, ranks) } : { op: "pop" };
	});
	return { of: "heap", ops };
};
const showHeap = ({ op, rank }) =>
	op === "push" ? `push(${rank})` : op === "pop" ? "pop()" : "clear()";

// ── topologicalSort ─────────────────────────────────────────────────────────
const CYCLE = "a graph with a cycle";
const FROM = "an edge from a node that is not in the list";
const TO = "an edge to a node that is not in the list";
const TWICE = "a node that is in the list two times";
const DOUBLE = "an edge that is there two times";

class SortRun {
	constructor(P, made, stats) {
		Object.assign(this, { P, stats, at: "topologicalSort", ...made });
	}

	/** The nodes that a search over all of them gives, and the ones that never get free. */
	search() {
		const { ops, edges } = this;
		const known = edges.filter(([from, to]) => ops.includes(from) && ops.includes(to));
		const order = [];
		let left = [...ops].sort((a, b) => a - b);
		for (;;) {
			const free = left.find((n) => !known.some(([from, to]) => to === n && left.includes(from)));
			if (free === undefined) return { order, stuck: left };
			order.push(free);
			left = left.filter((n) => n !== free);
		}
	}

	play() {
		const { P, ops, edges, named, stats } = this;
		stats.ops += ops.length;
		stats.checks++;
		const map = new Map();
		for (const [from, to] of edges) map.set(from, [...(map.get(from) ?? []), to]);
		const twice = ops.filter((n, i) => ops.indexOf(n) !== i);
		if (twice.length > 0) stats.saw(TWICE);
		if (edges.some(([from]) => !ops.includes(from))) stats.saw(FROM);
		if (edges.some(([, to]) => !ops.includes(to))) stats.saw(TO);
		if (new Set(edges.map(String)).size < edges.length) stats.saw(DOUBLE);
		const name = named ? (n) => `node-${n}!` : String;
		const saved = [ops.join(), [...map].join()];
		let got = null;
		let error = null;
		try {
			got = P.topologicalSort(ops, map, (a, b) => a - b, named ? name : undefined);
		} catch (err) {
			error = err;
		}
		if (saved.join() !== [ops.join(), [...map].join()].join())
			differ("an input that changed", "the call changed its nodes or its edges");
		const graph = `${list(ops)} with ${edges.map(([a, b]) => `${a}>${b}`).join(" ") || "no edge"}`;
		if (twice.length > 0) {
			const fine = error instanceof TypeError && twice.some((n) => error.message.includes(name(n)));
			if (!fine) differ("a repeated node", `${graph} gave ${error?.message ?? list(got)}`);
			return;
		}
		const { order, stuck } = this.search();
		if (stuck.length === 0) {
			if (error !== null) differ("a sort that throws", `${graph} gave ${error.message}`);
			if (!sameList(got, order))
				differ("the order", `${graph} gave ${list(got)}, not ${list(order)}`);
			return;
		}
		stats.saw(CYCLE);
		const fine =
			error instanceof TypeError &&
			error.message.includes("Cycle") &&
			stuck.every((n) => error.message.includes(name(n)));
		if (!fine) differ("a cycle", `${graph} gave ${error?.message ?? list(got)}`);
	}
}

const sorts =
	({ strange, twice }) =>
	(seed) => {
		const rand = randomFor(seed);
		const count = upTo(rand, 9);
		const ops = times(count, (i) => i + 1).sort(() => rand() - 0.5);
		const all = strange ? [...ops, 50, 51, 52] : ops;
		const back = chance(rand, 0.3);
		const edges = times(all.length === 0 ? 0 : upTo(rand, 14), () => {
			const [a, b] = [pick(rand, all), pick(rand, all)];
			// A cycle needs an edge that goes back.
			return back || a < b ? [a, b] : [b, a];
		}).filter(([a, b]) => back || a !== b);
		if (edges.length > 0 && chance(rand, 0.3)) edges.push([...pick(rand, edges)]);
		if (twice && ops.length > 0) ops.splice(upTo(rand, ops.length), 0, pick(rand, ops));
		return { of: "sort", ops, edges, named: chance(rand, 0.4) };
	};

// ── the layer ───────────────────────────────────────────────────────────────
const RUNS = { keyed: KeyedRun, bits: BitsRun, array: ArrayRun, heap: HeapRun, sort: SortRun };
const SHOWS = { bits: showBits, array: showArray, heap: showHeap };

const keyedCalls = (name, calls) => calls.map((call) => refused(`${name}.${call}`));
const ARRAY_CALLS =
	"pop getAt setAt swapRemove reserve setLength bulkAppendZeroes bulkAppendValue bulkAppend".split(
		" "
	);
const LOOPS = [CURRENT, EARLIER, LATER, INNER, WIPED, AGAIN, ADDED, NESTED, LEFT];

export const PRIMITIVE_FAMILIES = {
	sets: { seeds: 600, make: keyed({ map: false, loops: true }), needs: [NESTED, ADDED, LEFT] },
	maps: {
		seeds: 600,
		make: keyed({ map: true, loops: true }),
		needs: [NESTED, ADDED, LEFT, CHANGED]
	},
	"set-loops": {
		seeds: 1000,
		make: keyed({ map: false, loops: true, drops: true, wipes: true }),
		needs: LOOPS
	},
	"map-loops": {
		seeds: 1000,
		make: keyed({ map: true, loops: true, drops: true, wipes: true }),
		needs: [...LOOPS, CHANGED]
	},
	hands: { seeds: 600, make: keyed({ hands: true }), needs: [HELD] },
	"bad-keys": {
		seeds: 300,
		make: keyed({ bad: true, drops: true }),
		devNeeds: [
			...keyedCalls("SparseSet", ["add", "has", "delete"]),
			...keyedCalls("SparseMap", ["set", "has", "delete", "get"])
		]
	},
	bits: { seeds: 400, make: bitSets({}) },
	"blank-bits": { seeds: 300, make: bitSets({ blank: true }), needs: [BLANK] },
	"unsigned-bits": { seeds: 300, make: bitSets({ unsigned: true }), needs: [UNSIGNED] },
	"bad-bits": {
		seeds: 300,
		make: bitSets({ bad: true }),
		devNeeds: ["set", "has", "clear", "copyWithSet", "copyWithClear"].map((call) =>
			refused(`BitSet.${call}`)
		)
	},
	arrays: { seeds: 600, make: arrays({ starts: [null, 1, 2, 3, 16, 100] }) },
	"zero-arrays": { seeds: 300, make: arrays({ starts: [0] }), needs: [EMPTY] },
	"bad-arrays": {
		seeds: 600,
		make: arrays({ starts: [null, 1, 4], bad: true }),
		devNeeds: ["start capacity", ...ARRAY_CALLS.map((call) => `${call} of a growable array`)].map(
			refused
		)
	},
	heaps: { seeds: 300, make: heaps, needs: [TIED] },
	sorts: { seeds: 600, make: sorts({}), needs: [CYCLE, DOUBLE] },
	"strange-sorts": { seeds: 400, make: sorts({ strange: true }), needs: [CYCLE, FROM, TO] },
	"twice-sorts": { seeds: 200, make: sorts({ strange: true, twice: true }), needs: [TWICE] }
};

function attempt(lib, made, stats) {
	const P = lib.primitives;
	if (P === undefined) throw new Error("this bundle has no primitives. Build it with `inside`");
	let run = null;
	try {
		ending(
			() => {
				run = new RUNS[made.of](P, made, stats);
				run.play();
			},
			() => run?.at ?? "a constructor"
		);
	} catch (error) {
		if (!(error instanceof Difference) || run === null) throw error;
		throw new Difference(error.kind, `${error.message} (at ${run.at})`);
	}
}

function* cutsOf(made) {
	yield* partsOf(made.ops);
	if (made.of === "sort") yield* partsOf(made.edges);
	if (made.of === "bits") {
		for (const words of made.start) if (words !== null) yield* partsOf(words, 1);
	}
	const loops = made.of === "keyed" ? made.ops.filter(({ op }) => op === "loop") : [];
	while (loops.length > 0) {
		const { body } = loops.pop();
		yield* partsOf(body);
		for (const ops of body) {
			yield* partsOf(ops);
			loops.push(...ops.filter(({ op }) => op === "loop"));
		}
	}
}

function show(made) {
	const { ops } = made;
	if (made.of === "keyed") {
		return [made.map ? "a SparseMap" : "a SparseSet", ...ops.map((op) => showKeyed(op, made.map))];
	}
	if (made.of === "sort") {
		const edges = made.edges.map(([a, b]) => `${a} before ${b}`);
		return [`the nodes ${list(ops)}`, `the edges: ${edges.join(", ") || "none"}`];
	}
	const starts = {
		bits: () => made.start.map((w, i) => `s${i} = new BitSet(${w === null ? "" : `[${w}]`})`),
		array: () => [`new Growable${made.type}Array(${text(made.start ?? "")})`],
		heap: () => ["new BinaryHeap()"]
	};
	return [...starts[made.of](), ...ops.map(SHOWS[made.of])];
}

const LAYER = {
	flag: "primitives",
	title: (family) => `the ${family} primitives`,
	families: PRIMITIVE_FAMILIES,
	attempt,
	cutsOf,
	show
};

export const primitiveArms = (lib, options) => runLayer(LAYER, lib, options);
export const describePrimitiveFailure = (failure, options) =>
	describeLayer(LAYER, failure, options);
