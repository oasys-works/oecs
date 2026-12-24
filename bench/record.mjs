/**
 * Saves what a benchmark prints to `bench/results/<tool>/`, with the time and the
 * commit of the measured code. `README.md` gives the format of the files.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const RESULTS = path.join(root, "bench/results");

/** A child process inherits this, and then it saves nothing of its own. */
export const RECORDED = "OECS_BENCH_RECORDED";

/** Everything that can change the artifacts. */
const BUILD_INPUTS = [
	"src",
	"scripts",
	"package.json",
	"pnpm-lock.yaml",
	"tsconfig*.json",
	"vite*.ts"
];

const git = (cwd, args, env) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...env },
		maxBuffer: 256 * 1024 * 1024
	});

const sha256Of = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** The commit of `ref`. */
export function commitSide(ref, cwd = root) {
	const [commit, date, subject] = git(cwd, ["log", "-1", "--format=%H%n%cI%n%s", ref]).split("\n");
	return { id: commit.slice(0, 7), commit, date, subject };
}

/** The working tree: its commit, and a hash and a patch of what is not committed. */
export function treeSide(cwd = root) {
	const side = commitSide("HEAD", cwd);
	// A second index, so the staged files of the user stay as they are.
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "oecs-bench-"));
	const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
	try {
		git(cwd, ["read-tree", "HEAD"], env);
		const specs = BUILD_INPUTS.filter(
			(spec) => git(cwd, ["ls-files", "-co", "--", spec], env) !== ""
		);
		git(cwd, ["add", "-A", "--", ...specs], env);
		const patch = git(cwd, ["diff", "--cached", "--binary", "HEAD"], env);
		if (patch === "") return side;
		const tree = git(cwd, ["write-tree"], env).trim();
		return { ...side, id: `${side.id}+${tree.slice(0, 7)}`, tree, patch };
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

const strip = ({ patch: _patch, ...side }) => side;
const originOf = (file) => path.join(path.dirname(file), "built-from.json");

/** Keeps the source of a build beside it, for a later `fileSide`. */
export function stampBuild(file, side) {
	fs.writeFileSync(originOf(file), JSON.stringify(strip(side)));
}

/** A build from an earlier step. Its source is `ref`, or the stamp beside the file. */
export function fileSide(file, ref) {
	const sha256 = sha256Of(file);
	let known = { id: `file-${sha256.slice(0, 7)}` };
	if (ref !== undefined) known = commitSide(ref);
	else if (fs.existsSync(originOf(file)))
		known = JSON.parse(fs.readFileSync(originOf(file), "utf8"));
	return { ...known, file: path.resolve(file), sha256 };
}

const newestIn = (dir) =>
	Math.max(
		...fs
			.readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && !entry.parentPath.includes("__tests__"))
			.map((entry) => fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs)
	);

/** The `dist/` of an earlier `pnpm build`. It can be older than the working tree. */
export function distSide() {
	const file = path.join(root, "dist/index.js");
	if (!fs.existsSync(file)) return treeSide();
	const built = fs.statSync(file).mtime;
	const stale = built.getTime() < newestIn(path.join(root, "src"));
	return { ...treeSide(), file, sha256: sha256Of(file), built, stale };
}

function describe(side) {
	const lines = [
		side.commit === undefined ? "unknown commit" : `${side.commit}  ${side.date}  ${side.subject}`
	];
	if (side.tree !== undefined) lines.push(`with changes that are not committed, tree ${side.tree}`);
	if (side.file !== undefined) lines.push(`${side.file}, sha256 ${side.sha256}`);
	if (side.built !== undefined) lines.push(`built at ${side.built.toISOString()}`);
	if (side.stale)
		lines.push("WARNING: src/ changed after this build. Run pnpm build and measure again");
	return lines.join("\n   ");
}

/**
 * Copies stdout from now on, and saves the copy when the process ends. It returns
 * a function that adds raw data to the `.json` file.
 */
export function record({ tool, sides, settings = {}, label = "" }) {
	if (process.env[RECORDED] !== undefined) return () => {};
	process.env[RECORDED] = "1";
	const started = new Date();
	const machine = `${os.cpus()[0].model}, node ${process.version}, load ${os.loadavg()[0].toFixed(1)}`;
	const command = [path.relative(root, process.argv[1]), ...process.argv.slice(2)].join(" ");
	const data = {};
	const output = [];

	const write = process.stdout.write;
	process.stdout.write = function (chunk, ...rest) {
		output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return write.call(this, chunk, ...rest);
	};
	process.on("uncaughtExceptionMonitor", (error) => output.push(`\n${error.stack ?? error}\n`));

	process.on("exit", (code) => {
		const dir = path.join(RESULTS, tool);
		const stamp = started.toISOString().replace(/[:.]/g, "-");
		const ids = Object.values(sides).map((side) => side.id);
		const name = [stamp, ...ids, label, code === 0 ? "" : `exit${code}`].filter(Boolean).join("_");
		const base = path.join(dir, name.replace(/[^\w.+-]/g, "-"));
		const head = [
			...Object.entries(sides).map(([key, side]) => `${key}: ${describe(side)}`),
			`command: node ${command}`,
			`started ${started.toISOString()}, finished ${new Date().toISOString()}, exit ${code}`,
			machine,
			...Object.entries(settings).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
		];
		const json = {
			tool,
			command,
			started,
			finished: new Date(),
			exit: code,
			machine,
			sides: Object.fromEntries(Object.entries(sides).map(([key, side]) => [key, strip(side)])),
			settings,
			...data
		};
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(`${base}.txt`, `${head.join("\n")}\n\n${output.join("")}`);
		fs.writeFileSync(`${base}.json`, `${JSON.stringify(json, null, "\t")}\n`);
		const patch = Object.values(sides).find((side) => side.patch !== undefined)?.patch;
		if (patch !== undefined) fs.writeFileSync(`${base}.patch`, patch);
		console.error(`\nsaved to ${path.relative(process.cwd(), base)}.txt`);
	});
	return (more) => Object.assign(data, more);
}
