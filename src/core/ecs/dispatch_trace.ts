/**
 * Dispatch trace. Counts the events, resources and actions that each file of the
 * user sends or reads, and gives the counts as plain data.
 *
 * One tracer serves the process, in dev builds, while the environment sets
 * `VISUAL_INTEL_TRACE`. `system_context.ts`, `facades.ts` and the events plugin
 * call it. A tool outside this repository reads the snapshot.
 */

export type DispatchChannel = "ecs-events" | "actions" | "resources";
export type EcsEventOp = "emit" | "read";
export type ActionOp = "send_action" | "handle_action";
export type ResourceOp = "read" | "write" | "register" | "remove";

export interface DispatchTraceEntry {
	readonly key: string | number;
	readonly file: string;
	readonly count: number;
}

export interface DispatchTraceSnapshot {
	readonly schemaVersion: 1;
	readonly capturedAt: string;
	readonly channels: {
		readonly "ecs-events": Record<EcsEventOp, DispatchTraceEntry[]>;
		readonly actions: Record<ActionOp, DispatchTraceEntry[]>;
		readonly resources: Record<ResourceOp, DispatchTraceEntry[]>;
	};
}

// contract: TRACE-4
const ENGINE_FRAME_MARKERS: readonly string[] = ["/oecs/src/", "/@oasys/oecs/"];

function isEngineFrame(abs: string): boolean {
	for (let i = 0; i < ENGINE_FRAME_MARKERS.length; i++) {
		if (abs.includes(ENGINE_FRAME_MARKERS[i]!)) return true;
	}
	return false;
}

class DispatchTrace {
	private _activeCache: boolean | null = null;
	private _repoRootCache: string | null = null;
	private _counts = new Map<string, number>();
	private _callsiteCache = new Map<string, string | null>();

	// contract: TRACE-5
	isActive(): boolean {
		if (this._activeCache !== null) return this._activeCache;
		const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
		const envValue = proc?.env?.VISUAL_INTEL_TRACE;
		return (this._activeCache = envValue === "1" || envValue === "true");
	}

	// contract: TRACE-5
	private _repoRoot(): string {
		if (this._repoRootCache !== null) return this._repoRootCache;
		const proc = (globalThis as { process?: { cwd?: () => string } }).process;
		return (this._repoRootCache = proc?.cwd?.() ?? "");
	}

	private _resolveCallsite(): string | null {
		return resolveCallsiteFromStack(
			new Error().stack ?? null,
			this._repoRoot(),
			this._callsiteCache
		);
	}

	private _record(channel: DispatchChannel, op: string, key: string | number): void {
		const file = this._resolveCallsite();
		if (!file) return;
		const composite = `${channel}\t${op}\t${key}\t${file}`;
		this._counts.set(composite, (this._counts.get(composite) ?? 0) + 1);
	}

	recordEventEmit(label: string): void {
		this._record("ecs-events", "emit", label);
	}
	recordEventRead(label: string): void {
		this._record("ecs-events", "read", label);
	}
	recordResourceRead(label: string): void {
		this._record("resources", "read", label);
	}
	recordResourceWrite(label: string): void {
		this._record("resources", "write", label);
	}
	recordResourceRegister(label: string): void {
		this._record("resources", "register", label);
	}
	recordResourceRemove(label: string): void {
		this._record("resources", "remove", label);
	}
	recordSendAction(actId: number): void {
		this._record("actions", "send_action", actId);
	}
	recordHandleAction(actId: number): void {
		this._record("actions", "handle_action", actId);
	}

	snapshot(): DispatchTraceSnapshot {
		const channels: DispatchTraceSnapshot["channels"] = {
			"ecs-events": { emit: [], read: [] },
			actions: { send_action: [], handle_action: [] },
			resources: { read: [], write: [], register: [], remove: [] }
		};
		for (const [composite, count] of this._counts.entries()) {
			const [channel, op, keyStr, file] = composite.split("\t");
			if (!channel || !op || file === undefined) continue;
			const key: string | number = channel === "actions" ? Number(keyStr) : (keyStr as string);
			const entry: DispatchTraceEntry = { key, file, count };
			const channelRecord = channels[channel as DispatchChannel] as Record<
				string,
				DispatchTraceEntry[]
			>;
			const list = channelRecord[op];
			if (list) list.push(entry);
		}
		for (const opMap of Object.values(channels) as Record<string, DispatchTraceEntry[]>[]) {
			for (const list of Object.values(opMap)) {
				list.sort((a, b) => {
					if (a.file !== b.file) return a.file < b.file ? -1 : 1;
					const ak = String(a.key);
					const bk = String(b.key);
					return ak < bk ? -1 : ak > bk ? 1 : 0;
				});
			}
		}
		return {
			schemaVersion: 1,
			capturedAt: new Date().toISOString(),
			channels
		};
	}

	reset(): void {
		this._counts.clear();
		this._callsiteCache.clear();
		this._activeCache = null;
		this._repoRootCache = null;
	}
}

function parseFrameFile(line: string): string | null {
	const paren = /\(([^)]+):\d+:\d+\)\s*$/.exec(line);
	if (paren) return paren[1] ?? null;
	const bare = /at\s+([^\s][^()]*?):\d+:\d+\s*$/.exec(line);
	if (bare) return (bare[1] ?? "").trim() || null;
	return null;
}

// contract: TRACE-4
function resolveCallsiteFromStack(
	stack: string | null,
	repoRoot: string,
	cache?: Map<string, string | null>
): string | null {
	if (!stack) return null;
	const lines = stack.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const cached = cache?.get(line);
		if (cached !== undefined) {
			if (cached === null) continue;
			return cached;
		}
		const abs = parseFrameFile(line);
		if (!abs) {
			cache?.set(line, null);
			continue;
		}
		if (isEngineFrame(abs)) {
			cache?.set(line, null);
			continue;
		}
		const rel = toRepoRelative(abs, repoRoot);
		cache?.set(line, rel);
		return rel;
	}
	return null;
}

function toRepoRelative(abs: string, root: string): string {
	let p = abs;
	if (p.startsWith("file://")) {
		p = p.slice("file://".length);
	}
	if (root && p.startsWith(root + "/")) {
		p = p.slice(root.length + 1);
	}
	return p.replace(/\\/g, "/");
}

export const dispatchTrace: DispatchTrace = new DispatchTrace();

export const _dispatchTraceInternals = {
	parseFrameFile,
	resolveCallsiteFromStack,
	create: () => new DispatchTrace()
};
