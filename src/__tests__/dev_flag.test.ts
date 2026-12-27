import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const SOURCE = new URL("../dev_flag.ts", import.meta.url).href;

/** Plain Node loads the source, because the test runner replaces the flag. */
const PROBE = `
const load = async (tag) => (await import(${JSON.stringify(SOURCE)} + "?" + tag)).DEV;
const unset = await load("unset");
globalThis["__DEV" + "__"] = true;
const before = await load("before");
const late = await load("unset");
console.log(JSON.stringify({ unset, before, late }));
`;

describe("the dev flag without a bundler", () => {
	// contract: DEV-3
	it("is off, unless the global is set before the first import", () => {
		const out = execFileSync(process.execPath, ["--input-type=module", "-e", PROBE], {
			encoding: "utf8"
		});
		expect(JSON.parse(out)).toEqual({ unset: false, before: true, late: false });
	});
});
