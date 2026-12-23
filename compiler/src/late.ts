// Libraries that are bound late: modules of the program in a file of their
// own (a DLL), which it links in while it runs (kernel/runtime/src/library.h).
// The program's code imports them as any others, but nothing in it may
// refer to what only the file has. So what such a module exports to modules
// outside its library, its "outward" bindings, has its variables
// (`jsx_...`) in the program, which start as HOLE: until the library's
// attached in the agent and the module evaluated, using one throws, as
// before any declaration. And each such module has a record there (struct
// jsos_late), by which those that import it have it evaluated: the runtime
// fills it in when the library comes. A library that uses another goes
// through the program's variables and records too.
//
// Which imports are late only the build knows (kernel/tools/modules.mjs). It
// says so in the module's source, in a comment on its last line:
//
//   //# jsosc-late {"late":["net/tls"],"outward":["connect"]}
//
// `late`: the IDs of the modules this one imports from other libraries than
// its own; `outward`: which names it exports to such importers.
import { mangle } from "./cbuild.ts";

export interface Links {
  late: string[];
  outward: string[];
}

const LINE = /^\/\/# jsosc-late (\{.*\})\s*$/m;

/** What a module's source says of late imports. */
export function linksOf(source: string): Links {
  const m = LINE.exec(source);
  return { late: [], outward: [], ...(m ? (JSON.parse(m[1]) as Partial<Links>) : {}) };
}

/** The line that says it, or "" if there's nothing to say. */
export function linksLine(l: Links): string {
  if (!l.late.length && !l.outward.length) return "";
  return `//# jsosc-late ${JSON.stringify({ late: [...l.late].sort(), outward: [...l.outward].sort() })}\n`;
}

/** The record of module `id`, a library's: a `struct jsos_late`. */
export const lateRecord = (id: string): string => mangle("jslate", id);

/** The variable that has what module `id` exports as `name`. */
export const exportVariable = (id: string, name: string): string => mangle("jsx", id, name);

/** What the program has of a library's module: its ID, the file it's in, and what it exports outward. */
export interface LateModule {
  id: string;
  file: string;
  outward: string[];
}

/** The C of the program's side of its libraries: their modules' records and outward variables. */
export function programSide(modules: LateModule[]): string {
  const quote = (s: string) => `"${s.replace(/[\\"]/g, (c) => "\\" + c)}"`;
  let out = `#include "compiled.h"\n#include "library.h"\n`;
  for (const m of [...modules].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    out += `\nstruct jsos_late ${lateRecord(m.id)} __attribute__((section("jsos_late"), used, aligned(8))) = {${quote(m.id)}, ${quote(m.file)}, 0, 0};\n`;
    for (const name of [...m.outward].sort())
      out += `_Thread_local jsval ${exportVariable(m.id, name)} JSOSC_TLS __attribute__((aligned(8))) = JS_HOLE;\n`;
  }
  return out;
}
