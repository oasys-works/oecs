let sink;
const kept = [];
const source = new Float64Array(64);
const target = new Float64Array(64);
const loop = (op) => ({
	ops: 1000,
	run: () => {
		for (let i = 0; i < 1000; i++) op(i);
	}
});

export const hot = () => [
	{ name: "clean", bytes: 0, copied: 0, setup: () => loop((i) => (target[i & 63] = i)) },
	{ name: "object", bytes: 0, copied: 0, setup: () => loop((i) => (sink = { a: i, b: i })) },
	{ name: "closure", bytes: 0, copied: 0, setup: () => loop((i) => (sink = () => i)) },
	{
		name: "regrow",
		bytes: 0,
		copied: 0,
		setup: () => {
			const list = [];
			const run = () => {
				list.length = 0;
				for (let i = 0; i < 1000; i++) list.push(i);
			};
			return { ops: 1000, run };
		}
	},
	{ name: "copy", bytes: 0, copied: 0, setup: () => loop(() => target.set(source)) },
	{ name: "view", bytes: 0, copied: 0, setup: () => loop(() => (sink = source.subarray(0, 8))) }
];

export const leaks = () => [
	{ name: "steady", setup: () => ({ cycle: () => (sink = { a: 1 }) }) },
	{ name: "keeps_object", setup: () => ({ cycle: () => kept.push({ a: 1 }) }) },
	{
		name: "keeps_number",
		setup: () => {
			const seen = new Set();
			let i = 0;
			return { cycle: () => seen.add(i++) };
		}
	},
	{
		name: "keeps_buffer",
		setup: () => ({ cycles: 40, cycle: () => kept.push(new Uint8Array(4096)) })
	},
	{
		name: "keeps_arena",
		setup: () => {
			let tail = 0;
			return { arena: () => tail, cycle: () => (tail += 64) };
		}
	}
];
