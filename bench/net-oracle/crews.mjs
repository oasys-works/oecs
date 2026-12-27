/**
 * The random pools beside a world without one, and the pools with a bad part. The rules:
 *
 *   - a parallel system reports the same rows on the pool as in its body, at each grain,
 *   - one bad kernel stops only its own system. The others run on the pool, also a later one,
 *     and `settled()` rejects with the first bad one while its system is there,
 *   - a kernel that answers with a promise fails its pass, and dev warns of a kernel whose
 *     parameters cannot fit,
 *   - `attach()` rejects when a thread ends before it answers. While a thread stays silent, dev
 *     warns once and `attach()` goes on waiting.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";
import { CALM, PassWorld, makePass } from "./passes.mjs";
import { Crew, LATE, settles, within } from "./threads.mjs";

const urlOf = (name) => new URL(name, import.meta.url).href;
const ODD = urlOf("./odd_kernels.mjs");
const FAILED = "PARALLEL_KERNEL_FAILED";
const UNREACHABLE = "WORKERS_ENTRY_UNREACHABLE";
/** Longer than any healthy pass, so a lost wake is an error and no hang. */
const JOIN_MS = 6000;

const settled = (promise) =>
	promise.then(
		() => null,
		(error) => error
	);
const turns = async (count) => {
	for (let i = 0; i < count; i++) await new Promise((next) => setImmediate(next));
};

/** Rejections that nobody waits for. The runtime would end the process for one. */
const strays = [];
let listening = 0;
const onStray = (error) => strays.push(error);

/** Run `play` with a crew, and leave no thread and no stray rejection behind. */
const crewed = (play) => async (lib, made, stats, workerUrl) => {
	const crew = new Crew();
	if (listening++ === 0) process.on("unhandledRejection", onStray);
	try {
		await crew.run(() => play(lib, made, stats, workerUrl, crew));
		await turns(2);
		const stray = strays.pop();
		if (stray !== undefined) {
			differ("a rejection that nobody waits for", `the pool left ${stray.message}`);
		}
	} finally {
		crew.open(0);
		await crew.end();
		stats.threads += crew.threads.length;
		if (--listening === 0) process.off("unhandledRejection", onStray);
	}
};

const met = (stats, name) => (stats.met[name] = (stats.met[name] ?? 0) + 1);

// ── with a pool and without one ─────────────────────────────────────────────
const AGREE = {
	pool: "a pass on the workers",
	few: "a pass on a pool with too few rows",
	late: "a pass before the workers have the kernel"
};

async function playAgree(lib, { count, late, ...made }, stats, workerUrl) {
	const world = new PassWorld(
		lib,
		{ ...made, bare: false, pool: true, late },
		{ ...stats, saw() {} }
	);
	const { ecs } = world;
	ecs.startup();
	const pool = await ecs.workers.attach({ count, workerUrl, joinTimeoutMs: JOIN_MS });
	if (late) {
		world.frame(CALM);
		world.addPass();
		world.frame({ ...CALM, open: true });
		met(stats, AGREE.late);
		await pool.settled();
	} else ecs.update(1);
	for (const frame of made.frames) {
		const workers = !made.few;
		world.frame(frame, workers);
		stats.checks++;
		stats.ops++;
		const bodies = frame.open && !workers ? 1 : 0;
		if (world.bodies !== bodies)
			differ("where a pass runs", `its body ran ${world.bodies} times, want ${bodies}`);
		if (frame.open) met(stats, workers ? AGREE.pool : AGREE.few);
	}
	await pool.detach();
	ecs.dispose();
}

// ── a bad kernel beside good ones ───────────────────────────────────────────
const BAD = {
	beside: "a good kernel beside a bad one",
	after: "a good kernel that came after a bad one",
	two: "two bad kernels",
	gone: "a bad kernel whose system went",
	silent: "a bad kernel that nobody waited for",
	file: "a kernel whose file is not there"
};

async function playBad(lib, { count, kernels, waits, removes }, stats, workerUrl) {
	const warnings = [];
	const ecs = lib.ECS.create({
		memory: { maxBytes: 4 << 20, backing: "shared" },
		onWarn: (text) => warnings.push(text),
		plugins: [lib.workers()]
	});
	const defs = kernels.map((_, i) => ecs.registerComponent({ x: "i32" }, { name: `P${i}` }));
	const ids = kernels.map((_, i) =>
		times(2, () => {
			const e = ecs.spawn();
			ecs.addComponent(e, defs[i], { x: 0 });
			return e;
		})
	);
	ecs.startup();
	const pool = await ecs.workers.attach({ count, workerUrl, joinTimeoutMs: JOIN_MS });
	const systems = [];
	const bad = [];
	const add = async (kind, i) => {
		const def = defs[i];
		const query = ecs.query(def);
		const one = { i, kind, bodies: 0, held: true, name: kind === "good" ? "right" : `absent${i}` };
		const url = kind === "nofile" ? urlOf("./no_such_kernels.mjs") : ODD;
		one.handle = ecs.registerSystem({
			name: `s${i}`,
			reads: [def],
			writes: [def],
			parallel: { kernel: { js: url, export: one.name }, columns: [[def, "x"]], minRows: 0, query },
			fn: () => {
				one.bodies++;
				query.forEachColumns((cols, n) => {
					const { x } = cols.mut(def);
					for (let row = 0; row < n; row++) x[row]++;
				});
			}
		});
		ecs.addSystems(lib.SCHEDULE.UPDATE, one.handle);
		if (kind === "good" && bad.length > 0) met(stats, BAD.after);
		if (kind === "nofile") met(stats, BAD.file);
		systems.push(one);
		if (kind !== "good") bad.push(one);
	};
	const first = () => bad.find(({ held }) => held);
	const answer = async () => {
		const error = await settles(settled(pool.settled()), "settled()");
		stats.checks++;
		const want = first();
		if (want === undefined) {
			if (error !== null)
				differ("settled() with no bad kernel", `it rejected with ${error.message}`);
			return;
		}
		if (error?.category !== FAILED || !error.message.includes(want.name))
			differ(
				"what settled() says of a bad kernel",
				`it gave ${error?.message ?? "no error"}, want one that names ${want.name}`
			);
	};
	for (const [i, kind] of kernels.entries()) {
		stats.ops++;
		await add(kind, i);
		if (waits[i]) await answer();
	}
	if (bad.length > 0 && bad.length < kernels.length) met(stats, BAD.beside);
	if (bad.length > 1) met(stats, BAD.two);
	if (bad.length > 0 && !waits.some(Boolean)) met(stats, BAD.silent);
	if (removes && bad.length > 0) {
		ecs.removeSystem(bad[0].handle);
		bad[0].held = false;
		met(stats, BAD.gone);
	}
	await answer();
	ecs.update(1);
	for (const { i, kind, bodies, held, name } of systems) {
		stats.checks++;
		const want = kind === "good" || !held ? 0 : 1;
		if (bodies !== want)
			differ(
				kind === "good" ? "a good kernel beside a bad one" : "the body of a bad kernel",
				`the body of s${i} with the kernel ${name} ran ${bodies} times, want ${want}`
			);
		for (const e of ids[i]) {
			const x = ecs.getField(e, defs[i], "x");
			if (x !== (held ? 1 : 0)) differ("a value beside a bad kernel", `P${i} is ${x}`);
		}
	}
	for (const { name, held } of bad) {
		// The system can go before its kernel comes, and then there is nothing to say.
		if (!held) continue;
		const count = warnings.filter((text) => text.includes(name)).length;
		if (count > 0 !== stats.dev)
			differ("the warning of a bad kernel", `${name} is in ${count} warnings`);
	}
	await pool.detach();
	ecs.dispose();
}

// ── a kernel that is not one ────────────────────────────────────────────────
const SHAPE = {
	promise: "a kernel that answers with a promise",
	misfit: "a kernel whose parameters cannot fit",
	fine: "a kernel whose parameters fit"
};
const PROMISES = ["isAsync", "rejects", "givesPromise"];
const MISFITS = ["tooFew", "tooMany"];
const FITS = ["right", "noDt", "withDefault", "withRest"];

async function playShapes(lib, { count, rows, name, late }, stats, workerUrl) {
	const warnings = [];
	const ecs = lib.ECS.create({
		memory: { maxBytes: 4 << 20, backing: "shared" },
		onWarn: (text) => warnings.push(text),
		plugins: [lib.workers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const ids = times(rows, () => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 0 });
		return e;
	});
	const query = ecs.query(P);
	const add = () =>
		ecs.addSystems(
			lib.SCHEDULE.UPDATE,
			ecs.registerSystem({
				name: "odd",
				reads: [P],
				writes: [P],
				parallel: { kernel: { js: ODD, export: name }, columns: [[P, "x"]], minRows: 0, query },
				fn: () => differ("where a pass runs", `the body ran for the kernel ${name}`)
			})
		);
	if (!late) add();
	ecs.startup();
	const pool = await ecs.workers.attach({ count, workerUrl, joinTimeoutMs: JOIN_MS });
	if (late) add();
	await pool.settled();
	stats.ops++;
	stats.checks += 2;
	const said = warnings.filter((text) => text.includes(name)).length;
	const wants = stats.dev && MISFITS.includes(name);
	if (said > 0 !== wants)
		differ("the warning about the parameters of a kernel", `${name} is in ${said} warnings`);
	const shape = PROMISES.includes(name) ? "promise" : MISFITS.includes(name) ? "misfit" : "fine";
	met(stats, SHAPE[shape]);
	let error = null;
	try {
		ecs.update(1);
	} catch (err) {
		error = err;
	}
	if (shape === "promise") {
		if (error?.category !== FAILED || !/async|promise/i.test(error.message))
			differ(
				"a kernel that answers with a promise",
				`${name} gave ${error?.message ?? "no error"}`
			);
	} else {
		if (error !== null) throw error;
		const x = ecs.getField(ids[0], P, "x");
		if (shape === "fine" && x !== 1) differ("a value of a pass", `${name} made it ${x}, want 1`);
	}
	await settled(pool.detach());
	ecs.dispose();
}

// ── a thread that does not answer ───────────────────────────────────────────
const ENTRY = {
	dead: "a worker file whose thread ends",
	mute: "a worker file whose thread stays silent",
	slow: "a thread that answers after the warning"
};
const FILES = { dead: "./dead_entry.mjs", mute: "./mute_entry.mjs", slow: "./slow_entry.mjs" };

async function playEntries(lib, { count, entry, again }, stats, workerUrl, crew) {
	const warnings = [];
	const ecs = lib.ECS.create({
		memory: { maxBytes: 4 << 20, backing: "shared" },
		onWarn: (text) => warnings.push(text),
		plugins: [lib.workers()]
	});
	ecs.startup();
	stats.ops++;
	stats.checks++;
	met(stats, ENTRY[entry]);
	const url = new URL(FILES[entry], import.meta.url);
	// The file that `slow_entry.mjs` starts behind its gate.
	crew.entry = String(workerUrl);
	const joinTimeoutMs = entry === "dead" ? JOIN_MS : 20;
	const asked = settled(ecs.workers.attach({ count, workerUrl: url, joinTimeoutMs }));
	const file = FILES[entry].slice(2);
	if (entry === "dead") {
		await settles(
			Promise.race([asked, Promise.all(crew.threads.map(({ gone }) => gone))]),
			"a thread"
		);
		const error = await within(asked, 500);
		if (error === LATE)
			differ("an attach() whose thread ended", `every thread of ${file} ended, and it still waits`);
		if (error?.category !== UNREACHABLE || !error.message.includes(file))
			differ("the error of an attach()", `it gave ${error?.message ?? "no error"}, for ${file}`);
	} else {
		// Long enough for a second warning, if there were one.
		const early = await within(asked, 6 * joinTimeoutMs);
		if (early !== LATE) differ("an attach() that waits", `it ended with ${early?.message}`);
		const said = warnings.filter((text) => text.includes(file)).length;
		if (said !== (stats.dev ? 1 : 0))
			differ("the warning of an attach() that waits", `${file} is in ${said} warnings`);
		if (entry === "slow") {
			crew.open(0);
			const error = await settles(asked, "an attach() whose threads answer late");
			if (error !== null) throw error;
		} else {
			await ecs.workers.detach();
			await settles(asked, "an attach() after a detach()");
		}
	}
	if (entry === "slow") await ecs.workers.detach();
	if (again) {
		const pool = await ecs.workers.attach({ count, workerUrl, joinTimeoutMs: JOIN_MS });
		await pool.detach();
	}
	ecs.dispose();
}

const crews = (seeds, make, play, saw) => ({
	...plainFamily({ salt: 0x2c9b17e3, seeds, make, play: crewed(play), needs: Object.values(saw) }),
	plain: true
});
const threads = (rand) => 1 + upTo(rand, 2);

const shapeOf = (names) => (rand, seed) => ({
	count: threads(rand),
	rows: 1 + upTo(rand, 20),
	name: names[seed % names.length],
	late: chance(rand, 0.4)
});
const entryOf = (entries) => (rand, seed) => ({
	count: threads(rand),
	entry: entries[seed % entries.length],
	again: chance(rand, 0.5)
});

export const CREW_FAMILIES = {
	agree: crews(
		30,
		(rand) => {
			const made = makePass(["parallel"])(rand);
			// The kernel is there from the first pass on, or the first pass runs the body.
			return { ...made, count: threads(rand), late: !made.quiet && chance(rand, 0.3) };
		},
		playAgree,
		AGREE
	),
	"bad-kernels": crews(
		24,
		(rand) => {
			const kernels = times(2 + upTo(rand, 3), () => pick(rand, ["good", "bad", "good", "nofile"]));
			const patient = chance(rand, 0.6);
			return {
				count: threads(rand),
				kernels,
				waits: kernels.map(() => patient && chance(rand, 0.6)),
				removes: chance(rand, 0.4)
			};
		},
		playBad,
		BAD
	),
	promises: crews(9, shapeOf([...PROMISES, "right"]), playShapes, {
		promise: SHAPE.promise,
		fine: SHAPE.fine
	}),
	misfits: crews(12, shapeOf([...MISFITS, ...FITS]), playShapes, {
		misfit: SHAPE.misfit,
		fine: SHAPE.fine
	}),
	"dead-entries": crews(6, entryOf(["dead"]), playEntries, { dead: ENTRY.dead }),
	"mute-entries": crews(8, entryOf(["mute", "slow"]), playEntries, {
		mute: ENTRY.mute,
		slow: ENTRY.slow
	})
};
