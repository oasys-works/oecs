/**
 * Contract probe. It breaks each changed line of `src` in small ways and names the breaks
 * that no test notices. A link shows only the code that somebody knew about, and this finds
 * the rest.
 *
 * `contract-breaks.mjs` gives the breaks, and `broken-copy.mjs` the copies of the repo that
 * hold them. Three steps keep the time short. One run of all tests writes down which test
 * file reaches which break. Then each break meets the fastest of its test files. The breaks
 * that are left meet all of theirs, several breaks in one run but only one in a function.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyRepo, node, removeAll, removeOnSignal } from "./broken-copy.mjs";
import { breaksOf, mark, plant } from "./contract-breaks.mjs";
import { readContracts, scan, testsOf } from "./contracts.mjs";

const USAGE = `node scripts/contract-probe.mjs [--since REF] [--workers N] [--quick MS] [--root DIR] [PLACE...]

  node scripts/contract-probe.mjs                                    what changed since HEAD
  node scripts/contract-probe.mjs --since main                       what changed since main
  node scripts/contract-probe.mjs src/core/ecs/ecs.ts                a whole file
  node scripts/contract-probe.mjs src/core/ecs/ecs.ts#ECS.dispose    one function

  --quick MS is the time that the first tests of a break may take. The rest wait for the wide run.`;

const TOOL_TESTS = /^src\/__tests__\/contract(s|_probe)\.test\.ts$/;
const READS_SOURCE = /readFileSync|esbuild/;
const HEAP_MB = 2_048;
const QUICK_LIMIT_MS = 30_000;
const WIDE_LIMIT_MS = 400_000;
const BUILDS = { development: "vitest.config.ts", production: "vitest.prod.config.ts" };

const args = process.argv.slice(2);
const option = (name) => {
	const at = args.indexOf(name);
	return at < 0 ? undefined : args.splice(at, 2)[1];
};
const ROOT = path.resolve(option("--root") ?? path.join(import.meta.dirname, ".."));
const since = option("--since") ?? "HEAD";
const workers = Number(option("--workers") ?? 4);
const NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=${HEAP_MB}`;
const quickTime = Number(option("--quick") ?? 4_000);

const texts = new Map();

function read(file) {
	if (!texts.has(file)) texts.set(file, fs.readFileSync(path.join(ROOT, file), "utf8"));
	return texts.get(file);
}

const isSource = (file) => /^src\/.*\.tsx?$/.test(file) && !file.includes("/__tests__/");
const short = (text) => text.trim().replace(/\s+/g, " ").slice(0, 90);
const git = (...rest) =>
	execFileSync("git", rest, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 28 });

function changedLines() {
	const changed = new Map();
	let lines;
	for (const row of git("diff", "-U0", "--no-color", "--no-ext-diff", since, "--", "src").split(
		"\n"
	)) {
		if (row.startsWith("+++ ")) {
			lines = new Set();
			changed.set(row.slice("+++ b/".length), lines);
		}
		const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(row);
		if (hunk) for (let i = 0; i < Number(hunk[2] ?? 1); i++) lines.add(Number(hunk[1]) + i);
	}
	for (const file of git("ls-files", "--others", "--exclude-standard", "--", "src").split("\n"))
		changed.set(file, undefined);
	return changed;
}

function findBreaks() {
	const targets =
		args.length > 0
			? args
					.map((arg) => arg.split("#"))
					.map(([file, place]) => [file, (_, at) => !place || at === place])
			: [...changedLines()].map(([file, lines]) => [file, (line) => !lines || lines.has(line)]);
	const found = targets
		.filter(([file]) => isSource(file) && fs.existsSync(path.join(ROOT, file)))
		.flatMap(([file, isWanted]) => breaksOf(file, read(file), isWanted));
	return found.map((each, id) => ({ ...each, id }));
}

// Vitest gives "passed" to a file whose process crashed, and leaves its tests pending.
const hasPassed = ({ status, assertionResults }) =>
	status === "passed" && assertionResults.every((each) => each.status !== "pending");

async function runFiles(dir, config, files, { limit, bail = false, threads, env }) {
	const report = path.join(dir, "probe-report.json");
	fs.rmSync(report, { force: true });
	const result = await node(
		dir,
		[
			"node_modules/vitest/vitest.mjs",
			"run",
			...files,
			"--config",
			config,
			"--reporter=json",
			`--outputFile=${report}`,
			"--testTimeout=20000",
			...(threads ? [`--maxWorkers=${threads}`] : []),
			...(bail ? ["--bail=1"] : [])
		],
		limit,
		{ ...process.env, NODE_OPTIONS, ...env }
	);
	if (!fs.existsSync(report)) return { failed: files, times: new Map(), silent: result };
	const { testResults } = JSON.parse(fs.readFileSync(report, "utf8"));
	const nameOf = (each) => files.find((file) => each.name.endsWith(`/${file}`));
	const passed = new Set(testResults.filter(hasPassed).map(nameOf));
	const failed = files.filter((file) => !passed.has(file));
	return {
		failed: failed.length === 0 && result.code !== 0 ? files : failed,
		times: new Map(testResults.map((each) => [nameOf(each), each.endTime - each.startTime]))
	};
}

function testFiles(build) {
	const all = fs
		.readdirSync(path.join(ROOT, "src"), { recursive: true })
		.map((file) => `src/${file.split(path.sep).join("/")}`)
		.filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) && !TOOL_TESTS.test(file))
		.sort();
	return build === "development"
		? all
		: all.filter((file) => /\.(runIf\(!DEV\)|skipIf\(DEV\))[.(]/.test(read(file)));
}

const hasBuild = (build) => fs.existsSync(path.join(ROOT, BUILDS[build]));
const readersIn = (files) => files.filter((file) => READS_SOURCE.test(read(file)));

// A mark changes the source text, so a test that reads this text runs without the marks.
async function brokenReaders(dir, build) {
	const readers = readersIn(testFiles(build));
	if (readers.length === 0 || !hasBuild(build)) return [];
	return (await runFiles(dir, BUILDS[build], readers, { limit: WIDE_LIMIT_MS })).failed;
}

async function findReach(dir, breaks, build) {
	const files = testFiles(build);
	if (files.length === 0 || !hasBuild(build))
		return { reach: new Map(), times: new Map(), broken: [] };
	const out = path.join(dir, "probe-reach.tsv");
	fs.writeFileSync(out, "");
	fs.writeFileSync(
		path.join(dir, "probe-setup.mjs"),
		`import { expect } from "vitest";
import path from "node:path";
process.env.PROBE_TEST = path.relative(process.cwd(), expect.getState().testPath).split(path.sep).join("/");
`
	);
	fs.writeFileSync(
		path.join(dir, "vitest.probe.ts"),
		`import base from "./${BUILDS[build].replace(/\.ts$/, "")}";
export default { ...base, test: { ...base.test, setupFiles: ["./probe-setup.mjs"] } };
`
	);
	const sources = new Set(breaks.map(({ file }) => file));
	for (const file of sources)
		fs.writeFileSync(
			path.join(dir, file),
			mark(
				read(file),
				breaks.filter((each) => each.file === file)
			)
		);
	const env = { PROBE_OUT: out };
	const { failed, times, silent } = await runFiles(dir, "vitest.probe.ts", files, {
		limit: WIDE_LIMIT_MS,
		env
	});
	for (const file of sources) fs.writeFileSync(path.join(dir, file), read(file));
	if (silent) throw new Error(`the tests gave no answer: ${silent.stderr.trim().slice(-300)}`);
	const readers = readersIn(files);
	const broken = failed.filter((file) => !readers.includes(file));
	const reach = new Map(breaks.map(({ id }) => [id, new Set()]));
	for (const row of fs.readFileSync(out, "utf8").split("\n")) {
		if (row === "") continue;
		const [id, test] = row.split("\t");
		for (const file of test === "" ? files : [test]) reach.get(Number(id)).add(file);
	}
	for (const [id, tests] of reach) {
		reach.set(id, tests.size > 0 ? new Set([...tests, ...readers]) : tests);
	}
	return { reach, times, broken };
}

const overlaps = (a, b) => a.file === b.file && a.start < b.end && b.start < a.end;

function groupsOf(breaks) {
	const groups = [];
	for (const each of breaks) {
		const group = groups.find((members) =>
			members.every(
				(other) =>
					!(other.file === each.file && other.place === each.place) && !overlaps(other, each)
			)
		);
		if (group) group.push(each);
		else groups.push([each]);
	}
	return groups;
}

async function withBreaks(dir, breaks, work) {
	const files = new Set(breaks.map(({ file }) => file));
	for (const file of files)
		fs.writeFileSync(
			path.join(dir, file),
			plant(
				read(file),
				breaks.filter((each) => each.file === file)
			)
		);
	try {
		return await work();
	} finally {
		for (const file of files) fs.writeFileSync(path.join(dir, file), read(file));
	}
}

async function eachIn(dirs, items, work) {
	const queue = [...items];
	await Promise.all(
		dirs.map(async (dir) => {
			for (let item; (item = queue.shift());) await work(dir, item);
		})
	);
}

async function main() {
	if (args.some((arg) => arg.startsWith("-")) || !(workers >= 1)) return (console.log(USAGE), 2);
	const breaks = findBreaks();
	if (breaks.length === 0) return (console.log("No changed code of src can be broken"), 0);
	const started = Date.now();
	const step = (text) => console.error(`[${Math.round((Date.now() - started) / 1000)} s] ${text}`);
	const { contracts } = readContracts(ROOT, ["contracts.yaml"]);
	const linksIn = Map.groupBy(scan(ROOT).links, (link) => link.place);
	const idsAt = ({ file, place }) => [
		...new Set((linksIn.get(`${file}#${place}`) ?? []).map((link) => link.id))
	];
	const dirs = Array.from({ length: Math.max(4, workers) }, () => copyRepo(ROOT));
	removeOnSignal(dirs);
	const caught = new Set();
	const reached = new Set();
	try {
		step(`${breaks.length} breaks. All tests run once, to see which of them reach each break`);
		const left = [];
		const builds = Object.keys(BUILDS);
		const found = await Promise.all(
			builds.flatMap((build, i) => [
				findReach(dirs[2 * i], breaks, build),
				brokenReaders(dirs[2 * i + 1], build)
			])
		);
		for (const [i, build] of builds.entries()) {
			const { reach, times, broken: failed } = found[2 * i];
			const broken = new Set([...failed, ...found[2 * i + 1]]);
			for (const file of broken)
				console.log(`This test file fails before any break, so it proves nothing here: ${file}`);
			for (const each of breaks) {
				const files = [...(reach.get(each.id) ?? [])].filter((file) => !broken.has(file));
				if (files.length === 0) continue;
				reached.add(each.id);
				const named = new Set(
					idsAt(each).flatMap((id) => testsOf(contracts.get(id)).map(([file]) => file))
				);
				files.sort(
					(a, b) => named.has(b) - named.has(a) || (times.get(a) ?? 0) - (times.get(b) ?? 0)
				);
				let time = 0;
				const quick = files.filter((file) => {
					const own = times.get(file) ?? 0;
					if (time + own > quickTime) return false;
					time += own;
					return true;
				});
				if (quick.length === 0) quick.push(files[0]);
				left.push({ each, build, quick, rest: files.filter((file) => !quick.includes(file)) });
			}
		}
		step("Each break meets its fastest tests");
		const threads = Math.max(1, Math.floor(os.availableParallelism() / workers));
		await eachIn(dirs.slice(0, workers), left, async (dir, { each, build, quick }) => {
			if (caught.has(each.id)) return;
			const { failed } = await withBreaks(dir, [each], () =>
				runFiles(dir, BUILDS[build], quick, { limit: QUICK_LIMIT_MS, bail: true, threads })
			);
			if (failed.length > 0) caught.add(each.id);
		});
		for (const build of builds) {
			const wide = left.filter(
				(item) => item.build === build && item.rest.length > 0 && !caught.has(item.each.id)
			);
			const restOf = new Map(wide.map((item) => [item.each.id, item.rest]));
			const groups = groupsOf(wide.map((item) => item.each));
			for (const [i, group] of groups.entries()) {
				step(
					`${group.length} breaks that are left meet all their tests, run ${i + 1} of ${groups.length}`
				);
				const files = [...new Set(group.flatMap((each) => restOf.get(each.id)))];
				const { failed } = await withBreaks(dirs[0], group, () =>
					runFiles(dirs[0], BUILDS[build], files, { limit: WIDE_LIMIT_MS })
				);
				await eachIn(dirs, group, async (dir, each) => {
					const own = restOf.get(each.id).filter((file) => failed.includes(file));
					if (own.length === 0) return;
					const alone = await withBreaks(dir, [each], () =>
						runFiles(dir, BUILDS[build], own, { limit: WIDE_LIMIT_MS, bail: true, threads })
					);
					if (alone.failed.length > 0) caught.add(each.id);
				});
			}
		}
		step("Done");
	} finally {
		removeAll(dirs);
	}
	const open = breaks.filter((each) => !caught.has(each.id));
	for (const [where, list] of Map.groupBy(open, ({ file, place }) => `${file}#${place}`)) {
		const ids = idsAt(list[0]);
		console.log(
			`\n${where}, ${ids.length > 0 ? `which keeps ${ids.join(", ")}` : "which has no contract"}`
		);
		for (const each of list) {
			const why = reached.has(each.id) ? "no test notices" : "no test runs it";
			const edit =
				each.to === ";"
					? `without ${short(each.from)}`
					: `${short(each.from)} => ${short(each.to)}`;
			console.log(`  line ${each.line}, ${why}: ${edit}`);
		}
	}
	console.log(
		open.length === 0
			? `The tests notice all ${breaks.length} breaks`
			: `\nThe tests notice ${breaks.length - open.length} of ${breaks.length} breaks. Read each of the other ${open.length}. If it changes what a user sees, write a test for it, and a contract if the code alone does not show the behaviour. If it changes nothing, leave it.`
	);
	return 0;
}

process.exitCode = await main();
