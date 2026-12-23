import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, "__snippet.ts");

const PRELUDE = `
import { ECS } from "../../src/index";
import { relations } from "../../src/plugins/relations";
import type { EntityID } from "../../src/index";
const w = ECS.create({ plugins: [relations()] });
const P = w.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
const S = w.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
const R = w.relations.register();
const M = w.relations.register({ multi: true });
declare const a: EntityID;
declare const maybe: EntityID | undefined;
export { w, P, S, R, M, a, maybe };
`;

const options: ts.CompilerOptions = {
	target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	lib: ["lib.es2022.d.ts", "lib.esnext.disposable.d.ts", "lib.dom.d.ts"],
	types: ["node"],
	strict: true,
	noEmit: true,
	skipLibCheck: true,
	allowImportingTsExtensions: true
};

let previous: ts.Program | undefined;

/** The compiler errors of `snippet`, after a setup that declares `w`, `P`, `S`, `R`, `M`, `a` and `maybe`. */
export function typeErrors(snippet: string): string[] {
	const host = ts.createCompilerHost(options);
	const read = host.getSourceFile.bind(host);
	host.getSourceFile = (name, target, ...rest) =>
		path.resolve(name) === file
			? ts.createSourceFile(name, PRELUDE + snippet, target)
			: (previous?.getSourceFile(name) ?? read(name, target, ...rest));
	const program = ts.createProgram([file], options, host);
	previous = program;
	const source = program.getSourceFile(file)!;
	return [
		...program.getSyntacticDiagnostics(source),
		...program.getSemanticDiagnostics(source)
	].map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}
