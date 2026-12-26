/***
 * The plan of a parallel system: its kernel, the masks of its query and its columns
 * as ids. It also holds the checks of a parallel config.
 *
 * `index.ts` builds a plan at registration, and `pool.ts` runs it.
 ***/

import { COMPONENT_MASK_WORDS } from "../../core/store/vendored_abi/abi";
import { isSparseDef, type ComponentDef } from "../../core/ecs/component";
import { componentLabel } from "../../core/ecs/debug_names";
import type { Query } from "../../core/ecs/query";
import type { ParallelConfig, SystemConfig } from "../../core/ecs/system";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";

export const DEFAULT_PARALLEL_MIN_ROWS = 200_000;

export interface ParallelPlan {
	slot: number;
	ready: boolean;
	readonly exportName: string;
	readonly query: Query<any>;
	readonly include: Uint32Array;
	readonly exclude: Uint32Array | null;
	readonly anyOf: Uint32Array | null;
	readonly specs: Int32Array;
	readonly minRows: number;
	readonly writes: readonly ComponentDef<any>[];
	readonly kernel: ParallelConfig["kernel"];
}

// contract: WORKER-14
function assertKernelModule(who: string, module: WebAssembly.Module, exportName: string): void {
	const imports = WebAssembly.Module.imports(module);
	let memory = false;
	for (const entry of imports) {
		if (entry.module === "env" && entry.name === "memory" && entry.kind === "memory") {
			memory = true;
			continue;
		}
		throw new ECSError(
			ECS_ERROR.PARALLEL_KERNEL_MODULE,
			`${who} names a wasm kernel that imports '${entry.module}.${entry.name}' as a ${entry.kind}, and a worker supplies only 'env.memory'. Drop the import, or move what it does into the kernel.`
		);
	}
	if (!memory) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_KERNEL_MODULE,
			`${who} names a wasm kernel that imports no 'env.memory', so it addresses a linear memory of its own and never the store. Link the module with --import-memory.`
		);
	}
	const exported = WebAssembly.Module.exports(module).find((entry) => entry.name === exportName);
	if (exported === undefined) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_KERNEL_MODULE,
			`${who} names the wasm kernel export '${exportName}' and the module exports no such name. Name an export the module carries.`
		);
	}
	if (exported.kind !== "function") {
		throw new ECSError(
			ECS_ERROR.PARALLEL_KERNEL_MODULE,
			`${who} names the wasm kernel export '${exportName}', and the module exports it as a ${exported.kind}. A kernel must be a function.`
		);
	}
}

function maskWords(words: readonly number[]): Uint32Array {
	const out = new Uint32Array(COMPONENT_MASK_WORDS);
	for (let w = 0; w < COMPONENT_MASK_WORDS && w < words.length; w++) out[w] = words[w] >>> 0;
	return out;
}

function excludeWords(query: Query<any>): Uint32Array | null {
	const words = query.excludeWords;
	return words === null ? null : maskWords(words);
}

function anyOfWords(query: Query<any>): Uint32Array | null {
	const mask = query["_anyOf"];
	return mask === null ? null : maskWords(mask.words);
}

const REFUSED: readonly (readonly [keyof SystemConfig, string])[] = [
	["spawns", "a worker makes no structural change"],
	["removes", "a worker makes no structural change"],
	["despawns", "a worker makes no structural change"],
	["transitions", "a worker makes no structural change"],
	["resourceReads", "a resource is a main-thread value"],
	["resourceWrites", "a resource is a main-thread value"],
	["relationReads", "a relation store is a main-thread object"],
	["relationWrites", "a relation store is a main-thread object"],
	["domainReads", "a plugin's own state is a main-thread object"],
	["domainWrites", "a plugin's own state is a main-thread object"]
];

function label(config: SystemConfig): string {
	return config.name !== undefined ? `system '${config.name}'` : "a parallel system";
}

// contract: WORKER-15
export function assertParallelQuery(config: SystemConfig, query: Query<any>): void {
	const terms = query.terms;
	if (
		terms.sparseIncludes.length > 0 ||
		terms.sparseExcludes.length > 0 ||
		terms.relationIncludes.length > 0 ||
		terms.relationExcludes.length > 0 ||
		terms.hierarchyTerm !== null ||
		terms.includesDisabled ||
		terms.archetypeTerms.length > 0
	) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${label(config)} runs over a query that carries a sparse, relation, hierarchy, where or disabled term, and a worker resolves a query from the archetype masks alone. Give it a query whose only terms are .and, .or, .not and .optional.`
		);
	}
}

export function assertParallelConfig(config: SystemConfig, query: Query<any>): void {
	const parallel = config.parallel as ParallelConfig;
	const who = label(config);

	for (const [field, why] of REFUSED) {
		const value = config[field] as readonly unknown[] | boolean | undefined;
		if (value === true || (Array.isArray(value) && value.length > 0)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} declares '${field}' beside 'parallel', and ${why}. Drop the declaration, or run the system sequentially.`
			);
		}
	}
	if (config.exclusive === true) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares 'exclusive' beside 'parallel', and an exclusive system reaches state no worker can see. Drop 'exclusive', or run the system sequentially.`
		);
	}
	if (config.backendHandle !== undefined) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares 'backendHandle' beside 'parallel', and one system body cannot run in two places. Keep one of them.`
		);
	}
	if (config.fn === undefined) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares 'parallel' with no 'fn'. The sequential body runs below the row threshold, and on a world with no pool, so it is required.`
		);
	}

	for (const def of [...config.reads, ...config.writes]) {
		if (isSparseDef(def)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} declares ${componentLabel(def)} beside 'parallel', and a sparse store is a main-thread object. Drop the declaration, or run the system sequentially.`
			);
		}
	}

	const declared = new Set<number>();
	for (const def of config.reads) declared.add(def.id as number);
	for (const def of config.writes) declared.add(def.id as number);
	const queried = new Set<number>();
	for (const def of query.defs) queried.add(def.id as number);
	const named = new Set<number>();
	for (const [def] of parallel.columns) {
		named.add(def.id as number);
		if (!declared.has(def.id as number)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} names component id ${def.id as number} in 'parallel.columns' but not in 'reads' or 'writes'. Add it to the access declaration.`
			);
		}
		if (!queried.has(def.id as number)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} names component id ${def.id as number} in 'parallel.columns' but the query does not require it, so a matched archetype may hold no column for it. Add it to the query.`
			);
		}
	}
	for (const def of config.writes) {
		if (!named.has(def.id as number)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} declares a write of component id ${def.id as number} that 'parallel.columns' does not name. The join stamps every declared write, and it needs the component's columns. Add a field of it to 'parallel.columns', or drop the write.`
			);
		}
	}
	for (const def of query.defs) {
		if (!declared.has(def.id as number)) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_ACCESS,
				`${who} queries component id ${def.id as number} that is not in 'reads' or 'writes'. Add it to the access declaration.`
			);
		}
	}

	const minRows = parallel.minRows;
	if (minRows !== undefined && (!Number.isInteger(minRows) || minRows < 0)) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares parallel.minRows must be an integer >= 0, got ${String(minRows)}`
		);
	}
	const kernel = parallel.kernel;
	if (typeof kernel.export !== "string" || kernel.export.length === 0) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares parallel.kernel.export must be a non-empty export name, got ${String(kernel.export)}`
		);
	}
	if (kernel.wasm === undefined && kernel.js === undefined) {
		throw new ECSError(
			ECS_ERROR.PARALLEL_ACCESS,
			`${who} declares a parallel.kernel with neither 'wasm' nor 'js'. Give a compiled WebAssembly.Module, or an absolute module URL a worker can import.`
		);
	}
	if (kernel.wasm !== undefined) assertKernelModule(who, kernel.wasm, kernel.export);
}

export function createParallelPlan(
	parallel: ParallelConfig,
	query: Query<any>,
	writes: readonly ComponentDef<any>[],
	fieldId: (def: ComponentDef<any>, field: string) => number
): ParallelPlan {
	const specs = new Int32Array(parallel.columns.length * 2);
	for (let i = 0; i < parallel.columns.length; i++) {
		const [def, field] = parallel.columns[i];
		specs[i * 2] = def.id as number;
		specs[i * 2 + 1] = fieldId(def, field);
	}
	return {
		slot: -1,
		ready: false,
		exportName: parallel.kernel.export,
		query,
		include: maskWords(query.include.words),
		exclude: excludeWords(query),
		anyOf: anyOfWords(query),
		specs,
		minRows: parallel.minRows ?? DEFAULT_PARALLEL_MIN_ROWS,
		// contract: SYSTEM-11
		writes: [...writes],
		kernel: parallel.kernel
	};
}
