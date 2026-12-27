import { describe, expect, it } from "vitest";
import { bytesAllocatedIn, heapAfterGc } from "../../../core/ecs/__tests__/memory_helpers";
import { DEV } from "../../../dev_flag";
import { SparseMap } from "../../sparse_map/sparse_map";
import { SparseSet } from "../sparse_set";

/** One collection of keys, with each way to loop over it. */
interface Keys {
	readonly size: number;
	add(key: number): void;
	delete(key: number): boolean;
	has(key: number): boolean;
	clear(): void;
	order(): number[];
	/** Stops when `visit` returns true. */
	loop(visit: (key: number) => boolean | void): void;
}

const STOP = new Error("stop");

function setKeys(set: SparseSet | Set<number>): Keys {
	return {
		get size() {
			return set.size;
		},
		add: (key) => void set.add(key),
		delete: (key) => set.delete(key),
		has: (key) => set.has(key),
		clear: () => set.clear(),
		order: () => (set instanceof SparseSet ? [...set.values] : [...set]),
		loop(visit) {
			for (const key of set as Iterable<number>) if (visit(key) === true) break;
		}
	};
}

function mapKeys(way: "for…of" | "forEach"): Keys {
	const map = new SparseMap<string>();
	const check = (key: number, value: string) => expect(value).toBe(`v${key}`);
	return {
		get size() {
			return map.size;
		},
		add: (key) => map.set(key, `v${key}`),
		delete: (key) => map.delete(key),
		has: (key) => map.has(key),
		clear: () => map.clear(),
		order: () => [...map.keys],
		loop(visit) {
			if (way === "for…of") {
				for (const [key, value] of map as Iterable<[number, string]>) {
					check(key, value);
					if (visit(key) === true) break;
				}
				return;
			}
			try {
				map.forEach((key, value) => {
					check(key, value);
					if (visit(key) === true) throw STOP;
				});
			} catch (error) {
				if (error !== STOP) throw error;
			}
		}
	};
}

const KINDS: [string, () => Keys][] = [
	["SparseSet for…of", () => setKeys(new SparseSet())],
	["SparseMap for…of", () => mapKeys("for…of")],
	["SparseMap.forEach", () => mapKeys("forEach")],
	["control: native Set", () => setKeys(new Set<number>())]
];

const filled = (make: () => Keys, n: number) => {
	const keys = make();
	for (let key = 0; key < n; key++) keys.add(key);
	return keys;
};

const sorted = (keys: Iterable<number>) => [...keys].sort((a, b) => a - b);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe.each(KINDS)("SAFE-110 a loop that deletes, %s", (_name, make) => {
	it("the current item", () => {
		const keys = filled(make, 6);
		const seen: number[] = [];
		keys.loop((key) => {
			seen.push(key);
			keys.delete(key);
		});
		expect(sorted(seen)).toEqual(upTo(6));
		expect(keys.size).toBe(0);
	});

	it("an earlier item, a later item, and one that comes back", () => {
		const keys = filled(make, 8);
		const seen: number[] = [];
		keys.loop((key) => {
			seen.push(key);
			if (seen.length === 4) {
				keys.delete(seen[1]);
				const later = keys.order().filter((other) => !seen.includes(other));
				keys.delete(later[0]);
				keys.delete(seen[0]);
				keys.add(seen[0]);
			}
		});
		expect(seen).toHaveLength(8);
		expect(new Set(seen).size).toBe(7);
		expect(seen.filter((key) => key === seen[0])).toHaveLength(2);
	});

	it("everything, and adds one", () => {
		const keys = filled(make, 5);
		const seen: number[] = [];
		keys.loop((key) => {
			seen.push(key);
			if (seen.length === 2) {
				keys.clear();
				keys.add(90);
			}
		});
		expect(seen).toHaveLength(3);
		expect(seen[2]).toBe(90);
	});

	it("in a loop inside a loop", () => {
		const keys = filled(make, 6);
		const outer: number[] = [];
		const inner: number[] = [];
		keys.loop((key) => {
			outer.push(key);
			if (outer.length !== 3) return;
			keys.loop((other) => {
				inner.push(other);
				if (outer.includes(other)) keys.delete(other);
			});
		});
		expect(sorted(outer)).toEqual(upTo(6));
		expect(sorted(inner)).toEqual(upTo(6));
		expect(keys.size).toBe(3);
	});

	it("control: visits what the loop adds, as a search does", () => {
		const keys = make();
		keys.add(1);
		const seen: number[] = [];
		keys.loop((key) => {
			seen.push(key);
			for (const next of [key * 2, key * 2 + 1]) if (next < 40) keys.add(next);
		});
		expect(sorted(seen)).toEqual(upTo(40).slice(1));
	});

	it("control: with no delete in the loop, the order is the one of the raw list", () => {
		const keys = filled(make, 9);
		keys.delete(2);
		keys.delete(0);
		keys.add(20);
		const seen: number[] = [];
		keys.loop((key) => void seen.push(key));
		expect(seen).toEqual(keys.order());
	});

	// contract: PRIMITIVE-4
	it("random programs: each item that is there at its turn comes once", () => {
		for (let seed = 1; seed <= 600; seed++) {
			const rand = random(seed);
			const range = 1 + Math.floor(rand() * 14);
			const keys = make();
			const model = new Set<number>();
			const loops = new Set<Set<number>>();
			let budget = 120;
			const key = () => Math.floor(rand() * range);
			const act = (current: number | null) => {
				const roll = rand();
				const k = current !== null && rand() < 0.4 ? current : key();
				if (roll < 0.45) {
					expect(keys.delete(k)).toBe(model.delete(k));
					for (const due of loops) due.delete(k);
				} else if (roll < 0.97) {
					if (!model.has(k)) for (const due of loops) due.add(k);
					model.add(k);
					keys.add(k);
				} else {
					keys.clear();
					model.clear();
					for (const due of loops) due.clear();
				}
			};
			const loop = (depth: number) => {
				const due = new Set(model);
				loops.add(due);
				let stopped = false;
				keys.loop((k) => {
					if (!due.delete(k)) throw new Error(`seed ${seed}: ${k} came at the wrong time`);
					expect(model.has(k)).toBe(true);
					if (budget-- <= 0) return (stopped = true);
					for (let n = Math.floor(rand() * 3); n > 0; n--) act(k);
					if (depth < 3 && rand() < 0.15) loop(depth + 1);
					if (rand() < 0.03) return (stopped = true);
				});
				loops.delete(due);
				if (!stopped && due.size > 0) throw new Error(`seed ${seed}: never came: ${[...due]}`);
			};
			for (let round = 0; round < 4; round++) {
				for (let n = Math.floor(rand() * 12); n > 0; n--) act(null);
				budget = 120;
				loop(1);
				expect(sorted(keys.order())).toEqual(sorted(model));
				expect(keys.size).toBe(model.size);
				for (const k of model) expect(keys.has(k)).toBe(true);
			}
		}
	});
});

describe("SAFE-110 an iterator used by hand", () => {
	const iterators: [string, (n: number) => { at: Iterator<unknown>; keys: Keys }][] = [
		[
			"SparseSet",
			(n) => {
				const set = new SparseSet();
				const keys = filled(() => setKeys(set), n);
				return { at: set[Symbol.iterator](), keys };
			}
		],
		[
			"control: native Set",
			(n) => {
				const set = new Set<number>();
				const keys = filled(() => setKeys(set), n);
				return { at: set[Symbol.iterator](), keys };
			}
		]
	];

	it.each(iterators)("%s: stays right after another loop ends", (_name, open) => {
		const { at, keys } = open(6);
		const seen = [at.next().value, at.next().value] as number[];
		keys.loop(() => true);
		keys.loop(() => {});
		for (const key of seen) keys.delete(key);
		for (let step = at.next(); step.done !== true; step = at.next())
			seen.push(step.value as number);
		expect(sorted(seen)).toEqual(upTo(6));
	});

	// contract: PRIMITIVE-4
	it.each(iterators)("%s: stays at the end, and can be spread", (_name, open) => {
		const { at, keys } = open(3);
		expect(sorted([...(at as unknown as Iterable<number>)])).toEqual(upTo(3));
		keys.add(7);
		expect(at.next().done).toBe(true);
	});
});

describe("SAFE-110 a loop that ends early", () => {
	const open = (of: SparseSet | SparseMap<number>) =>
		(of as unknown as { _loops: { _count: number } })._loops._count;

	it("leaves nothing for the deletes after it to do", () => {
		const set = new SparseSet();
		const map = new SparseMap<number>();
		for (const key of upTo(5)) {
			set.add(key);
			map.set(key, key);
		}
		const fail = () => {
			throw STOP;
		};
		for (const of of [set, map]) {
			const loop = (visit: () => void) => {
				for (const _ of of as Iterable<unknown>) visit();
			};
			for (const _ of of as Iterable<unknown>) {
				expect(open(of)).toBe(1);
				break;
			}
			expect(open(of)).toBe(0);
			expect(() => loop(fail)).toThrow(STOP);
			loop(() => {});
			const [first] = of as Iterable<unknown>;
			expect(first).toBeDefined();
			expect(open(of)).toBe(0);
		}
		expect(() => map.forEach(fail)).toThrow(STOP);
		map.forEach((key) => map.delete(key));
		expect(open(map)).toBe(0);
	});

	// contract: PRIMITIVE-5
	it("an iterator that nobody finishes doesn't collect the deletes", async () => {
		const set = new SparseSet();
		for (const key of upTo(5)) set.add(key);
		const churn = (n: number) => {
			for (let i = 0; i < n; i++) {
				set[Symbol.iterator]().next();
				set.delete(i % 5);
				set.add(i % 5);
			}
		};
		churn(1000);
		const before = await heapAfterGc();
		churn(100_000);
		expect((await heapAfterGc()) - before).toBeLessThan(500_000);
	});
});

describe("the memory of a loop", () => {
	// contract: PRIMITIVE-6
	it("lets go of the deletes it has read while moved members still wait", async () => {
		const set = new SparseSet();
		for (const key of upTo(4000)) set.add(key);
		const at = set[Symbol.iterator]();
		for (let i = 0; i < 2000; i++) at.next();
		for (const key of upTo(2000)) set.delete(key);
		const step = (n: number) => {
			for (let i = 0; i < n; i++) {
				expect(at.next().done).toBe(false);
				for (let k = 0; k < 200; k++) {
					set.add(9000);
					set.delete(9000);
				}
			}
		};
		step(100);
		const before = await heapAfterGc();
		step(1000);
		expect((await heapAfterGc()) - before).toBeLessThan(2_000_000);
		expect(at.next().done).toBe(false);
	});

	// contract: PRIMITIVE-12
	it("a warm loop over a SparseSet allocates nothing for a step", async () => {
		const set = new SparseSet();
		for (const key of upTo(100)) set.add(key);
		const warmLoop = () => {
			let sum = 0;
			for (const key of set as Iterable<number>) sum ^= key;
			return sum;
		};
		for (let round = 0; round < 4; round++) {
			for (let i = 0; i < 20_000; i++) warmLoop();
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const runs = 300;
		const bytes = await bytesAllocatedIn(["warmLoop", "next"], () => {
			for (let i = 0; i < runs; i++) warmLoop();
		});
		expect(bytes / (runs * 100)).toBeLessThan(10);
	});
});

describe("SAFE-89 a bad key", () => {
	const set = () => new SparseSet();
	const map = () => new SparseMap<number>();
	const calls: [string, (key: number) => unknown][] = [
		["SparseSet.has", (key) => set().has(key)],
		["SparseSet.add", (key) => set().add(key)],
		["SparseSet.delete", (key) => set().delete(key)],
		["SparseMap.has", (key) => map().has(key)],
		["SparseMap.get", (key) => map().get(key)],
		["SparseMap.set", (key) => map().set(key, 1)],
		["SparseMap.delete", (key) => map().delete(key)]
	];

	it.runIf(DEV).each(calls)("%s refuses it in dev and names it", (name, call) => {
		for (const key of [-1, 1.5, NaN, Infinity, 2 ** 32 - 1, undefined as unknown as number])
			expect(() => call(key)).toThrow(
				new RegExp(`${name.replace(".", "\\.")}: key must be .*array index.*got ${String(key)}`)
			);
	});

	it.runIf(!DEV).each(calls)("%s doesn't check in production", (_name, call) => {
		expect(() => call(NaN)).not.toThrow();
	});

	it.each(calls)("control: %s takes 0 and the largest key", (_name, call) => {
		for (const key of [0, 2 ** 32 - 2]) expect(() => call(key)).not.toThrow();
	});
});
