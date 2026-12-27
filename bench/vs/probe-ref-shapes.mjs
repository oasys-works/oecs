/**
 * `refRead` against a cursor, over several shapes.
 *
 * One shape cannot rank the two paths. The engine can remove the allocation of a
 * ref that does not leave the loop, and it cannot remove one that does. This probe
 * runs each shape in a new process, so one shape does not change the next.
 *
 *   node bench/vs/probe-ref-shapes.mjs [bundle]
 */
import "../record-probe.mjs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import url from "node:url";

const self = url.fileURLToPath(import.meta.url);
const here = path.dirname(self);
// The default is the artifact that `vs.mjs` makes. Run `vs.mjs` first, or give the
// path of a different build.
const SHAPES = ["one", "escape", "components", "archetypes"];
const PROCESSES = 5;

const shape = process.argv[3];
if (shape === undefined) {
	const bundle = path.resolve(process.argv[2] ?? path.join(here, ".out/oecs.prod/index.js"));
	const rows = new Map();
	for (let p = 0; p < PROCESSES; p++) {
		for (const s of SHAPES) {
			const out = execFileSync(process.execPath, [self, bundle, s], { encoding: "utf8" });
			for (const [label, ns] of JSON.parse(out)) {
				if (!rows.has(label)) rows.set(label, []);
				rows.get(label).push(ns);
			}
		}
	}
	console.log(`ns for each read, lowest and highest of ${PROCESSES} processes\n`);
	for (const [label, ns] of rows) {
		const lo = Math.min(...ns)
			.toFixed(2)
			.padStart(6);
		const hi = Math.max(...ns)
			.toFixed(2)
			.padStart(6);
		console.log(`  ${label.padEnd(40)} ${lo} ..${hi}`);
	}
	process.exit(0);
}

const { ECS } = await import(url.pathToFileURL(process.argv[2]).href);
const N = 10_000;
const REPS = 20;
const result = [];
// A `Float64Array`, because a sum into a captured `let` boxes a number.
const sink = new Float64Array(1);
let held = null;

function time(label, iters, fn) {
	for (let i = 0; i < 5; i++) fn();
	let best = Infinity;
	for (let s = 0; s < 9; s++) {
		const t0 = process.hrtime.bigint();
		fn();
		const dt = Number(process.hrtime.bigint() - t0);
		if (dt < best) best = dt;
	}
	result.push([label, best / iters]);
}

function world() {
	const ecs = new ECS({ memory: { columnCapacity: Math.round(N * 1.2) } });
	const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
	return { ecs, Pos };
}

if (shape === "one") {
	// One component, one archetype. No ref leaves the loop.
	const { ecs, Pos } = world();
	const ids = ecs.spawnMany(ecs.template(Pos({ x: 1, y: 1 })), N);
	const cur = ecs.cursorRead(Pos);
	time("one: refRead, 1 field", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++) for (let i = 0; i < N; i++) s += ecs.refRead(Pos, ids[i]).x;
		sink[0] = s;
	});
	time("one: cursor, 1 field", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < N; i++) {
				cur.at(ids[i]);
				s += cur.x;
			}
		sink[0] = s;
	});
	time("one: refRead, 2 fields", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < N; i++) {
				const p = ecs.refRead(Pos, ids[i]);
				s += p.x + p.y;
			}
		sink[0] = s;
	});
	time("one: cursor, 2 fields", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < N; i++) {
				cur.at(ids[i]);
				s += cur.x + cur.y;
			}
		sink[0] = s;
	});
}

if (shape === "escape") {
	// The ref goes to a variable outside the loop. The engine must make the object.
	const { ecs, Pos } = world();
	const ids = ecs.spawnMany(ecs.template(Pos({ x: 1, y: 1 })), N);
	const cur = ecs.cursorRead(Pos);
	time("escape: refRead, kept", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < N; i++) {
				const p = ecs.refRead(Pos, ids[i]);
				held = p;
				s += p.x;
			}
		sink[0] = s;
	});
	time("escape: cursor, kept", REPS * N, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < N; i++) {
				cur.at(ids[i]);
				held = cur;
				s += cur.x;
			}
		sink[0] = s;
	});
}

if (shape === "components") {
	// 24 components at one read site.
	const ecs = new ECS({ memory: { columnCapacity: Math.round(N * 1.2) } });
	const C = 24;
	const M = 1000;
	const defs = [];
	for (let c = 0; c < C; c++) defs.push(ecs.registerComponent({ x: "f64", y: "f64" }));
	const ids = ecs.spawnMany(ecs.template(...defs.map((d) => d({ x: 1, y: 1 }))), M);
	const curs = defs.map((d) => ecs.cursorRead(d));
	time("components: refRead, 24 at one site", REPS * C * M, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let c = 0; c < C; c++) {
				const def = defs[c];
				for (let i = 0; i < M; i++) s += ecs.refRead(def, ids[i]).x;
			}
		sink[0] = s;
	});
	time("components: cursor, 24 at one site", REPS * C * M, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let c = 0; c < C; c++) {
				const cur = curs[c];
				for (let i = 0; i < M; i++) {
					cur.at(ids[i]);
					s += cur.x;
				}
			}
		sink[0] = s;
	});
}

if (shape === "archetypes") {
	// 64 archetypes. Adjacent ids are in different archetypes.
	const { ecs, Pos } = world();
	const tags = [];
	for (let i = 0; i < 6; i++) tags.push(ecs.registerTag());
	const per = Math.floor(N / 64);
	const groups = [];
	for (let m = 0; m < 64; m++) {
		const items = [Pos({ x: 1, y: 1 })];
		for (let b = 0; b < 6; b++) if (m & (1 << b)) items.push(tags[b]);
		groups.push(ecs.spawnMany(ecs.template(...items), per));
	}
	const ids = [];
	for (let i = 0; i < per; i++) for (let m = 0; m < 64; m++) ids.push(groups[m][i]);
	const n = ids.length;
	const cur = ecs.cursorRead(Pos);
	time("archetypes: refRead, 64 mixed", REPS * n, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++) for (let i = 0; i < n; i++) s += ecs.refRead(Pos, ids[i]).x;
		sink[0] = s;
	});
	time("archetypes: cursor, 64 mixed", REPS * n, () => {
		let s = 0;
		for (let r = 0; r < REPS; r++)
			for (let i = 0; i < n; i++) {
				cur.at(ids[i]);
				s += cur.x;
			}
		sink[0] = s;
	});
}

if (held === sink) console.log("unreachable");
console.log(JSON.stringify(result));
