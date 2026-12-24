import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { build } from "vite";

const here = path.dirname(url.fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "../..");
export const DIST = path.join(here, ".out/dist");

export async function buildMapped() {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "oecs-mem-"));
	const cwd = process.cwd();
	process.chdir(ROOT);
	process.env.OECS_CORE_MANIFEST = path.join(scratch, "core-graph.json");
	process.env.OECS_VARIANT = "production";
	try {
		for (const entries of ["core", "plugins"]) {
			process.env.OECS_ENTRIES = entries;
			await build({ root: ROOT, logLevel: "error", build: { sourcemap: true, outDir: DIST } });
		}
	} finally {
		process.chdir(cwd);
		fs.rmSync(scratch, { recursive: true, force: true });
		delete process.env.OECS_CORE_MANIFEST;
		delete process.env.OECS_VARIANT;
		delete process.env.OECS_ENTRIES;
	}
}

export async function loadLib() {
	const lib = {};
	for (const file of [
		"index.js",
		"plugins/snapshots.js",
		"plugins/events.js",
		"plugins/relations.js",
		"plugins/observers.js",
		"plugins/editor.js"
	]) {
		Object.assign(lib, await import(url.pathToFileURL(path.join(DIST, file)).href));
	}
	return lib;
}
