/***
 * Contract faults. It breaks the engine on purpose and shows that the tests of
 * a contract notice it.
 *
 * `contract-faults/*.yaml` holds the faults, by contract. `contracts.mjs` reads the
 * contracts and their tests, and `broken-copy.mjs` makes the copies of the repo that
 * the faults are planted in.
 ***/

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { copyRepo, node, PRODUCTION_CONFIG, removeAll, removeOnSignal } from "./broken-copy.mjs";
import { readContracts, readFaults, readTests, testsOf } from "./contracts.mjs";

const ARGS = process.argv.slice(2);
const option = (name) => {
	const at = ARGS.indexOf(name);
	return at < 0 ? undefined : ARGS.splice(at, 2)[1];
};
const ROOT = path.resolve(option("--root") ?? path.join(import.meta.dirname, ".."));
const RUN_LIMIT_MS = 120_000;
const CONTROL_LIMIT_MS = 400_000;
const CONTROL_FILES = 25;

const USAGE = `node scripts/contract-faults.mjs [ID or prefix...] [--workers N] [--root DIR]

  node scripts/contract-faults.mjs ROW-1    the faults of one contract
  node scripts/contract-faults.mjs ROW      the faults of every ROW contract
  node scripts/contract-faults.mjs          every fault`;

const testsByFile = new Map();

function testsIn(file) {
	if (!testsByFile.has(file)) {
		const text = fs.readFileSync(path.join(ROOT, file), "utf8");
		testsByFile.set(
			file,
			readTests(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true), ROOT)
		);
	}
	return testsByFile.get(file);
}

function pinnedTests(contract) {
	return testsOf(contract).flatMap(([file, title]) =>
		testsIn(file)
			.filter((test) => test.title === title || test.title.endsWith(` > ${title}`))
			.map((test) => ({
				...test,
				file,
				line: test.runLine ?? test.line,
				key: `${file}:${test.line}`
			}))
	);
}

const inBuild = (tests, build) =>
	tests.filter((test) => test.build === undefined || test.build === build);

const timedOut = (result) => result.failureMessages.some((text) => /timed out in \d+ms/.test(text));

async function runTests(dir, tests, build, limit) {
	const report = path.join(dir, "fault-report.json");
	fs.rmSync(report, { force: true });
	const { stderr } = await node(
		dir,
		[
			"node_modules/vitest/vitest.mjs",
			"run",
			...new Set(tests.map((test) => `${test.file}:${test.line}`)),
			...(build === "production" ? ["--config", PRODUCTION_CONFIG] : []),
			"--reporter=json",
			`--outputFile=${report}`,
			"--includeTaskLocation",
			"--testTimeout=20000"
		],
		limit
	);
	if (!fs.existsSync(report))
		return { failed: [], silent: stderr.trim().slice(-200) || `no result in ${limit / 1000} s` };
	const files = JSON.parse(fs.readFileSync(report, "utf8")).testResults;
	const failed = [];
	let late = 0;
	for (const test of tests) {
		const file = files.find((result) => result.name.endsWith(test.file));
		const results = (file?.assertionResults ?? []).filter((r) => r.location?.line === test.line);
		const broken = results.filter((result) => result.status === "failed");
		if (results.length === 0 ? file?.status !== "passed" : broken.length > 0) failed.push(test);
		if (broken.length > 0 && broken.every(timedOut)) late++;
	}
	return failed.length > 0 && late === failed.length
		? { failed: [], silent: "every failure is a timeout" }
		: { failed };
}

async function runTypes(dir, tests) {
	const info = path.join(dir, ".tsbuildinfo");
	const args = ["node_modules/typescript/bin/tsc", "--noEmit", "--incremental"];
	const { killed, stdout } = await node(dir, [...args, "--tsBuildInfoFile", info], RUN_LIMIT_MS);
	if (killed) return { failed: [], silent: "tsc gave no result" };
	const errors = [...stdout.matchAll(/^(\S+)\((\d+),\d+\): error/gm)];
	return {
		failed: tests.filter((test) =>
			errors.some(([, file, line]) => file === test.file && +line >= test.line && +line <= test.end)
		)
	};
}

async function run(dir, tests, build, limit = RUN_LIMIT_MS) {
	const types = tests.filter((test) => test.types);
	const others = tests.filter((test) => !test.types);
	const results = await Promise.all([
		others.length > 0 ? runTests(dir, others, build, limit) : { failed: [] },
		types.length > 0 ? runTypes(dir, types) : { failed: [] }
	]);
	return {
		failed: results.flatMap((result) => result.failed),
		silent: results.map((result) => result.silent).find(Boolean)
	};
}

function controls(faults, pinned) {
	return ["development", "production"].flatMap((build) => {
		const ids = new Set(
			faults.filter((f) => (f.build ?? "development") === build).map((f) => f.id)
		);
		const tests = new Map(
			[...ids].flatMap((id) => inBuild(pinned.get(id), build)).map((t) => [t.key, t])
		);
		const byFile = Map.groupBy(tests.values(), (test) => test.file);
		const files = [...byFile.keys()];
		return Array.from({ length: Math.ceil(files.length / CONTROL_FILES) }, (_, i) => ({
			build,
			tests: files
				.slice(i * CONTROL_FILES, (i + 1) * CONTROL_FILES)
				.flatMap((file) => byFile.get(file))
		}));
	});
}

const short = (text) => text.trim().replace(/\s+/g, " ").slice(0, 90);

async function main(args, workers) {
	if (args.some((arg) => arg.startsWith("-")) || !(workers >= 1)) return (console.log(USAGE), 2);
	const wanted = (id) => args.length === 0 || args.includes(id) || args.includes(id.split("-")[0]);
	const { contracts } = readContracts(ROOT, ["contracts.yaml"]);
	const read = readFaults(ROOT, contracts);
	const problems = [];
	const say = (text) => void (problems.push(text), console.log(text));
	for (const { id, text } of read.problems) if (id === undefined || wanted(id)) say(text);
	const usable = read.faults.filter((fault) => fault.found && wanted(fault.id));
	const pinned = new Map(
		[...contracts].filter(([id]) => wanted(id)).map(([id, body]) => [id, pinnedTests(body)])
	);
	const dirs = Array.from({ length: Math.min(workers, usable.length) }, () => copyRepo(ROOT));
	const caught = new Set();
	removeOnSignal(dirs);
	try {
		const first = controls(usable, pinned);
		await Promise.all(
			dirs.map(async (dir) => {
				for (let part; (part = first.shift());) {
					const { failed, silent } = await run(dir, part.tests, part.build, CONTROL_LIMIT_MS);
					if (silent)
						say(`No answer before any fault, in the ${part.build} build: ${short(silent)}`);
					for (const test of failed)
						say(`This test fails before any fault: ${test.file}: ${test.title}`);
				}
			})
		);
		if (problems.some((text) => text.includes("before any fault"))) usable.length = 0;
		const queue = [...usable];
		await Promise.all(
			dirs.map(async (dir) => {
				for (let fault; (fault = queue.shift());) {
					const build = fault.build ?? "development";
					const tests = inBuild(pinned.get(fault.id), build);
					const file = path.join(dir, fault.file);
					const text = fs.readFileSync(file, "utf8");
					fs.writeFileSync(
						file,
						text.replace(fault.from, () => fault.to)
					);
					const { failed, silent } = await run(dir, tests, build);
					fs.writeFileSync(file, text);
					for (const test of failed) caught.add(`${fault.id} ${test.key}`);
					const where = `${fault.id}: ${fault.file}: ${short(fault.from)} => ${short(fault.to) || "nothing"}`;
					if (silent)
						say(`${where}\n  gives no answer, so plant a fault that ends: ${short(silent)}`);
					else if (failed.length === 0) say(`${where}\n  is caught by no test of the contract`);
				}
			})
		);
	} finally {
		removeAll(dirs);
	}
	for (const id of new Set(usable.map((fault) => fault.id)))
		for (const test of pinned.get(id))
			if (!caught.has(`${id} ${test.key}`))
				say(`${id}: no fault makes this test fail: ${test.file}: ${test.title}`);
	if (problems.length > 0) return (console.log(`${problems.length} problems`), 1);
	console.log(`The tests catch all ${usable.length} faults, and each test catches one`);
	return 0;
}

const workers = Number(option("--workers") ?? 2);
process.exitCode = await main(ARGS, workers);
