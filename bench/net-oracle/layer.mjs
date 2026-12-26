/**
 * What the random layers of systems, observers and events share: a run of each family to its
 * first difference, a smaller case of it, the floors, and the text of a failure.
 *
 * A layer gives `families`, `attempt`, `cutsOf` and `show`. A family gives its `seeds`, its
 * `make`, and the rare states that its histories must reach: `needs` in both builds,
 * `devNeeds` and `prodNeeds` in one of them. A family with a world of its own brings its own
 * `attempt`, `cutsOf` and `show`.
 */
import { Divergence } from "./driver.mjs";
import { asDifference, smaller } from "./entities.mjs";
import { rng } from "./spec.mjs";

export class Stats {
	constructor(dev) {
		Object.assign(this, { dev, cases: 0, checks: 0, ops: 0, met: {} });
	}

	saw(what) {
		this.met[what] = (this.met[what] ?? 0) + 1;
	}
}

function outcome(layer, lib, family, made, stats) {
	try {
		(layer.families[family].attempt ?? layer.attempt)(lib, made, stats, family);
		return null;
	} catch (err) {
		return asDifference(err);
	}
}

function assertFloors(layer, family, stats) {
	const { needs = [], devNeeds = [], prodNeeds = [] } = layer.families[family];
	const unmet = [...needs, ...(stats.dev ? devNeeds : prodNeeds)].filter(
		(name) => !stats.met[name]
	);
	if (unmet.length > 0) {
		throw new Divergence(`${layer.title(family)} [ecs]: no case had ${unmet.join(", ")}`);
	}
}

/** Run the families, each to its first difference. The options are those of `entityArms`. */
export function runLayer(layer, lib, options = {}) {
	const { families = Object.keys(layer.families), seed = null, scale = 1, soak = false } = options;
	const { quick = false, dev = true, onFamily = () => {} } = options;
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, make, cutsOf = layer.cutsOf, show = layer.show } = layer.families[family];
		const count = Math.ceil(seeds * (soak ? 20 : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = new Stats(dev);
		const start = performance.now();
		let failure = null;
		for (const s of list) {
			const made = make(s);
			const error = outcome(layer, lib, family, structuredClone(made), stats);
			stats.cases++;
			if (error === null) continue;
			failure = { family, seed: s, error, small: null };
			if (!quick) {
				const again = (copy) => outcome(layer, lib, family, copy, new Stats(dev));
				const small = smaller(made, error, again, { ...options, cutsOf });
				failure.small = show(small.made);
				failure.smallError = small.error;
			}
			break;
		}
		cases += stats.cases;
		if (failure === null && seed === null && scale >= 1) assertFloors(layer, family, stats);
		onFamily(family, stats, failure, performance.now() - start);
		if (failure !== null) failures.push(failure);
		if (failure !== null && quick) break;
	}
	return { cases, failures };
}

export function describeLayer(layer, { family, seed, error, small, smallError }, { prod } = {}) {
	const lines = [`${layer.title(family)}, seed ${seed} [ecs]: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`);
		lines.push(...small.map((line) => `    ${line}`));
	}
	const flags = `--${layer.flag} --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}

/** Each way to take a part out of `list`, the largest parts first. */
export function* partsOf(list, least = 0) {
	for (let size = list.length; size >= 1; size = Math.floor(size / 2)) {
		if (list.length - size < least) continue;
		for (let at = 0; at < list.length; at += size) yield () => list.splice(at, size);
	}
}

export const chance = (rand, p) => rand() < p;
export const upTo = (rand, n) => Math.floor(rand() * n);
export const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const inline = (value) =>
	JSON.stringify(value)
		.replace(/"([a-zA-Z]\w*)":/g, "$1: ")
		.replace(/,(?=\S)/g, ", ");

/** Every list inside `value`, the outer ones first. */
function* listsIn(value) {
	if (typeof value !== "object" || value === null) return;
	if (Array.isArray(value)) yield value;
	for (const one of Object.values(value)) yield* listsIn(one);
}

/**
 * A family whose case is plain data: options, and lists of steps. A cut takes steps out of any
 * list, and the text of a case is its data. `play` runs one case, and `fixed` names the lists
 * that a cut leaves alone.
 */
export function plainFamily({ make, play, salt, fixed = [], ...rest }) {
	return {
		...rest,
		make: (seed) => make(rng((Math.imul(seed, 7919) ^ salt) >>> 0), seed),
		attempt: play,
		*cutsOf(made) {
			const kept = new Set(fixed.map((name) => made[name]));
			for (const list of listsIn(made)) if (!kept.has(list)) yield* partsOf(list);
		},
		show: (made) =>
			Object.entries(made).flatMap(([name, value]) =>
				Array.isArray(value) && value.length > 0
					? [`${name}:`, ...value.map((one) => `  ${inline(one)}`)]
					: [`${name}: ${inline(value)}`]
			)
	};
}
