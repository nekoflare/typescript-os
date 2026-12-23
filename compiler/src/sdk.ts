// `--sdk`: the C of a driver that's made with the driver SDK
// (packages/driver-sdk/), which runs on kernels it wasn't compiled with. It's
// compiled with the SDK's tsos.h, not the runtime's compiled.h, and has nothing
// in it of how the runtime keeps things: no static strings, function
// descriptors or inline caches of the runtime's form, no slots of its objects.
// What the code needs of those it has in thread-local variables, which the
// file's `run` fills by calls of the kernel's (tsos-abi.h) before the driver's
// own code runs, in each agent that has the file. The collector scans them.
//
// The input is one module, which imports only from tsos:driver, by name: those
// are the variables jsosc_imports, whose values `run` is given.
import type { ModuleBuilder } from "./cbuild.ts";

/** The module a driver has its kernel by. */
export const DRIVER_MODULE = "tsos:driver";

/** What a driver may not import, and why. */
export function refusal(specifier: string): string {
  if (specifier.startsWith("jsos:") || specifier.startsWith("@/")) return `\`${specifier}\` is the kernel's own: a driver has only "${DRIVER_MODULE}"`;
  return `cannot resolve \`${specifier}\`: a driver is one module, which imports only "${DRIVER_MODULE}"`;
}

export class Sdk {
  /** Strings by their code units, joined; and in the order they were first needed. */
  private readonly strings = new Map<string, number>();
  private readonly texts: number[][] = [];
  private readonly bigints = new Map<string, number>();
  private readonly globals = new Map<string, number>();
  private readonly imports = new Map<string, number>();
  private readonly functions: string[] = [];
  /** Arrays of strings, by name. */
  private readonly tables = new Map<string, (number | null)[]>();
  private caches = 0;

  private static numbered(map: Map<string, number>, key: string): number {
    let i = map.get(key);
    if (i === undefined) map.set(key, (i = map.size));
    return i;
  }

  private stringNumber(units: number[]): number {
    const i = Sdk.numbered(this.strings, units.join(","));
    if (i === this.texts.length) this.texts.push(units);
    return i;
  }
  /** The string with these code units: a value. */
  string(units: number[]): string {
    return `jsosc_strings[${this.stringNumber(units)}]`;
  }
  /** The variable `name`, an array of them (null: undefined). */
  stringTable(name: string, units: (number[] | null)[]): void {
    this.tables.set(name, units.map((u) => (u === null ? null : this.stringNumber(u))));
  }
  /** The BigInt with these decimal digits. */
  bigint(digits: string): string {
    return `jsosc_bigints[${Sdk.numbered(this.bigints, digits)}]`;
  }
  /** A built-in, by its name. */
  global(name: string): string {
    return `jsosc_globals[${Sdk.numbered(this.globals, name)}]`;
  }
  /** What tsos:driver exports by that name. */
  import(name: string): string {
    return `jsosc_imports[${Sdk.numbered(this.imports, name)}]`;
  }
  /** A new inline cache. */
  cache(): string {
    return `jsosc_caches[${this.caches++}]`;
  }
  /** A function to make closures of: `&` of it is what jsos_closure_new takes. */
  function(code: string, name: number[], source: number[], length: number, flags: number): string {
    this.functions.push(`{${code}, ${this.stringNumber(name)}, ${this.stringNumber(source)}, ${length}, ${flags}}`);
    return `jsosc_functions[${this.functions.length - 1}]`;
  }

  /**
   * The file's C. `startup`: the top-level functions, as (variable,
   * function); `body`: the function that's the module's own code.
   */
  finish(module: ModuleBuilder, startup: [string, string][], body: string): string {
    const variables = (type: string, name: string, n: number, more = ""): string => (n ? `static _Thread_local ${type} ${name}[${n}]${more} JSOSC_TLS;\n` : "");
    let tables = "";
    tables += variables("jsval", "jsosc_strings", this.texts.length);
    tables += variables("jsval", "jsosc_bigints", this.bigints.size);
    tables += variables("jsval", "jsosc_globals", this.globals.size);
    tables += variables("jsval", "jsosc_imports", this.imports.size);
    tables += variables("const void *", "jsosc_functions", this.functions.length);
    tables += variables("uint64_t", "jsosc_caches", this.caches, "[8] __attribute__((aligned(64)))");
    for (const [name, t] of this.tables) tables += variables("jsval", name, t.length);

    let out = "";
    this.texts.forEach((units, i) => {
      if (units.length) out += `static const ${units.every((u) => u <= 0xff) ? "uint8_t" : "uint16_t"} jsosc_text_${i}[] = {${units.join(",")}};\n`;
    });
    const list = (type: string, name: string, items: string[]): string => (items.length ? `static ${type} ${name}[] = {\n${items.map((x) => `  ${x},\n`).join("")}};\n` : "");
    out += list(
      "const struct jsosc_text",
      "jsosc_texts",
      this.texts.map((units, i) => `{${units.length ? `jsosc_text_${i}` : `""`}, ${units.length}, ${units.every((u) => u <= 0xff) ? 0 : 1}}`),
    );
    const quoted = (names: Iterable<string>): string[] => [...names].map((n) => JSON.stringify(n));
    out += list("const char *const", "jsosc_bigint_digits", quoted(this.bigints.keys()));
    out += list("const char *const", "jsosc_global_names", quoted(this.globals.keys()));
    out += list("const char *const", "jsosc_import_names", quoted(this.imports.keys()));
    out += list("const struct jsosc_function", "jsosc_function_table", this.functions);

    // (The order counts: functions have names, and tables strings.)
    out += "static void jsosc_run(const jsval *imports) {\n";
    const each = (n: number, statement: string) => {
      if (n) out += `  for (uint32_t i = 0; i < ${n}; i++) ${statement}\n`;
    };
    each(this.imports.size, "jsosc_imports[i] = imports[i];");
    each(this.texts.length, "jsosc_strings[i] = tsos_string(jsosc_texts[i].units, jsosc_texts[i].length, (int)jsosc_texts[i].wide);");
    each(this.bigints.size, "jsosc_bigints[i] = tsos_bigint(jsosc_bigint_digits[i]);");
    each(this.globals.size, "jsosc_globals[i] = tsos_global(jsosc_global_names[i]);");
    if (this.caches) out += `  tsos_caches(jsosc_caches[0], ${this.caches});\n`;
    each(
      this.functions.length,
      "{\n    const struct jsosc_function *f = &jsosc_function_table[i];\n" +
        "    jsosc_functions[i] = tsos_function(f->code, jsosc_strings[f->name], jsosc_strings[f->source], f->length, f->flags);\n  }",
    );
    for (const [name, t] of this.tables) t.forEach((s, i) => (out += `  ${name}[${i}] = ${s === null ? "JS_UNDEFINED" : `jsosc_strings[${s}]`};\n`));
    for (const [variable, f] of startup) out += `  ${variable} = tsos_closure_new(${f}, JS_UNDEFINED);\n`;
    out += `  ${body}();\n}\n`;
    const n = this.imports.size;
    out +=
      `__attribute__((section(".tsos_driver"), used, aligned(8), visibility("default"))) const struct tsos_driver_file jsosc_file = {\n` +
      `  "TSOSDRV", sizeof(struct tsos_driver_file), 1, TSOS_INTERFACE, ${n}, ${n ? "jsosc_import_names" : "0"}, jsosc_run};\n`;
    return module.finishSdk(tables, out);
  }
}
