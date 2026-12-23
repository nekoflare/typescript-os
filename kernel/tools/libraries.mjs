// What the kernel and its libraries (libraries.json; tools/modules.mjs) need
// to know of each other, for kernel/GNUmakefile:
//
//   node tools/libraries.mjs abi OUT ARCH FILE...
//     OUT.S: `jsos_abi`, a string that's another whenever the code compiled
//     for the one may not fit the other: a hash of FILEs (the compiler, the
//     runtime's headers, the flags, the interfaces of the kernel's modules
//     that libraries call, what it has of DLLs' modules). In the kernel a
//     symbol, and in each library, assembled with -DJSOS_LIBRARY, its
//     section .jsos_abi.
//   node tools/libraries.mjs exports OUT.S EXPORTS.LIST MODULES LATE.C LIBRARY...
//     The kernel's symbols that libraries may use: records of a name, an
//     address (or an offset from the thread pointer) and which of those it
//     is, sorted by name, in the section jsos_exports. That's what the
//     libraries use, and besides, so that an edit of one seldom has the
//     kernel linked again: all the runtime has for compiled code, all
//     intrinsics, what the kernel's modules that a library imports export
//     (EXPORTS.LIST, by modules.mjs, and the interfaces, MODULES/ID.jsi), and
//     what LATE.C has (compiler/src/late.ts).
//   node tools/libraries.mjs seal FILE
//     Puts a sum at the end of a DLL (loader/seal.ts reads it).
//   node tools/libraries.mjs inf OUT_DIR ABI.S JS_DIR ARCH
//     OUT_DIR/NAME.inf for each NAME.sys there: what the library is and what
//     devices its drivers are for (kernel/src/loader/inf.ts reads it). It's
//     made of what the library's entry gives serveDrivers (the drivers'
//     `name`, `matches` and `about`: hw/device.ts; drivers.mjs). Removes
//     what's of no library any more.
//
// Files are only written when they change.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { mangle } from "../../compiler/src/cbuild.ts";
import { BUILTIN_GLOBALS, INTRINSICS } from "../../compiler/src/codegen.ts";
import { areUsb, listedDrivers, servedBy } from "./drivers.mjs";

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

/** What the runtime's headers declare for compiled code, and what else a C compiler makes calls of: weak, as a kernel may not have it all. */
function runtimeSymbols() {
  const dir = "runtime/src/";
  const compiled = fs.readFileSync(dir + "compiled.h", "utf8");
  const headers = [...compiled.matchAll(/^#include "(\w+\.h)"/gm)].map(
    ([, f]) => fs.readFileSync(dir + f, "utf8"),
  );
  const functions = [compiled, ...headers].flatMap((text) =>
    [
      ...text.matchAll(
        /^(?!static|typedef|#|\s)[\w \t]*[ *](js(?:os)?_\w+)\([^;{]*\)[^;{]*;/gm,
      ),
    ].map(([, name]) => name),
  );
  const variables = [compiled, ...headers].flatMap((text) =>
    [...text.matchAll(/^extern JSOS_AGENT \w+ \*?([\w\s,]+);/gm)].flatMap(
      ([, names]) => names.split(",").map((n) => n.trim()),
    ),
  );
  return {
    functions: [
      ...functions,
      ...[...INTRINSICS.keys()].map((name) => `jsos_intrinsic_${name}`),
      ...["ceil", "floor", "trunc", "roundeven", "sqrt"],
      ...["memcpy", "memmove", "memset", "memcmp"],
    ],
    variables: [
      ...variables,
      ...[...BUILTIN_GLOBALS].map((name) => `jsos_global_${name}`),
    ],
  };
}

function exportsOf(out, list, modules, late, ...libraries) {
  /** Name -> whether it's thread-local, and whether the kernel may not have it. */
  const wanted = new Map();
  const has = (name, tls = false, weak = false) =>
    wanted.set(name, { tls, weak });
  const runtime = runtimeSymbols();
  for (const name of runtime.functions) has(name, false, true);
  for (const name of runtime.variables) has(name, true);
  for (const line of fs
    .readFileSync(list, "utf8")
    .split("\n")
    .filter(Boolean)) {
    const [id, ...names] = line.split(" ");
    has(mangle("jsinit", id));
    for (const name of names) has(mangle("jsx", id, name), true);
    const functions = fs.readFileSync(path.join(modules, `${id}.jsi`), "utf8");
    for (const f of functions.split("\n").filter(Boolean))
      has(mangle("jsf", id, f.split("\t")[1]));
  }
  const ours = fs.readFileSync(late, "utf8");
  for (const [, name] of ours.matchAll(/^struct jsos_late (\w+)/gm)) has(name);
  for (const [, name] of ours.matchAll(/^_Thread_local jsval (\w+)/gm))
    has(name, true);
  for (const file of libraries) {
    for (const s of symbols(file)) {
      // String literals are weak: the loader finds the kernel's by contents.
      if (s.section !== 0) {
        if (s.binding === STB_WEAK && !s.name.startsWith("jsstr_"))
          throw new Error(`${file}: ${s.name} is weak: is it the kernel's?`);
        continue;
      }
      // (What's there already stays as it is: the file only changes for what's new.)
      if (s.name && !wanted.has(s.name)) has(s.name, s.type === STT_TLS);
    }
  }
  let text = "";
  let strings = "";
  [...wanted.keys()].sort().forEach((name, i) => {
    const { tls, weak } = wanted.get(name);
    if (weak) text += `    .weak ${name}\n`;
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

// ----------------------------------------------------------------- seal

function seal(file) {
  const b = fs.readFileSync(file);
  const padded = Buffer.concat([b, Buffer.alloc(-b.length & 3)]);
  const words = new Int32Array(new Uint8Array(padded).buffer);
  let sum = 0x811c9dc5 | 0;
  for (const w of words) sum = Math.imul(sum ^ w, 0x01000193);
  const end = Buffer.from("JSOSSUM1????");
  end.writeInt32LE(sum, 8);
  fs.writeFileSync(file, Buffer.concat([padded, end]));
}

// ------------------------------------------------------------------ inf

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

function infOf(name, main, drivers, { abi, sha256 }) {
  const { about } = drivers[0];
  if (about === undefined) throw new Error("its driver has no `about`");
  const agent = areUsb(drivers) ? "usb" : null;
  const strings = new Map([["TSOS", "TypeScriptOS"]]);
  const define = (key, text) => {
    if ((strings.get(key) ?? text) !== text)
      throw new Error(`two names for ${key}`);
    strings.set(key, text);
    return `%${word(key)}%`;
  };
  /** By manufacturer: the lines of its section of models. */
  const models = new Map();
  const sections = [];
  for (const d of drivers) {
    const a = d.about ?? about;
    if (!d.matches.length) throw new Error(`${d.name}: matches nothing`);
    if (/^(version|manufacturer|models(\.\d+)?|strings)$/i.test(d.name))
      throw new Error(`${d.name}: a section of another meaning`);
    if (!models.has(a.manufacturer)) models.set(a.manufacturer, []);
    for (const m of d.matches) {
      const [hardware, short] = hardwareId(m);
      // (Those without a name of their own are called what the driver is.)
      const title =
        m.name !== undefined
          ? define(`${d.name}.${short.replace(/[^\w.]/g, "_")}`, m.name)
          : define(d.name, a.title);
      models
        .get(a.manufacturer)
        .push(`${title}=${word(d.name)}, ${hardware}\n`);
    }
    sections.push(`[${word(d.name)}]
Driver=${d.name}
ServiceBinary=${word(name)}.sys
Module=${main}
Sha256=${sha256}
${a.firmware?.length ? `Firmware=${a.firmware.map(word).join(", ")}\n` : ""}${agent !== null ? `Agent=${agent}\n` : ""}${a.class !== about.class ? `Class=${word(a.class)}\n` : ""}`);
  }
  const makers = [...models].map(([manufacturer, lines], i) => ({
    name: define(i ? `Mfg.${i + 1}` : "Mfg", manufacturer),
    section: i ? `Models.${i + 1}` : "Models",
    lines,
  }));
  return `; ${about.title}. Made by the build from ${main}.ts.
[Version]
Signature="$TypeScriptOS$"
Class=${word(about.class)}
Provider=%TSOS%
Abi=${abi}

[Manufacturer]
${makers.map((m) => `${m.name}=${m.section}\n`).join("")}
${makers.map((m) => `[${m.section}]\n${m.lines.join("")}\n`).join("")}
${sections.join("\n")}
[Strings]
${[...strings].map(([k, v]) => `${k}=${quoted(v)}`).join("\n")}
`;
}

async function inf(dir, abiFile, js, arch) {
  const files = new Set();
  for (const { name, main } of listedDrivers(arch).filter((d) => d.file)) {
    const file = path.join(dir, name);
    const library = fs.readFileSync(`${file}.sys`);
    const sha256 = crypto.createHash("sha256").update(library).digest("hex");
    const drivers = await servedBy(main, js, arch);
    let text;
    try {
      text = infOf(name, main, drivers, { abi: abiOf(abiFile), sha256 });
    } catch (e) {
      throw new Error(`${name}'s .inf: ${e.message}`);
    }
    writeIfChanged(`${file}.inf`, text);
    for (const ext of [".sys", ".sys.debug", ".inf"]) files.add(name + ext);
  }
  for (const f of fs.readdirSync(dir))
    if (!files.has(f)) fs.rmSync(path.join(dir, f));
}

const [command, ...args] = process.argv.slice(2);
await { abi, exports: exportsOf, seal, inf }[command](...args);
