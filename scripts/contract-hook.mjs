/**
 * Contract hook of Claude Code. `.claude/settings.json` calls it when the user sends a
 * prompt, after a tool changes a file or runs a command, and when the agent wants to stop.
 *
 * It shows the contracts of the code that an edit changed, and it sends the agent back to
 * work while `contracts.mjs` finds problems. Its state is in the temporary folder: one file
 * for each agent, and one with the files that the session touched.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WATCHED = ["contracts.yaml", "contracts.lock", "jsr.json", "src", "scripts"];
const CONTEXT_LIMIT = 9_000;
const SHOWN_PROBLEMS = 40;
const FILE_NAME = /[\w.-]+\.(?:tsx?|yaml|lock|json)\b/g;

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const safe = (name) => String(name).replace(/[^\w-]/g, "_");
const DIR = path.join(os.tmpdir(), "oecs-contract-hook");
const STATE = path.join(DIR, `${safe(input.session_id)}-${safe(input.agent_id ?? "main")}.json`);
const TOUCHED = path.join(DIR, `${safe(input.session_id)}.touched`);

function repoOf(place) {
	for (let dir = place; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, "contracts.yaml"))) return dir;
		if (dir === path.dirname(dir)) return undefined;
	}
}

function readState() {
	const text = fs.existsSync(STATE) ? fs.readFileSync(STATE, "utf8") : "{}";
	return { since: 0, shown: [], ...JSON.parse(text) };
}

function writeState(state) {
	fs.mkdirSync(DIR, { recursive: true });
	fs.writeFileSync(STATE, JSON.stringify(state));
}

function noteTouched(names) {
	if (names.length === 0) return;
	fs.mkdirSync(DIR, { recursive: true });
	fs.appendFileSync(TOUCHED, `${JSON.stringify({ at: Date.now(), names })}\n`);
}

function touchedSince(time) {
	if (!fs.existsSync(TOUCHED)) return new Set();
	const lines = fs.readFileSync(TOUCHED, "utf8").trim().split("\n");
	const entries = lines.map((line) => JSON.parse(line)).filter((entry) => entry.at >= time);
	return new Set(entries.flatMap((entry) => entry.names));
}

function changedSince(root, time) {
	const files = WATCHED.flatMap((name) => {
		const full = path.join(root, name);
		if (!fs.existsSync(full)) return [];
		if (!fs.statSync(full).isDirectory()) return [full];
		return fs.readdirSync(full, { recursive: true }).map((child) => path.join(full, child));
	});
	return files.filter((file) => {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		return stat?.isFile() && stat.mtimeMs >= time;
	});
}

const say = (output) => console.log(JSON.stringify(output));

async function afterTool() {
	const { file_path: edited, command } = input.tool_input ?? {};
	if (typeof edited !== "string") {
		noteTouched([...new Set(String(command ?? "").match(FILE_NAME) ?? [])]);
		return;
	}
	noteTouched([path.basename(edited)]);
	const root = repoOf(path.dirname(edited));
	const file = root && path.relative(root, edited).split(path.sep).join("/");
	if (!file || !/^src\/.*\.tsx?$/.test(file) || file.includes("/__tests__/")) return;
	const { readContracts, readLock, touched } = await import("./contracts.mjs");
	const state = readState();
	const places = Map.groupBy(touched(root, file), (place) => place.id);
	const ids = [...places.keys()].filter((id) => !state.shown.includes(id));
	if (ids.length === 0) return;
	const { contracts } = readContracts(root, ["contracts.yaml"]);
	const lock = [...readLock(root).values()];
	const blocks = ids.map((id) => {
		const here = places.get(id);
		const others = lock
			.filter((entry) => entry.id === id && /^src\/[^ ]+#/.test(entry.place))
			.map((entry) => entry.place)
			.filter((place) => !here.some((own) => own.place === place));
		const { rule, why } = contracts.get(id) ?? { rule: "it is not in contracts.yaml" };
		return [
			`${id} at ${here.map((place) => place.where).join(", ")}`,
			`  rule: ${rule}`,
			...(why ? [`  why: ${why}`] : []),
			...(others.length > 0 ? [`  other places: ${others.join(", ")}`] : [])
		].join("\n");
	});
	const head =
		"This code keeps the contracts below, and it differs from their last review. Make sure that each rule still holds here and at its other places.";
	let text = head;
	const left = [];
	blocks.forEach((block, index) => {
		if (text.length + block.length > CONTEXT_LIMIT) left.push(ids[index]);
		else text += `\n\n${block}`;
	});
	if (left.length > 0) text += `\n\nRead also: node scripts/contracts.mjs show ${left.join(" ")}`;
	say({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } });
	writeState({ ...state, shown: [...state.shown, ...ids] });
}

async function beforeStop() {
	const root = repoOf(input.cwd ?? process.cwd());
	if (!root) return;
	const others = (input.background_tasks ?? []).filter((task) =>
		/agent|workflow/i.test(task.type ?? "")
	);
	if (others.length > 0) return;
	const state = readState();
	const own = touchedSince(state.since);
	if (!changedSince(root, state.since).some((file) => own.has(path.basename(file)))) return;
	const { check } = await import("./contracts.mjs");
	const { problems } = check(root);
	if (problems.length === 0) return;
	if (state.left !== undefined && problems.length >= state.left) {
		say({
			systemMessage: `${problems.length} contract problems remain. See them with: node scripts/contracts.mjs check`
		});
		return;
	}
	writeState({ ...state, left: problems.length });
	const more = problems.length - SHOWN_PROBLEMS;
	say({
		decision: "block",
		reason: [
			"The contract check fails, so the work on this code is not done:",
			...problems.slice(0, SHOWN_PROBLEMS),
			...(more > 0 ? [`${more} more: node scripts/contracts.mjs check`] : []),
			"",
			"Read each contract, correct what is no longer true, and then review it. Leave a problem that comes from the work of somebody else, or that needs an answer of the user: name it in your reply and stop again."
		].join("\n")
	});
}

if (input.hook_event_name === "UserPromptSubmit") writeState({ since: Date.now(), shown: [] });
else if (input.hook_event_name === "PostToolUse") await afterTool();
else if (input.hook_event_name === "Stop") await beforeStop();
