// JavaScript modules, for a page and its workers. The engine runs them
// itself, but it can load nothing here (./world): the page's world gets a
// module and all it imports from IE, puts each in a blob of the sandbox's
// with the blobs of what it imports in place of their addresses, and has the
// engine import that. A blob is made once for an address, so a module is one
// module, however many import it; workers import the page's blobs, each with
// modules of its own of them.
//
// Modules that import each other in a ring can't have each other's blobs,
// which are made one after the other. One of them is given a stand-in then,
// with the same names, that gets what they are once the ring has run: until
// then they're undefined there.
import { parse } from "es-module-lexer/js";

// The engine's own, whatever a script puts in their place.
const { Promise } = globalThis;
const NativeBlob = globalThis.Blob;
const NativeURL = globalThis.URL;
const makeURL = NativeURL.createObjectURL?.bind(NativeURL);

/** What a module in a blob calls: the page's or worker's own, by a name no script has by accident. */
const KEY = Symbol.for("jsos.modules");
const CALL = 'globalThis[Symbol.for("jsos.modules")]';

type Module = {
  url: string;
  source: string;
  /** What's changed in it: from, to, and what's there instead (a module's address: its blob's). */
  edits: { from: number; to: number; text: string | null; module?: Module }[];
  imports: Module[];
  names: string[];
  /** Those whose names are its own too. */
  all: Module[];
  state: "new" | "being made" | "made";
  blob: string;
  /** The one that others in a ring with it have. */
  standIn: string | null;
};
/** A module's text, or why there's none. */
export type Got = { url: string; text: string };
export const moduleHost = {
  get: (_url: string): Promise<Got> =>
    Promise.reject(new TypeError("Failed to fetch")),
};

const modules = new Map<string, Module>();

/** The address `ref` is, in a module at `base`. */
export function resolveModule(ref: string, base: string): string {
  const bare = () =>
    new TypeError(
      `Failed to resolve module specifier "${ref}". Relative references must start with either "/", "./", or "../".`,
    );
  if (/^(\/|\.\.?\/)/.test(ref)) {
    try {
      return new NativeURL(ref, base).href;
    } catch {
      throw bare();
    }
  }
  try {
    return new NativeURL(ref).href;
  } catch {
    throw bare();
  }
}

const file = (text: string): string =>
  makeURL(new NativeBlob([text], { type: "text/javascript;charset=utf-8" }));
const named = (url: string): string =>
  `\n//# sourceURL=${url.replace(/\s/g, "%20")}`;

/** `import(x)`, wherever it's written, is ours: its edits. */
const dynamic = (
  imports: ReturnType<typeof parse>[0],
  base: string,
): Module["edits"] =>
  imports.flatMap((i) =>
    i.type !== "dynamic"
      ? []
      : {
          from: i.importStart,
          to: i.dynamicStart + 1,
          text: `${CALL}.load(${JSON.stringify(base)},`,
        },
  );
function edited(source: string, edits: Module["edits"]): string {
  let out = "";
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.from - b.from)) {
    out += source.slice(at, e.from) + (e.text ?? e.module?.blob ?? "");
    at = e.to;
  }
  return out + source.slice(at);
}

/** A script that isn't a module can import() too: its text, for the engine. */
export function withImports(code: string, base: string): string {
  if (!/\bimport\s*(\/\*.*?\*\/\s*)?\(/s.test(code)) return code;
  try {
    return edited(code, dynamic(parse(code)[0], base));
  } catch {
    return code;
  }
}

const blank = (url: string): Module => ({
  url,
  source: "",
  edits: [],
  imports: [],
  names: [],
  all: [],
  state: "new",
  blob: "",
  standIn: null,
});
/** Takes a module's text, and has what it imports got. */
function read(m: Module, url: string, source: string): void {
  m.url = url;
  m.source = source;
  let imports: ReturnType<typeof parse>[0];
  let exports: ReturnType<typeof parse>[1];
  try {
    [imports, exports] = parse(source);
  } catch {
    // (The engine says what's wrong with it.)
    return;
  }
  m.edits = dynamic(imports, url);
  const got = imports.map((i): Module | null => {
    if (i.type === "dynamic" || i.type === "import-meta") return null;
    const { specifier, start, end, attributes } = i;
    if (typeof specifier !== "string") return null;
    if (attributes !== null)
      throw new TypeError(`Import attributes aren't supported: "${specifier}"`);
    const module = graph(resolveModule(specifier, url));
    m.edits.push({ from: start, to: end, text: null, module });
    m.imports.push(module);
    return module;
  });
  for (const e of exports) {
    if (e.type === "reexport-all") {
      const from = got[e.importIndex];
      if (from !== null) m.all.push(from);
    } else if ("name" in e && typeof e.name === "string") m.names.push(e.name);
  }
}
const reading = new Map<Module, Promise<unknown>>();
/** The module at `url`, whose text is on its way, and what it imports after that (`settled`): what a ring comes back to is there already. */
function graph(url: string): Module {
  let m = modules.get(url);
  if (m === undefined) {
    m = blank(url);
    modules.set(url, m);
    const p = moduleHost
      .get(url)
      .then((got) => read(m as Module, got.url, got.text));
    p.catch(() => {});
    reading.set(m, p);
  }
  return m;
}
/** All that `m` imports is here, however far. */
async function settled(m: Module): Promise<void> {
  const seen = new Set<Module>();
  const look = async (x: Module): Promise<void> => {
    if (seen.has(x)) return;
    seen.add(x);
    await reading.get(x);
    await Promise.all(x.imports.map(look));
  };
  try {
    await look(m);
  } catch (e) {
    // What wants them again asks for them again.
    for (const [url, x] of modules)
      if (seen.has(x) && x.state === "new") modules.delete(url);
    throw e;
  }
}

/** The names `m` exports. */
function namesOf(m: Module, seen = new Set<Module>()): Set<string> {
  const out = new Set(m.names);
  if (seen.has(m)) return out;
  seen.add(m);
  for (const x of m.all)
    for (const n of namesOf(x, seen)) if (n !== "default") out.add(n);
  return out;
}
const list = (names: Iterable<string>, f: (n: string, i: number) => string) =>
  [...names].map(f).join("");

/** Makes a module's blob, and first those of what it imports. */
function make(m: Module): string {
  if (m.state === "made") return m.blob;
  if (m.state === "being made") {
    m.standIn ??= file(
      list(
        namesOf(m),
        (n, i) => `let v${i};export{v${i} as ${JSON.stringify(n)}};`,
      ) +
        `export const jsos$set=(m)=>{${list(namesOf(m), (n, i) => `v${i}=m[${JSON.stringify(n)}];`)}};`,
    );
    return m.standIn;
  }
  m.state = "being made";
  const edits = m.edits.map((e) =>
    e.module === undefined ? e : { ...e, text: make(e.module) },
  );
  const at = JSON.stringify(m.url);
  let blob = file(
    `${CALL}.meta(import.meta,${at});${edited(m.source, edits)}${named(m.url)}`,
  );
  if (m.standIn !== null) {
    const it = JSON.stringify(blob);
    blob = file(
      `import*as m from${it};import{jsos$set}from${JSON.stringify(m.standIn)};jsos$set(m);export*from${it};` +
        (namesOf(m).has("default") ? `export{default}from${it};` : ""),
    );
  }
  m.state = "made";
  m.blob = blob;
  m.source = "";
  return blob;
}

/** The blob of the module at `url`, once all it needs is here. */
export async function moduleAt(url: string): Promise<string> {
  const m = graph(url);
  await settled(m);
  return make(m);
}
/** That of one written in a page. */
export async function moduleOf(source: string, base: string): Promise<string> {
  const m = blank(base);
  read(m, base, source);
  await Promise.all(m.imports.map(settled));
  return make(m);
}

/** Runs a module's blob: what it exports. */
export const importNow = (blob: string): Promise<object> => import(blob);

/** What modules call here: `find` has the blob of the module at an address. */
export function takeImports(find: (url: string) => Promise<string>): void {
  Object.defineProperty(globalThis, KEY, {
    value: {
      meta: (meta: Record<string, unknown>, url: string) => {
        meta.url = url;
        meta.resolve = (ref: unknown) => resolveModule(String(ref), url);
      },
      load: async (base: string, ref: unknown) =>
        importNow(await find(resolveModule(String(ref), base))),
    },
  });
}
