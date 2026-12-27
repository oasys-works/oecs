import { mergeConfig } from "vitest/config";
import fs from "node:fs";
import path from "node:path";
import base from "./vitest.config";

const holdsProductionTests = (file: string): boolean =>
	file.endsWith(".test.ts") &&
	/\.(runIf\(!DEV\)|skipIf\(DEV\))[.(]/.test(
		fs.readFileSync(path.resolve(__dirname, file), "utf8")
	);

const files = fs
	.readdirSync(path.resolve(__dirname, "src"), { recursive: true, encoding: "utf8" })
	.map((file) => `src/${file.split(path.sep).join("/")}`)
	.filter(holdsProductionTests);

const config = mergeConfig(base, { define: { __DEV__: false } });
config.test.include = files;

export default config;
