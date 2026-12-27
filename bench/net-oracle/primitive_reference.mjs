/**
 * The rules of the primitives in plain code, for a check of the model alone. Each class here
 * is slow and simple. `oracle.test.mjs` runs the layer against them, so a difference with the
 * engine is a difference of the engine.
 */
const fail = (call, value, why) => {
	throw new TypeError(`${call}: ${String(value)} ${why}`);
};
const whole = (call, value, end = Infinity) => {
	if (!(Number.isInteger(value) && value >= 0 && value < end))
		fail(call, value, "is not a whole number that fits");
};

class Items {
	constructor(name) {
		Object.assign(this, { name, items: [], stamp: 0 });
	}

	get size() {
		return this.items.length;
	}

	find(call, key) {
		whole(`${this.name}.${call}`, key, 2 ** 32 - 1);
		return this.items.findIndex((item) => item.key === key);
	}

	has(key) {
		return this.find("has", key) >= 0;
	}

	put(call, key, value) {
		const at = this.find(call, key);
		if (at >= 0) this.items[at].value = value;
		else this.items.push({ key, value, stamp: this.stamp++ });
	}

	delete(key) {
		const at = this.find("delete", key);
		if (at < 0) return false;
		const last = this.items.pop();
		if (at < this.items.length) this.items[at] = last;
		return true;
	}

	clear() {
		this.items = [];
	}

	*visits() {
		const seen = new Set();
		for (;;) {
			const item = this.items.find(({ stamp }) => !seen.has(stamp));
			if (item === undefined) return;
			seen.add(item.stamp);
			yield item;
		}
	}
}

class SparseSet extends Items {
	constructor() {
		super("SparseSet");
	}
	get values() {
		return this.items.map(({ key }) => key);
	}
	add(key) {
		this.put("add", key);
	}
	*[Symbol.iterator]() {
		for (const { key } of this.visits()) yield key;
	}
}

class SparseMap extends Items {
	constructor() {
		super("SparseMap");
	}
	get keys() {
		return this.items.map(({ key }) => key);
	}
	get(key) {
		return this.items[this.find("get", key)]?.value;
	}
	set(key, value) {
		this.put("set", key, value);
	}
	forEach(fn) {
		for (const { key, value } of this.visits()) fn(key, value);
	}
	*[Symbol.iterator]() {
		for (const { key, value } of this.visits()) yield [key, value];
	}
}

const FULL = 1n << 32n;

class BitSet {
	constructor(words = []) {
		this.value = words.reduce((sum, word, i) => sum | (BigInt(word >>> 0) << BigInt(32 * i)), 0n);
	}
	static of(value) {
		return Object.assign(new BitSet(), { value });
	}
	bit(call, bit) {
		whole(`BitSet.${call}`, bit, 2 ** 32);
		return 1n << BigInt(bit);
	}
	has(bit) {
		return (this.value & this.bit("has", bit)) !== 0n;
	}
	set(bit) {
		this.value |= this.bit("set", bit);
	}
	clear(bit) {
		this.value &= ~this.bit("clear", bit);
	}
	isEmpty() {
		return this.value === 0n;
	}
	overlaps(other) {
		return (this.value & other.value) !== 0n;
	}
	contains(other) {
		return (this.value & other.value) === other.value;
	}
	equals(other) {
		return this.value === other.value;
	}
	copy() {
		return BitSet.of(this.value);
	}
	copyInto(target) {
		return Object.assign(target, { value: this.value });
	}
	copyWithSet(bit) {
		return BitSet.of(this.value | this.bit("copyWithSet", bit));
	}
	copyWithClear(bit) {
		return BitSet.of(this.value & ~this.bit("copyWithClear", bit));
	}
	hash() {
		return Number(this.value % (FULL - 5n));
	}
	compare(other) {
		return this.value === other.value ? 0 : this.value < other.value ? -1 : 1;
	}
	forEach(fn) {
		this.value
			.toString(2)
			.split("")
			.reverse()
			.forEach((digit, bit) => digit === "1" && fn(bit));
	}
}

const growable = (Native) =>
	class {
		constructor(capacity = 16) {
			whole("start capacity", capacity);
			this.items = [];
		}
		index(call, i) {
			if (!(Number.isInteger(i) && i >= 0 && i < this.items.length))
				fail(call, i, "is not an index of an item");
		}
		get length() {
			return this.items.length;
		}
		get buf() {
			return this.view();
		}
		view() {
			return new Native(this.items);
		}
		[Symbol.iterator]() {
			return this.view()[Symbol.iterator]();
		}
		push(value) {
			this.items.push(new Native([value])[0]);
		}
		pop() {
			if (this.items.length === 0) fail("pop", "the array", "is empty");
			return this.items.pop();
		}
		getAt(i) {
			this.index("getAt", i);
			return this.items[i];
		}
		setAt(i, value) {
			this.index("setAt", i);
			this.items[i] = new Native([value])[0];
		}
		swapRemove(i) {
			this.index("swapRemove", i);
			const removed = this.items[i];
			const last = this.items.pop();
			if (i < this.items.length) this.items[i] = last;
			return removed;
		}
		clear() {
			this.items = [];
		}
		reserve(count) {
			whole("reserve", count);
		}
		setLength(count) {
			whole("setLength", count);
			while (this.items.length < count) this.items.push(0);
			this.items.length = count;
		}
		bulkAppend(src, from, count) {
			whole("bulkAppend", from, src.length + 1);
			whole("bulkAppend", count, src.length - from + 1);
			this.items.push(...src.subarray(from, from + count));
		}
		bulkAppendZeroes(count) {
			whole("bulkAppendZeroes", count);
			this.bulkAppendValue(0, count);
		}
		bulkAppendValue(value, count) {
			whole("bulkAppendValue", count);
			for (let i = 0; i < count; i++) this.push(value);
		}
	};

class BinaryHeap {
	constructor(compare) {
		Object.assign(this, { compare, items: [] });
	}
	get size() {
		return this.items.length;
	}
	peek() {
		return this.items[0];
	}
	push(item) {
		this.items = [...this.items, item].sort(this.compare);
	}
	pop() {
		return this.items.shift();
	}
	clear() {
		this.items = [];
	}
}

function topologicalSort(nodes, edges, compare, name = String) {
	const twice = nodes.find((node, i) => nodes.indexOf(node) !== i);
	if (twice !== undefined) throw new TypeError(`${name(twice)} is in the nodes two times`);
	const before = (node) => nodes.filter((from) => edges.get(from)?.includes(node));
	const order = [];
	const left = [...nodes].sort(compare);
	while (left.length > 0) {
		const at = left.findIndex((node) => before(node).every((from) => order.includes(from)));
		if (at < 0) throw new TypeError(`Cycle: ${left.map(name).join(", ")}`);
		order.push(...left.splice(at, 1));
	}
	return order;
}

const KINDS = {
	Float32: Float32Array,
	Float64: Float64Array,
	Int8: Int8Array,
	Int16: Int16Array,
	Int32: Int32Array,
	Uint8: Uint8Array,
	Uint16: Uint16Array,
	Uint32: Uint32Array
};

export const plainPrimitives = {
	SparseSet,
	SparseMap,
	BitSet,
	BinaryHeap,
	topologicalSort,
	...Object.fromEntries(
		Object.entries(KINDS).map(([kind, Native]) => [`Growable${kind}Array`, growable(Native)])
	)
};
