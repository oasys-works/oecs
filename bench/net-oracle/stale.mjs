/**
 * The stale layer: worlds that are asked often, beside worlds with the same calls that are asked
 * late. An engine that keeps an answer, or copies only what changed, must hear of every change.
 * Each path that forgets to say so gives an old answer here. The rules:
 *
 *   - a hash after each step, or saves and frames that throw between the steps, do not change the
 *     hash at the end, and each hash moves when a user can read a change,
 *   - after a frame that throws, everything that a user can read is as before, and the readers of
 *     changes hear what they hear in a world without that frame,
 *   - a save goes into a new world, into a used one, and into one of another size, and the next
 *     ids agree.
 *
 * `stale_reads.mjs` has the families of the queries, the joins and the hierarchies, and
 * `stale_calls.mjs` has the ones of the queued commands and of the ids. The kernels are in
 * `stale_crews.mjs`, which the pool layer runs.
 */
import { differ } from "./entities.mjs";
import { Author, pick } from "./entity_model.mjs";
import { chance, describeLayer, plainFamily, runLayer, times, upTo } from "./layer.mjs";
import { CALL_FAMILIES } from "./stale_calls.mjs";
import { JOIN_FAMILIES } from "./stale_joins.mjs";
import { READ_FAMILIES } from "./stale_reads.mjs";
import {
	LEAST,
	Mixed,
	check,
	cutsOf,
	photo,
	same,
	sameNextIds,
	show,
	step,
	story
} from "./stale_world.mjs";

const NEXT = 5;

const printed = (family) => ({
	...family,
	cutsOf,
	show: ({ script, parts, ...rest }) => [
		`world: ${JSON.stringify(rest)}`,
		...(script ?? []).map((op) => `  ${show(op)}`),
		...(parts ?? []).flatMap(({ before, into, rounds, used, after }) => [
			...before.map((op) => `  ${show(op)}`),
			`  save, and load into ${JSON.stringify(into)} that ran:`,
			...(rounds > 0 && used.length > 0 ? [`    use the free slots ${rounds} times`] : []),
			...used.map((op) => `    ${show(op)}`),
			"  then in both:",
			...after.map((op) => `    ${show(op)}`)
		])
	]
});

const UNDO_ENDS = ["a run condition that writes", "a load in a frame that throws"];
const ENDS = ["a transact that stays", "a transact that throws"];
const LOADS = ["a load into a new world", "a load into the same world"];
const WRITES = ["a backend that wrote columns", "a write of whole columns"];

// ── the state hash ──────────────────────────────────────────────────────────
const makeHashes = (ways) => (rand) => {
	const spec = {
		capacity: pick(rand, [2, 8, 64]),
		shared: chance(rand, 0.3),
		observed: chance(rand, 0.4)
	};
	const author = new Author(rand, spec, { batches: 0.05, strips: 0.05, toggles: 0.18 });
	const steps = 1 + upTo(rand, 28);
	return { spec, script: story(rand, author, steps, ways) };
};
const BACK = { commit: 0.12, fail: 0.12, away: 0.08, sparse: 0.08 };

function playHashes(lib, { spec, script }, stats) {
	const worlds = ["loud", "mute", "quiet"].map((role) => new Mixed(lib, spec, stats, role));
	const [loud, ...others] = worlds;
	loud.mirror = new Mixed(lib, spec, stats, "mute");
	for (const op of script) for (const w of worlds) w.run([op]);
	const want = loud.hash();
	const text = photo(loud);
	for (const w of others) {
		same(`a ${w.role} world`, text, photo(w));
		if (w.hash() !== want) {
			const why = `${want} after a hash in each step, ${w.hash()} in the ${w.role} world`;
			differ("two hashes of one history", why);
		}
	}
	const [mine, its] = times(2, () => Buffer.from(loud.ecs.snapshots.capture()));
	if (!mine.equals(its)) differ("two saves in a row", "the second save has other bytes");
	const fresh = new Mixed(lib, spec, stats);
	fresh.ecs.snapshots.restore(others[1].ecs.snapshots.capture());
	if (fresh.hash() !== want) {
		differ("the hash of a save", `${fresh.hash()} in a new world, ${want} in the one that saved`);
	}
	for (const w of worlds) check(w);
	sameNextIds("a hash in each step and one at the end", [...worlds, fresh], NEXT);
	for (const { ecs } of [...worlds, fresh, loud.mirror]) ecs.dispose();
}

// ── frames that throw ───────────────────────────────────────────────────────
function makeUndos(rand) {
	const float = chance(rand, 0.4);
	const spec = {
		capacity: pick(rand, [1, 2, 8, 64]),
		shared: chance(rand, 0.3),
		observed: chance(rand, 0.4),
		news: true,
		float
	};
	const author = new Author(rand, spec, { batches: 0.05, strips: 0.05, toggles: 0.18 });
	author.news = true;
	const ways = { commit: 0.3, fail: 0.4 };
	return { spec, hashed: !float && chance(rand, 0.5), script: story(rand, author, 18, ways) };
}

function playUndos(lib, { spec, hashed, script }, stats) {
	const w = new Mixed(lib, spec, stats, hashed ? "loud" : "mute");
	const twin = new Mixed(lib, spec, stats, "quiet");
	for (const op of script) {
		w.run([op]);
		twin.run([op]);
		stats.checks++;
		same("the changes that a reader hears", twin.news.join("\n"), w.news.join("\n"));
		same("a world with frames that threw", photo(twin), photo(w));
	}
	if (!spec.float && w.hash() !== twin.hash()) {
		differ("the hash after rollbacks", `${w.hash()}, and ${twin.hash()} without them`);
	}
	check(w);
	sameNextIds("after frames that threw", [w, twin], NEXT);
	w.ecs.dispose();
	twin.ecs.dispose();
}

// ── saves ───────────────────────────────────────────────────────────────────
const ROUNDS = [0, 0, 1022, 2046];

const sizeOf = (rand) => ({
	entities: LEAST,
	capacity: pick(rand, [1, 2, 8, 200]),
	shared: chance(rand, 0.4),
	pages: pick(rand, [64, 256])
});

function makeSaves(rand) {
	const spec = sizeOf(rand);
	const author = new Author(rand, spec, { batches: 0.05, strips: 0.05, toggles: 0.15 });
	const parts = times(2 + upTo(rand, 3), () => {
		const before = story(rand, author, upTo(rand, 8), {});
		const other = new Author(rand, spec, {});
		return {
			before,
			into: sizeOf(rand),
			rounds: pick(rand, ROUNDS),
			used: chance(rand, 0.6) ? story(rand, other, 1 + upTo(rand, 8), {}) : [],
			after: times(upTo(rand, 6), () => step(rand, author))
		};
	});
	return { spec, rounds: pick(rand, ROUNDS), hashes: chance(rand, 0.5), parts };
}

const SAVES = {
	used: "a load into a used world",
	worn: "a save with slots that are used up",
	size: "a load into a world of another size"
};

function playSaves(lib, { spec, rounds, hashes, parts }, stats) {
	let w = new Mixed(lib, spec, stats, hashes ? "loud" : "mute");
	w.wear(rounds);
	for (const { before, into, rounds: worn, used, after } of parts) {
		w.run(before);
		const bytes = w.ecs.snapshots.capture();
		const text = photo(w);
		const target = new Mixed(lib, into, stats, hashes ? "loud" : "mute");
		if (used.length > 0) {
			target.wear(worn);
			target.run(used);
			stats.saw(SAVES.used);
		}
		if (rounds === 2046) stats.saw(SAVES.worn);
		if (into.capacity !== w.spec.capacity) stats.saw(SAVES.size);
		target.facts = w.facts.copy();
		for (const name of ["ids", "given"]) target[name] = new Map(w[name]);
		target.seen = [];
		target.ecs.snapshots.restore(bytes);
		stats.checks++;
		same("a loaded world", text, photo(target));
		same("a world that was saved", text, photo(w));
		const agree = (when) => {
			const [a, b] = [w.hash(), target.hash()];
			if (a !== b)
				differ("the hash of a loaded world", `${b} ${when}, ${a} in the world that saved`);
		};
		agree("after the load");
		for (const op of after) {
			w.run([op]);
			target.run([op]);
			same("a step after a load", photo(w), photo(target));
		}
		agree("some steps after the load");
		check(target);
		const [mine, its] = [w, target].map((one) => one.burst({ count: NEXT, back: false }).join());
		if (mine !== its) differ("the next ids", `after a load: ${mine} and ${its}`);
		w.ecs.dispose();
		w = target;
	}
	w.ecs.dispose();
}

export const STALE_FAMILIES = {
	hashes: printed(
		plainFamily({
			salt: 0x2b7e1516,
			seeds: 400,
			make: makeHashes(BACK),
			play: playHashes,
			needs: [...ENDS, ...LOADS, ...WRITES, "a load of the sparse data alone"]
		})
	),
	late: printed(
		plainFamily({
			salt: 0x15d2ca4f,
			seeds: 150,
			make: makeHashes({ late: 0.4 }),
			play: playHashes,
			needs: ["a view that is older than the hash"]
		})
	),
	undos: printed(
		plainFamily({
			salt: 0x28aed2a6,
			seeds: 200,
			make: makeUndos,
			play: playUndos,
			needs: [...ENDS, ...WRITES, ...UNDO_ENDS]
		})
	),
	saves: printed(
		plainFamily({
			salt: 0x3bf71588,
			seeds: 200,
			make: makeSaves,
			play: playSaves,
			needs: [...Object.values(SAVES), ...WRITES]
		})
	),
	...READ_FAMILIES,
	...JOIN_FAMILIES,
	...CALL_FAMILIES
};

const LAYER = {
	flag: "stale",
	title: (family) => `the ${family} of the stale layer`,
	families: STALE_FAMILIES
};

export const staleArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeStaleFailure = (failure, options) => describeLayer(LAYER, failure, options);
