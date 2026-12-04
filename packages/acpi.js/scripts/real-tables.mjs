// Runs real machines' tables on acpi.js and on uACPI, and says where they
// differ: the namespace once it's loaded and initialised (every name, and
// what type of object it is), and what each device's identifying and
// resource objects (_STA, _HID, _CRS, _PRT, ...) evaluate to.
//
//   node scripts/real-tables.mjs [--filter RE] [--jobs N] [--verbose]
//
// The tables are linuxhw/ACPI's acpidumps (CC BY 4.0), at the commit below,
// fetched into test/real/corpus/ (dumps only). uACPI's side is
// scripts/real-tables/dump.c, built against uACPI at the commit
// test/uacpi/ was made from; what it says of a machine is kept in
// test/real/uacpi/, made again when dump.c, or the tables it's given, change.
//
// The dumps are of Linux's /sys/firmware/acpi/tables: the tables, but not
// where they were, nor the RSDP or the XSDT. They're put in memory as
// firmware would put them (layout()), with an XSDT that lists them in the
// dump's order (the SSDTs' is the firmware's: sysfs numbers them so). Both
// are given the same hardware: physical memory that's zero but for the
// tables, I/O ports and PCI configuration spaces that are zero, all of
// which keep what's written; a clock that moves a millisecond each time
// it's read; While loops that time out after a second; no handlers for
// the other address spaces (EmbeddedControl, ...).
//
// What's printed is each machine whose namespace or values differ, and how
// many differences there are of each kind. Some are what the two do
// differently by design, and have kinds of their own (compare() says why):
// "extra (uACPI dropped a table)", "value (uACPI dropped a table)",
// "a name in a package", "value (uACPI refused a type)" and "value (of an
// Alias, which uACPI doesn't resolve)". Any other kind
// ("missing", "extra", "type", "value", "threw") is worth looking into.
//
// Needs git and a C compiler (cc, or $CC).
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BUFFER,
  DEVICE,
  INTEGER,
  Interpreter,
  PACKAGE,
  REFERENCE,
  REF_NAMED,
  STRING,
  UNINIT,
  initialize,
  walk,
} from "../dist/index.js";

const CORPUS_COMMIT = "d6d30c6ef6f45506567f25a302c64f009d8f5f4e";
const UACPI_COMMIT = "c0edecef62bcac6ce3f783540099190bafadadda";
const here = dirname(fileURLToPath(import.meta.url));
const real = join(here, "..", "test", "real");
const corpus = join(real, "corpus");
const oracle = join(real, "uacpi");
const build = join(real, "build");
const dumper = join(build, "dump");
const dumpSource = join(here, "real-tables", "dump.c");

const { values: opts } = parseArgs({
  options: {
    filter: { type: "string" },
    jobs: { type: "string", default: String(cpus().length) },
    verbose: { type: "boolean" },
  },
});

/** The objects of each device that are compared, as dump.c has them. */
const METHODS = [
  "_STA",
  "_HID",
  "_CID",
  "_UID",
  "_ADR",
  "_BBN",
  "_SEG",
  "_CRS",
  "_PRS",
  "_PRT",
  "_DDN",
  "_STR",
  "_HRV",
  "_CLS",
];
/** Physical memory that can be reached: below 1 TiB, as dump.c has it. */
const PHYS_LIMIT = 2 ** 40;
const PAGE = 4096;

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });

function fetchCorpus() {
  if (existsSync(join(corpus, ".git"))) return;
  mkdirSync(real, { recursive: true });
  run("git", [
    "clone",
    "--quiet",
    "--filter=blob:none",
    "--no-checkout",
    "https://github.com/linuxhw/ACPI.git",
    corpus,
  ]);
  run("git", ["sparse-checkout", "set", "--no-cone", "*.bin"], corpus);
  run("git", ["checkout", "--quiet", CORPUS_COMMIT], corpus);
}

function buildDumper() {
  const repo = join(build, "uACPI");
  if (
    existsSync(dumper) &&
    statSync(dumper).mtimeMs > statSync(dumpSource).mtimeMs
  ) {
    return;
  }
  mkdirSync(build, { recursive: true });
  if (!existsSync(repo)) {
    run("git", ["clone", "--quiet", "https://github.com/uACPI/uACPI", repo]);
  }
  run("git", ["checkout", "--quiet", UACPI_COMMIT], repo);
  const cc = process.env.CC ?? "cc";
  const sources = readdirSync(join(repo, "source"))
    .filter((f) => f.endsWith(".c"))
    .map((f) => join(repo, "source", f));
  run(cc, [
    "-O2",
    "-g",
    "-std=gnu17",
    "-D_GNU_SOURCE",
    "-I",
    join(repo, "include"),
    ...sources,
    dumpSource,
    "-o",
    dumper,
  ]);
}

/** An acpidump's tables, as layout() puts them. */
function parseDump(text) {
  const tables = [];
  let bytes = null;
  for (const line of text.split("\n")) {
    if (/^\S{4} @ 0x[0-9A-Fa-f]+/.test(line)) {
      bytes = [];
      tables.push(bytes);
      continue;
    }
    const row = /^\s+[0-9A-Fa-f]+: ((?:[0-9A-Fa-f]{2} ){1,16})/.exec(line);
    if (row !== null && bytes !== null) {
      for (const b of row[1].trim().split(" ")) bytes.push(parseInt(b, 16));
    }
  }
  return layout(
    tables.filter((t) => t.length >= 36).map((t) => new Uint8Array(t)),
  );
}

/** Where layout() puts the RSDP, as BIOSes do: below 1 MiB. */
const RSDP_AT = 0xe0000;
/** Where layout() puts the tables, one after another. */
const TABLES_AT = 0x1000000;

/**
 * `tables` in memory, with an RSDP (revision 2) and an XSDT that leads to
 * all of them but the DSDT and the FACS, which the FADT points to:
 * `memory`, each with the address it's at; and `installed`, those the RSDP
 * leads to, as acpi.js's load() and the host's findTable() take them, the
 * DSDT first. The tables firmware loads itself (dynamic SSDTs, dumped too)
 * are listed as the rest are: what they'd have made is made.
 */
function layout(tables) {
  const sig = (b) => text(b, 0, 4);
  const at = [];
  let next = TABLES_AT;
  const place = (bytes) => {
    const t = { address: next, bytes };
    next += (bytes.length + 15) & ~15;
    at.push(t);
    return t;
  };
  const listed = [];
  let dsdt = null;
  let facs = null;
  for (const b of tables) {
    const t = place(b.slice());
    if (sig(b) === "DSDT") dsdt ??= t;
    else if (sig(b) === "FACS") {
      facs ??= t;
      // The global lock, free, as firmware leaves it at boot: some dumps
      // were taken while somebody had it (pending and owned).
      if (t.bytes.length >= 20) setUint(t.bytes, 16, 4, 0);
    } else listed.push(t);
  }
  const fadt = listed.find((t) => sig(t.bytes) === "FACP");
  if (fadt !== undefined) {
    const f = fadt.bytes;
    const put = (offset, size, v) => {
      if (offset + size <= f.length) setUint(f, offset, size, v);
    };
    put(36, 4, facs?.address ?? 0);
    put(40, 4, dsdt?.address ?? 0);
    put(132, 8, 0); // X_FIRMWARE_CTRL
    put(140, 8, 0); // X_DSDT
    checksum(f, 9, f.length);
  }
  const xsdt = new Uint8Array(36 + 8 * listed.length);
  xsdt.set([..."XSDT"].map((c) => c.charCodeAt(0)));
  setUint(xsdt, 4, 4, xsdt.length);
  xsdt[8] = 1;
  xsdt.set(
    [..."JSOS  "].map((c) => c.charCodeAt(0)),
    10,
  );
  listed.forEach((t, i) => setUint(xsdt, 36 + 8 * i, 8, t.address));
  checksum(xsdt, 9, xsdt.length);
  const x = place(xsdt);
  const rsdp = new Uint8Array(36);
  rsdp.set([..."RSD PTR JSOS  "].map((c) => c.charCodeAt(0)));
  rsdp[15] = 2;
  setUint(rsdp, 20, 4, 36);
  setUint(rsdp, 24, 8, x.address);
  checksum(rsdp, 8, 20);
  checksum(rsdp, 32, 36);
  at.push({ address: RSDP_AT, bytes: rsdp });
  const installed = [dsdt, ...listed]
    .filter((t) => t !== null)
    .map((t) => ({
      signature: sig(t.bytes),
      oemId: text(t.bytes, 10, 6),
      oemTableId: text(t.bytes, 16, 8),
      address: t.address,
      bytes: t.bytes,
    }));
  return { memory: at, installed };
}

function setUint(b, offset, size, v) {
  for (let i = 0; i < size; i++)
    b[offset + i] = Math.floor(v / 2 ** (8 * i)) & 0xff;
}

/** Sets the checksum byte at `at` so that `b`'s bytes up to `end` add up to 0. */
function checksum(b, at, end) {
  b[at] = 0;
  let sum = 0;
  for (let i = 0; i < end; i++) sum += b[i];
  b[at] = -sum & 0xff;
}

/** dump.c's IMAGE of layout()'s memory. */
function image({ memory }) {
  const parts = [];
  for (const t of memory) {
    const head = new DataView(new ArrayBuffer(12));
    head.setUint32(0, t.address % 2 ** 32, true);
    head.setUint32(4, Math.floor(t.address / 2 ** 32), true);
    head.setUint32(8, t.bytes.length, true);
    parts.push(new Uint8Array(head.buffer), t.bytes);
  }
  return Buffer.concat(parts);
}

/** The machine's hardware, as dump.c has it, with layout()'s tables in memory. */
function host({ memory, installed }, log) {
  const pages = new Map();
  const page = (a) => {
    if (a < 0 || a >= PHYS_LIMIT)
      throw new Error(`memory at ${a} is out of reach`);
    const n = Math.floor(a / PAGE);
    let p = pages.get(n);
    if (p === undefined) pages.set(n, (p = new Uint8Array(PAGE)));
    return p;
  };
  const poke = (a, b) => {
    page(a)[a % PAGE] = b;
  };
  const peek = (a) => page(a)[a % PAGE];
  for (const t of memory) t.bytes.forEach((b, i) => poke(t.address + i, b));
  const ports = new Uint8Array(0x10000);
  const pci = new Map();
  const config = (a) => {
    if (a.segment !== 0) throw new Error(`no PCI segment ${a.segment}`);
    const key = (a.bus << 8) | (a.device << 3) | a.fn;
    let c = pci.get(key);
    if (c === undefined) pci.set(key, (c = new Uint8Array(4096)));
    return c;
  };
  const read = (get, w) => {
    let v = 0;
    for (let i = 0; i < w / 8; i++) v += get(i) * 2 ** (8 * i);
    return v;
  };
  const write = (set, w, v) => {
    for (let i = 0; i < w / 8; i++) set(i, Math.floor(v / 2 ** (8 * i)) & 0xff);
  };
  const port = (p, w) => {
    if (p + w / 8 > ports.length) throw new Error(`no I/O port ${p}`);
    return p;
  };
  let clock = 0;
  return {
    now: () => (clock += 1),
    sleep: (ms) => (clock += ms),
    stall: (us) => (clock += us / 1000),
    log: (m) => log.push(m),
    readMemory: (a, w) => read((i) => peek(a + i), w),
    writeMemory: (a, w, v) => write((i, b) => poke(a + i, b), w, v),
    readIo: (p, w) => read((i) => ports[port(p, w) + i], w),
    writeIo: (p, w, v) => write((i, b) => (ports[port(p, w) + i] = b), w, v),
    readPciConfig: (a, o, w) => read((i) => config(a)[o + i], w),
    writePciConfig: (a, o, w, v) =>
      write((i, b) => (config(a)[o + i] = b), w, v),
    findTable(signature, oemId, oemTableId) {
      for (const t of installed) {
        if (
          t.signature === signature &&
          (oemId === "" || t.oemId === oemId) &&
          (oemTableId === "" || t.oemTableId === oemTableId)
        ) {
          return t;
        }
      }
      return null;
    },
  };
}

const text = (b, at, n) =>
  String.fromCharCode(...b.subarray(at, at + n)).replace(/\0+$/, "");
/** A value as dump.c writes one. */
function value(aml, o) {
  switch (o.type) {
    case INTEGER:
      return { i: hex(o.v) };
    case STRING:
      if (o.scope !== undefined && o.scope !== null) {
        const n = aml.find(o.s, o.scope);
        return { n: n === null ? o.s : n.path() };
      }
      // Up to a NUL, as dump.c has a String (uACPI's are C strings).
      return { s: o.s.split("\0")[0] };
    case BUFFER:
      return { b: Buffer.from(o.data).toString("hex") };
    case PACKAGE:
      return { p: o.items.map((x) => value(aml, x)) };
    case REFERENCE:
      if (o.kind === REF_NAMED) return { n: o.node.path() };
      return { t: REFERENCE };
    default:
      return { t: o.type };
  }
}

/** A U64 in hex, as dump.c's %llx has it. */
function hex(v) {
  return v.hi === 0
    ? v.lo.toString(16)
    : v.hi.toString(16) + v.lo.toString(16).padStart(8, "0");
}

/** What acpi.js makes of a machine, as dump.c says what uACPI makes of it. */
function acpijs(tables, devices) {
  const log = [];
  const aml = new Interpreter(host(tables, log));
  aml.loopTimeoutMs = 1000;
  const [dsdt, ...rest] = tables.installed;
  if (dsdt?.signature !== "DSDT") throw new Error("no DSDT");
  aml.load(dsdt);
  // As uACPI's uacpi_namespace_load() loads them.
  for (const t of rest) {
    if (t.signature === "SSDT" || t.signature === "PSDT") aml.load(t);
  }
  const loadErrors = aml.loadErrors;
  initialize(aml);
  const nodes = new Map();
  const aliases = new Set();
  walk(aml.root, (n) => {
    if (n !== aml.root) nodes.set(n.path(), n.obj.type);
    if (n.aliasOf !== null) aliases.add(n.path());
    return true;
  });
  const out = [];
  for (const d of devices) {
    const r = { path: d.path };
    const n = aml.find(d.path);
    if (n === null || n.obj.type !== DEVICE) {
      out.push(r);
      continue;
    }
    for (const m of METHODS) {
      const c = n.child(m);
      if (c === undefined) continue;
      try {
        const v = aml.call(c, []);
        // Nothing returned: dump.c's null.
        r[m] =
          v.type === UNINIT
            ? null
            : v.type === REFERENCE && v.kind === REF_NAMED
              ? value(aml, aml.value(v.node))
              : value(aml, v);
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        r[m] = { error: e.message };
      }
    }
    out.push(r);
  }
  return { loadErrors, nodes, aliases, devices: out, log };
}

/** Runs dump.c on each machine that has no answer of uACPI's yet, `jobs` at a time. */
async function runOracle(machines, jobs) {
  // What dump.c said holds while neither it nor the image it was given
  // has changed.
  const built = statSync(dumper).mtimeMs;
  const todo = machines.filter((m) => {
    const out = join(oracle, m.id + ".json");
    const img = join(oracle, m.id + ".img");
    m.image = image(parseDump(readFileSync(m.file, "latin1")));
    return (
      !existsSync(out) ||
      statSync(out).mtimeMs < built ||
      !existsSync(img) ||
      !readFileSync(img).equals(m.image)
    );
  });
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < todo.length) {
      const m = todo[next++];
      const img = join(oracle, m.id + ".img");
      mkdirSync(dirname(img), { recursive: true });
      writeFileSync(img, m.image);
      const result = await new Promise((resolve) => {
        const p = spawn(dumper, [img], { stdio: ["ignore", "pipe", "pipe"] });
        const out = [];
        const err = [];
        p.stdout.on("data", (b) => out.push(b));
        p.stderr.on("data", (b) => err.push(b));
        const timer = setTimeout(() => p.kill("SIGKILL"), 120_000);
        p.on("close", (status, signal) => {
          clearTimeout(timer);
          resolve({
            status,
            signal,
            stdout: Buffer.concat(out).toString(),
            stderr: Buffer.concat(err).toString(),
          });
        });
      });
      writeFileSync(
        join(oracle, m.id + ".json"),
        result.status === 0
          ? result.stdout
          : JSON.stringify({
              failed: result.signal ?? result.status,
              stderr: result.stderr.slice(-4000),
            }),
      );
      writeFileSync(join(oracle, m.id + ".log"), result.stderr);
      done++;
      if (done % 50 === 0) console.error(`uACPI: ${done}/${todo.length}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Where in two values (as dump.c writes them) they first differ: [where, one, the other]. */
function firstDifference(a, b, at) {
  if (a?.p !== undefined && b?.p !== undefined) {
    for (let i = 0; i < Math.max(a.p.length, b.p.length); i++) {
      if (!same(a.p[i], b.p[i]))
        return firstDifference(a.p[i], b.p[i], `${at}[${i}]`);
    }
  }
  return [at, a, b];
}

/** What kind of difference there is between two values: see the top. */
function valueKind(want, got, dropped, alias) {
  // A path through an Alias is what it's an alias of, in acpi.js as in
  // ACPICA (\MYPC._HID, where \MYPC is a Gigabyte's alias of \_SB.PC00);
  // uACPI finds only the alias's own children, which it has none of.
  if (alias && want === undefined) {
    return "value (of an Alias, which uACPI doesn't resolve)";
  }
  // uACPI resolves a name in a package when it's used; acpi.js when the
  // package is made, if it's there then (as ACPICA does), which is what
  // firmware meant where a later table adds a name that's nearer (a Sony's
  // PEG0.LNKD, a field, beside \_SB.LNKD, the link). And dump.c can't
  // always tell which scope a name was relative to.
  if (want?.n !== undefined && got?.n !== undefined) {
    return "a name in a package";
  }
  if (dropped && (want === undefined || want.error !== undefined)) {
    return "value (uACPI dropped a table)";
  }
  // uACPI is stricter about operands' types than the spec, which converts
  // them (LEqual of a Buffer and an Integer: a PowerEdge's _BBN).
  if (want?.error === "incompatible AML object type") {
    return "value (uACPI refused a type)";
  }
  return "value";
}

function compare(m) {
  const want = JSON.parse(readFileSync(join(oracle, m.id + ".json"), "utf8"));
  if (want.failed !== undefined)
    return { skipped: `uACPI failed: ${want.failed}` };
  if (want.load !== "no error") return { skipped: `uACPI: load ${want.load}` };
  const tables = parseDump(readFileSync(m.file, "latin1"));
  let got;
  try {
    got = acpijs(tables, want.devices);
  } catch (e) {
    return { diffs: [{ kind: "threw", what: String(e?.stack ?? e) }] };
  }
  const diffs = [];
  // uACPI gives a table up at an error that isn't about a name, where
  // acpi.js skips what the error was in and goes on (TODO.md): what acpi.js
  // has that it hasn't, and what fails for want of it, is from the rest of
  // such a table.
  const dropped = /failed to load/.test(
    readFileSync(join(oracle, m.id + ".log"), "utf8"),
  );
  const theirs = new Map(want.nodes);
  // uACPI's predefined scopes are Uninitialized objects; acpi.js's are
  // Devices, as ACPICA's \_SB_ and \_TZ_ are: only ObjectType tells.
  for (const s of ["\\_GPE", "\\_PR_", "\\_SB_", "\\_SI_", "\\_TZ_"]) {
    if (theirs.get(s) === 0) theirs.set(s, DEVICE);
  }
  for (const [path, type] of theirs) {
    const t = got.nodes.get(path);
    if (t === undefined) diffs.push({ kind: "missing", path, type });
    else if (t !== type) diffs.push({ kind: "type", path, want: type, got: t });
  }
  for (const [path, type] of got.nodes) {
    if (!theirs.has(path)) {
      diffs.push({
        kind: dropped ? "extra (uACPI dropped a table)" : "extra",
        path,
        type,
      });
    }
  }
  for (let i = 0; i < want.devices.length; i++) {
    const w = want.devices[i];
    const g = got.devices[i];
    const alias = got.aliases.has(w.path);
    for (const k of METHODS) {
      if (w[k] === undefined && g[k] === undefined) continue;
      const we = w[k]?.error !== undefined;
      const ge = g[k]?.error !== undefined;
      if (we && ge) continue;
      if (!same(w[k], g[k])) {
        const [at, want, got] = firstDifference(w[k], g[k], "");
        diffs.push({
          kind: valueKind(want, got, dropped, alias),
          path: `${w.path}.${k}${at}`,
          want,
          got,
        });
      }
    }
  }
  return { diffs, log: got.log, loadErrors: got.loadErrors };
}

fetchCorpus();
buildDumper();
const filter = opts.filter ? new RegExp(opts.filter) : null;
const machines = [];
const find = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) find(p);
    else if (e.name.endsWith(".bin")) {
      const id = relative(corpus, p).replace(/\.bin$/, "");
      if (filter === null || filter.test(id)) machines.push({ id, file: p });
    }
  }
};
find(corpus);
machines.sort((a, b) => (a.id < b.id ? -1 : 1));
await runOracle(machines, Number(opts.jobs));

const kinds = new Map();
let differ = 0;
let skipped = 0;
for (const m of machines) {
  const r = compare(m);
  if (r.skipped !== undefined) {
    skipped++;
    if (opts.verbose) console.log(`${m.id}: skipped (${r.skipped})`);
    continue;
  }
  if (r.diffs.length === 0) continue;
  differ++;
  for (const d of r.diffs) {
    const k = d.kind.startsWith("value")
      ? `${d.kind} of ${/\.(_\w{3})/.exec(d.path.slice(-12))?.[1]}`
      : d.kind;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  console.log(`${m.id}: ${r.diffs.length} differences`);
  for (const d of opts.verbose ? r.diffs : r.diffs.slice(0, 5)) {
    console.log("  " + JSON.stringify(d).slice(0, 400));
  }
  if (opts.verbose) {
    for (const l of r.log ?? []) console.log("  acpi.js: " + l);
  }
}
console.log(
  `${machines.length} machines: ${machines.length - differ - skipped} the same, ${differ} different, ${skipped} skipped`,
);
for (const [k, n] of [...kinds].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${n}`);
}
