/**
 * Says where oecs allocates, what it copies, and what it never gives back.
 *
 *   node bench/mem/audit.mjs [filter] [--no-build] [--all] [--json]
 */
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { promisify } from "node:util";
import { arenaScenarios } from "./arena.mjs";
import { buildMapped, loadLib } from "./build.mjs";
import { record, treeSide } from "../record.mjs";
import { inspect, show, toSource } from "./sites.mjs";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const CHILD = path.join(here, "child.mjs");
const run = promisify(execFile);

const V8 = ["--expose-gc", "--max-semi-space-size=256", "--min-semi-space-size=128"];
const NO_INLINE = ["--no-turbo-inlining", "--no-maglev-inlining"];
const FLAGS = { alloc: V8, sites: [...V8, ...NO_INLINE], leak: [...V8, ...NO_INLINE], copies: [] };

/** Below this the sampler cannot tell an allocation from noise. */
const NOISE_BYTES = 1;

async function child(mode, suite, name) {
	const args = [...FLAGS[mode], CHILD, mode, suite, name];
	try {
		const { stdout } = await run(process.execPath, args, { maxBuffer: 1 << 28 });
		return JSON.parse(stdout);
	} catch (error) {
		const reason = /^.*Error\b.*$/m.exec(error.stderr ?? "")?.[0] ?? error.message;
		throw new Error(`${name} (${mode}): ${reason}`);
	}
}

async function pool(jobs, failures) {
	const out = new Array(jobs.length);
	let next = 0;
	const lane = async () => {
		while (next < jobs.length) {
			const i = next++;
			try {
				out[i] = await jobs[i]();
			} catch (error) {
				failures.push(error.message);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, os.cpus().length >> 1) }, lane));
	return out.filter((row) => row !== undefined);
}

function siteOf(row) {
	const at = toSource(row.url, row.line, row.column);
	const { name, lines } = inspect(at);
	return { fn: name ?? row.fn, via: row.via, bytes: row.bytes, at, lines };
}

const topSites = (rows, floor) =>
	rows
		.map(siteOf)
		.filter((s) => s.bytes >= floor)
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, 5);

export async function audit({ suite, hot, leaks, filter = "" }) {
	const wanted = (c) => c.name.includes(filter);
	const failures = [];
	const hotRows = await pool(
		hot.filter(wanted).map((c) => async () => {
			const real = await child("alloc", suite, c.name);
			const sites = await child("sites", suite, c.name);
			const copies = await child("copies", suite, c.name);
			const moved = copies.rows
				.map((r) => ({ ...r, at: r.at && toSource(r.at.url, r.at.line, r.at.column) }))
				.sort((a, b) => b.bytes - a.bytes);
			const copied = moved.filter((r) => r.verb === "copy").reduce((sum, r) => sum + r.bytes, 0);
			const total = (verb) =>
				moved.filter((r) => r.verb === verb).reduce((sum, r) => sum + r.calls, 0);
			return {
				name: c.name,
				accepted: c.accepted,
				bytes: real.bytes,
				heap: real.heap,
				beforeInlining: sites.bytes,
				copied,
				views: total("view"),
				sites: topSites(sites.rows, NOISE_BYTES),
				moved,
				over: [
					real.bytes > c.bytes + Math.max(NOISE_BYTES, c.bytes * 0.1) && "allocates",
					copied > c.copied + 0.01 && "copies"
				].filter(Boolean)
			};
		}),
		failures
	);
	const leakRows = await pool(
		leaks.filter(wanted).map((c) => async () => {
			const r = await child("leak", suite, c.name);
			const leaking = r.grows || r.arena > 0;
			return {
				name: c.name,
				bytes: r.bytes,
				arena: r.arena,
				cycles: r.cycles,
				leaking,
				accepted: c.accepted,
				sites: leaking ? topSites(r.rows, Math.max(0.5, r.bytes * 0.05)) : []
			};
		}),
		failures
	);
	return { hot: hotRows, leaks: leakRows, failures };
}

const num = (n) => (Math.abs(n) < 0.05 ? "0" : n < 100 ? n.toFixed(1) : Math.round(n).toString());
const mib = (n) => `${(n / 1048576).toFixed(2)} MiB`;

function printSite(s) {
	const where = s.at === null ? s.fn : show(s.at);
	const via = s.via ? ` via ${s.via}` : "";
	console.log(`      ${num(s.bytes).padStart(7)} B  ${s.fn}${via}  ${where}`);
	if (s.lines.length === 0) {
		console.log("                 no allocating expression: a boxed number, or a builtin");
		return;
	}
	const shown = s.lines.slice(0, 6).map((l) => `${l.line} ${l.kind}`);
	if (s.lines.length > 6) shown.push(`and ${s.lines.length - 6} more`);
	console.log(`                 can allocate at line ${shown.join(", ")}`);
}

function print(result, all) {
	if (result.hot.length > 0) {
		console.log("\nALLOCATIONS AND COPIES, for one operation");
		console.log(
			`  ${"case".padEnd(32)}${"heap B".padStart(9)}${"copied B".padStart(10)}${"views".padStart(8)}`
		);
	}
	for (const r of result.hot) {
		const flag = r.over.length > 0 ? `  OVER BUDGET: ${r.over.join(", ")}` : "";
		const saved =
			r.bytes < NOISE_BYTES && r.beforeInlining >= NOISE_BYTES
				? `  (${num(r.beforeInlining)} B if V8 does not inline)`
				: "";
		const accepted = r.accepted ? `  accepted: ${r.accepted}` : "";
		console.log(
			`  ${r.name.padEnd(32)}${num(r.bytes).padStart(9)}${num(r.copied).padStart(10)}${num(r.views).padStart(8)}${flag}${accepted}${saved}`
		);
		if (r.over.includes("allocates") || all) r.sites.forEach(printSite);
		if (r.over.includes("copies") || all) {
			for (const m of r.moved.slice(0, 5)) {
				const at = m.at ? show(m.at) : "";
				console.log(
					`      ${num(m.bytes).padStart(7)} B  ${m.verb}, ${m.calls < 0.05 ? "" : `${num(m.calls)} calls, `}${m.how}  ${at}`
				);
			}
		}
	}
	if (result.leaks.length > 0) {
		console.log("\nLEAKS, live memory for one cycle that ends where it began");
		console.log(`  ${"case".padEnd(36)}${"kept B".padStart(9)}${"arena B".padStart(9)}`);
	}
	for (const r of result.leaks) {
		console.log(
			`  ${r.name.padEnd(36)}${num(Math.max(0, r.bytes)).padStart(9)}${num(r.arena).padStart(9)}${r.leaking ? (r.accepted ? `  keeps memory, accepted: ${r.accepted}` : "  LEAK") : ""}`
		);
		if (!r.accepted || all) r.sites.forEach(printSite);
	}
}

function printArena(rows) {
	console.log("\nCOLUMN BUFFER, what the bytes hold");
	console.log(
		`  ${"world".padEnd(40)}${"rows".padStart(11)}${"spare".padStart(11)}${"holes".padStart(11)}${"fixed".padStart(11)}`
	);
	for (const { name, a } of rows) {
		const cells = [a.used, a.spare, a.holes, a.fixed].map((n) => mib(n).padStart(11)).join("");
		console.log(`  ${name.padEnd(40)}${cells}`);
	}
}

if (import.meta.url === url.pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	const filter = args.find((a) => !a.startsWith("--")) ?? "";
	const addData = record({ tool: "mem", sides: { code: treeSide() }, settings: { filter } });
	if (!args.includes("--no-build")) await buildMapped();
	const lib = await loadLib();
	const suite = url.pathToFileURL(path.join(here, "cases.mjs")).href;
	const cases = await import(suite);
	const result = await audit({ suite, hot: cases.hot(lib), leaks: cases.leaks(lib), filter });
	const arena = arenaScenarios(lib)
		.filter(() => filter === "" || filter === "arena")
		.map((s) => ({ name: s.name, a: s.audit() }));
	addData({ result, arena });
	if (args.includes("--json")) console.log(JSON.stringify({ ...result, arena }, null, 2));
	else {
		print(result, args.includes("--all"));
		if (arena.length > 0) printArena(arena);
	}
	const bad = result.hot.filter((r) => r.over.length > 0).length;
	const leaking = result.leaks.filter((r) => r.leaking && !r.accepted).length;
	if (!args.includes("--json")) {
		for (const f of result.failures) console.log(`\n  FAILED ${f}`);
		console.log(
			`\n${bad} of ${result.hot.length} hot cases over budget, ${leaking} of ${result.leaks.length} cycles leak`
		);
	}
	process.exitCode = bad + leaking + result.failures.length > 0 ? 1 : 0;
}
