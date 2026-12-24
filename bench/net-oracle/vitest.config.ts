/**
 * The vitest configuration for the oracle alone.
 *
 * The root `vitest.config.ts` collects `src/**` and nothing else, so `pnpm test`
 * stays fast. `pnpm verify` runs this configuration as a step of its own. A file
 * outside the `include` list of a configuration cannot run, not even by its name, so
 * this second configuration is what makes `oracle.test.mjs` reachable.
 *
 * Run it like this, from the root of the repository:
 *
 *   pnpm test:oracle
 */
import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";
import { solidAlias } from "./solid.mjs";

const root = path.resolve(__dirname, "../..");

export default defineConfig({
	// The oracle needs the guards of a development build: the access checker and each
	// internal assertion give more mechanisms a chance to find a fault. `run.mjs`
	// builds a bundle and takes `--prod` for the other arm.
	define: {
		__DEV__: true
	},
	test: {
		environment: "node",
		root,
		include: ["bench/net-oracle/*.test.mjs"],
		// the oracle reduces nets with tens of thousands of rewrites, and it verifies at
		// each tick. That is much slower than a unit test, so the default limit of five
		// seconds for each test is too small.
		testTimeout: 120000,
		// Solid goes through the alias too, so each file gets the same copy of it.
		server: { deps: { inline: [/solid-js/] } },
		alias: [
			...solidAlias(),
			...fs
				.readdirSync(path.join(root, "src"), { withFileTypes: true })
				.filter((dirent) => dirent.isDirectory())
				.map((dirent) => ({
					find: dirent.name,
					replacement: path.join(root, "src", dirent.name)
				}))
		]
	}
});
