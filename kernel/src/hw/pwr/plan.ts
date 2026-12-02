// Plans: from what everybody wants, the state the graph should be in, then
// the steps there, in an order where every state between is safe. Nothing
// here touches hardware: a plan is a dry run, and a refusal says why.
//
// The target is chosen first. A clock with a range asked of it takes the
// configuration (its own, or its parent's when it follows it) whose rate is
// in every user's range, its subtree's too, as near the ideal as there is,
// then needing the least of its rails, then changing least. What runs is
// what somebody wants running and what that runs from; rails are on where
// something needs them, at the lowest value everything needs, under every
// user's and the board's maximum.
//
// Then the steps: each change of each node, a write each (or one, for parts
// an `atomic` contract writes together), and what contracts add: inputs
// kept running around a switch (and stopped again after), gates closed
// around what glitches or must be off, rails raised beyond where they end
// while that's so. They're taken one at a time, lowest priority first, the
// first whose contract holds now and after which nothing is unsafe that
// wasn't:
// - no clock runs faster than both its rate before and its rate after;
// - every clock we run has its rails at what it needs for its rate;
// - rails stay within every user's and the board's limits, with their
//   supplies on and high enough;
// - what runs before and after (and someone uses) doesn't stop between,
//   unless a gate planned to close does that and its users said they can
//   take it;
// - nothing is turned off that a step still to come needs running.
// So voltages go up before rates do and down after, a divider goes up
// before its mux switches to something faster, and so on: none of that is
// a rule of its own. Priorities only break ties.
import {
  type Change,
  type Claim,
  type Claims,
  type ClockConfig,
  type ClockDesc,
  type Config,
  type Contract,
  type DomainConfig,
  type DomainDesc,
  type Graph,
  type RailDesc,
  type Range,
  type ResetConfig,
  type State,
  type User,
  View,
  type Want,
  contract,
  fmtHz,
  fmtValue,
  nearly,
  needAt,
  needsOf,
  quantize,
} from "./model";

export type Reason = { text: string; because?: Reason[] };
export type Refusal = { ok: false; user: string; why: Reason[] };
/** A write to one node; or a user asked to quiesce before what changes under it, or told it's over. */
export type Step =
  | {
      kind: "set";
      node: string;
      from: Config;
      to: Config;
      what: string;
      why: string[];
      us: number;
    }
  | {
      kind: "quiesce" | "resume";
      user: User;
      changes: Change[];
      what: string;
      why: string[];
      us: number;
    };
export type Plan = {
  ok: true;
  user: User;
  wants: Map<string, Want | null>;
  generation: number;
  steps: Step[];
  us: number;
};

const refuse = (user: string, why: Reason[]): Refusal => ({
  ok: false,
  user,
  why,
});

/** Everybody's wants, with `user`'s changed as `wants` says, and the system's for what's critical. */
export function claimsWith(
  g: Graph,
  user: User,
  wants: Map<string, Want | null>,
): Claims {
  const claims: Claims = new Map();
  const add = (k: string, c: Claim): void => {
    const l = claims.get(k);
    if (l) l.push(c);
    else claims.set(k, [c]);
  };
  for (const u of g.users)
    if (u !== user)
      for (const [k, w] of u.wants) add(k, { who: u.name, want: w });
  const mine = new Map(user.wants);
  for (const [k, w] of wants) {
    if (w === null) mine.delete(k);
    else mine.set(k, w);
  }
  for (const [k, w] of mine) add(k, { who: user.name, want: w });
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind === "clock" && d.critical)
      add(d.name, { who: "the system", want: { kind: "clock", on: true } });
    if (d.kind === "rail" && d.critical)
      add(d.name, { who: "the system", want: { kind: "rail", on: true } });
    if (d.kind === "domain" && d.critical)
      add(d.name, { who: "the system", want: { kind: "domain", on: true } });
  }
  return claims;
}

function wantsOn(claims: Claims, name: string): Claim[] {
  return (claims.get(name) ?? []).filter(
    (c) => "on" in c.want && c.want.on === true,
  );
}

function names(cs: Claim[]): string {
  const l = cs.map((c) => c.who).filter((w, i, a) => a.indexOf(w) === i);
  return l.length <= 1
    ? (l[0] ?? "nobody")
    : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`;
}

function lowest(values: number[] | Range[]): number {
  let m = Infinity;
  for (const v of values) m = Math.min(m, typeof v === "number" ? v : v.min);
  return m;
}

/** How high a rail may go, and whose limit that is. */
function railLimit(
  d: RailDesc,
  claims: Claims,
): { value: number; who: string } {
  let value = d.max ?? Infinity;
  let who = "the board";
  for (const c of claims.get(d.name) ?? [])
    if (
      c.want.kind === "rail" &&
      c.want.max !== undefined &&
      c.want.max < value
    ) {
      value = c.want.max;
      who = c.who;
    }
  return { value, who };
}

// ---- Choosing clocks' configurations

type Changes = Map<string, ClockConfig>;

/** A clock's configurations of its own, near the range [lo, hi] for a PLL's rate. */
function ownConfigs(
  d: ClockDesc,
  c: ClockConfig,
  lo: number,
  hi: number,
  ideal: number | undefined,
): ClockConfig[] {
  const base: ClockConfig[] = [];
  if (d.table)
    for (const e of d.table)
      base.push({ ...c, sel: e.sel, div: e.div, m: e.m ?? 1, n: e.n ?? 1 });
  else {
    const sels =
      d.sel && d.parents
        ? d.parents.flatMap((p, i) => (p === null ? [] : [i]))
        : [c.sel];
    const divs = d.div ? d.div.values : [c.div];
    for (const sel of sels)
      for (const div of divs) base.push({ ...c, sel, div });
  }
  const h = d.hz;
  if (h === undefined || typeof h === "number") return base;
  const out: ClockConfig[] = [];
  for (const b of base) {
    const f = ((b.m / b.n / b.div) * (d.mult ?? 1)) / (d.fixedDiv ?? 1);
    const range: Range[] = [{ min: h.min, max: h.max, step: h.step }];
    const a = quantize(range, lo / f, hi / f);
    if (a === null) continue;
    out.push({ ...b, hz: a });
    // The highest step under hi, and the nearest the ideal.
    const top =
      h.min +
      Math.floor((Math.min(hi / f, h.max) - h.min) / h.step + 1e-9) * h.step;
    if (top > a) out.push({ ...b, hz: top });
    if (ideal !== undefined) {
      const near = quantize(
        range,
        Math.max(lo / f, ideal / f - h.step / 2),
        hi / f,
      );
      if (near !== null && near !== a && near !== top)
        out.push({ ...b, hz: near });
    }
  }
  return out;
}

/** How many configurations are tried for one rate, at most. */
const MAX_CANDIDATES = 4096;

/**
 * Configurations of `name` (and of its parents, for one that follows them:
 * each of its own with each of theirs that would give the rate).
 */
function candidates(
  g: Graph,
  v: View,
  name: string,
  lo: number,
  hi: number,
  ideal: number | undefined,
  depth: number,
  budget = { left: MAX_CANDIDATES },
): Changes[] {
  const n = g.nodes.get(name)!;
  const d = n.desc as ClockDesc;
  const c = v.clock(name);
  const out: Changes[] = [new Map([[name, c]])];
  if (d.protected) return out;
  const own = [c, ...ownConfigs(d, c, lo, hi, ideal)];
  for (const cfg of own) {
    if (budget.left-- <= 0) break;
    if (cfg !== c) out.push(new Map([[name, cfg]]));
    if (
      !d.followParent ||
      d.hz !== undefined ||
      depth >= 6 ||
      d.parents === undefined
    )
      continue;
    const p = d.parents[d.sel ? cfg.sel : 0] ?? null;
    if (p === null) continue;
    const f = ((cfg.m / cfg.n / cfg.div) * (d.mult ?? 1)) / (d.fixedDiv ?? 1);
    for (const m of candidates(
      g,
      v,
      p,
      lo / f,
      hi / f,
      ideal === undefined ? undefined : ideal / f,
      depth + 1,
      budget,
    )) {
      const both = new Map(m);
      both.set(name, cfg);
      out.push(both);
    }
  }
  return out;
}

type Score = { ok: true; score: number[] } | { ok: false; why: Reason };

function evaluate(
  g: Graph,
  claims: Claims,
  s: State,
  target: string,
  ch: Changes,
  ideal: number | undefined,
): Score {
  const s2 = new Map(s);
  for (const [k, c] of ch) s2.set(k, c);
  const v = new View(g, s2);
  const v0 = new View(g, s);
  const affected: string[] = [];
  for (const k of ch.keys()) v.below(k, affected);
  // What will run: what runs, what's wanted running, and what that runs from.
  const runs = new Map<string, boolean>();
  const willRun = (k: string): boolean => {
    const m = runs.get(k);
    if (m !== undefined) return m;
    runs.set(k, false);
    let r = v.ourOn(k) || wantsOn(claims, k).length > 0;
    if (!r)
      for (const ch of g.children.get(k) ?? [])
        if (v.parent(ch) === k && willRun(ch)) r = true;
    runs.set(k, r);
    return r;
  };
  let volts = 0;
  for (const n of affected) {
    const r = v.rate(n);
    for (const c of claims.get(n) ?? []) {
      const w = c.want;
      if (w.kind !== "clock" || w.hz === undefined) continue;
      if (r < w.hz.min * (1 - 1e-12) || r > w.hz.max * (1 + 1e-12))
        return {
          ok: false,
          why: {
            text: `${n} would run at ${fmtHz(r)}, outside ${c.who}'s ${fmtHz(w.hz.min)} to ${fmtHz(w.hz.max)}`,
          },
        };
    }
    if (!willRun(n)) continue;
    for (const need of needsOf(g, claims, n)) {
      const value = needAt(need, r);
      const rd = g.nodes.get(need.rail)?.desc;
      if (rd === undefined || rd.kind !== "rail")
        return {
          ok: false,
          why: { text: `${n} needs ${need.rail}, which isn't there` },
        };
      if (value === Infinity)
        return {
          ok: false,
          why: {
            text: `${n} can't run at ${fmtHz(r)}: ${need.rail} goes up to ${fmtHz(need.steps[need.steps.length - 1]?.maxHz ?? 0)} for it`,
          },
        };
      const lim = railLimit(rd, claims);
      if (quantize(rd.values, value, lim.value) === null)
        return {
          ok: false,
          why: {
            text: `${n} at ${fmtHz(r)} needs ${need.rail} at ${fmtValue(rd, value)}, above ${lim.who}'s limit of ${fmtValue(rd, lim.value)}`,
          },
        };
      const top = Math.min(lim.value, rd.max ?? Infinity);
      volts += value / (isFinite(top) && top > 0 ? top : 1);
    }
  }
  let fields = 0;
  let nodes = 0;
  for (const [k, c] of ch) {
    const c0 = v0.clock(k);
    const f =
      +(c.sel !== c0.sel) +
      +(c.div !== c0.div) +
      +(c.m !== c0.m || c.n !== c0.n) +
      +(c.hz !== c0.hz);
    fields += f;
    if (f > 0 && k !== target) nodes++;
  }
  const dist = ideal === undefined ? 0 : Math.abs(v.rate(target) - ideal);
  return { ok: true, score: [dist, volts, nodes, fields] };
}

function better(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++)
    if (!nearly(a[i], b[i])) return a[i] < b[i];
  return false;
}

/** Chooses `name`'s configuration (and its parents', when it follows them) for everybody's ranges. */
function chooseRate(
  g: Graph,
  claims: Claims,
  s: State,
  name: string,
  ideal: number | undefined,
): State | Reason {
  let lo = 0;
  let hi = Infinity;
  const ranges: Claim[] = [];
  for (const c of claims.get(name) ?? [])
    if (c.want.kind === "clock" && c.want.hz !== undefined) {
      ranges.push(c);
      lo = Math.max(lo, c.want.hz.min);
      hi = Math.min(hi, c.want.hz.max);
    }
  if (lo > hi * (1 + 1e-12))
    return {
      text: `nothing suits everybody that has a range of ${name}'s`,
      because: ranges.map((c) => {
        const h = (c.want as { hz: { min: number; max: number } }).hz;
        return { text: `${c.who} wants ${fmtHz(h.min)} to ${fmtHz(h.max)}` };
      }),
    };
  const v = new View(g, s);
  let best: { ch: Changes; score: number[] } | null = null;
  const fails: { why: Reason; rate: number }[] = [];
  for (const ch of candidates(g, v, name, lo, hi, ideal, 0)) {
    const e = evaluate(g, claims, s, name, ch, ideal);
    if (e.ok) {
      if (best === null || better(e.score, best.score))
        best = { ch, score: e.score };
    } else {
      const s2 = new Map(s);
      for (const [k, c] of ch) s2.set(k, c);
      fails.push({ why: e.why, rate: new View(g, s2).rate(name) });
    }
  }
  if (best !== null) {
    const out = new Map(s);
    for (const [k, c] of best.ch) out.set(k, c);
    return out;
  }
  const mid = ideal ?? (isFinite(hi) ? (lo + hi) / 2 : lo);
  fails.sort((a, b) => Math.abs(a.rate - mid) - Math.abs(b.rate - mid));
  const because: Reason[] = [];
  for (const f of fails)
    if (because.length < 4 && !because.some((b) => b.text === f.why.text))
      because.push(f.why);
  if (because.length === 0) {
    // No configuration even gives a rate in range: say what's nearest.
    const d = g.nodes.get(name)!.desc as ClockDesc;
    const rates: number[] = [];
    for (const cfg of ownConfigs(d, v.clock(name), 0, Infinity, undefined)) {
      const s2 = new Map(s);
      s2.set(name, cfg);
      rates.push(new View(g, s2).rate(name));
    }
    const below = Math.max(...rates.filter((r) => r < lo), -Infinity);
    const above = Math.min(...rates.filter((r) => r > hi), Infinity);
    const near = [
      isFinite(below) ? fmtHz(below) : "",
      isFinite(above) ? fmtHz(above) : "",
    ]
      .filter((x) => x)
      .join(" and ");
    because.push({
      text: near
        ? `the nearest it has are ${near}`
        : `it has no rates at all from its parents as they are`,
    });
  }
  return { text: `${name} can't run at ${fmtHz(lo)} to ${fmtHz(hi)}`, because };
}

// ---- The state to end in

function finalState(
  g: Graph,
  claims: Claims,
  s1: State,
  user: string,
): State | Refusal {
  const why: Reason[] = [];
  const v1 = new View(g, s1);
  const clocksOn = new Set<string>();
  const domainsOn = new Set<string>();
  const railsOn = new Set<string>();
  const markRail = (r: string): void => {
    if (railsOn.has(r)) return;
    railsOn.add(r);
    const d = g.nodes.get(r)?.desc as RailDesc | undefined;
    if (d?.supply !== undefined) markRail(d.supply);
  };
  const markDomain = (dn: string): void => {
    if (domainsOn.has(dn)) return;
    domainsOn.add(dn);
    const d = g.nodes.get(dn)?.desc as DomainDesc | undefined;
    if (d?.parent !== undefined) markDomain(d.parent);
    if (d?.supply !== undefined) markRail(d.supply);
  };
  const markClock = (c: string, by: string): void => {
    if (clocksOn.has(c)) return;
    clocksOn.add(c);
    const d = g.nodes.get(c)!.desc as ClockDesc;
    if (d.protected && d.gate && !v1.clock(c).on && !d.gate.voted)
      why.push({
        text: `${by} needs ${c}, which is off and another processor's`,
      });
    if (d.domain !== undefined) markDomain(d.domain);
    const p = v1.parent(c);
    if (p !== null) markClock(p, by);
    else if (d.parents !== undefined && d.parents.length > 0)
      why.push({ text: `${by} needs ${c}, which has no input as it's set` });
  };
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind === "clock" && wantsOn(claims, d.name).length)
      markClock(d.name, d.name);
    if (d.kind === "domain" && wantsOn(claims, d.name).length)
      markDomain(d.name);
    if (d.kind === "rail" && wantsOn(claims, d.name).length) markRail(d.name);
  }
  const s = new Map(s1);
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.protected) continue;
    if (d.kind === "clock" && d.gate)
      s.set(d.name, {
        ...(s.get(d.name) as ClockConfig),
        on: clocksOn.has(d.name),
      });
    if (d.kind === "domain") s.set(d.name, { on: domainsOn.has(d.name) });
  }
  // Rails what we run needs.
  const vx = new View(g, s);
  for (const n of g.nodes.values())
    if (n.desc.kind === "clock" && vx.ourOn(n.name))
      for (const need of needsOf(g, claims, n.name))
        if (needAt(need, vx.rate(n.name)) > 0) markRail(need.rail);
  // Their values: what's supplied first.
  const values = new Map<string, number>();
  const railValue = (r: string): number => {
    const known = values.get(r);
    if (known !== undefined) return known;
    const d = g.nodes.get(r)!.desc as RailDesc;
    const cur = vx.rail(r);
    values.set(r, cur.value);
    if (d.protected) return cur.value;
    const lim = railLimit(d, claims);
    let need = d.min ?? lowest(d.values);
    const needs: Reason[] = [];
    const raise = (v: number, text: string): void => {
      if (v > need) need = v;
      if (v > (d.min ?? -Infinity)) needs.push({ text });
    };
    if (railsOn.has(r)) {
      for (const c of wantsOn(claims, r))
        if (c.want.kind === "rail" && c.want.min !== undefined)
          raise(
            c.want.min,
            `${c.who} wants at least ${fmtValue(d, c.want.min)}`,
          );
      for (const n of g.nodes.values())
        if (n.desc.kind === "clock" && vx.ourOn(n.name))
          for (const nd of needsOf(g, claims, n.name))
            if (nd.rail === r) {
              const x = needAt(nd, vx.rate(n.name));
              if (x === Infinity)
                why.push({
                  text: `${n.name} can't run at ${fmtHz(vx.rate(n.name))}: ${r} goes up to ${fmtHz(nd.steps[nd.steps.length - 1]?.maxHz ?? 0)} for it`,
                });
              else
                raise(
                  x,
                  `${n.name} at ${fmtHz(vx.rate(n.name))} needs ${fmtValue(d, x)}`,
                );
            }
      for (const ch of g.supplied.get(r) ?? [])
        if (railsOn.has(ch)) {
          const cd = g.nodes.get(ch)!.desc as RailDesc;
          const x = railValue(ch) + (cd.headroom ?? 0);
          raise(
            x,
            `${ch} at ${fmtValue(cd, railValue(ch))} needs ${fmtValue(d, x)} of it`,
          );
        }
    }
    let v = quantize(d.values, need, lim.value);
    if (v === null) {
      why.push({
        text: `${r} can't be at ${fmtValue(d, need)} or more, and at most ${fmtValue(d, lim.value)} (${lim.who}'s limit)`,
        because: needs,
      });
      v = cur.value;
    }
    if (!railsOn.has(r) && cur.value <= lim.value) v = cur.value;
    values.set(r, v);
    return v;
  };
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind !== "rail") continue;
    const value = railValue(d.name);
    if (d.protected) {
      if (railsOn.has(d.name) && !vx.rail(d.name).on)
        why.push({
          text: `${d.name} is needed, but it's off and another processor's`,
        });
      continue;
    }
    let load = 0;
    for (const c of wantsOn(claims, d.name))
      if (c.want.kind === "rail") load += c.want.load ?? 0;
    s.set(d.name, { on: railsOn.has(d.name), value, load });
  }
  // Resets: shared ones can't be both.
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind !== "reset") continue;
    const cs = claims.get(d.name) ?? [];
    const asserted = cs.filter(
      (c) => c.want.kind === "reset" && c.want.asserted,
    );
    const released = cs.filter(
      (c) => c.want.kind === "reset" && !c.want.asserted,
    );
    if (asserted.length && released.length)
      why.push({
        text: `${d.name} can't be held by ${names(asserted)} and released for ${names(released)}`,
      });
    else if (asserted.length || released.length) {
      if (d.protected) why.push({ text: `${d.name} is another processor's` });
      else s.set(d.name, { asserted: asserted.length > 0 });
    }
  }
  return why.length ? refuse(user, why) : s;
}

// ---- Steps

type Op = {
  id: number;
  node: string;
  set: Record<string, number | boolean>;
  contract: Contract;
  prio: number;
  after: number[];
  /** Clocks that must run when it's done (what it would block turning off). */
  requires: string[];
  /** Its output must reach nobody who can't take a glitch. */
  protect: boolean;
  us: number;
  why: string[];
  waited: string | null;
  done: boolean;
};

class Steps {
  readonly ops: Op[] = [];
  add(
    node: string,
    set: Record<string, number | boolean>,
    c: Contract,
    prio: number,
    why: string[] = [],
    us = c.us,
  ): Op {
    const op: Op = {
      id: this.ops.length,
      node,
      set,
      contract: c,
      prio,
      after: [],
      requires: [],
      protect: false,
      us,
      why,
      waited: null,
      done: false,
    };
    this.ops.push(op);
    return op;
  }
}

/** Users of clock `n` that want it running, in a view (all of it running, from `n` down). */
function usersBelow(
  v: View,
  claims: Claims,
  n: string,
): { node: string; claim: Claim }[] {
  const out: { node: string; claim: Claim }[] = [];
  for (const b of v.below(n))
    if (v.run(b) >= 1)
      for (const c of wantsOn(claims, b)) out.push({ node: b, claim: c });
  return out;
}

/** Whether a user can take a stop or a glitch: it says so, or it's quiesced around it. */
function tolerates(c: Claim, what: "stop" | "glitch"): boolean {
  return (
    c.want.kind === "clock" &&
    (c.want.tolerate?.[what] === true || c.want.quiesce === true)
  );
}

const SEVERITY: Change["what"][] = ["rate", "value", "glitch", "stop", "off"];

/**
 * What `op` (from `now` to `after`) does to `node`, which runs (or is on)
 * before and after the plan, that a user quiesced around it should know, or
 * null. Its starting again after a stop is part of the stop.
 */
function disruption(
  g: Graph,
  now: View,
  after: View,
  op: Op,
  node: string,
): Change | null {
  const d = g.nodes.get(node)!.desc;
  if (d.kind === "clock") {
    const r0 = now.run(node);
    const c = {
      node,
      kind: "clock" as const,
      before: now.rate(node),
      after: after.rate(node),
    };
    if (after.run(node) !== r0) return { ...c, what: "stop" };
    if (r0 === 0) return null;
    if (!nearly(c.before, c.after)) return { ...c, what: "rate" };
    const out = op.contract.output;
    if (
      (out === "glitch" || out === "garbage") &&
      g.nodes.get(op.node)!.desc.kind === "clock" &&
      now.below(op.node).indexOf(node) >= 0
    )
      return { ...c, what: "glitch" };
    return null;
  }
  if (d.kind === "rail") {
    const a = now.rail(node);
    const b = after.rail(node);
    if (a.on !== b.on)
      return {
        node,
        kind: "rail",
        what: "off",
        before: a.value,
        after: b.value,
      };
    if (!a.on) return null;
    if (a.value !== b.value)
      return {
        node,
        kind: "rail",
        what: "value",
        before: a.value,
        after: b.value,
      };
  }
  return null;
}

function describeChange(g: Graph, c: Change): string {
  const d = g.nodes.get(c.node)!.desc;
  const f = (v: number): string =>
    d.kind === "rail" ? fmtValue(d, v) : fmtHz(v);
  return c.what === "stop" || c.what === "off"
    ? `${c.node} ${c.what === "stop" ? "stops" : "goes off"}`
    : c.what === "glitch"
      ? `${c.node} glitches`
      : `${c.node} ${f(c.before)} → ${f(c.after)}`;
}

/** Gates nearest below `n` (from it on) that cut off everybody who can't take a glitch, in view `v`; or why there aren't. */
function glitchCut(
  v: View,
  claims: Claims,
  n: string,
  self: boolean,
): string[] | Reason {
  const d = v.desc(n) as ClockDesc;
  if (self && d.gate && !d.gate.voted) return [n];
  for (const c of wantsOn(claims, n))
    if (!tolerates(c, "glitch"))
      return {
        text: `${c.who} uses ${n} itself, can't take a glitch, and it has no gate of its own to stop it`,
      };
  const cut: string[] = [];
  for (const ch of v.g.children.get(n) ?? []) {
    if (v.parent(ch) !== n || v.run(ch) === 0) continue;
    if (usersBelow(v, claims, ch).every((u) => tolerates(u.claim, "glitch")))
      continue;
    const r = glitchCut(v, claims, ch, true);
    if (!Array.isArray(r)) return r;
    cut.push(...r);
  }
  return cut;
}

type Ctx = {
  g: Graph;
  claims: Claims;
  v0: View;
  vF: View;
  approved: Set<string>;
};

/** What's unsafe in a view, by key. */
function violations(v: View, x: Ctx): Map<string, string> {
  const out = new Map<string, string>();
  const va = new View(x.g, v.s, x.approved);
  for (const n of x.g.nodes.values()) {
    const d = n.desc;
    const k = d.name;
    if (d.kind === "clock") {
      const run = v.run(k);
      if (run >= 1) {
        const r = v.rate(k);
        const bound = Math.max(x.v0.rate(k), x.vF.rate(k));
        if (r > bound * (1 + 1e-12))
          out.set(
            `fast:${k}`,
            `${k} would run at ${fmtHz(r)}, faster than both before (${fmtHz(x.v0.rate(k))}) and after (${fmtHz(x.vF.rate(k))})`,
          );
      }
      if (v.ourOn(k))
        for (const need of needsOf(x.g, x.claims, k)) {
          const want = needAt(need, v.rate(k));
          if (want <= 0) continue;
          const rd = x.g.nodes.get(need.rail)!.desc as RailDesc;
          const rc = v.rail(need.rail);
          if (!rc.on || rc.value < want - 1e-9)
            out.set(
              `need:${k}:${need.rail}`,
              `${k} at ${fmtHz(v.rate(k))} needs ${need.rail} at ${fmtValue(rd, want)}`,
            );
        }
      if (
        x.v0.run(k) === 2 &&
        x.vF.run(k) === 2 &&
        run < 2 &&
        va.run(k) < 2 &&
        wantsOn(x.claims, k).length
      )
        out.set(
          `stop:${k}`,
          `${k} would stop, and ${names(wantsOn(x.claims, k))} use it`,
        );
    } else if (d.kind === "rail") {
      const c = v.rail(k);
      const lim = railLimit(d, x.claims);
      if (c.value > lim.value + 1e-9)
        out.set(
          `max:${k}`,
          `${k} would be above ${lim.who}'s limit of ${fmtValue(d, lim.value)}`,
        );
      if (c.on)
        for (const w of wantsOn(x.claims, k))
          if (
            w.want.kind === "rail" &&
            w.want.min !== undefined &&
            c.value < w.want.min - 1e-9
          )
            out.set(
              `min:${k}:${w.who}`,
              `${k} would be below the ${fmtValue(d, w.want.min)} ${w.who} wants`,
            );
      if (c.on && d.supply !== undefined) {
        const sc = v.rail(d.supply);
        const sd = x.g.nodes.get(d.supply)!.desc as RailDesc;
        const want = c.value + (d.headroom ?? 0);
        if (!sc.on || sc.value < want - 1e-9)
          out.set(
            `supply:${k}`,
            `${k} at ${fmtValue(d, c.value)} needs ${d.supply} on at ${fmtValue(sd, want)}`,
          );
      }
      if (x.v0.rail(k).on && x.vF.rail(k).on && !c.on)
        out.set(`stop:${k}`, `${k} would go off between`);
    } else if (d.kind === "domain") {
      const on = v.domainOn(k);
      if (on && d.parent !== undefined && !v.domainOn(d.parent))
        out.set(`parent:${k}`, `${k} needs ${d.parent} on`);
      if (on && d.supply !== undefined && !v.rail(d.supply).on)
        out.set(`supply:${k}`, `${k} needs ${d.supply} on`);
      if (x.v0.domainOn(k) && x.vF.domainOn(k) && !on)
        out.set(`stop:${k}`, `${k} would go off between`);
    }
  }
  return out;
}

function describe(g: Graph, op: Op, now: View, after: View): string {
  const d = g.nodes.get(op.node)!.desc;
  const n = op.node;
  if (d.kind === "clock") {
    if ("on" in op.set && Object.keys(op.set).length === 1)
      return `${n}: ${d.gate?.voted ? "vote " : ""}${op.set.on ? "on" : "off"}`;
    const c = after.clock(n);
    const parts: string[] = [];
    if ("sel" in op.set) parts.push(`from ${after.parent(n) ?? "nothing"}`);
    if ("div" in op.set) parts.push(`÷${c.div}`);
    if ("m" in op.set || "n" in op.set) parts.push(`×${c.m}/${c.n}`);
    if ("hz" in op.set) parts.push(`at ${fmtHz(c.hz)}`);
    return `${n}: ${parts.join(", ")} (${fmtHz(now.rate(n))} → ${fmtHz(after.rate(n))})`;
  }
  if (d.kind === "rail") {
    const a = now.rail(n);
    const b = after.rail(n);
    const parts: string[] = [];
    if (a.value !== b.value)
      parts.push(`${fmtValue(d, a.value)} → ${fmtValue(d, b.value)}`);
    if (a.on !== b.on) parts.push(b.on ? "on" : "off");
    if (a.load !== b.load) parts.push(`load ${a.load} → ${b.load} µA`);
    return `${n}: ${parts.join(", ")}`;
  }
  if (d.kind === "domain") return `${n}: ${op.set.on ? "on" : "off"}`;
  return `${n}: ${op.set.asserted ? "assert" : "release"}`;
}

function applyOp(s: State, op: Op): State {
  const out = new Map(s);
  out.set(op.node, { ...(s.get(op.node) as object), ...op.set } as Config);
  return out;
}

/** Whether `op` can be done in `now`: null, or why not. */
function blocked(x: Ctx, op: Op, now: View, after: View): string | null {
  const d = x.g.nodes.get(op.node)!.desc;
  for (const r of op.requires)
    if (now.run(r) !== 2) return `${r} has to run first`;
  if (d.kind === "clock") {
    const pNow = now.parent(op.node);
    const pAfter = after.parent(op.node);
    const c = op.contract;
    if (c.inputs === "running" && pAfter !== null && now.run(pAfter) !== 2)
      return `${pAfter} has to run first`;
    if (c.inputs === "old-and-new") {
      if (pNow !== null && now.run(pNow) !== 2)
        return `${pNow} has to run until ${op.node} leaves it`;
      if (pAfter !== null && now.run(pAfter) !== 2)
        return `${pAfter} has to run before ${op.node} takes it`;
    }
    if (c.inputs === "stopped")
      for (const p of [pNow, pAfter])
        if (p !== null && now.run(p) !== 0) return `${p} has to stop first`;
    if (c.self === "off" && d.gate && now.clock(op.node).on)
      return `${op.node} has to be off`;
    if (op.protect)
      for (const u of usersBelow(now, x.claims, op.node))
        if (!tolerates(u.claim, "glitch"))
          return `${u.node} has to stop first (${u.claim.who} can't take a glitch)`;
  }
  const before = violations(now, x);
  for (const [k, text] of violations(after, x)) if (!before.has(k)) return text;
  return null;
}

/** The plan from the graph as it is to what `wants` (`user`'s, changed) make it. */
export function plan(
  g: Graph,
  user: User,
  wants: Map<string, Want | null>,
): Plan | Refusal {
  const u = user.name;
  for (const [k, w] of wants) {
    const n = g.nodes.get(k);
    if (n === undefined) return refuse(u, [{ text: `there's no ${k}` }]);
    if (w === null) continue;
    if (n.desc.kind !== w.kind)
      return refuse(u, [{ text: `${k} is a ${n.desc.kind}, not a ${w.kind}` }]);
    if (n.faulted !== null)
      return refuse(u, [{ text: `${k} is out of use: ${n.faulted}` }]);
    if (n.desc.protected)
      return refuse(u, [{ text: `${k} is another processor's` }]);
    if (w.kind === "clock" && w.hz && !(w.hz.min <= w.hz.max))
      return refuse(u, [
        { text: `${k}: ${fmtHz(w.hz.min)} to ${fmtHz(w.hz.max)} is no range` },
      ]);
  }
  const claims = claimsWith(g, user, wants);
  const s0 = g.state();
  // Rates, for each clock given one.
  let s1 = s0;
  for (const [k, w] of wants) {
    if (w === null || w.kind !== "clock" || w.hz === undefined) continue;
    const r = chooseRate(g, claims, s1, k, w.hz.ideal);
    if (!(r instanceof Map)) return refuse(u, [r]);
    s1 = r;
  }
  const sF = finalState(g, claims, s1, u);
  if (!(sF instanceof Map)) return sF;
  const v0 = new View(g, s0);
  const vF = new View(g, sF);
  const x: Ctx = { g, claims, v0, vF, approved: new Set() };
  const st = new Steps();
  const why: Reason[] = [];
  const helpers = new Map<string, string>();
  const helper = (c: string | null, reason: string): void => {
    if (c !== null && !helpers.has(c)) helpers.set(c, reason);
  };
  const gateOps = new Map<string, Op>();
  // A gate closed around writes: once, around all of them.
  const arounds = new Map<string, { off: Op; on: Op }>();
  const around = (gk: string, op: Op, why: string): void => {
    let a = arounds.get(gk);
    if (a === undefined) {
      const gd = g.nodes.get(gk)!.desc as ClockDesc;
      a = {
        off: st.add(gk, { on: false }, gd.gate!.off, 4, [why]),
        on: st.add(gk, { on: true }, gd.gate!.on, 4, [`${gk} runs again`]),
      };
      arounds.set(gk, a);
      x.approved.add(gk);
    }
    op.after.push(a.off.id);
    a.on.after.push(op.id);
  };

  // Clocks.
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind !== "clock" || d.protected) continue;
    const k = d.name;
    const a = v0.clock(k);
    const b = vF.clock(k);
    const changed: (keyof ClockConfig)[] = [];
    if (a.sel !== b.sel) changed.push("sel");
    if (a.div !== b.div) changed.push("div");
    if (a.m !== b.m || a.n !== b.n) changed.push("m");
    if (a.hz !== b.hz) changed.push("hz");
    if (n.faulted !== null && (changed.length || a.on !== b.on))
      return refuse(u, [{ text: `${k} is out of use: ${n.faulted}` }]);
    const config: Op[] = [];
    const set = (f: keyof ClockConfig): Record<string, number> =>
      f === "m" ? { m: b.m, n: b.n } : { [f]: b[f] as number };
    if (changed.length && d.atomic) {
      const all: Record<string, number> = {};
      for (const f of changed) Object.assign(all, set(f));
      config.push(st.add(k, all, d.atomic, 4));
    } else
      for (const f of changed) {
        const c =
          f === "sel"
            ? (d.sel ?? contract())
            : f === "div"
              ? (d.div?.set ?? contract())
              : f === "m"
                ? (d.frac ?? contract())
                : typeof d.hz === "object"
                  ? d.hz.set
                  : contract();
        config.push(st.add(k, set(f), c, 4));
      }
    let gate: Op | null = null;
    if (d.gate && a.on !== b.on) {
      gate = st.add(
        k,
        { on: b.on },
        b.on ? d.gate.on : d.gate.off,
        b.on ? 5 : 3,
      );
      gateOps.set(k, gate);
      if (b.on) gate.after.push(...config.map((o) => o.id));
      else for (const o of config) o.after.push(gate.id);
    }
    if (gate !== null) {
      const ins = gate.contract.inputs;
      if (ins === "running" || ins === "old-and-new")
        helper(v0.parent(k), `${k}'s gate needs its input running`);
    }
    const live = v0.run(k) >= 1 && vF.run(k) >= 1;
    for (const op of config) {
      const c = op.contract;
      const p0 = v0.parent(k);
      const pF = vF.parent(k);
      if (c.inputs === "running") {
        helper(pF, `${k} changes with its input running`);
        if (!("sel" in op.set))
          helper(p0, `${k} changes with its input running`);
      }
      if (c.inputs === "old-and-new") {
        helper(p0, `${k} switches from ${p0} with it running`);
        helper(pF, `${k} switches to ${pF} with it running`);
      }
      if (c.inputs === "stopped")
        for (const p of [p0, pF])
          if (
            p !== null &&
            v0.run(p) === 2 &&
            vF.run(p) === 2 &&
            wantsOn(claims, p).length
          )
            why.push({
              text: `${k} only changes while ${p} is stopped, and ${names(wantsOn(claims, p))} use ${p}`,
            });
      if (!live) continue;
      if (c.self === "off") {
        if (!d.gate || d.gate.voted) {
          why.push({
            text: `${k} has to be off to change, and nothing of ours turns it off`,
          });
          continue;
        }
        const cant = usersBelow(v0, claims, k).filter(
          (x) => !tolerates(x.claim, "stop"),
        );
        if (cant.length) {
          why.push({
            text: `${k} has to stop to change, and ${names(cant.map((x) => x.claim))} can't take that`,
          });
          continue;
        }
        around(k, op, `${k} is off while it changes`);
      }
      if (c.output === "stop") {
        const cant = usersBelow(v0, claims, k).filter(
          (x) => !tolerates(x.claim, "stop"),
        );
        if (cant.length)
          why.push({
            text: `${k} stops while it changes, and ${names(cant.map((x) => x.claim))} can't take that`,
          });
      }
      if (c.output === "glitch" || c.output === "garbage") {
        if (
          usersBelow(v0, claims, k).every((x) => tolerates(x.claim, "glitch"))
        )
          continue;
        op.protect = true;
        const cut = glitchCut(v0, claims, k, c.self !== "off");
        if (!Array.isArray(cut)) {
          why.push({
            text: `${k} ${c.output === "glitch" ? "glitches" : "puts out garbage"} while it changes`,
            because: [cut],
          });
          continue;
        }
        for (const gk of cut) {
          if (gk === k && c.self === "off") continue;
          const cant = usersBelow(v0, claims, gk).filter(
            (x) => !tolerates(x.claim, "stop"),
          );
          if (cant.length) {
            why.push({
              text: `${k} ${c.output === "glitch" ? "glitches" : "puts out garbage"} while it changes, and stopping ${gk} for that can't be done`,
              because: [
                {
                  text: `${names(cant.map((x) => x.claim))} can't take a stop`,
                },
              ],
            });
            continue;
          }
          const existing = gateOps.get(gk);
          if (!vF.clock(gk).on || !v0.clock(gk).on) {
            // It goes off or comes on anyway: before, or after.
            if (existing) {
              if (!existing.set.on) op.after.push(existing.id);
              else existing.after.push(op.id);
            }
            continue;
          }
          around(gk, op, `${gk} is stopped while ${k} changes`);
        }
      }
    }
  }
  if (why.length) return refuse(u, why);

  // Inputs kept running for a while: on (and their inputs), then off again.
  const transient = new Set<string>();
  const keep = (c: string, reason: string): void => {
    if (transient.has(c)) return;
    transient.add(c);
    const d = g.nodes.get(c)!.desc as ClockDesc;
    if (
      d.domain !== undefined &&
      !vF.domainOn(d.domain) &&
      !v0.domainOn(d.domain)
    )
      why.push({ text: `${reason}, and ${c}'s domain ${d.domain} isn't on` });
    if (d.gate && !v0.clock(c).on && !vF.clock(c).on && !d.protected) {
      const on = st.add(c, { on: true }, d.gate.on, 5, [reason]);
      const off = st.add(c, { on: false }, d.gate.off, 3, [
        `${c} isn't needed any more`,
      ]);
      off.after.push(on.id);
    }
    const p = vF.parent(c) ?? v0.parent(c);
    if (p !== null) keep(p, reason);
  };
  for (const [c, reason] of helpers) keep(c, reason);
  // Steps that need their inputs running hold them on until they're done.
  for (const op of st.ops) {
    const d = g.nodes.get(op.node)!.desc;
    const ins = op.contract.inputs;
    if (d.kind !== "clock" || (ins !== "running" && ins !== "old-and-new"))
      continue;
    const p0 = v0.parent(op.node);
    const pF = vF.parent(op.node);
    const ps = ins === "running" && "sel" in op.set ? [pF] : [p0, pF];
    for (const p of ps)
      if (p !== null && op.requires.indexOf(p) < 0) op.requires.push(p);
  }

  // Domains and resets.
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind === "domain" && !d.protected) {
      const a = (s0.get(d.name) as DomainConfig).on;
      const b = (sF.get(d.name) as DomainConfig).on;
      if (a === b) continue;
      if (n.faulted !== null)
        return refuse(u, [{ text: `${d.name} is out of use: ${n.faulted}` }]);
      const op = st.add(
        d.name,
        { on: b },
        contract({ us: d.us ?? 0 }),
        b ? 0 : 8,
      );
      for (const c of d.during ?? []) {
        keep(c, `${d.name} needs ${c} running to go ${b ? "on" : "off"}`);
        op.requires.push(c);
      }
    }
    if (d.kind === "reset" && !d.protected) {
      const a = (s0.get(d.name) as ResetConfig).asserted;
      const b = (sF.get(d.name) as ResetConfig).asserted;
      if (a === b) continue;
      if (n.faulted !== null)
        return refuse(u, [{ text: `${d.name} is out of use: ${n.faulted}` }]);
      const op = st.add(
        d.name,
        { asserted: b },
        contract({ us: d.us ?? 0 }),
        b ? 2 : 6,
      );
      for (const c of d.during ?? []) {
        keep(c, `${d.name} needs ${c} running to take`);
        op.requires.push(c);
      }
    }
  }
  if (why.length) return refuse(u, why);

  // Rails: up to what the transient state needs too, then to where they end.
  const withOn = (s: State): State => {
    const out = new Map(s);
    for (const c of transient) {
      const d = g.nodes.get(c)!.desc as ClockDesc;
      if (d.gate) out.set(c, { ...(out.get(c) as ClockConfig), on: true });
    }
    return out;
  };
  const vT0 = new View(g, withOn(s0));
  const vTF = new View(g, withOn(sF));
  for (const n of g.nodes.values()) {
    const d = n.desc;
    if (d.kind !== "rail" || d.protected) continue;
    const k = d.name;
    const a = v0.rail(k);
    const b = vF.rail(k);
    let peakNeed = b.value;
    for (const v of [vT0, vTF])
      for (const c of g.nodes.values())
        if (c.desc.kind === "clock" && v.ourOn(c.name))
          for (const nd of needsOf(g, claims, c.name))
            if (nd.rail === k)
              peakNeed = Math.max(peakNeed, needAt(nd, v.rate(c.name)));
    if (peakNeed > b.value && !b.on && !a.on) {
      why.push({
        text: `${k} would have to come on for a while, and only what's wanted is turned on`,
      });
      continue;
    }
    const lim = railLimit(d, claims);
    const peak =
      peakNeed > b.value ? quantize(d.values, peakNeed, lim.value) : b.value;
    if (peak === null) {
      why.push({
        text: `${k} would have to go to ${fmtValue(d, peakNeed)} for a while, above ${lim.who}'s limit of ${fmtValue(d, lim.value)}`,
      });
      continue;
    }
    if (
      n.faulted !== null &&
      (a.on !== b.on || a.value !== b.value || a.load !== b.load)
    )
      return refuse(u, [{ text: `${k} is out of use: ${n.faulted}` }]);
    const ramp = (from: number, to: number): number =>
      d.ramp ? Math.abs(to - from) / d.ramp : 0;
    // Whom a rail goes up for: what needs most of it.
    const whom = (vs: View[]): string[] => {
      let best = -Infinity;
      let text = "";
      for (const v of vs) {
        for (const c of g.nodes.values())
          if (c.desc.kind === "clock" && v.ourOn(c.name))
            for (const nd of needsOf(g, claims, c.name)) {
              const x = needAt(nd, v.rate(c.name));
              if (nd.rail === k && x > best)
                [best, text] = [x, `for ${c.name} at ${fmtHz(v.rate(c.name))}`];
            }
        for (const ch of g.supplied.get(k) ?? []) {
          const cd = g.nodes.get(ch)!.desc as RailDesc;
          const x = v.rail(ch).value + (cd.headroom ?? 0);
          if (v.rail(ch).on && x > best)
            [best, text] = [
              x,
              `for ${ch} at ${fmtValue(cd, v.rail(ch).value)}`,
            ];
        }
        for (const c of wantsOn(claims, k))
          if (c.want.kind === "rail" && (c.want.min ?? -Infinity) > best)
            [best, text] = [c.want.min!, `for ${c.who}`];
      }
      return text ? [text] : [];
    };
    const values: Op[] = [];
    if (peak > a.value && peak > b.value) {
      const up = st.add(
        k,
        { value: peak },
        contract(),
        1,
        [...whom([vT0, vTF]), `for a while: only while that's so`],
        ramp(a.value, peak),
      );
      const down = st.add(
        k,
        { value: b.value },
        contract(),
        7,
        [],
        ramp(peak, b.value),
      );
      down.after.push(up.id);
      values.push(up, down);
    } else if (a.value !== b.value) {
      // Down late, unless it's above a limit now: then as soon as it can.
      const prio = b.value > a.value || a.value > lim.value ? 0 : 7;
      const why =
        b.value > a.value
          ? whom([vF])
          : a.value > lim.value
            ? [`down to ${lim.who}'s limit`]
            : [];
      values.push(
        st.add(
          k,
          { value: b.value },
          contract(),
          prio,
          why,
          ramp(a.value, b.value),
        ),
      );
    }
    if (a.load !== b.load)
      st.add(k, { load: b.load }, contract(), b.load > a.load ? 0 : 9);
    if (a.on !== b.on) {
      const op = st.add(
        k,
        { on: b.on },
        contract(),
        b.on ? 0 : 8,
        [],
        b.on ? (d.enableUs ?? 0) : 0,
      );
      if (b.on) op.after.push(...values.map((o) => o.id));
      else for (const o of values) o.after.push(op.id);
    }
  }
  if (why.length) return refuse(u, why);

  // What a step needs running isn't turned off before it's done, nor
  // anything it runs from (but for gates closed around a write, which open
  // again).
  for (const q of st.ops) {
    const chain = new Set<string>();
    for (const r of q.requires)
      for (const v of [v0, vF])
        for (
          let c: string | null = r;
          c !== null && !chain.has(c);
          c = v.parent(c)
        )
          chain.add(c);
    for (const o of st.ops)
      if (
        o !== q &&
        chain.has(o.node) &&
        o.set.on === false &&
        !arounds.has(o.node) &&
        q.after.indexOf(o.id) < 0
      )
        o.after.push(q.id);
  }

  // Take them.
  let s = s0;
  const sets: Step[] = [];
  const taken: Op[] = [];
  const views: View[] = [new View(g, s0)];
  const pending = [...st.ops];
  while (pending.length) {
    pending.sort((p, q) => p.prio - q.prio || p.id - q.id);
    const now = new View(g, s);
    let took: Op | null = null;
    let tookAfter: View | null = null;
    const reasons = new Map<Op, string>();
    for (const op of pending) {
      if (op.after.some((i) => !st.ops[i].done)) continue;
      const after = new View(g, applyOp(s, op));
      const b = blocked(x, op, now, after);
      if (b === null) {
        took = op;
        tookAfter = after;
        break;
      }
      reasons.set(op, b);
    }
    if (took === null || tookAfter === null)
      return refuse(u, [
        {
          text: `there's no safe order for what's left`,
          because: pending.map((op) => ({
            text: `${describe(g, op, now, new View(g, applyOp(s, op)))}: ${reasons.get(op) ?? "waits for another step"}`,
          })),
        },
      ]);
    for (const [op, r] of reasons) if (op.waited === null) op.waited = r;
    const why = [...took.why];
    if (took.waited !== null) why.push(`after: ${took.waited}`);
    sets.push({
      kind: "set",
      node: took.node,
      from: s.get(took.node)!,
      to: tookAfter.s.get(took.node)!,
      what: describe(g, took, now, tookAfter),
      why,
      us: took.us,
    });
    taken.push(took);
    views.push(tookAfter);
    s = tookAfter.s;
    took.done = true;
    pending.splice(pending.indexOf(took), 1);
  }
  // Whatever's left over from steps that went there and back.
  const end = new View(g, s);
  const left = violations(end, x);
  if (left.size)
    return refuse(u, [
      {
        text: `it would end unsafe`,
        because: [...left.values()].map((text) => ({ text })),
      },
    ]);

  // Users that can be quiesced (as they say now), around the steps that
  // change what they use (what they had on and keep on): asked before the
  // first, told after the last.
  const users = new Map<string, User>();
  for (const v of g.users) users.set(v.name, v);
  users.set(user.name, user);
  type Window = {
    user: User;
    first: number;
    last: number;
    changes: Map<string, Change>;
  };
  const windows = new Map<string, Window>();
  const had = claimsWith(g, user, new Map());
  for (const [node, cs] of claims)
    for (const c of cs) {
      const w = c.want;
      if ((w.kind !== "clock" && w.kind !== "rail") || !w.quiesce || !w.on)
        continue;
      const who = users.get(c.who);
      if (who === undefined || !wantsOn(had, node).some((k) => k.who === c.who))
        continue;
      for (let i = 0; i < taken.length; i++) {
        const ch = disruption(g, views[i], views[i + 1], taken[i], node);
        if (ch === null) continue;
        let win = windows.get(c.who);
        if (win === undefined)
          windows.set(
            c.who,
            (win = { user: who, first: i, last: i, changes: new Map() }),
          );
        win.first = Math.min(win.first, i);
        win.last = Math.max(win.last, i);
        const had = win.changes.get(node);
        win.changes.set(
          node,
          had === undefined
            ? ch
            : {
                ...had,
                what:
                  SEVERITY.indexOf(ch.what) > SEVERITY.indexOf(had.what)
                    ? ch.what
                    : had.what,
                after: ch.after,
              },
        );
      }
    }
  const steps: Step[] = [];
  const notice = (kind: "quiesce" | "resume", win: Window): Step => {
    const changes = [...win.changes.values()];
    const what = `${win.user.name}: ${kind}`;
    return {
      kind,
      user: win.user,
      changes,
      what,
      why: kind === "quiesce" ? changes.map((c) => describeChange(g, c)) : [],
      us: 0,
    };
  };
  for (let i = 0; i < sets.length; i++) {
    for (const win of windows.values())
      if (win.first === i) steps.push(notice("quiesce", win));
    steps.push(sets[i]);
    for (const win of windows.values())
      if (win.last === i) steps.push(notice("resume", win));
  }
  return {
    ok: true,
    user,
    wants,
    generation: g.generation,
    steps,
    us: steps.reduce((t, p) => t + p.us, 0),
  };
}

/** A plan or a refusal, as text. */
export function explain(p: Plan | Refusal): string {
  const lines: string[] = [];
  if (p.ok) {
    lines.push(
      `${p.user.name}: ${p.steps.length === 0 ? "nothing to do" : `${p.steps.length} step${p.steps.length === 1 ? "" : "s"}, about ${Math.round(p.us)} µs`}`,
    );
    p.steps.forEach((s, i) => {
      lines.push(`  ${i + 1}. ${s.what}`);
      for (const w of s.why) lines.push(`       ${w}`);
    });
  } else {
    lines.push(`${p.user} can't have that:`);
    const walk = (rs: Reason[], depth: number): void => {
      for (const r of rs) {
        lines.push(`${"  ".repeat(depth)}- ${r.text}`);
        if (r.because) walk(r.because, depth + 1);
      }
    };
    walk(p.why, 1);
  }
  return lines.join("\n");
}
