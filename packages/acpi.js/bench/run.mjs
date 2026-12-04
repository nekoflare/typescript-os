// Benchmarks of acpi.js on the host (node): workloads of one kind each
// (bench/asl/, a \MAIN that does a fixed amount of it), and what a kernel
// does at boot with a laptop-sized DSDT (bench/aml/platform.aml): loading
// it, _STA and _INI, enumerating its devices, decoding their _CRS, _DSM.
// The tables are made by scripts/bench-tables.mjs.
//
//   node bench/run.mjs [--filter RE] [--time MS] [--rounds N]
//                      [--json FILE] [--compare FILE] [--uacpi]
//
// Each case is warmed up, then timed in batches of calls long enough for the
// clock (samples are per call), --time in all. The cases take turns, a share
// of it each in each of --rounds rounds: a machine that's slower for a while
// slows them all a little rather than one a lot.
//
// Printed: the median; its spread (half the range of the rounds' medians, as
// a share of it: how far another run's could be); the fastest sample; what a
// call allocates; and garbage collections per call. V8's young generation
// has a fixed size here (the runner starts node again with it, if it
// wasn't), so how often it collects depends on the case alone, not on what
// ran before; and it's large enough that a call rarely spans a collection,
// so what a call allocates is how much more of the heap is used after it.
//
// --json writes the results. --compare says how each case's median moved
// against such a file, and whether that's past both runs' spreads, and how
// what a call allocates did (which hardly varies: more than 1% counts).
//
// --uacpi runs uACPI's side too (bench/uacpi/build/uacpi-bench, which
// scripts/bench-uacpi.mjs builds), after acpi.js's, with the same --time,
// --rounds and --filter (a POSIX extended regular expression there), and
// puts its median and what a call allocates (the bytes malloc gave) beside
// acpi.js's. The two run one after the other, not in turns, so a machine
// that's slower for a while favours one of them: the spreads say how much.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import v8 from "node:v8";
import {
  BUFFER,
  Buffer,
  DEVICE,
  Interpreter,
  Package,
  decodeResources,
  deviceStatus,
  evaluate,
  evaluateNode,
  hardwareId,
  initialize,
  integer,
  walk,
} from "../dist/index.js";

const NODE_FLAGS = ["--min-semi-space-size=64", "--max-semi-space-size=64"];
if (!NODE_FLAGS.every((f) => process.execArgv.includes(f))) {
  const { status } = spawnSync(
    process.execPath,
    [
      ...NODE_FLAGS,
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  process.exit(status ?? 1);
}

const { values: opts } = parseArgs({
  options: {
    filter: { type: "string" },
    time: { type: "string", default: "2000" },
    rounds: { type: "string", default: "5" },
    json: { type: "string" },
    compare: { type: "string" },
    uacpi: { type: "boolean" },
  },
});
const TIME_MS = Number(opts.time);
const ROUNDS = Number(opts.rounds);
const WARMUP_MS = Math.min(300, TIME_MS / 4);
/** A batch of calls takes at least this long, so the clock's grain doesn't count. */
const BATCH_MS = 2;
/** A round's samples of a case: at least this many. */
const MIN_SAMPLES = 3;

// The host: memory that's a byte array (the tables' regions are below 3 MiB),
// no I/O ports. GNVS (at 2 MiB) says OSYS is 2015's, and enables three PCI
// devices of every four.
const GNVS = 0x200000;
/** As many as scripts/bench-tables.mjs puts in the DSDT. */
const PCI_DEVICES = 160;

function host(log) {
  const mem = new Uint8Array(0x300000);
  mem[GNVS] = 0xdf;
  mem[GNVS + 1] = 0x07;
  for (let i = 0; i < PCI_DEVICES; i++) mem[GNVS + 0x10 + i] = i % 4 ? 1 : 0;
  return {
    now: () => performance.now(),
    log: (m) => log.push(m),
    readMemory(a, w) {
      let v = 0;
      for (let i = 0; i < w / 8; i++) v |= mem[a + i] << (8 * i);
      return v >>> 0;
    },
    writeMemory(a, w, v) {
      for (let i = 0; i < w / 8; i++) mem[a + i] = (v >>> (8 * i)) & 0xff;
    },
  };
}

function tableOf(name) {
  const bytes = new Uint8Array(
    readFileSync(new URL(`./aml/${name}.aml`, import.meta.url)),
  );
  const text = (at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
  return {
    signature: text(0, 4),
    oemId: text(10, 6),
    oemTableId: text(16, 8),
    address: 0,
    bytes,
  };
}

/** A fresh interpreter with `table` loaded; it throws if anything went wrong. */
function loaded(table) {
  const log = [];
  const aml = new Interpreter(host(log));
  aml.load(table);
  if (aml.loadErrors !== 0) {
    throw new Error(`${table.oemTableId}: ${log.join("\n")}`);
  }
  return { aml, log };
}

function devices(aml) {
  const out = [];
  walk(aml.root, (n) => {
    if (n.obj.type === DEVICE) out.push(n);
    return true;
  });
  return out;
}

/** ToUUID's bytes (the first three fields little-endian). */
function uuid(s) {
  const h = s.replace(/-/g, "");
  const b = (i) => parseInt(h.slice(2 * i, 2 * i + 2), 16);
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  return new Uint8Array(order.map(b));
}

// A case's setup() makes what its run() uses (the call that's timed) and
// isn't timed itself; run() returns what's checked to be non-null.
const workload = (name, what) => ({
  name,
  what,
  setup() {
    const { aml, log } = loaded(tableOf(name));
    return { log, run: () => evaluate(aml, "\\MAIN") };
  },
});

const platform = tableOf("platform");
const cases = [
  workload("arith", "5000 rounds of +, *, ^, <<, &, |, >>, Divide, %, ++"),
  workload("calls", "FIB (14), then 1000 calls, half of them Serialized"),
  workload(
    "strings",
    "500 rounds of Concatenate, ToHexString, Mid, ToString, compares",
  ),
  workload(
    "buffers",
    "Index stores and buffer fields of every size, 300 rounds",
  ),
  workload(
    "packages",
    "Index, DerefOf and Match on packages, VarPackage, a _PRT",
  ),
  workload(
    "fields",
    "300 rounds of SystemMemory, IndexField and BankField fields",
  ),
  workload("names", "500 stores, calls and lookups by long and searched names"),
  {
    name: "platform: load",
    what: `the ${platform.bytes.length >> 10} KiB DSDT, into a new interpreter`,
    setup: () => ({ run: () => loaded(platform).aml }),
  },
  {
    name: "platform: load + initialize",
    what: "and then _INI and every device's _STA (and _INI)",
    setup: () => ({
      run() {
        const { aml, log } = loaded(platform);
        const r = initialize(aml);
        if (r.errors !== 0) throw new Error(log.join("\n"));
        return aml;
      },
    }),
  },
  {
    name: "platform: enumerate",
    what: "every device's _HID, _ADR, _STA and _CRS, as the kernel's enumerate does",
    setup() {
      const { aml, log } = loaded(platform);
      initialize(aml);
      const nodes = devices(aml);
      return {
        log,
        run() {
          let n = 0;
          for (const d of nodes) {
            const hid = d.child("_HID");
            if (hid !== undefined) {
              n += hardwareId(evaluateNode(aml, hid)).length;
            }
            const adr = d.child("_ADR");
            if (adr !== undefined) n += evaluateNode(aml, adr) === null ? 0 : 1;
            if ((deviceStatus(aml, d) & 1) === 0) continue;
            const crs = d.child("_CRS");
            const v = crs === undefined ? null : evaluateNode(aml, crs);
            if (v !== null && v.type === BUFFER) {
              n += decodeResources(v.data).length;
            }
          }
          return n;
        },
      };
    },
  },
  {
    name: "platform: decode _CRS",
    what: "decodeResources of every device's _CRS, evaluated beforehand",
    setup() {
      const { aml } = loaded(platform);
      const templates = [];
      for (const d of devices(aml)) {
        const crs = d.child("_CRS");
        const v = crs === undefined ? null : evaluateNode(aml, crs);
        if (v !== null && v.type === BUFFER) templates.push(v.data);
      }
      return {
        run() {
          let n = 0;
          for (const t of templates) n += decodeResources(t).length;
          return n;
        },
      };
    },
  },
  {
    name: "platform: _DSM",
    what: "every PCI device's _DSM, function 1 (Serialized, a Switch, ToUUID)",
    setup() {
      const { aml, log } = loaded(platform);
      const dsms = devices(aml)
        .map((d) => d.child("_DSM"))
        .filter((m) => m !== undefined);
      const args = [
        new Buffer(uuid("e5c937d0-3553-4d7a-9117-ea4d19c3434d")),
        integer(0),
        integer(1),
        new Package([]),
      ];
      return {
        log,
        run() {
          let n = 0;
          for (const m of dsms) {
            n += evaluateNode(aml, m, args) === null ? 0 : 1;
          }
          if (n !== dsms.length) throw new Error(log.join("\n"));
          return n;
        },
      };
    },
  },
];

// GCs, as node reports them: after the fact, once a timer has run (not by
// the next setImmediate). The measurement asks for those that started
// while it ran.
const gcs = [];
new PerformanceObserver((list) => gcs.push(...list.getEntries())).observe({
  entryTypes: ["gc"],
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Sets a case up and warms it up: what measure() takes. */
function prepare(c) {
  const { run, log = [] } = c.setup();
  const check = () => {
    if (run() == null) throw new Error(`${c.name}: failed\n${log.join("\n")}`);
  };
  check();
  for (const t0 = performance.now(); performance.now() - t0 < WARMUP_MS;) {
    check();
  }
  if (log.length !== 0) throw new Error(`${c.name}: ${log.join("\n")}`);
  // What a call allocates: the median of a few calls' (a call that a GC
  // fell in the middle of looks smaller, or negative).
  const used = () =>
    v8.getHeapSpaceStatistics().reduce((t, sp) => t + sp.space_used_size, 0);
  const allocs = [];
  for (let i = 0; i < 7; i++) {
    const before = used();
    run();
    allocs.push(used() - before);
  }
  let batch = 1;
  for (;;) {
    const t0 = performance.now();
    for (let i = 0; i < batch; i++) run();
    if (performance.now() - t0 >= BATCH_MS) break;
    batch *= 2;
  }
  return { case: c, run, batch, alloc: median(allocs), rounds: [], gcs: [] };
}

/** One round of a prepared case: its samples, and the GCs while they ran. */
async function measure(p, ms) {
  await settle();
  gcs.length = 0;
  const samples = [];
  const start = performance.now();
  while (performance.now() - start < ms || samples.length < MIN_SAMPLES) {
    const t0 = performance.now();
    for (let i = 0; i < p.batch; i++) p.run();
    samples.push((performance.now() - t0) / p.batch);
  }
  const end = performance.now();
  await settle();
  p.rounds.push(samples);
  p.gcs.push(...gcs.filter((g) => g.startTime >= start && g.startTime < end));
}

const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

function result(p) {
  const all = p.rounds.flat();
  const m = median(all);
  const medians = p.rounds.map(median);
  const calls = all.length * p.batch;
  return {
    median: m,
    spread: (Math.max(...medians) - Math.min(...medians)) / 2 / m,
    min: Math.min(...all),
    rounds: medians,
    calls,
    bytesPerCall: p.alloc,
    gcPerCall: p.gcs.length / calls,
    gcMsPerCall: p.gcs.reduce((t, g) => t + g.duration, 0) / calls,
  };
}

function bytes(n) {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(2)} MiB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KiB`;
  return `${Math.max(0, n)} B`;
}

function time(ms) {
  if (ms >= 1) return `${ms.toFixed(2)} ms`;
  if (ms >= 1e-3) return `${(ms * 1e3).toFixed(1)} µs`;
  return `${(ms * 1e6).toFixed(0)} ns`;
}

const base = opts.compare
  ? JSON.parse(readFileSync(opts.compare, "utf8"))
  : null;
const filter = opts.filter ? new RegExp(opts.filter) : null;
const chosen = cases.filter((c) => filter === null || filter.test(c.name));
const UACPI = fileURLToPath(
  new URL("./uacpi/build/uacpi-bench", import.meta.url),
);
if (opts.uacpi && !existsSync(UACPI)) {
  console.error(`${UACPI} isn't built: node scripts/bench-uacpi.mjs`);
  process.exit(1);
}
const prepared = chosen.map((c) => {
  console.error(`${c.name}: ${c.what}`);
  return prepare(c);
});
for (let round = 0; round < ROUNDS; round++) {
  for (const p of prepared) await measure(p, TIME_MS / ROUNDS);
}

/** uACPI's results by case, from its side of the benchmarks, or null. */
function runUacpi() {
  if (!opts.uacpi) return null;
  const args = [
    fileURLToPath(new URL("./aml", import.meta.url)),
    "--time",
    String(TIME_MS),
    "--rounds",
    String(ROUNDS),
  ];
  if (opts.filter) args.push("--filter", opts.filter);
  const { status, stdout } = spawnSync(UACPI, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 1 << 24,
  });
  if (status !== 0) {
    console.error(`uacpi-bench failed (${status})`);
    process.exit(1);
  }
  return JSON.parse(stdout).cases;
}

const uacpi = runUacpi();
const results = {};
const rows = [];
for (const p of prepared) {
  const name = p.case.name;
  const r = result(p);
  results[name] = r;
  const row = [
    name,
    time(r.median),
    `±${(r.spread * 100).toFixed(1)}%`,
    time(r.min),
    bytes(r.bytesPerCall),
    r.gcPerCall.toFixed(r.gcPerCall < 0.1 ? 3 : 1),
    time(r.gcMsPerCall),
  ];
  const was = base?.cases?.[name];
  if (was !== undefined) {
    const delta = r.median / was.median - 1;
    // Past both runs' spreads, or it's within the noise.
    const noise = r.spread + was.spread;
    const sign = delta >= 0 ? "+" : "";
    const verdict =
      Math.abs(delta) <= noise ? "~" : delta < 0 ? "faster" : "slower";
    row.push(`${sign}${(delta * 100).toFixed(1)}% ${verdict}`);
    // V8's own bookkeeping moves it a little (a few hundred bytes in 100 KiB).
    const more = r.bytesPerCall - was.bytesPerCall;
    row.push(
      Math.abs(more) <= 0.01 * was.bytesPerCall
        ? "="
        : `${more > 0 ? "+" : "-"}${bytes(Math.abs(more))}`,
    );
  }
  const u = uacpi?.[name];
  if (u !== undefined) {
    row.push(
      time(u.median),
      `±${(u.spread * 100).toFixed(1)}%`,
      bytes(u.bytesPerCall),
      `${(r.median / u.median).toFixed(2)}×`,
    );
  } else if (uacpi !== null) {
    row.push("", "", "", "");
  }
  rows.push(row);
}

const header = [
  "case",
  "median",
  "spread",
  "min",
  "alloc/call",
  "GCs/call",
  "GC/call",
];
if (base !== null) header.push("vs. base", "alloc vs. base");
if (uacpi !== null) {
  header.push("uACPI", "spread", "alloc/call", "acpi.js/uACPI");
}
const widths = header.map((h, i) =>
  Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
);
const line = (r) =>
  r
    .map((s, i) => (i === 0 ? s.padEnd(widths[i]) : s.padStart(widths[i])))
    .join("  ");
console.log(
  `node ${process.version}, ${TIME_MS} ms a case in ${ROUNDS} rounds`,
);
console.log(line(header));
for (const r of rows) console.log(line(r));

if (opts.json) {
  writeFileSync(
    opts.json,
    JSON.stringify(
      {
        node: process.version,
        timeMs: TIME_MS,
        rounds: ROUNDS,
        cases: results,
        ...(uacpi === null ? {} : { uacpi }),
      },
      null,
      2,
    ) + "\n",
  );
}
