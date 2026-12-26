/***
 * Contract faults. It breaks the engine on purpose and shows that the tests of
 * a contract notice it.
 *
 * `contract-faults/*.yaml` holds the faults, by contract. `contracts.mjs` reads the
 * contracts and their tests. Every fault is planted in a copy of the repo in the
 * temporary folder.
 ***/

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { parse } from "yaml";
import { readContracts, readTests, testsOf } from "./contracts.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const LISTS = path.join(ROOT, "scripts", "contract-faults");
const PRODUCTION_CONFIG = "vitest.production-fault.ts";
const RUN_LIMIT_MS = 120_000;
const CONTROL_LIMIT_MS = 400_000;
const CONTROL_FILES = 25;

const USAGE = `node scripts/contract-faults.mjs [ID or prefix...] [--workers N]

  node scripts/contract-faults.mjs ROW-1    the faults of one contract
  node scripts/contract-faults.mjs ROW      the faults of every ROW contract
  node scripts/contract-faults.mjs          every fault`;

function readFaults() {
	return fs
		.readdirSync(LISTS)
		.filter((name) => name.endsWith(".yaml"))
		.flatMap((name) =>
			Object.entries(parse(fs.readFileSync(path.join(LISTS, name), "utf8")) ?? {}).flatMap(
				([id, faults]) => faults.map((fault) => ({ id, ...fault, to: fault.to ?? "" }))
			)
		);
}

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

function copyRepo(index) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `oecs-faults-${index}-`));
	const settings = fs.readdirSync(ROOT).filter((name) => /\.(json|ts|yaml|lock)$/.test(name));
	for (const name of ["src", "scripts", "examples", ...settings])
		fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
	fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
	const config = fs.readFileSync(path.join(dir, "vitest.config.ts"), "utf8");
	const production = config.replace(/"?__DEV__"?: true/, "__DEV__: false");
	if (production === config) throw new Error("vitest.config.ts does not set __DEV__ to true");
	fs.writeFileSync(path.join(dir, PRODUCTION_CONFIG), production);
	return dir;
}

const running = new Set();

function stop(child) {
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch (error) {
		if (error.code !== "ESRCH") throw error;
	}
}

// A test worker that hangs lives on when only its parent is stopped, so each run is a process group.
const node = (dir, args, timeout) =>
	new Promise((done) => {
		const child = spawn("node", args, { cwd: dir, detached: true });
		const result = { killed: false, stdout: "", stderr: "" };
		running.add(child);
		for (const stream of ["stdout", "stderr"])
			child[stream].setEncoding("utf8").on("data", (text) => (result[stream] += text));
		const timer = setTimeout(() => {
			result.killed = true;
			stop(child);
		}, timeout);
		child.on("close", () => {
			clearTimeout(timer);
			running.delete(child);
			stop(child);
			done(result);
		});
	});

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

async function main(argv) {
	const args = [...argv];
	const at = args.indexOf("--workers");
	const workers = at < 0 ? 2 : Number(args.splice(at, 2)[1]);
	if (args.some((arg) => arg.startsWith("-")) || !(workers >= 1)) return (console.log(USAGE), 2);
	const wanted = (id) => args.length === 0 || args.includes(id) || args.includes(id.split("-")[0]);
	const { contracts } = readContracts(ROOT, ["contracts.yaml"]);
	const faults = readFaults().filter((fault) => wanted(fault.id));
	const problems = [];
	const say = (text) => void (problems.push(text), console.log(text));
	for (const id of contracts.keys())
		if (wanted(id) && !faults.some((fault) => fault.id === id))
			say(`${id}: no fault proves its tests`);
	const usable = faults.filter((fault) => {
		if (!contracts.has(fault.id)) return (say(`${fault.id} is not in contracts.yaml`), false);
		const text = fs.readFileSync(path.join(ROOT, fault.file), "utf8");
		if (text.split(fault.from).length === 2) return true;
		return (
			say(`${fault.id}: this text is not in ${fault.file} once: ${short(fault.from)}`), false
		);
	});
	const pinned = new Map([...contracts].map(([id, contract]) => [id, pinnedTests(contract)]));
	const dirs = Array.from({ length: Math.min(workers, usable.length) }, (_, i) => copyRepo(i));
	const caught = new Set();
	const clear = () => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143]
	])
		process.once(signal, () => {
			running.forEach(stop);
			clear();
			process.exit(code);
		});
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
		clear();
	}
	for (const id of new Set(usable.map((fault) => fault.id)))
		for (const test of pinned.get(id))
			if (!caught.has(`${id} ${test.key}`))
				say(`${id}: no fault makes this test fail: ${test.file}: ${test.title}`);
	if (problems.length > 0) return (console.log(`${problems.length} problems`), 1);
	console.log(`The tests catch all ${usable.length} faults, and each test catches one`);
	return 0;
}

process.exitCode = await main(process.argv.slice(2));
