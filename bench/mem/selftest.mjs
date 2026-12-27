/**
 * Plants known faults and checks that the audit finds each one.
 *
 *   node bench/mem/selftest.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { audit } from "./audit.mjs";
import { buildMapped, DIST } from "./build.mjs";
import * as faults from "./faults.mjs";

if (!fs.existsSync(path.join(DIST, "index.js"))) await buildMapped();
const suite = new URL("./faults.mjs", import.meta.url).href;
const faultLines = fs.readFileSync(url.fileURLToPath(suite), "utf8").split("\n");
const lineOf = (text) => faultLines.findIndex((l) => l.includes(text)) + 1;

const result = await audit({ suite, hot: faults.hot(), leaks: faults.leaks() });
assert.deepEqual(result.failures, []);
const hot = Object.fromEntries(result.hot.map((r) => [r.name, r]));
const leak = Object.fromEntries(result.leaks.map((r) => [r.name, r]));

const checks = {
	"a clean loop reports nothing": () => {
		assert.deepEqual(hot.clean.over, []);
		assert.ok(hot.clean.bytes < 1);
	},
	"an object is counted at its size and named at its line": () => {
		assert.ok(Math.abs(hot.object.bytes - hot.object.heap) < 3, `${hot.object.bytes}`);
		assert.deepEqual(hot.object.over, ["allocates"]);
		const lines = hot.object.sites.flatMap((s) => s.lines.map((l) => l.line));
		assert.ok(lines.includes(lineOf('name: "object"')));
	},
	"a closure is an allocation": () => assert.deepEqual(hot.closure.over, ["allocates"]),
	"an array that is emptied and filled again is an allocation": () =>
		assert.deepEqual(hot.regrow.over, ["allocates"]),
	"a copy is counted in bytes": () => {
		assert.deepEqual(hot.copy.over, ["copies"]);
		assert.equal(hot.copy.copied, 512);
	},
	"a view is not a copy": () => {
		assert.equal(hot.view.copied, 0);
		assert.equal(hot.view.views, 1);
	},
	"a steady cycle does not leak": () => assert.equal(leak.steady.leaking, false),
	"one object for each cycle is a leak": () => {
		assert.equal(leak.keeps_object.leaking, true);
		assert.ok(leak.keeps_object.sites.length > 0);
	},
	"one number for each cycle is a leak": () => assert.equal(leak.keeps_number.leaking, true),
	"bytes outside the heap are a leak": () => {
		assert.equal(leak.keeps_buffer.leaking, true);
		assert.ok(leak.keeps_buffer.bytes >= 4096);
	},
	"an arena tail that moves is a leak": () => assert.equal(leak.keeps_arena.leaking, true)
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
	try {
		check();
		console.log(`ok    ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}: ${error.message}`);
	}
}
process.exitCode = failed > 0 ? 1 : 0;
