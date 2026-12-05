// Benchmarks of acpi.js on the host (node): workloads of one kind each
// (bench/asl/, a \MAIN that does a fixed amount of it), and what a kernel
// does at boot with a laptop-sized DSDT (bench/aml/platform.aml): loading
// it, _STA and _INI, enumerating its devices, decoding their _CRS, _DSM.
// The tables are made by scripts/bench-tables.mjs.
//
//   node bench/run.mjs [--filter RE] [--time MS] [--rounds N]
//                      [--json FILE] [--compare FILE] [--uacpi]
//                      [--uacpi-from FILE] [--jit]
//
// Each case is warmed up, then timed in batches of calls long enough for the
// clock (samples are per call), --time in all. The cases take turns, a share
// of it each in each of --rounds rounds: a machine that's slower for a while
// slows them all a little rather than one a lot.
//
// Printed: the median; its spread (half the range of the rounds' medians, as
// a share of it: how far another run's could be); the fastest sample; calls
// a second, and AML opcodes a call runs and a second (by the median); what
// a call allocates; and garbage collections per call. V8's young generation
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
// prints a table of the two side by side: calls and AML opcodes a second,
// what a call allocates (uACPI's: the bytes malloc gave), and how many
// times faster acpi.js is, by the medians (or a tie, within both
// spreads), with a score; on a terminal, who wins each is green and the
// other dimmed. Each counts opcodes its own way (uACPI's count has names,
// constants and targets too, 10 to 30% more for the same AML), so calls a
// second are what compare. The two run one after the other, not in turns,
// so a machine that's slower for a while favours one of them: the spreads
// say how much. --uacpi-from takes uACPI's side from a file --json wrote
// with --uacpi, instead of running it again.
//
// --jit sets the interpreters' jit.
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
    "uacpi-from": { type: "string" },
    jit: { type: "boolean" },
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

// One memory for every interpreter, as uACPI's side has it: made for each
// load, zeroing it was a fifth of what a load took.
const mem = new Uint8Array(0x300000);
mem[GNVS] = 0xdf;
mem[GNVS + 1] = 0x07;
for (let i = 0; i < PCI_DEVICES; i++) mem[GNVS + 0x10 + i] = i % 4 ? 1 : 0;

function host(log) {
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
  aml.jit = opts.jit === true;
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
// isn't timed itself; run() returns what's checked to be non-null. The
// AML opcodes a call runs are counted on the interpreter setup() gives
// (`aml`), or else on the one run() returns, if it returns one.
const workload = (name, what) => ({
  name,
  what,
  setup() {
    const { aml, log } = loaded(tableOf(name));
    return { aml, log, run: () => evaluate(aml, "\\MAIN") };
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
        aml,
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
        aml,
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
  const { aml, run, log = [] } = c.setup();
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
  let ops;
  if (aml !== undefined) {
    const before = aml.ops;
    run();
    ops = aml.ops - before;
  } else {
    const r = run();
    ops = r instanceof Interpreter ? r.ops : 0;
  }
  return {
    case: c,
    run,
    batch,
    alloc: median(allocs),
    ops,
    rounds: [],
    gcs: [],
  };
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
    callsPerSecond: 1000 / m,
    opsPerCall: p.ops,
    opsPerSecond: (p.ops * 1000) / m,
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
  const from = opts["uacpi-from"];
  if (from !== undefined) {
    const saved = JSON.parse(readFileSync(from, "utf8")).uacpi;
    if (saved === undefined) {
      console.error(`${from} has no results of uACPI's`);
      process.exit(1);
    }
    return saved;
  }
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

/** A rate: 1.23 M/s, 456.7 k/s, 89.0 /s; "-" for none. */
function rate(n) {
  if (!(n > 0)) return "-";
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} M/s`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} k/s`;
  return `${n.toFixed(1)} /s`;
}

// Colors, on a terminal that has them (and not with NO_COLOR set).
const COLOR =
  process.stdout.isTTY &&
  process.stdout.hasColors() &&
  process.env.NO_COLOR === undefined;
const paint = (codes) => (s) => (COLOR ? `\x1b[${codes}m${s}\x1b[0m` : s);
const green = paint("1;32");
const red = paint("31");
const yellow = paint("33");
const bold = paint("1");
const dim = paint("2");
/** How wide `s` is on the screen: its colors take no room. */
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
const padStart = (s, n) => " ".repeat(Math.max(0, n - visible(s))) + s;
const padEnd = (s, n) => s + " ".repeat(Math.max(0, n - visible(s)));

/**
 * acpi.js against uACPI, a case a row, boxed: in each, who's faster (by the
 * medians, past both spreads, or it's a tie) in green and the other dimmed,
 * the same for what a call allocates (less wins), then the score.
 */
function showVersus(cases) {
  const score = { acpi: 0, uacpi: 0, tie: 0 };
  const rows = cases.map(({ name, r, u }) => {
    const x = u.median / r.median;
    const tie = Math.abs(x - 1) <= r.spread + u.spread;
    const won = tie ? "tie" : x > 1 ? "acpi" : "uacpi";
    score[won]++;
    const pair = (a, b, aWins, tied) =>
      tied
        ? [yellow(a), yellow(b)]
        : aWins
          ? [green(a), dim(b)]
          : [dim(a), green(b)];
    const [rc, uc] = pair(
      rate(1000 / r.median),
      rate(1000 / u.median),
      won === "acpi",
      tie,
    );
    const less = r.bytesPerCall <= u.bytesPerCall;
    const [ra, ua] = pair(
      bytes(r.bytesPerCall),
      bytes(u.bytesPerCall),
      less,
      false,
    );
    const winner =
      won === "tie"
        ? yellow("tie")
        : won === "acpi"
          ? green(`acpi.js ${x.toFixed(2)}×`)
          : red(`uACPI ${(1 / x).toFixed(2)}×`);
    return [
      bold(name),
      rc,
      uc,
      rate(r.opsPerSecond),
      rate((u.opcodesPerCall * 1000) / u.median),
      ra,
      ua,
      winner,
    ];
  });
  const header = [
    "case",
    "acpi.js calls/s",
    "uACPI calls/s",
    "acpi.js ops/s",
    "uACPI ops/s",
    "acpi.js alloc",
    "uACPI alloc",
    "faster",
  ].map(bold);
  const widths = header.map((h, i) =>
    Math.max(visible(h), ...rows.map((r) => visible(r[i]))),
  );
  const rule = (l, m, r) =>
    dim(l + widths.map((w) => "─".repeat(w + 2)).join(m) + r);
  const line = (cells) =>
    dim("│") +
    cells
      .map(
        (c, i) =>
          ` ${i === 0 ? padEnd(c, widths[i]) : padStart(c, widths[i])} `,
      )
      .join(dim("│")) +
    dim("│");
  console.log(bold("acpi.js against uACPI (-O2), the same cases"));
  console.log(rule("┌", "┬", "┐"));
  console.log(line(header));
  console.log(rule("├", "┼", "┤"));
  for (const r of rows) console.log(line(r));
  console.log(rule("└", "┴", "┘"));
  const ties = score.tie ? `, ${yellow(`${score.tie} tied`)}` : "";
  console.log(
    `${bold("Score:")} ${green(`acpi.js ${score.acpi}`)}, ${score.uacpi ? red(`uACPI ${score.uacpi}`) : `uACPI ${score.uacpi}`}${ties}` +
      dim(
        "  (faster: by the medians, a tie within both spreads; ops/s are each one's own count, uACPI's with names, constants and targets in it)",
      ),
  );
}

/** Prints a table: the first column to the left, the rest to the right. */
function table(header, rows) {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const line = (r) =>
    r
      .map((s, i) => (i === 0 ? s.padEnd(widths[i]) : s.padStart(widths[i])))
      .join("  ");
  console.log(line(header));
  for (const r of rows) console.log(line(r));
}

const results = {};
const rows = [];
const versus = [];
for (const p of prepared) {
  const name = p.case.name;
  const r = result(p);
  results[name] = r;
  const row = [
    name,
    time(r.median),
    `±${(r.spread * 100).toFixed(1)}%`,
    time(r.min),
    rate(r.callsPerSecond),
    r.opsPerCall ? String(r.opsPerCall) : "-",
    rate(r.opsPerSecond),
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
  rows.push(row);
  const u = uacpi?.[name];
  if (u !== undefined) {
    versus.push({ name, r, u });
  }
}

const header = [
  "case",
  "median",
  "spread",
  "min",
  "calls/s",
  "ops/call",
  "ops/s",
  "alloc/call",
  "GCs/call",
  "GC/call",
];
if (base !== null) header.push("vs. base", "alloc vs. base");
console.log(
  `acpi.js on node ${process.version}, ${TIME_MS} ms a case in ${ROUNDS} rounds`,
);
table(header, rows);
if (uacpi !== null) {
  console.log();
  showVersus(versus);
}

if (opts.json) {
  writeFileSync(
    opts.json,
    JSON.stringify(
      {
        node: process.version,
        timeMs: TIME_MS,
        rounds: ROUNDS,
        ...(opts.jit ? { jit: true } : {}),
        cases: results,
        ...(uacpi === null ? {} : { uacpi }),
      },
      null,
      2,
    ) + "\n",
  );
}
