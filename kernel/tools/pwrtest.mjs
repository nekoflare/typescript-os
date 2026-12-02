// The power graph's planner (src/hw/pwr/) on the host, against a simulated
// SoC: a provider that carries steps out on a model of the hardware, and
// checks every state on the way with rules of its own (not the planner's):
// no clock faster than both before and after, rails at what running clocks
// need, supplies on and high enough, nothing anybody uses stopping or
// glitching unless they said they can take it, every contract's inputs and
// gates as it says when its step is done. Then what everybody wants has to
// be so at the end. Some cases whose plans (or refusals) are printed, then
// random wants from several users.
//
//   node tools/pwrtest.mjs [SEED] [ROUNDS]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const seed = Number(process.argv[2] ?? 1);
const ROUNDS = Number(process.argv[3] ?? 2000);

const out = path.join(os.tmpdir(), `jsos-pwrtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export { Power, PowerError } from "./src/hw/pwr/pwr"; export { contract } from "./src/hw/pwr/model";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
});
const { Power, contract } = await import(out);
fs.unlinkSync(out);

let failures = 0;
function fail(msg) {
  failures++;
  console.log(`FAIL: ${msg}`);
}

// ---------------------------------------------------------------- the SoC

const MHz = 1e6;
const cxSteps = (...l) => ({
  rail: "cx",
  steps: l.map(([maxHz, value]) => ({ maxHz, value })),
});
const branch = (name, parent, more = {}) => ({
  kind: "clock",
  name,
  parents: [parent],
  gate: {
    on: contract({ inputs: "running", us: 1 }),
    off: contract({ inputs: "running", us: 1 }),
  },
  followParent: true,
  ...more,
});
const divs = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 16];
const DESCS = [
  { kind: "clock", name: "xo", hz: 19.2 * MHz },
  {
    kind: "clock",
    name: "pll0",
    parents: ["xo"],
    hz: 600 * MHz,
    gate: { on: contract({ inputs: "running", us: 50 }), off: contract() },
    needs: [cxSteps([615 * MHz, 1])],
  },
  { kind: "clock", name: "pll0_even", parents: ["pll0"], fixedDiv: 2 },
  {
    kind: "clock",
    name: "pll1",
    parents: ["xo"],
    hz: {
      min: 300 * MHz,
      max: 1200 * MHz,
      step: 19.2 * MHz,
      set: contract({ self: "off", us: 20 }),
    },
    gate: { on: contract({ inputs: "running", us: 50 }), off: contract() },
    needs: [cxSteps([600 * MHz, 1], [900 * MHz, 2], [1200 * MHz, 3])],
  },
  {
    // A glitch-free switch with a table, its inputs both running.
    kind: "clock",
    name: "rcg_a",
    parents: ["xo", "pll0", "pll0_even"],
    sel: contract(),
    div: { values: divs, set: contract() },
    atomic: contract({ inputs: "old-and-new", us: 2 }),
    table: [
      { hz: 19.2 * MHz, sel: 0, div: 1 },
      { hz: 50 * MHz, sel: 2, div: 6 },
      { hz: 75 * MHz, sel: 2, div: 4 },
      { hz: 100 * MHz, sel: 1, div: 6 },
      { hz: 120 * MHz, sel: 1, div: 5 },
      { hz: 150 * MHz, sel: 1, div: 4 },
      { hz: 200 * MHz, sel: 1, div: 3 },
      { hz: 7.3728 * MHz, sel: 2, div: 1, m: 384, n: 15625 },
    ],
    needs: [cxSteps([75 * MHz, 1], [120 * MHz, 2], [200 * MHz, 3])],
  },
  branch("br_a", "rcg_a"),
  branch("br_a2", "rcg_a"),
  // A mux and divider that glitch, written apart.
  {
    kind: "clock",
    name: "mux_b",
    parents: ["xo", "pll1"],
    sel: contract({ inputs: "old-and-new", output: "glitch" }),
    followParent: true,
  },
  {
    kind: "clock",
    name: "div_b",
    parents: ["mux_b"],
    div: {
      values: [1, 2, 3, 4, 5, 6, 7, 8],
      set: contract({ output: "glitch" }),
    },
    followParent: true,
  },
  branch("br_b", "div_b", { domain: "gd_b" }),
  {
    kind: "clock",
    name: "rcg_c",
    parents: ["xo", "pll0_even", "pll1"],
    sel: contract(),
    div: { values: divs, set: contract() },
    atomic: contract({ inputs: "old-and-new", us: 2 }),
    needs: [cxSteps([100 * MHz, 1], [200 * MHz, 2], [400 * MHz, 3])],
  },
  branch("br_c", "rcg_c"),
  branch("br_ahb", "xo", { followParent: false }),
  {
    kind: "rail",
    name: "cx",
    unit: "level",
    values: [0, 1, 2, 3, 4, 5],
    critical: true,
  },
  {
    kind: "rail",
    name: "s1",
    unit: "uV",
    values: [{ min: 1.2e6, max: 2.2e6, step: 8000 }],
    min: 1.6e6,
    max: 2.04e6,
    ramp: 10,
  },
  {
    kind: "rail",
    name: "l1",
    unit: "uV",
    values: [{ min: 1.2e6, max: 1.9e6, step: 8000 }],
    min: 1.2e6,
    max: 1.8e6,
    supply: "s1",
    headroom: 200000,
    enableUs: 100,
  },
  { kind: "rail", name: "l2", unit: "uV", values: [1.8e6, 2.8e6, 3.0e6] },
  { kind: "domain", name: "gd_b", supply: "l1", during: ["br_ahb"], us: 10 },
  { kind: "reset", name: "rst_b", during: ["br_b"] },
];
const byName = new Map(DESCS.map((d) => [d.name, d]));

function initial(d) {
  if (d.kind === "clock")
    return {
      on: false,
      sel: 0,
      div: 1,
      m: 1,
      n: 1,
      hz: typeof d.hz === "object" ? 600 * MHz : 0,
    };
  if (d.kind === "rail")
    return {
      on: d.name === "cx",
      value: d.name === "cx" ? 0 : d.unit === "uV" ? (d.min ?? 1.2e6) : 0,
      load: 0,
    };
  if (d.kind === "domain") return { on: false };
  return { asserted: true };
}

// ---------------------------------------------------------------- the simulation

class Sim {
  constructor(tweak = (_name, c) => c) {
    this.hw = new Map();
    this.trace = [];
    this.wantsNow = [];
    this.failOn = null;
    this.quiesced = new Set();
    this.excused = new Set();
    this.startFails = new Set();
    this.notices = [];
    this.power = new Power();
    this.provider = {
      name: "sim",
      apply: (node, from, to) => this.apply(node, from, to),
    };
    for (const d of DESCS) {
      const c = tweak(d.name, initial(d));
      this.hw.set(d.name, { ...c });
      this.power.add(this.provider, d, { ...c });
    }
  }
  parent(name, hw = this.hw) {
    const d = byName.get(name);
    if (!d.parents) return null;
    return d.parents[d.sel ? hw.get(name).sel : 0] ?? null;
  }
  runs(name, hw = this.hw) {
    const d = byName.get(name);
    const c = hw.get(name);
    if (d.gate && !c.on) return false;
    if (d.domain && !hw.get(d.domain).on) return false;
    if (!d.parents) return true;
    const p = this.parent(name, hw);
    return p !== null && this.runs(p, hw);
  }
  rate(name, hw = this.hw) {
    const d = byName.get(name);
    const c = hw.get(name);
    let base =
      typeof d.hz === "number"
        ? d.hz
        : d.hz
          ? c.hz
          : this.rate(this.parent(name, hw), hw);
    return (((base * c.m) / c.n / c.div) * (d.mult ?? 1)) / (d.fixedDiv ?? 1);
  }
  below(name, hw, out = []) {
    out.push(name);
    for (const d of DESCS)
      if (
        d.kind === "clock" &&
        d.parents?.includes(name) &&
        this.parent(d.name, hw) === name
      )
        this.below(d.name, hw, out);
    return out;
  }
  /** Who uses each node: from everybody's wants, before and after. */
  usersOf(name) {
    const out = [];
    for (const w of this.wantsNow)
      if (w.node === name && w.want.on) out.push(w);
    return out;
  }
  apply(node, from, to) {
    const name = node.name;
    if (this.failOn === name) throw new Error("it didn't lock");
    const d = byName.get(name);
    const hw = this.hw;
    const cur = hw.get(name);
    for (const k of Object.keys(cur))
      if (cur[k] !== from[k])
        fail(
          `${this.label}: ${name}.${k} is ${cur[k]}, the step thought ${from[k]}`,
        );
    const changed = Object.keys(to).filter((k) => to[k] !== from[k]);
    // The contract, from what's changed.
    let c = contract();
    if (d.kind === "clock") {
      const cfg = changed.filter((k) => k !== "on");
      if (cfg.length && changed.includes("on"))
        fail(`${this.label}: ${name}: a gate and configuration in one step`);
      if (cfg.length && d.atomic) c = d.atomic;
      else if (
        cfg.length > 1 &&
        !(cfg.length === 2 && cfg.includes("m") && cfg.includes("n"))
      )
        fail(`${this.label}: ${name}: ${cfg} in one step`);
      else if (cfg[0] === "sel") c = d.sel;
      else if (cfg[0] === "div") c = d.div.set;
      else if (cfg[0] === "hz") c = d.hz.set;
      else if (cfg[0] === "m" || cfg[0] === "n") c = d.frac ?? contract();
      else if (changed.includes("on")) c = to.on ? d.gate.on : d.gate.off;
      const after = new Map(hw);
      after.set(name, { ...to });
      const p0 = this.parent(name, hw);
      const p1 = this.parent(name, after);
      if (c.inputs === "running" && !this.runs(p1, hw))
        fail(`${this.label}: ${name} changed with ${p1} stopped`);
      if (
        c.inputs === "old-and-new" &&
        (!this.runs(p0, hw) || !this.runs(p1, hw))
      )
        fail(
          `${this.label}: ${name} switched ${p0} → ${p1} without both running`,
        );
      if (c.inputs === "stopped" && (this.runs(p0, hw) || this.runs(p1, hw)))
        fail(`${this.label}: ${name} changed with inputs running`);
      if (c.self === "off" && d.gate && cur.on)
        fail(`${this.label}: ${name} changed while on`);
      if (c.output !== "clean" && this.runs(name, hw)) {
        for (const b of this.below(name, hw))
          if (this.runs(b, hw))
            for (const u of this.usersOf(b)) {
              if (
                (c.output === "glitch" || c.output === "garbage") &&
                !this.takes(u, "glitch", this.quiesced)
              )
                fail(`${this.label}: ${b} glitched under ${u.user}`);
              if (c.output === "stop" && !this.takes(u, "stop", this.quiesced))
                fail(`${this.label}: ${b} stopped under ${u.user}`);
            }
      }
    }
    if (d.kind === "domain" || d.kind === "reset")
      for (const r of d.during ?? [])
        if (!this.runs(r, hw))
          fail(`${this.label}: ${name} changed without ${r} running`);
    hw.set(name, { ...to });
    this.trace.push({
      hw: new Map([...hw].map(([k, v]) => [k, { ...v }])),
      quiesced: new Set(this.quiesced),
    });
  }
  /** Checks a state on the way. */
  /** Whether a user takes a stop or glitch: it said so, or it's quiesced. */
  takes(u, what, quiesced) {
    return u.want.tolerate?.[what] || (u.want.quiesce && quiesced.has(u.user));
  }
  /** Asks and tells `u` as a driver would, keeping who's quiesced; `refuse` makes it say no. */
  watch(u) {
    u.quiesce = (changes) => {
      if (u.refuse) throw new Error("busy");
      if (this.quiesced.has(u.name))
        fail(`${this.label}: ${u.name} quiesced twice`);
      this.quiesced.add(u.name);
      this.notices.push(
        `${u.name} quiesce ${changes.map((c) => `${c.node} ${c.what}`).join(", ")}`,
      );
    };
    u.resume = (changes, aborted) => {
      if (!this.quiesced.delete(u.name))
        fail(`${this.label}: ${u.name} resumed, not quiesced`);
      this.notices.push(`${u.name} resume${aborted ? " (aborted)" : ""}`);
    };
  }
  check(hw, start, end, quiesced, prev) {
    for (const d of DESCS) {
      const k = d.name;
      if (d.kind === "clock") {
        const runs = this.runs(k, hw);
        if (runs) {
          const bound = Math.max(this.rate(k, start), this.rate(k, end));
          if (this.rate(k, hw) > bound * (1 + 1e-9))
            fail(
              `${this.label}: ${k} ran at ${this.rate(k, hw)}, above ${bound}`,
            );
          for (const n of [
            ...(d.needs ?? []),
            ...this.wantsNow
              .filter((w) => w.node === k && w.want.needs)
              .flatMap((w) => w.want.needs),
          ]) {
            const r = this.rate(k, hw);
            const step = n.steps.find((s) => r <= s.maxHz * (1 + 1e-12));
            if (!step)
              fail(`${this.label}: ${k} ran at ${r}, faster than its table`);
            else if (!hw.get(n.rail).on || hw.get(n.rail).value < step.value) {
              // A user's new needs of a clock already running aren't met at
              // the start: excused until they are, and not after.
              const key = `${k}:${n.rail}:${step.value}`;
              if (this.excused === null) this.startFails.add(key);
              else if (!this.excused.has(key))
                fail(
                  `${this.label}: ${k} at ${r} without ${n.rail} at ${step.value}`,
                );
            } else this.excused?.delete(`${k}:${n.rail}:${step.value}`);
          }
        }
        if (this.runs(k, start) && this.runs(k, end) && !runs)
          for (const u of this.usersOf(k))
            if (!this.takes(u, "stop", quiesced))
              fail(`${this.label}: ${k} stopped under ${u.user}`);
        // A rate that changes under a user that's to be quiesced, while it isn't.
        if (
          runs &&
          this.runs(k, prev) &&
          Math.abs(this.rate(k, hw) - this.rate(k, prev)) > 1e-6
        )
          for (const u of this.usersOf(k))
            if (u.want.quiesce && !quiesced.has(u.user))
              fail(
                `${this.label}: ${k}'s rate changed under ${u.user}, not quiesced`,
              );
      } else if (d.kind === "rail") {
        const c = hw.get(k);
        if (c.on && d.supply) {
          const s = hw.get(d.supply);
          if (!s.on || s.value < c.value + (d.headroom ?? 0) - 1e-6)
            fail(
              `${this.label}: ${k} at ${c.value} on ${d.supply} at ${s.on ? s.value : "off"}`,
            );
        }
        if (d.max !== undefined && c.value > d.max)
          fail(`${this.label}: ${k} at ${c.value}, above the board's ${d.max}`);
        // Above a user's maximum only if it was before (a new maximum), and no higher.
        for (const w of this.wantsNow)
          if (
            w.node === k &&
            w.want.max !== undefined &&
            c.value > w.want.max + 1e-6 &&
            c.value > start.get(k).value
          )
            fail(`${this.label}: ${k} above ${w.user}'s max`);
        if (start.get(k).on && end.get(k).on && !c.on)
          fail(`${this.label}: ${k} went off between`);
        if (prev.get(k).on && (!c.on || c.value !== prev.get(k).value))
          for (const u of this.usersOf(k))
            if (u.want.quiesce && !quiesced.has(u.user))
              fail(`${this.label}: ${k} changed under ${u.user}, not quiesced`);
      } else if (d.kind === "domain") {
        const c = hw.get(k);
        if (c.on && d.supply && !hw.get(d.supply).on)
          fail(`${this.label}: ${k} on without ${d.supply}`);
      }
    }
  }
  /** What everybody wants, flattened. */
  allWants() {
    const out = [];
    for (const u of this.power.graph.users)
      for (const [node, want] of u.wants)
        out.push({ user: u.name, node, want });
    return out;
  }
  /** Plans and carries out; returns the plan or refusal. */
  async do(user, wants, label) {
    this.label = label;
    const p = this.power.plan(user, wants);
    if (!p.ok) return p;
    const before = this.allWants();
    const start = new Map([...this.hw].map(([k, v]) => [k, { ...v }]));
    this.trace = [];
    // Who counts as a user while it's done: whoever wants a node running
    // before and after, as they want it now (a user's new wants hold from
    // when it asks).
    const after = before.filter(
      (w) => !(w.user === user.name && w.node in wants),
    );
    for (const [node, want] of Object.entries(wants))
      if (want !== null) after.push({ user: user.name, node, want });
    this.wantsNow = after.filter(
      (a) =>
        a.want.on &&
        before.some((w) => w.user === a.user && w.node === a.node && w.want.on),
    );
    await this.power.apply(p);
    const end = new Map([...this.hw].map(([k, v]) => [k, { ...v }]));
    this.excused = null;
    this.startFails = new Set();
    this.check(start, start, end, new Set(), start);
    this.excused = this.startFails;
    let prev = start;
    for (const { hw, quiesced } of this.trace) {
      this.check(hw, start, end, quiesced, prev);
      prev = hw;
    }
    if (this.quiesced.size)
      fail(`${label}: ${[...this.quiesced]} still quiesced`);
    this.wantsNow = after;
    this.final(label);
    return p;
  }
  /** What everybody wants is so. */
  final(label) {
    const hw = this.hw;
    for (const w of this.allWants()) {
      const d = byName.get(w.node);
      const k = w.node;
      if (d.kind === "clock") {
        if (w.want.on && !this.runs(k))
          fail(`${label}: ${w.user} wants ${k} running`);
        const r = this.rate(k);
        if (
          w.want.hz &&
          (r < w.want.hz.min * (1 - 1e-9) || r > w.want.hz.max * (1 + 1e-9))
        )
          fail(`${label}: ${k} at ${r}, not in ${w.user}'s range`);
      }
      if (d.kind === "rail" && w.want.on) {
        const c = hw.get(k);
        if (!c.on) fail(`${label}: ${w.user} wants ${k} on`);
        if (w.want.min !== undefined && c.value < w.want.min - 1e-6)
          fail(`${label}: ${k} below ${w.user}'s min`);
      }
      if (d.kind === "domain" && w.want.on && !hw.get(k).on)
        fail(`${label}: ${w.user} wants ${k} on`);
      if (d.kind === "reset" && hw.get(k).asserted !== w.want.asserted)
        fail(`${label}: ${k} isn't as ${w.user} wants`);
    }
    // Nothing runs that nobody wants (gates closed), but for the critical.
    for (const d of DESCS)
      if (d.kind === "clock" && d.gate && hw.get(d.name).on) {
        const wanted = (n) =>
          this.allWants().some((w) => w.node === n && w.want.on) ||
          DESCS.some(
            (c) =>
              c.kind === "clock" &&
              c.parents?.includes(n) &&
              this.parent(c.name) === n &&
              hw.get(c.name).on &&
              wanted(c.name),
          ) ||
          DESCS.some(
            (c) =>
              c.kind === "clock" &&
              !c.gate &&
              c.parents?.includes(n) &&
              this.parent(c.name) === n &&
              wanted(c.name),
          );
        if (!wanted(d.name))
          fail(`${label}: ${d.name} left on, and nobody wants it`);
      }
  }
}

function index(p, pred) {
  return p.steps.findIndex((s) => pred(s.what));
}

// ---------------------------------------------------------------- cases

const sim = new Sim();
const P = sim.power;
const uart = P.user("uart");
const spi = P.user("spi");
const cam = P.user("cam");
const show = (p) => console.log(P.explain(p) + "\n");

{
  // Up: cx before the rate, pll0 running before the switch.
  const p = await sim.do(
    uart,
    {
      br_a: { kind: "clock", on: true, hz: { min: 120 * MHz, max: 120 * MHz } },
    },
    "uart up",
  );
  show(p);
  if (!p.ok) fail("uart up refused");
  else {
    const cx = index(p, (w) => w.startsWith("cx:"));
    const rcg = index(p, (w) => w.startsWith("rcg_a:"));
    const pll = index(p, (w) => w.startsWith("pll0: on"));
    if (!(cx >= 0 && cx < rcg && pll < rcg))
      fail("uart up: cx and pll0 should come before rcg_a");
  }
}
{
  // Down: the rate first, then cx; pll0 off after the switch.
  const p = await sim.do(
    uart,
    {
      br_a: {
        kind: "clock",
        on: true,
        hz: { min: 19.2 * MHz, max: 19.2 * MHz },
      },
    },
    "uart down",
  );
  show(p);
  if (!p.ok) fail("uart down refused");
  else {
    const cx = index(p, (w) => w.startsWith("cx:"));
    const rcg = index(p, (w) => w.startsWith("rcg_a:"));
    const pll = index(p, (w) => w.startsWith("pll0: off"));
    if (!(rcg >= 0 && rcg < cx && rcg < pll))
      fail("uart down: rcg_a should come before cx and pll0");
  }
}
{
  // Another user of the same clock: one letting go doesn't stop it under the other.
  await sim.do(cam, { br_a: { kind: "clock", on: true } }, "cam on");
  const p = await sim.do(uart, { br_a: null }, "uart lets go");
  show(p);
  if (!sim.runs("br_a")) fail("br_a stopped though cam uses it");
  // Nor may a range of one's be taken from under the other.
  await sim.do(
    cam,
    {
      br_a: { kind: "clock", on: true, hz: { min: 19.2 * MHz, max: 50 * MHz } },
    },
    "cam range",
  );
  const r = P.plan(uart, {
    br_a: { kind: "clock", on: true, hz: { min: 100 * MHz, max: 200 * MHz } },
  });
  show(r);
  if (r.ok) fail("two users' ranges that don't meet should be refused");
  await sim.do(cam, { br_a: null }, "cam lets go");
}
{
  // Exact: the M/N entry.
  const p = await sim.do(
    uart,
    {
      br_a: {
        kind: "clock",
        on: true,
        hz: { min: 7.3728 * MHz, max: 7.3728 * MHz },
      },
    },
    "uart baud",
  );
  show(p);
  if (!p.ok) fail("uart baud refused");
  await sim.do(uart, { br_a: null }, "uart off");
}
{
  // Glitching mux and divider: running at xo, then from pll1, gated around.
  await sim.do(spi, { gd_b: { kind: "domain", on: true } }, "gd_b on");
  const want = (min, max, tolerate) => ({
    br_b: { kind: "clock", on: true, hz: { min, max }, tolerate },
    gd_b: { kind: "domain", on: true },
  });
  await sim.do(spi, want(19.2 * MHz, 19.2 * MHz, {}), "spi slow");
  const r = P.plan(spi, want(140 * MHz, 160 * MHz, {}));
  show(r);
  if (r.ok)
    fail("a glitching change under a user that can't stop should be refused");
  const p = await sim.do(
    spi,
    want(140 * MHz, 160 * MHz, { stop: true }),
    "spi fast",
  );
  show(p);
  if (!p.ok) fail("spi fast refused");
  else {
    const div = index(p, (w) => w.startsWith("div_b:"));
    const mux = index(p, (w) => w.startsWith("mux_b:"));
    if (!(div < mux))
      fail(
        "spi fast: the divider should go up before the mux switches to the faster input",
      );
  }
  // pll1 changes, which it can only do off.
  const q = await sim.do(
    spi,
    want(205 * MHz, 210 * MHz, { stop: true }),
    "spi faster",
  );
  show(q);
  if (!q.ok) fail("spi faster refused");
  else if (!q.steps.some((s) => s.what.startsWith("pll1: at")))
    fail("spi faster: pll1 should be changed");
  await sim.do(spi, { br_b: null, gd_b: null }, "spi off");
}
{
  // Rails: an LDO raises its supply first; a domain wants its clock while it changes.
  const p = await sim.do(
    cam,
    { l1: { kind: "rail", on: true, min: 1.8e6, max: 1.8e6, load: 10000 } },
    "l1 on",
  );
  show(p);
  if (!p.ok) fail("l1 on refused");
  else if (
    !(
      index(p, (w) => w.startsWith("s1:")) <
      index(p, (w) => w.startsWith("l1:") && w.includes("on"))
    )
  )
    fail("l1 on: s1 should go up first");
  const r = P.plan(spi, { s1: { kind: "rail", on: true, max: 1.9e6 } });
  show(r);
  if (r.ok) fail("s1 can't be held under what l1 needs of it");
  await sim.do(cam, { l1: null }, "l1 off");
  // OPP-style needs, and too fast for a table.
  const t = P.plan(uart, {
    br_c: { kind: "clock", on: true, hz: { min: 500 * MHz, max: 900 * MHz } },
  });
  show(t);
  if (t.ok) fail("rcg_c past its table should be refused");
  const o = await sim.do(
    uart,
    {
      br_c: {
        kind: "clock",
        on: true,
        hz: { min: 150 * MHz, max: 150 * MHz },
        needs: [cxSteps([150 * MHz, 4])],
      },
    },
    "opp",
  );
  show(o);
  if (sim.hw.get("cx").value < 4)
    fail("opp: cx should be at 4 for the user's table");
  await sim.do(uart, { br_c: null }, "opp off");
}
{
  // A reset that takes its clock running, in a domain.
  const p = await sim.do(
    spi,
    {
      rst_b: { kind: "reset", asserted: false },
      gd_b: { kind: "domain", on: true },
    },
    "reset",
  );
  show(p);
  if (!p.ok) fail("reset refused");
  await sim.do(spi, { rst_b: null, gd_b: null }, "reset done");
}

{
  // What firmware left running stays so until the boot's let go of, then goes.
  const b = new Sim((name, c) => {
    if (name === "pll0" || name === "br_a") return { ...c, on: true };
    if (name === "rcg_a") return { ...c, sel: 1, div: 6 };
    if (name === "cx") return { ...c, value: 2 };
    return c;
  });
  b.power.holdBoot();
  const u = b.power.user("uart");
  const p = await b.do(
    u,
    { br_a2: { kind: "clock", on: true } },
    "boot: another branch",
  );
  show(p);
  if (!b.runs("br_a") || b.hw.get("cx").value !== 2)
    fail("boot: what firmware left on should stay so");
  b.label = "boot released";
  await b.power.releaseBoot();
  console.log(
    `boot released: br_a ${b.runs("br_a") ? "runs" : "stopped"}, cx at ${b.hw.get("cx").value}\n`,
  );
  if (b.runs("br_a") || !b.runs("br_a2"))
    fail("boot released: br_a should stop, br_a2 not");
  // A step that fails puts its node out of use, and says so.
  b.failOn = "rcg_c";
  try {
    await b.power.set(u, {
      br_c: { kind: "clock", on: true, hz: { min: 300 * MHz, max: 300 * MHz } },
    });
    fail("a failing step should throw");
  } catch (e) {
    console.log(`${e.message}\n`);
  }
  b.failOn = null;
  const r = b.power.plan(u, {
    br_c: { kind: "clock", on: true, hz: { min: 150 * MHz, max: 150 * MHz } },
  });
  show(r);
  if (r.ok) fail("a node that failed should be out of use");
}

{
  // A display on br_b that can be quiesced: when spi retunes pll1 under it,
  // it's asked first and told after, the changes listed; when it says no,
  // the change is given up and it's told so.
  const disp = P.user("disp");
  sim.watch(disp);
  const on = { gd_b: { kind: "domain", on: true } };
  await sim.do(
    disp,
    { br_b: { kind: "clock", on: true, quiesce: true }, ...on },
    "disp on",
  );
  await sim.do(
    spi,
    {
      br_b: {
        kind: "clock",
        on: true,
        hz: { min: 140 * MHz, max: 160 * MHz },
        tolerate: { stop: true },
      },
      ...on,
    },
    "spi 150",
  );
  sim.notices = [];
  const p = await sim.do(
    spi,
    {
      br_b: {
        kind: "clock",
        on: true,
        hz: { min: 205 * MHz, max: 210 * MHz },
        tolerate: { stop: true },
      },
      ...on,
    },
    "disp quiesced",
  );
  show(p);
  console.log(sim.notices.join("\n") + "\n");
  if (!p.ok) fail("disp quiesced: refused");
  else {
    const q = p.steps.findIndex((s) => s.kind === "quiesce" && s.user === disp);
    const r = p.steps.findIndex((s) => s.kind === "resume" && s.user === disp);
    const sets = p.steps
      .map((s, i) => (s.kind === "set" ? i : -1))
      .filter((i) => i >= 0);
    if (!(q >= 0 && r > q && q < sets[0] && r > sets[sets.length - 1]))
      fail(
        "disp quiesced: should be quiesced before the first write and resumed after the last",
      );
  }
  disp.refuse = true;
  sim.notices = [];
  try {
    await sim.do(
      spi,
      {
        br_b: {
          kind: "clock",
          on: true,
          hz: { min: 140 * MHz, max: 160 * MHz },
          tolerate: { stop: true },
        },
        ...on,
      },
      "disp refuses",
    );
    fail("disp refuses: should be given up");
  } catch (e) {
    console.log(`${e.message}\n`);
  }
  if (sim.quiesced.size) fail("disp refuses: still quiesced");
  if (Math.abs(sim.rate("br_b") - 207.6 * MHz) > 1)
    fail("disp refuses: nothing should have changed");
  disp.refuse = false;
  await sim.do(spi, { br_b: null, gd_b: null }, "spi off again");
  await sim.do(disp, { br_b: null, gd_b: null }, "disp off");
}

// ---------------------------------------------------------------- random

let s = seed >>> 0 || 1;
const rnd = (n) => {
  s ^= s << 13;
  s ^= s >>> 17;
  s ^= s << 5;
  return (s >>> 0) % n;
};
const pick = (l) => l[rnd(l.length)];
const users = [uart, spi, cam, P.user("dsp"), P.user("gpu")];
for (const u of users) sim.watch(u);
const nodes = DESCS.filter((d) => d.kind !== "rail" || d.name !== "cx");
const rates = [
  19.2, 7.3728, 50, 75, 100, 120, 150, 200, 300, 4.8, 9.6, 600, 33.3,
].map((x) => x * MHz);
let ok = 0;
let refused = 0;
let stuck = 0;
for (let i = 0; i < ROUNDS; i++) {
  const u = pick(users);
  const wants = {};
  for (let j = 0, n = 1 + rnd(3); j < n; j++) {
    const d = pick(nodes);
    if (rnd(4) === 0) {
      wants[d.name] = null;
      continue;
    }
    if (d.kind === "clock") {
      const w = { kind: "clock", on: rnd(3) > 0 };
      if (rnd(2)) {
        const r = pick(rates);
        const spread = pick([0, 0.01, 0.5]);
        w.hz = { min: r * (1 - spread), max: r * (1 + spread) };
        if (rnd(2)) w.hz.ideal = r;
      }
      w.tolerate = { stop: rnd(2) === 0, glitch: rnd(4) === 0 };
      if (rnd(3) === 0) w.quiesce = true;
      if (rnd(6) === 0) w.needs = [cxSteps([200 * MHz, 2], [600 * MHz, 4])];
      wants[d.name] = w;
    } else if (d.kind === "rail") {
      const lo = d.unit === "uV" ? 1.2e6 + rnd(9) * 100000 : rnd(5);
      wants[d.name] = {
        kind: "rail",
        on: rnd(3) > 0,
        min: lo,
        max: rnd(2) ? lo + rnd(5) * 100000 : undefined,
        load: rnd(3) * 5000,
        quiesce: rnd(3) === 0,
      };
    } else if (d.kind === "domain")
      wants[d.name] = { kind: "domain", on: rnd(3) > 0 };
    else wants[d.name] = { kind: "reset", asserted: rnd(2) === 0 };
  }
  const p = await sim.do(u, wants, `round ${i}`);
  if (p.ok) ok++;
  else {
    refused++;
    // Wants that can't be had are fine; an order the planner couldn't find isn't.
    if (
      p.why.some(
        (r) =>
          r.text.startsWith("there's no safe order") ||
          r.text.startsWith("it would end unsafe"),
      )
    ) {
      stuck++;
      if (stuck <= 3)
        console.log(
          `round ${i}, ${u.name} wants ${JSON.stringify(wants)}\n${P.explain(p)}\n`,
        );
    }
  }
  if (failures > 20) break;
}
console.log(
  `${ROUNDS} rounds (seed ${seed}): ${ok} done, ${refused} refused, ${stuck} for want of an order`,
);
if (stuck) fail(`${stuck} plans found no order`);
// Everybody letting go leaves only what's critical.
for (const u of users) await P.release(u);
sim.wantsNow = [];
sim.final("all released");
console.log(failures ? `${failures} failures` : "all good");
process.exit(failures ? 1 : 0);
