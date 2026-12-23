// What the kernel and its libraries (libraries.json; tools/modules.mjs) need
// to know of each other, for kernel/GNUmakefile:
//
//   node tools/libraries.mjs abi OUT ARCH FILE...
//     OUT.S: `jsos_abi`, a string that's another whenever the code compiled
//     for the one may not fit the other: a hash of FILEs (the compiler, the
//     runtime's headers, the flags, the interfaces of the kernel's modules
//     that libraries call). In the kernel a symbol, and in each library,
//     assembled with -DJSOS_LIBRARY, its section .jsos_abi.
//   node tools/libraries.mjs exports OUT.S LIBRARY...
//     The kernel's symbols the libraries use: records of a name, an address
//     (or an offset from the thread pointer) and which of those it is, sorted
//     by name, in the section jsos_exports.
//   node tools/libraries.mjs inf OUT_DIR ABI.S JS_DIR ARCH
//     OUT_DIR/NAME.inf for each NAME.sys there: what the library is and what
//     devices its drivers are for (kernel/src/loader/inf.ts reads it). It's
//     made of what the library's entry gives serveDrivers (the drivers'
//     `name`, `matches` and `about`: hw/device.ts), run here with intrinsics
//     that do nothing. Removes what's of no library any more.
//
// Files are only written when they change.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { bundleOptions, libraryEntries } from "./bundle.mjs";

function writeIfChanged(file, text) {
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text)
    fs.writeFileSync(file, text);
}

// ------------------------------------------------------------------ abi

function abi(out, arch, ...files) {
  const h = crypto.createHash("sha256");
  for (const f of [...new Set(files)].sort()) {
    const text = fs.readFileSync(f);
    h.update(`${f}\0${text.length}\0`).update(text);
  }
  const id = `${arch}-${h.digest("hex").slice(0, 32)}`;
  writeIfChanged(
    out,
    `#ifdef JSOS_LIBRARY
    .section .jsos_abi, "a"
#else
    .section .rodata.jsos_abi, "a"
    .globl jsos_abi
    .type jsos_abi, %object
    .size jsos_abi, ${id.length + 1}
jsos_abi:
#endif
    .asciz "${id}"
    .section .note.GNU-stack, "", %progbits
`,
  );
}

const abiOf = (file) => /\.asciz "(.*)"/.exec(fs.readFileSync(file, "utf8"))[1];

// -------------------------------------------------------------- exports

const SHT_SYMTAB = 2;
const STB_WEAK = 2;
const STT_TLS = 6;

/** An ELF64 little-endian object's symbols. */
function symbols(file) {
  const b = fs.readFileSync(file);
  const at = Number(b.readBigUInt64LE(0x28));
  const size = b.readUInt16LE(0x3a);
  const sections = Array.from({ length: b.readUInt16LE(0x3c) }, (_, i) => {
    const s = at + i * size;
    return {
      type: b.readUInt32LE(s + 4),
      offset: Number(b.readBigUInt64LE(s + 24)),
      size: Number(b.readBigUInt64LE(s + 32)),
      link: b.readUInt32LE(s + 40),
    };
  });
  const table = sections.find((s) => s.type === SHT_SYMTAB);
  const names = sections[table.link].offset;
  const out = [];
  for (let s = table.offset + 24; s < table.offset + table.size; s += 24) {
    const name = names + b.readUInt32LE(s);
    out.push({
      name: b.toString("latin1", name, b.indexOf(0, name)),
      binding: b[s + 4] >> 4,
      type: b[s + 4] & 15,
      section: b.readUInt16LE(s + 6),
    });
  }
  return out;
}

function exportsOf(out, ...libraries) {
  /** Name -> whether it's thread-local. */
  const wanted = new Map();
  for (const file of libraries) {
    for (const s of symbols(file)) {
      // String literals are weak: the loader finds the kernel's by contents.
      if (s.section !== 0) {
        if (s.binding === STB_WEAK && !s.name.startsWith("jsstr_"))
          throw new Error(`${file}: ${s.name} is weak: is it the kernel's?`);
        continue;
      }
      if (s.name) wanted.set(s.name, s.type === STT_TLS);
    }
  }
  let text = "";
  let strings = "";
  [...wanted.keys()].sort().forEach((name, i) => {
    const tls = wanted.get(name);
    text += `    .quad .Ln${i}, ${name}${tls ? "@tpoff" : ""}\n    .long ${tls ? 1 : 0}, 0\n`;
    strings += `.Ln${i}: .asciz "${name}"\n`;
  });
  writeIfChanged(
    out,
    `    .section jsos_exports, "a"
    .balign 8
${text}
    .section .rodata.jsos_exports, "a"
${strings}
    .section .note.GNU-stack, "", %progbits
`,
  );
}

// ------------------------------------------------------------------ inf

/** The drivers a library's entry (a module ID) serves. */
async function driversOf(id, js, arch) {
  const { default: esbuild } = await import("esbuild");
  const here = (f) => path.resolve(js, f);
  const stubs = {
    name: "stubs",
    setup(build) {
      build.onLoad({ filter: /hw\/driver-agent\.js$/ }, (args) =>
        args.path === here("hw/driver-agent.js")
          ? {
              contents:
                "export const serveDrivers = (d) => served.push(...d);" +
                "export const bootScreen = () => null;",
              loader: "js",
            }
          : undefined,
      );
    },
  };
  const { outputFiles } = await esbuild.build({
    ...bundleOptions(js, arch, "null"),
    entryPoints: [here(`${id}.js`)],
    write: false,
    // (Imports of what's external are calls of `require` then.)
    format: "cjs",
    inject: [],
    plugins: [stubs],
  });
  const served = [];
  const intrinsics = new Proxy({}, { get: () => () => 0 });
  const run = new Function("require", "module", "served", outputFiles[0].text);
  run(() => intrinsics, { exports: {} }, served);
  if (!served.length) throw new Error(`${id}: serves no drivers`);
  return served;
}

const hex = (n, digits) => {
  if (!Number.isInteger(n) || n < 0 || n >= 16 ** digits)
    throw new Error(`${n} isn't ${digits} hexadecimal digits`);
  return n.toString(16).toUpperCase().padStart(digits, "0");
};

/**
 * The parts of an ID that `m` gives, each written after its prefix, joined
 * by &; a part may need another, which has to be there too.
 */
function parts(m, form) {
  const out = [];
  for (const k of Object.keys(m))
    if (m[k] !== undefined && !form.some(([key]) => key === k))
      throw new Error(`no hardware ID says \`${k}\``);
  for (const [key, prefix, digits, needs] of form) {
    if (m[key] === undefined) continue;
    if (needs !== undefined && m[needs] === undefined)
      throw new Error(`\`${key}\` without \`${needs}\``);
    out.push(prefix + hex(m[key], digits));
  }
  if (!out.length) throw new Error("a match of everything");
  return out.join("&").replaceAll("&+", ""); // (+: goes on what's before)
}

/** A match (hw/device.ts Match) as Windows writes it, and a key for its name. */
function hardwareId(m) {
  if ("acpi" in m) return [`ACPI\\${word(m.acpi)}`, m.acpi];
  if ("compatible" in m) {
    const c = word(m.compatible);
    return [c.includes(",") ? `"OF\\${c}"` : `OF\\${c}`, c];
  }
  if ("pci" in m) {
    const id = parts(m.pci, [
      ["vendor", "VEN_", 4],
      ["device", "DEV_", 4, "vendor"],
      ["classCode", "CC_", 2],
      ["subclass", "+", 2, "classCode"],
      ["progIf", "+", 2, "subclass"],
    ]);
    return [`PCI\\${id}`, /^VEN_....&DEV_(....)$/.exec(id)?.[1] ?? id];
  }
  const id = parts(m.usb, [
    ["vendor", "VID_", 4],
    ["product", "PID_", 4, "vendor"],
    ["class", "CLASS_", 2],
    ["subclass", "SUBCLASS_", 2, "class"],
    ["protocol", "PROT_", 2, "subclass"],
  ]);
  return [`USB\\${id}`, id];
}

/** A string of [Strings]. */
function quoted(s) {
  if (typeof s !== "string" || !s || /["%\p{Cc}]/u.test(s))
    throw new Error(`can't be a string of an .inf: ${JSON.stringify(s)}`);
  return `"${s}"`;
}

/** A name: a section's, a string's, a device's. */
function word(s) {
  if (typeof s !== "string" || !/^[\w.,:+@-]+$/.test(s))
    throw new Error(`can't be a name in an .inf: ${JSON.stringify(s)}`);
  return s;
}

function infOf(id, drivers, { abi, sha256 }) {
  const { about } = drivers[0];
  if (about === undefined) throw new Error("its driver has no `about`");
  const name = path.basename(id);
  const strings = new Map([
    ["TSOS", "TypeScriptOS"],
    ["Mfg", about.manufacturer],
  ]);
  const models = [];
  const sections = [];
  for (const d of drivers) {
    if (d.accepts !== undefined)
      throw new Error(`${d.name}: a library's driver has no \`accepts\``);
    const a = d.about ?? about;
    if (a.manufacturer !== about.manufacturer || a.class !== about.class)
      throw new Error("its drivers' manufacturers or classes differ");
    if (!d.matches.length) throw new Error(`${d.name}: matches nothing`);
    if (/^(version|manufacturer|models|strings)$/i.test(d.name))
      throw new Error(`${d.name}: a section of another meaning`);
    for (const m of d.matches) {
      const [hardware, short] = hardwareId(m);
      const key = `${d.name}.${short.replace(/[^\w.]/g, "_")}`;
      const title = m.name ?? a.title;
      if ((strings.get(key) ?? title) !== title)
        throw new Error(`two names for ${key}`);
      strings.set(key, title);
      models.push(`%${word(key)}%=${word(d.name)}, ${hardware}`);
    }
    sections.push(`[${word(d.name)}]
Driver=${d.name}
ServiceBinary=${word(name)}.sys
Module=${id}
Sha256=${sha256}
`);
  }
  return `; ${about.title}. Made by the build from src/${id}.ts.
[Version]
Signature="$TypeScriptOS$"
Class=${word(about.class)}
Provider=%TSOS%
Abi=${abi}

[Manufacturer]
%Mfg%=Models

[Models]
${models.join("\n")}

${sections.join("\n")}
[Strings]
${[...strings].map(([k, v]) => `${k}=${quoted(v)}`).join("\n")}
`;
}

async function inf(dir, abiFile, js, arch) {
  const files = new Set();
  for (const id of libraryEntries(arch)) {
    const file = path.join(dir, path.basename(id));
    const library = fs.readFileSync(`${file}.sys`);
    const sha256 = crypto.createHash("sha256").update(library).digest("hex");
    const drivers = await driversOf(id, js, arch);
    let text;
    try {
      text = infOf(id, drivers, { abi: abiOf(abiFile), sha256 });
    } catch (e) {
      throw new Error(`${id}'s .inf: ${e.message}`);
    }
    writeIfChanged(`${file}.inf`, text);
    for (const ext of [".sys", ".sys.debug", ".inf"])
      files.add(path.basename(id) + ext);
  }
  for (const f of fs.readdirSync(dir))
    if (!files.has(f)) fs.rmSync(path.join(dir, f));
}

const [command, ...args] = process.argv.slice(2);
await { abi, exports: exportsOf, inf }[command](...args);
