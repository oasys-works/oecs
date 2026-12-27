/** Import this in a probe to save its output. The directory of the probe names the tool. */
import fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { distSide, fileSide, record, RECORDED, treeSide } from "./record.mjs";

function measured(tool, probe) {
	if (probe === "p23-pillars") return treeSide();
	if (tool !== "vs") return distSide();
	if (probe === "probe-lookupcost") return treeSide(process.argv[2] ?? "/Users/2khan/dev/oecs");
	const given = process.argv.slice(2).find((arg) => /\.m?js$/.test(arg));
	return fileSide(given ?? path.join(import.meta.dirname, "vs/.out/oecs.prod/index.js"));
}

if (isMainThread && process.env[RECORDED] === undefined) {
	const file = fs.realpathSync(process.argv[1]);
	const tool = path.relative(import.meta.dirname, path.dirname(file)).split(path.sep)[0];
	const probe = path.basename(file, ".mjs");
	record({ tool, sides: { code: measured(tool, probe) }, label: probe });
}
