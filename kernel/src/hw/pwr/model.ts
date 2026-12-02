// The power graph: clocks, rails (regulators), power domains and resets, as
// the drivers of their controllers (providers) describe them, and what the
// drivers that use them (users) want of each. Nothing here knows a SoC: a
// provider says what its hardware is with these few kinds of node, and for
// each operation what it needs and what it does to what's downstream (a
// Contract), instead of flags. plan.ts finds the steps from one state to
// another; pwr.ts is what providers and users call.
//
// Units: clock rates in Hz, voltages in µV, loads in µA, times in µs; a
// rail whose unit is "level" (a corner, as RPMh's ARC rails have) takes
// ordered numbers instead of µV.

/** What an operation needs, and what what's downstream sees while it's done. */
export type Contract = {
  /**
   * The inputs it involves: any state; running (the one it uses); running,
   * the one it leaves and the one it takes ("old-and-new", a glitch-free
   * switch's two sides); stopped.
   */
  inputs: "any" | "running" | "old-and-new" | "stopped";
  /** Whether the node's own gate has to be closed meanwhile (a PLL that can't be changed while it runs). */
  self: "any" | "off";
  /** What's downstream sees meanwhile: a clean switch, a clean stop, glitches, or garbage until it settles. */
  output: "clean" | "stop" | "glitch" | "garbage";
  /** About how long it takes (what plans say: the provider does the waiting). */
  us: number;
};

export function contract(c: Partial<Contract> = {}): Contract {
  return { inputs: "any", self: "any", output: "clean", us: 0, ...c };
}

/**
 * A rail's value that a clock needs at its rate while it runs: the first
 * step whose `maxHz` is at least the rate. Faster than the last step isn't
 * allowed at all.
 */
export type Need = { rail: string; steps: { maxHz: number; value: number }[] };

/**
 * A clock. Its rate is its own (`hz`: a fixed source or PLL's, or one that
 * can be set, a PLL's) or its parent's, times m/n, divided by `div`, times
 * `mult / fixedDiv`. Each part it has is there only if it's described.
 */
export type ClockDesc = {
  kind: "clock";
  name: string;
  /** Its inputs, by node name; `sel` picks one (null: not connected). Without a `sel` it's the first. */
  parents?: (string | null)[];
  /** Its own rate: fixed, or settable from `min` to `max` in steps of `step`. */
  hz?: number | { min: number; max: number; step: number; set: Contract };
  /** A mux: which parent. */
  sel?: Contract;
  /** A divider, and the ratios it has (they needn't be whole). */
  div?: { values: number[]; set: Contract };
  /** A fractional (M/N) counter, which only a table's configurations use. */
  frac?: Contract;
  /** A fixed factor. */
  mult?: number;
  fixedDiv?: number;
  /** The configurations it may have (with one, no others), as a frequency table has them. */
  table?: { hz: number; sel: number; div: number; m?: number; n?: number }[];
  /** `sel`, `div`, M/N and `hz` change together, in one write: the contract for that. */
  atomic?: Contract;
  /**
   * A gate on its output. A voted one is shared with other processors: its
   * being off is only that we don't ask for it, and it may run all the same.
   */
  gate?: { on: Contract; off: Contract; voted?: boolean };
  /** A rate it can't make is asked of its parent (a gate's, a fixed factor's). */
  followParent?: boolean;
  /** What it needs of rails while it runs, at its rate. */
  needs?: Need[];
  /** The power domain it runs in: off, it doesn't run. */
  domain?: string;
  /** It's always kept on. */
  critical?: boolean;
  /** Another processor's (firmware's): never changed. */
  protected?: boolean;
};

/** A linear range of values: `min`, `min + step`, ... `max`. */
export type Range = { min: number; max: number; step: number };

/** A rail: a regulator's output, or a corner (`level`) that something else turns into a voltage. */
export type RailDesc = {
  kind: "rail";
  name: string;
  unit: "uV" | "level";
  /** The values it can be set to: a list, or linear ranges. */
  values: number[] | Range[];
  /** What the board allows (regulator-min-microvolt and -max). */
  min?: number;
  max?: number;
  /** The rail it's made from, which has to be on, `headroom` above it (an LDO's dropout). */
  supply?: string;
  headroom?: number;
  /** How fast it ramps (per µs), and how long it takes to come on. */
  ramp?: number;
  enableUs?: number;
  /** It can't be turned off (always-on). */
  critical?: boolean;
  protected?: boolean;
};

/** A power domain (a power switch, a GDSC). */
export type DomainDesc = {
  kind: "domain";
  name: string;
  parent?: string;
  supply?: string;
  /** Clocks that have to run while it's turned on or off. */
  during?: string[];
  us?: number;
  critical?: boolean;
  protected?: boolean;
};

/** A reset line. */
export type ResetDesc = {
  kind: "reset";
  name: string;
  /** Clocks that have to run while it's asserted or released, for it to take. */
  during?: string[];
  us?: number;
  protected?: boolean;
};

export type Desc = ClockDesc | RailDesc | DomainDesc | ResetDesc;

/** A clock's state: `on` is its gate's (ours, for a voted one); the rest is what's unused stays at. */
export type ClockConfig = {
  on: boolean;
  sel: number;
  div: number;
  m: number;
  n: number;
  hz: number;
};
export type RailConfig = { on: boolean; value: number; load: number };
export type DomainConfig = { on: boolean };
export type ResetConfig = { asserted: boolean };
export type Config = ClockConfig | RailConfig | DomainConfig | ResetConfig;

/** How a user can do with a clock stopping, or glitching, while it changes. */
export type Tolerance = { stop?: boolean; glitch?: boolean };

/**
 * What a user wants of a clock: running, a rate from `min` to `max` (as
 * near `ideal` as there is; without one, whatever's cheapest), and rails
 * at values for its rate (an OPP table's required levels). A range holds
 * while the user has it, running or not.
 */
export type ClockWant = {
  kind: "clock";
  on?: boolean;
  hz?: { min: number; max: number; ideal?: number };
  tolerate?: Tolerance;
  needs?: Need[];
  /**
   * The user can be quiesced: before a step stops, glitches or changes the
   * rate of the clock while it runs, the user is asked to stop using it
   * (its `quiesce`), and told when that's over (`resume`). Meanwhile it
   * takes a stop or a glitch.
   */
  quiesce?: boolean;
};
/** Of a rail: on, at a value from `min` to `max` (a `max` holds on or off), with a load; quiesced around its changes, if it says. */
export type RailWant = {
  kind: "rail";
  on?: boolean;
  min?: number;
  max?: number;
  load?: number;
  quiesce?: boolean;
};
export type DomainWant = { kind: "domain"; on: boolean };
export type ResetWant = { kind: "reset"; asserted: boolean };
export type Want = ClockWant | RailWant | DomainWant | ResetWant;

/** What changes, for a user being quiesced: a clock stopping, glitching or changing rate, a rail changing value or going off. */
export type Change = {
  node: string;
  kind: "clock" | "rail";
  what: "stop" | "glitch" | "rate" | "value" | "off";
  before: number;
  after: number;
};

/** Something that wants things of the graph: a driver's device, by name. */
export class User {
  readonly wants = new Map<string, Want>();
  /** Asked before what it wants `quiesce` of changes (a throw, or a promise that rejects, stops the plan). */
  quiesce: ((changes: Change[]) => void | Promise<void>) | null = null;
  /** Told when that's over, or that it was given up (`aborted`: then not all of `changes` happened). */
  resume:
    ((changes: Change[], aborted: boolean) => void | Promise<void>) | null =
    null;
  constructor(readonly name: string) {}
}

/** A provider: makes the hardware go from one node's state to another, in the step that a plan says. */
export interface Provider {
  readonly name: string;
  /** Changes `node` from `from` to `to`, where only what a step changes differs; waits until it's done. */
  apply(node: PNode, from: Config, to: Config): void | Promise<void>;
}

export class PNode {
  /** Why it's out of use: a step on it failed. */
  faulted: string | null = null;
  constructor(
    readonly desc: Desc,
    public cfg: Config,
    readonly provider: Provider,
  ) {}
  get name(): string {
    return this.desc.name;
  }
}

export type State = Map<string, Config>;

const nearly = (a: number, b: number): boolean =>
  Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b), 1);
export { nearly };

/** The lowest of `values` from `lo` to `hi`, or null. */
export function quantize(
  values: number[] | Range[],
  lo: number,
  hi: number,
): number | null {
  if (lo > hi) return null;
  let best: number | null = null;
  for (const v of values) {
    let x: number;
    if (typeof v === "number") x = v;
    else {
      if (lo > v.max) continue;
      x =
        lo <= v.min
          ? v.min
          : v.min + Math.ceil((lo - v.min) / v.step - 1e-9) * v.step;
      if (x > v.max) continue;
    }
    if (x >= lo - 1e-9 && x <= hi + 1e-9 && (best === null || x < best))
      best = x;
  }
  return best;
}

/** What a clock needs of `need.rail` at `hz`: 0 when not running, Infinity when faster than it allows. */
export function needAt(need: Need, hz: number): number {
  if (hz <= 0) return 0;
  for (const s of need.steps) if (hz <= s.maxHz * (1 + 1e-12)) return s.value;
  return Infinity;
}

export function fmtHz(hz: number): string {
  if (hz >= 1e9) return `${+(hz / 1e9).toFixed(6)} GHz`;
  if (hz >= 1e6) return `${+(hz / 1e6).toFixed(6)} MHz`;
  if (hz >= 1e3) return `${+(hz / 1e3).toFixed(6)} kHz`;
  return `${hz} Hz`;
}

export function fmtValue(d: RailDesc, v: number): string {
  if (d.unit === "level") return `level ${v}`;
  return `${+(v / 1e6).toFixed(6)} V`;
}

/** The graph: its nodes, who uses them, and what's derived from that (which clocks feed which). */
export class Graph {
  readonly nodes = new Map<string, PNode>();
  readonly users = new Set<User>();
  /** Clocks that have each clock among their parents. */
  readonly children = new Map<string, string[]>();
  /** Rails each rail supplies. */
  readonly supplied = new Map<string, string[]>();
  /** Goes up with every change to the hardware or to what's wanted: a plan is for one generation. */
  generation = 0;

  add(provider: Provider, desc: Desc, cfg: Config): PNode {
    if (this.nodes.has(desc.name))
      throw new Error(`power: ${desc.name} is there already`);
    const n = new PNode(desc, cfg, provider);
    this.nodes.set(desc.name, n);
    if (desc.kind === "clock")
      for (const p of desc.parents ?? []) {
        if (p === null) continue;
        const l = this.children.get(p) ?? [];
        if (l.indexOf(desc.name) < 0) l.push(desc.name);
        this.children.set(p, l);
      }
    if (desc.kind === "rail" && desc.supply !== undefined) {
      const l = this.supplied.get(desc.supply) ?? [];
      l.push(desc.name);
      this.supplied.set(desc.supply, l);
    }
    this.generation++;
    return n;
  }

  state(): State {
    const s: State = new Map();
    for (const [k, n] of this.nodes) s.set(k, n.cfg);
    return s;
  }
}

/** One user's wants and who has them, for each node. */
export type Claim = { who: string; want: Want };
export type Claims = Map<string, Claim[]>;

/**
 * The graph as it would be in state `s`: what runs, at what rate, what's on.
 * `assumeOn` are gates taken to be open (to tell a stop that was planned
 * from one that wasn't).
 */
export class View {
  private runs = new Map<string, 0 | 1 | 2>();
  private ours = new Map<string, boolean>();
  private rates = new Map<string, number>();
  constructor(
    readonly g: Graph,
    readonly s: State,
    readonly assumeOn: ReadonlySet<string> | null = null,
  ) {}

  desc(name: string): Desc {
    const n = this.g.nodes.get(name);
    if (n === undefined) throw new Error(`power: no ${name}`);
    return n.desc;
  }
  clock(name: string): ClockConfig {
    return this.s.get(name) as ClockConfig;
  }
  rail(name: string): RailConfig {
    return this.s.get(name) as RailConfig;
  }
  domainOn(name: string): boolean {
    return (this.s.get(name) as DomainConfig).on;
  }

  /** The parent a clock uses in this state. */
  parent(name: string): string | null {
    const d = this.desc(name) as ClockDesc;
    if (d.parents === undefined || d.parents.length === 0) return null;
    return d.parents[d.sel ? this.clock(name).sel : 0] ?? null;
  }

  private gateOpen(d: ClockDesc, c: ClockConfig): boolean {
    return (
      d.gate === undefined ||
      c.on ||
      (this.assumeOn !== null && this.assumeOn.has(d.name))
    );
  }

  /** Whether a clock runs: 0 no, 1 perhaps (a voted gate others may keep open), 2 yes. */
  run(name: string): 0 | 1 | 2 {
    const m = this.runs.get(name);
    if (m !== undefined) return m;
    this.runs.set(name, 0);
    const d = this.desc(name) as ClockDesc;
    const c = this.clock(name);
    let r: 0 | 1 | 2 = this.gateOpen(d, c) ? 2 : d.gate?.voted ? 1 : 0;
    if (r > 0 && d.domain !== undefined && !this.domainOn(d.domain)) r = 0;
    if (r > 0 && d.parents !== undefined && d.parents.length > 0) {
      const p = this.parent(name);
      r = p === null ? 0 : (Math.min(r, this.run(p)) as 0 | 1 | 2);
    }
    this.runs.set(name, r);
    return r;
  }

  /** Whether it runs because we ask for it, all the way up: what it needs of rails is ours to give then. */
  ourOn(name: string): boolean {
    const m = this.ours.get(name);
    if (m !== undefined) return m;
    this.ours.set(name, false);
    const d = this.desc(name) as ClockDesc;
    let r = this.gateOpen(d, this.clock(name));
    if (r && d.domain !== undefined && !this.domainOn(d.domain)) r = false;
    if (r && d.parents !== undefined && d.parents.length > 0) {
      const p = this.parent(name);
      r = p !== null && this.ourOn(p);
    }
    this.ours.set(name, r);
    return r;
  }

  /** A clock's rate as configured, whether it runs or not. */
  rate(name: string): number {
    const m = this.rates.get(name);
    if (m !== undefined) return m;
    this.rates.set(name, 0);
    const d = this.desc(name) as ClockDesc;
    const c = this.clock(name);
    let base: number;
    if (typeof d.hz === "number") base = d.hz;
    else if (d.hz !== undefined) base = c.hz;
    else {
      const p = this.parent(name);
      base = p === null ? 0 : this.rate(p);
    }
    const r =
      (((base * c.m) / c.n / c.div) * (d.mult ?? 1)) / (d.fixedDiv ?? 1);
    this.rates.set(name, r);
    return r;
  }

  /** Clocks fed by `name` in this state, all the way down, with it. */
  below(name: string, out: string[] = []): string[] {
    out.push(name);
    for (const c of this.g.children.get(name) ?? [])
      if (this.parent(c) === name && out.indexOf(c) < 0) this.below(c, out);
    return out;
  }
}

/** Every clock's rail needs: its own, and its users'. */
export function needsOf(g: Graph, claims: Claims, name: string): Need[] {
  const d = g.nodes.get(name)!.desc as ClockDesc;
  const out = d.needs ? [...d.needs] : [];
  for (const c of claims.get(name) ?? [])
    if (c.want.kind === "clock" && c.want.needs) out.push(...c.want.needs);
  return out;
}
