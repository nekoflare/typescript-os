// What a module tells the modules importing it (codegen.ts, "modules"):
// which of its exports are top-level function declarations that nothing
// reassigns. Their code gets a symbol of its own, and an importer calls it
// directly, as it calls its own module's functions (and link-time
// optimisation, where the build has it, can inline across modules). Only a module can assign its own top-level bindings,
// so its source alone decides.
//
// An importer works this out from the imported module's source; the
// module also writes it to an interface file (`--interface`), rewritten
// only when it changes, for make: importers depend on it rather than on
// the source, so editing a function's body doesn't recompile them.
import { type Node, parse } from "./ast.ts";
import { Symbols } from "./scope.ts";

/** Exported name -> the local name of the function it exports. */
export type Interface = Map<string, string>;

export function ofProgram(program: Node, symbols: Symbols): Interface {
  const functions = new Set<string>();
  for (const stmt of program.body) {
    const f = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (f?.type !== "FunctionDeclaration" || !f.id) continue;
    if (!symbols.symbol(f.id.start)?.mutated) functions.add(f.id.name);
  }
  const out: Interface = new Map();
  for (const stmt of program.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.declaration) {
      const f = stmt.declaration;
      if (f.type === "FunctionDeclaration" && functions.has(f.id.name)) out.set(f.id.name, f.id.name);
    } else if (!stmt.source) {
      for (const s of stmt.specifiers) {
        const local = s.local.name ?? s.local.value;
        const exported = s.exported.name ?? s.exported.value;
        if (functions.has(local)) out.set(exported, local);
      }
    }
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The interface of the module with this source (which compiles: errors
 * are the module's own compile's to report, so they give no interface). */
export function ofSource(file: string, source: string): Interface {
  const parsed = parse(file, source);
  if (parsed.errors.length) return new Map();
  return ofProgram(parsed.program, new Symbols(parsed.program));
}

/** One line per entry: the exported name, a tab, the local name. */
export function toText(i: Interface): string {
  let out = "";
  for (const [exported, local] of i) out += `${exported}\t${local}\n`;
  return out;
}
