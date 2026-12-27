/**
 * Pre-commit hook of git. It runs the contract check on what the commit holds, in a copy in
 * the temporary folder, so changes that are not staged do not count.
 *
 * `.git/hooks/pre-commit` calls it. A new clone needs that file:
 *
 *   printf '#!/bin/sh\n[ ! -f scripts/pre-commit.mjs ] || exec node scripts/pre-commit.mjs\n' > .git/hooks/pre-commit
 *   chmod +x .git/hooks/pre-commit
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "./contracts.mjs";

const DOCS = [":!docs", ":!bench", ":!*.md"];

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28 });

const staged = git("diff", "--cached", "--name-only", "--", ".", ...DOCS);
if (staged !== "" && git("ls-files", "--", "contracts.yaml") !== "") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oecs-commit-"));
	try {
		git("checkout-index", "--all", `--prefix=${dir}/`);
		if (fs.existsSync("node_modules"))
			fs.symlinkSync(path.resolve("node_modules"), path.join(dir, "node_modules"));
		const { problems } = check(dir);
		if (problems.length > 0) {
			console.error(problems.join("\n"));
			console.error(
				`\nThe commit is stopped: the staged files have ${problems.length} contract problems. If your working tree has none, stage the rest of the change.`
			);
			process.exitCode = 1;
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
