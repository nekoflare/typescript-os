// Clocks, rails, power domains and resets: what providers (the drivers of
// clock controllers, regulators, PMICs, power switches) add, and what users
// (drivers of devices that need them) ask for.
//
// A user doesn't enable or disable anything: it says what it wants of each
// node it uses (running, a range of rates, a voltage window, a load), all
// at once, and that replaces what it wanted before. What's done is what
// everybody's wants together come to: a clock runs while anybody wants it
// running, so one user letting go of it never stops it under another; a
// rail is at the lowest value all of them need. Each user's wants are kept
// by name, and say who's to blame when something can't be done.
//
//   const uart = power.user("uart0");
//   await power.set(uart, { "gcc/qup0_s0": { kind: "clock", on: true, hz: { min: 7.3728e6, max: 7.3728e6 } } });
//   power.explain(power.plan(uart, {...}))      // what it would do, or why it can't, doing nothing
//
// Only one plan is carried out at a time, in the order they were asked.
import { type Config, type Desc, Graph, type PNode, type Provider, User, View, type Want } from "./model";
import { type Plan, type Refusal, explain, plan } from "./plan";

export class PowerError extends Error {
  constructor(
    message: string,
    readonly refusal: Refusal | null = null,
  ) {
    super(message);
    this.name = "PowerError";
  }
}

export class Power {
  readonly graph = new Graph();
  private queue: Promise<unknown> = Promise.resolve();
  private boot: User | null = null;

  /** Adds a provider's node, in the state its hardware is in now. */
  add(provider: Provider, desc: Desc, cfg: Config): PNode {
    return this.graph.add(provider, desc, cfg);
  }

  /** A user, by name: what it wants counts from now on. */
  user(name: string): User {
    const u = new User(name);
    this.graph.users.add(u);
    return u;
  }

  /** What changing `user`'s wants as `wants` says would take (null: no longer wants anything of it); does nothing. */
  plan(user: User, wants: Record<string, Want | null>): Plan | Refusal {
    return plan(this.graph, user, new Map(Object.entries(wants)));
  }

  /** Carries a plan out, if nothing's changed since it was made. */
  apply(p: Plan): Promise<void> {
    return this.serially(() => this.run(p));
  }

  /** Plans and carries it out; a refusal is thrown, with its reasons. */
  set(user: User, wants: Record<string, Want | null>): Promise<void> {
    return this.serially(() => {
      const p = this.plan(user, wants);
      if (!p.ok) throw new PowerError(explain(p), p);
      return this.run(p);
    });
  }

  /** Lets go of everything `user` wanted, and of it. */
  async release(user: User): Promise<void> {
    const wants: Record<string, null> = {};
    for (const k of user.wants.keys()) wants[k] = null;
    await this.set(user, wants);
    this.graph.users.delete(user);
  }

  /**
   * Keeps on what's on now (what firmware left running: clocks, rails at
   * no less than they are, domains), until `releaseBoot`, once drivers have
   * said what they want.
   */
  holdBoot(): void {
    if (this.boot !== null) return;
    const u = this.user("the boot loader");
    const v = new View(this.graph, this.graph.state());
    for (const n of this.graph.nodes.values()) {
      const d = n.desc;
      if (d.protected) continue;
      if (d.kind === "clock" && d.gate && v.run(d.name) === 2) u.wants.set(d.name, { kind: "clock", on: true });
      if (d.kind === "rail" && v.rail(d.name).on) u.wants.set(d.name, { kind: "rail", on: true, min: v.rail(d.name).value });
      if (d.kind === "domain" && v.domainOn(d.name)) u.wants.set(d.name, { kind: "domain", on: true });
    }
    this.boot = u;
    this.graph.generation++;
  }

  releaseBoot(): Promise<void> {
    const u = this.boot;
    if (u === null) return Promise.resolve();
    this.boot = null;
    return this.release(u);
  }

  explain(p: Plan | Refusal): string {
    return explain(p);
  }

  private serially<T>(f: () => Promise<T>): Promise<T> {
    const r = this.queue.then(f);
    this.queue = r.catch(() => {});
    return r;
  }

  private async run(p: Plan): Promise<void> {
    const g = this.graph;
    if (p.generation !== g.generation) throw new PowerError(`the plan for ${p.user.name} is out of date: plan again`);
    for (const s of p.steps) {
      const n = g.nodes.get(s.node)!;
      try {
        await n.provider.apply(n, s.from, s.to);
      } catch (e) {
        n.faulted = e instanceof Error ? e.message : String(e);
        g.generation++;
        throw new PowerError(`${s.what}: ${n.faulted}`);
      }
      n.cfg = s.to;
    }
    for (const [k, w] of p.wants) {
      if (w === null) p.user.wants.delete(k);
      else p.user.wants.set(k, w);
    }
    g.generation++;
  }
}

/** Agent 0's. */
export const power = new Power();
