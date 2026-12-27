/**
 * Copies of the repo that a program can break. `contract-faults.mjs` plants the faults of the
 * contracts in them, and `contract-probe.mjs` the breaks of a change. They are in the
 * temporary folder, so the working tree never holds a break.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PRODUCTION_CONFIG = "vitest.production-fault.ts";

export function copyRepo(root) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oecs-faults-"));
	const settings = fs.readdirSync(root).filter((name) => /\.(json|ts|yaml|lock)$/.test(name));
	for (const name of ["src", "scripts", "examples", ...settings])
		if (fs.existsSync(path.join(root, name)))
			fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
	const config = fs.readFileSync(path.join(dir, "vitest.config.ts"), "utf8");
	const production = config.replace(/"?__DEV__"?: true/, "__DEV__: false");
	if (production === config) throw new Error("vitest.config.ts does not set __DEV__ to true");
	fs.writeFileSync(path.join(dir, PRODUCTION_CONFIG), production);
	return dir;
}

const running = new Set();

// macOS answers EPERM, and not ESRCH, for a group whose processes have all ended.
const GONE = new Set(["ESRCH", "EPERM"]);

function stop(child) {
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch (error) {
		if (!GONE.has(error.code)) throw error;
	}
}

// A test worker that hangs lives on when only its parent is stopped, so each run is a process group.
export const node = (dir, args, timeout, env = process.env) =>
	new Promise((done) => {
		const child = spawn("node", args, { cwd: dir, detached: true, env });
		const result = { killed: false, stdout: "", stderr: "" };
		running.add(child);
		for (const stream of ["stdout", "stderr"])
			child[stream].setEncoding("utf8").on("data", (text) => (result[stream] += text));
		const timer = setTimeout(() => {
			result.killed = true;
			stop(child);
		}, timeout);
		child.on("close", (code) => {
			result.code = code;
			clearTimeout(timer);
			running.delete(child);
			stop(child);
			done(result);
		});
	});

export const removeAll = (dirs) =>
	dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));

export function removeOnSignal(dirs) {
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143]
	])
		process.once(signal, () => {
			running.forEach(stop);
			removeAll(dirs);
			process.exit(code);
		});
}
