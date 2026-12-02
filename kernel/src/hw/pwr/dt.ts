// The power graph and the device tree, agent 0's: which graph nodes a
// device's `clocks`, `*-supply`, `power-domains` and `resets` name, a
// device held back from probing until the providers it names are bound, and
// what drivers ask for their devices, by the names the tree gives
// (`clock-names`, the supply's prefix, ...).
//
// A provider's driver (fixed-clock.ts, ...) adds its nodes to the graph and
// says how its specifiers name them (`provide`); a device naming a provider
// that some driver matches but hasn't bound yet waits for it. One that no
// driver matches doesn't hold anything back: what it provides is left as
// firmware left it.
//
// Each device is a user of the graph, by its path; its wants go when its
// driver lets it go.
import { print } from "jsos:intrinsics";
import {
  type Device,
  allDevices,
  deviceAt,
  hasDriverFor,
  isHeld,
  onUnbind,
  retryBinding,
  setProbeGate,
} from "@/hw/device";
import { agentHaving } from "@/hw/agent";
import { type Fdt, type FdtNode, fdt } from "@/hw/fdt";
import { ask, handle } from "@/hw/link";
import { timer } from "@/hw/wait";
import type {
  Change,
  ClockWant,
  DomainWant,
  RailWant,
  ResetWant,
  User,
  Want,
} from "./model";
import { explain } from "./plan";
import { power } from "./pwr";
import { type DtChange, type DtWants, quiescerOf, setLocalPower } from "./use";

export type Kind = "clock" | "rail" | "domain" | "reset";

/** How a provider's specifiers name its graph nodes (throwing why not, for one that doesn't). */
export type DtProvider = { [K in Kind]?: (cells: number[]) => string };

const providers = new Map<FdtNode, DtProvider>();

/** `node`'s driver provides what `p` names; devices waiting for it are tried again. */
export function provide(node: FdtNode, p: DtProvider): void {
  providers.set(node, p);
  retryBinding();
}

export function unprovide(node: FdtNode): void {
  providers.delete(node);
}

/** A reference a node makes: its index and name among its kind's, and to what, with which cells. */
export type Ref = {
  kind: Kind;
  index: number;
  name: string | null;
  target: FdtNode | null;
  cells: number[];
};

const LISTS: [Kind, string, string, string][] = [
  ["clock", "clocks", "#clock-cells", "clock-names"],
  ["domain", "power-domains", "#power-domain-cells", "power-domain-names"],
  ["reset", "resets", "#reset-cells", "reset-names"],
];

/** What `n` refers to: its clocks, power domains, resets and supplies. */
export function references(t: Fdt, n: FdtNode): Ref[] {
  const out: Ref[] = [];
  for (const [kind, prop, cellsProp, namesProp] of LISTS) {
    const l = n.cells(prop);
    const names = n.strings(namesProp);
    for (let i = 0, index = 0; i < l.length; index++) {
      const target = l[i] === 0 ? null : (t.phandles.get(l[i]) ?? null);
      const count = target === null ? 0 : (target.u32(cellsProp) ?? 0);
      out.push({
        kind,
        index,
        name: names[index] ?? null,
        target,
        cells: l.slice(i + 1, i + 1 + count),
      });
      i += 1 + count;
    }
  }
  let index = 0;
  for (const prop of n.props.keys())
    if (prop.endsWith("-supply")) {
      const h = n.u32(prop);
      out.push({
        kind: "rail",
        index: index++,
        name: prop.slice(0, -"-supply".length),
        target: h === null ? null : (t.phandles.get(h) ?? null),
        cells: [],
      });
    }
  return out;
}

function deviceOf(node: FdtNode): Device | null {
  return allDevices().find((d) => d.fdt === node) ?? null;
}

/** What `dev` waits for: a provider it names that a driver will bind (or is held itself), or null. */
function waitingFor(dev: Device): string | null {
  const t = fdt();
  if (dev.fdt === null || t === null) return null;
  for (const r of references(t, dev.fdt)) {
    if (r.target === null || providers.has(r.target) || r.target === dev.fdt)
      continue;
    const p = deviceOf(r.target);
    if (p === null || p.driver !== null) continue;
    if (isHeld(p) || (p.problem === null && hasDriverFor(p)))
      return `waiting for ${r.target.path()}, its ${r.kind}${r.name ? ` ${r.name}` : ""}`;
  }
  return null;
}

/** The graph node a reference names; throws why there's none. */
export function nodeOf(r: Ref, what: string): string {
  if (r.target === null) throw new Error(`${what} names nothing`);
  const p = providers.get(r.target);
  const f = p?.[r.kind];
  if (f === undefined)
    throw new Error(
      `${what}: ${r.target.path()} provides no ${r.kind}s (no driver has it)`,
    );
  return f(r.cells);
}

/** The `index`th clock (or the one named `name`) `n` refers to, as a graph node; for providers whose inputs are others'. */
export function clockOf(n: FdtNode, which: number | string): string {
  const t = fdt();
  if (t === null) throw new Error("no device tree");
  const r = references(t, n).find(
    (x) =>
      x.kind === "clock" &&
      (typeof which === "number" ? x.index === which : x.name === which),
  );
  if (r === undefined) throw new Error(`${n.path()} has no clock ${which}`);
  return nodeOf(r, `${n.path()}'s clock ${which}`);
}

/** The rail `n`'s `name`-supply is, as a graph node, or null if it has none. */
export function supplyOf(n: FdtNode, name: string): string | null {
  const t = fdt();
  const r =
    t === null
      ? undefined
      : references(t, n).find((x) => x.kind === "rail" && x.name === name);
  return r === undefined ? null : nodeOf(r, `${n.path()}'s ${name}-supply`);
}

// ---------------------------------------------------------------- devices as users

const users = new Map<string, User>();

/** How long a driver has to quiesce (or resume) before the change is given up. */
const QUIESCE_MS = 1000;

/** `changes` by `dev`'s names for them (`clock-names`, supplies' prefixes). */
function dtChanges(dev: Device, changes: Change[]): DtChange[] {
  const t = fdt();
  const refs = dev.fdt !== null && t !== null ? references(t, dev.fdt) : [];
  return changes.map((c) => {
    const r = refs.find((x) => x.kind === c.kind && safeNode(x) === c.node);
    const name = r === undefined ? c.node : (r.name ?? String(r.index));
    return {
      name,
      kind: c.kind === "clock" ? "clock" : "supply",
      what: c.what,
      before: c.before,
      after: c.after,
    };
  });
}

function safeNode(r: Ref): string | null {
  try {
    return nodeOf(r, "");
  } catch {
    return null;
  }
}

/** Tells `dev`'s driver, wherever it is, within QUIESCE_MS. */
function tellDriver(
  dev: Device,
  what: "quiesce" | "resume",
  changes: Change[],
  aborted: boolean,
): Promise<void> {
  const path = dev.path();
  const agent = agentHaving(dev);
  const asked =
    agent !== null
      ? ask(agent, `pwr.${what}`, path, dtChanges(dev, changes), aborted)
      : Promise.resolve().then(() => {
          const q = quiescerOf(path);
          return what === "quiesce"
            ? q?.quiesce(dtChanges(dev, changes))
            : q?.resume(dtChanges(dev, changes), aborted);
        });
  const t = timer(QUIESCE_MS);
  return Promise.race([
    asked.then(
      () => t.cancel(),
      (e) => {
        t.cancel();
        throw e;
      },
    ),
    t.done.then(() => {
      throw new Error(`its driver didn't ${what} within ${QUIESCE_MS} ms`);
    }),
  ]);
}

function userOf(dev: Device): User {
  const path = dev.path();
  let u = users.get(path);
  if (u === undefined) {
    u = power.user(path);
    u.quiesce = (changes) => tellDriver(dev, "quiesce", changes, false);
    u.resume = (changes, aborted) =>
      tellDriver(dev, "resume", changes, aborted);
    users.set(path, u);
  }
  return u;
}

function find(refs: Ref[], kind: Kind, key: string, dev: Device): Ref {
  const of = refs.filter((r) => r.kind === kind);
  const r =
    of.find((x) => x.name === key) ??
    (/^[0-9]+$/.test(key) ? of[Number(key)] : undefined);
  if (r === undefined) throw new Error(`${dev.path()} has no ${kind} ${key}`);
  return r;
}

/** `w` by graph node. */
function resolve(dev: Device, w: DtWants): Record<string, Want | null> {
  const t = fdt();
  if (dev.fdt === null || t === null)
    throw new Error(`${dev.path()} isn't in a device tree`);
  const refs = references(t, dev.fdt);
  const out: Record<string, Want | null> = {};
  const each = <T>(
    kind: Kind,
    m: Record<string, T | null> | undefined,
    f: (x: T) => Want,
  ): void => {
    for (const [key, x] of Object.entries(m ?? {}))
      out[
        nodeOf(find(refs, kind, key, dev), `${dev.path()}'s ${kind} ${key}`)
      ] = x === null ? null : f(x);
  };
  each("clock", w.clocks, (x: Omit<ClockWant, "kind">) => ({
    kind: "clock",
    ...x,
  }));
  each("rail", w.supplies, (x: Omit<RailWant, "kind">) => ({
    kind: "rail",
    ...x,
  }));
  each("domain", w.domains, (x: Omit<DomainWant, "kind">) => ({
    kind: "domain",
    ...x,
  }));
  each("reset", w.resets, (x: Omit<ResetWant, "kind">) => ({
    kind: "reset",
    ...x,
  }));
  return out;
}

/** Everything `dev` names, on: clocks running, supplies and domains on, resets released (what has a provider). */
function upWants(dev: Device): DtWants {
  const t = fdt();
  const w: Required<DtWants> = {
    clocks: {},
    supplies: {},
    domains: {},
    resets: {},
  };
  if (dev.fdt === null || t === null) return w;
  for (const r of references(t, dev.fdt)) {
    if (r.target === null || providers.get(r.target)?.[r.kind] === undefined)
      continue;
    const key = r.name ?? String(r.index);
    if (r.kind === "clock") w.clocks[key] = { on: true };
    if (r.kind === "rail") w.supplies[key] = { on: true };
    if (r.kind === "domain") w.domains[key] = { on: true };
    if (r.kind === "reset") w.resets[key] = { asserted: false };
  }
  return w;
}

function setFor(dev: Device, w: DtWants): Promise<void> {
  return power.set(userOf(dev), resolve(dev, w));
}

function planFor(dev: Device, w: DtWants): string {
  return explain(power.plan(userOf(dev), resolve(dev, w)));
}

function releaseFor(dev: Device): Promise<void> {
  const u = users.get(dev.path());
  if (u === undefined) return Promise.resolve();
  users.delete(dev.path());
  return power.release(u);
}

/** The device `path` names, if agent `from` has it. */
function owned(from: number, path: string): Device {
  const dev = deviceAt(path);
  if (dev === null || agentHaving(dev) !== from)
    throw new Error(`${path} isn't this agent's`);
  return dev;
}

/** Agent 0: what drivers' agents ask, devices held for their providers, firmware's state kept for now. */
export function startPower(): void {
  power.holdBoot();
  setProbeGate(waitingFor);
  onUnbind((dev) => {
    if (users.has(dev.path()))
      releaseFor(dev).catch((e) =>
        print(`power: ${dev.path()}: ${e instanceof Error ? e.message : e}`),
      );
  });
  setLocalPower({
    set: (dev, w) => setFor(dev, w),
    plan: (dev, w) => planFor(dev, w),
    up: (dev) => setFor(dev, upWants(dev)),
    release: (dev) => releaseFor(dev),
  });
  handle("pwr.set", (from, path: string, w: DtWants) =>
    setFor(owned(from, path), w),
  );
  handle("pwr.plan", (from, path: string, w: DtWants) =>
    planFor(owned(from, path), w),
  );
  handle("pwr.up", (from, path: string) => {
    const dev = owned(from, path);
    return setFor(dev, upWants(dev));
  });
  handle("pwr.release", (from, path: string) => releaseFor(owned(from, path)));
}

/** For the boot log: what the graph has, if anything. */
export function describePower(): string[] {
  const g = power.graph;
  if (g.nodes.size === 0) return [];
  const count = (k: string): number =>
    [...g.nodes.values()].filter((n) => n.desc.kind === k).length;
  const n = (k: number, what: string): string =>
    `${k} ${what}${k === 1 ? "" : "s"}`;
  const lines = [
    `power: ${n(count("clock"), "clock")}, ${n(count("rail"), "rail")}, ${n(count("domain"), "domain")}, ${n(count("reset"), "reset")} from ${n(providers.size, "provider")}`,
  ];
  for (const d of allDevices())
    if (isHeld(d)) lines.push(`power: ${d.path()} is ${d.problem}`);
  return lines;
}
