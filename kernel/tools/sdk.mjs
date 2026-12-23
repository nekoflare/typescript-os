// The driver SDK's interface (../packages/driver-sdk/): what's made of its two
// descriptions, abi.txt (what a driver's compiled code calls of the kernel) and
// api/N.d.ts (the module tsos:driver, as it is in interface N):
//
//   node tools/sdk.mjs [--check]
//     ../packages/driver-sdk/c/tsos-abi.h   the declarations, for drivers' C
//     runtime/src/sdk_table.h               the same, for the kernel's (sdk.c)
//     src/loader/sdk-names.ts               what tsos:driver exports, by interface
//     src/hw/sdk/builtins.ts                api/builtins.txt, for hide.ts
//   node tools/sdk.mjs symbols              abi.txt's names, "tsos_add", a line each
//   node tools/sdk.mjs defsym               a linker's arguments that make the
//                                           runtime's functions known by those names,
//                                           for a driver's code that's linked with
//                                           the runtime (tests)
//
// They're committed; --check says whether they're what it would make.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const kernel = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const sdk = path.join(kernel, "../packages/driver-sdk");
const MADE =
  "Made by kernel/tools/sdk.mjs of packages/driver-sdk/ (abi.txt, api/).";

/** abi.txt's lines: { since, whose, type, name, params, noreturn, pure }. */
export function readAbi() {
  const out = [];
  const text = fs.readFileSync(path.join(sdk, "abi.txt"), "utf8");
  text.split("\n").forEach((line, i) => {
    if (line === "" || line.startsWith("#")) return;
    const m = /^(\d+) (=|own|tls) ([!~]?)([\w ]+? \**)(\w+)(?:\((.*)\))?$/.exec(
      line,
    );
    if (m === null || (m[2] === "tls") !== (m[6] === undefined))
      throw new Error(`abi.txt:${i + 1}: what's this? ${line}`);
    out.push({
      since: Number(m[1]),
      whose: m[2],
      noreturn: m[3] === "!",
      pure: m[3] === "~",
      type: m[4],
      name: m[5],
      params: m[6],
    });
  });
  const names = new Set(out.map((l) => l.name));
  if (names.size !== out.length) throw new Error("abi.txt: a name twice");
  return out;
}

/** What tsos:driver exports in each interface: [names of 1, names of 2, ...]. */
export function readNames() {
  const out = [];
  for (let n = 1; ; n++) {
    const file = path.join(sdk, `api/${n}.d.ts`);
    if (!fs.existsSync(file)) break;
    const text = fs.readFileSync(file, "utf8");
    out.push(
      [...text.matchAll(/^ {2}export (?:function|const) (\w+)/gm)]
        .map((m) => m[1])
        .sort(),
    );
  }
  return out;
}

const declaration = (l, prefix) => `${l.type}${prefix}${l.name}(${l.params});`;

function forDrivers(abi) {
  let out = `// ${MADE}
// What a driver's code has of the kernel: abi.txt says what each promises.
// Those that came after interface TSOS_INTERFACE aren't here.
`;
  for (const n of [...new Set(abi.map((l) => l.since))].sort((a, b) => a - b)) {
    out += `\n#if TSOS_INTERFACE >= ${n}\n`;
    for (const l of abi) {
      if (l.since !== n) continue;
      if (l.whose === "tls") {
        out += `extern _Thread_local ${l.type}tsos_${l.name} __attribute__((tls_model("local-exec")));\n`;
        continue;
      }
      const how = [
        ...(l.noreturn ? ["noreturn"] : []),
        ...(l.pure ? ["const"] : []),
        ...(l.name === "try" ? ["returns_twice"] : []),
      ];
      if (how.length) out += `__attribute__((${how.join(", ")})) `;
      out += `${declaration(l, "tsos_")}\n`;
    }
    out += "#endif\n";
  }
  // What jsosc writes is the runtime's names, whoever it's for.
  out += "\n";
  for (const l of abi)
    if (l.whose !== "own") out += `#define jsos_${l.name} tsos_${l.name}\n`;
  return out;
}

function forKernel(abi) {
  const functions = abi
    .filter((l) => l.whose !== "tls")
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const theirs = (l) => (l.whose === "=" ? `jsos_${l.name}` : `tsos_${l.name}`);
  return `// ${MADE}
// Declared once more, so that a function whose declaration in the runtime's
// headers has changed doesn't compile: what abi.txt says is a promise.
${functions.map((l) => declaration(l, l.whose === "=" ? "jsos_" : "tsos_")).join("\n")}
${abi
  .filter((l) => l.whose === "tls")
  .map((l) => `extern JSOS_AGENT ${l.type}jsos_${l.name};`)
  .join("\n")}

// By name (strcmp's order), F(name, function); and variables, V(name, variable).
#define JSOS_SDK_FUNCTIONS(F) \\
${functions.map((l) => `  F("${l.name}", ${theirs(l)})`).join(" \\\n")}
#define JSOS_SDK_VARIABLES(V) \\
${abi
  .filter((l) => l.whose === "tls")
  .map((l) => `  V("${l.name}", jsos_${l.name})`)
  .join(" \\\n")}
`;
}

const forLoader = (names) => `// ${MADE}

/** What tsos:driver exports, by the number of the interface: NAMES[n] is what's in n. */
export const NAMES: readonly (readonly string[])[] = [
  [],
${names.map((l) => `  [\n${l.map((n) => `    ${JSON.stringify(n)},\n`).join("")}  ],\n`).join("")}];
/** The newest interface this kernel has: it has those before it, too. */
export const NEWEST = ${names.length};
`;

/** api/builtins.txt's lines. */
export const readBuiltins = () =>
  fs
    .readFileSync(path.join(sdk, "api/builtins.txt"), "utf8")
    .split("\n")
    .filter((l) => /^\d/.test(l));

const forHiding = (lines) => `// ${MADE}

/** The built-ins that a driver has: the interface each came with, an object, its properties. */
export const BUILTINS: readonly string[] = [
${lines.map((l) => `  ${JSON.stringify(l)},`).join("\n")}
];
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const abi = readAbi();
  const [command] = process.argv.slice(2);
  if (command === "symbols")
    console.log(abi.map((l) => `tsos_${l.name}`).join("\n"));
  else if (command === "defsym")
    console.log(
      abi
        .filter((l) => l.whose === "=")
        .map((l) => `-Wl,--defsym=tsos_${l.name}=jsos_${l.name}`)
        .join("\n"),
    );
  else {
    const files = [
      [path.join(sdk, "c/tsos-abi.h"), forDrivers(abi)],
      [path.join(kernel, "runtime/src/sdk_table.h"), forKernel(abi)],
      [path.join(kernel, "src/loader/sdk-names.ts"), forLoader(readNames())],
      [path.join(kernel, "src/hw/sdk/builtins.ts"), forHiding(readBuiltins())],
    ];
    for (const [file, text] of files) {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text)
        continue;
      if (command === "--check") {
        console.error(
          `${file} isn't what abi.txt and api/ say: node tools/sdk.mjs`,
        );
        process.exitCode = 1;
      } else fs.writeFileSync(file, text);
    }
  }
}
