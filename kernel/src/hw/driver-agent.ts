// Drivers' agents, the agent's side (agent 0's is agent.ts). A driver's
// agent's entry (src/drivers/, or drivers/NAME/main.ts) registers its drivers and serves them:
//
//   serveDrivers([e1000Driver]);
//
// It may be called again, by the entry of a driver that joins an agent
// that's running: those for what this agent's drivers find (USB's class
// drivers), when they're files (/boot/drivers). Agent 0 says which there are
// and what they match (drivers.files); something stands in for each until a
// device matches, which waits while import() gets the file.
//
// Agent 0 asks it to probe a device (probe: what the device is, which is
// made a Device of this agent's own, under the same path, with its PCI
// function's configuration space and its device tree node) or to let one
// go (remove). Interrupts are routed through agent 0 (irq.ts's router), and
// this agent's event loop dispatches its own. What its drivers add to the
// tree, and how binding went, agent 0 is told (device.added, ...); so are
// their statuses as they change (each time the agent goes idle), and once
// a driver's start (its `ready`, and what it found meanwhile) is done.
//
// The layers' halves in this agent (net/nic.ts, aud/pcm.ts, block/disk.ts,
// hw/input/inputdev.ts, display.ts) pass what drivers give them on to agent 0.
import { irqWait, print, timeNow } from "jsos:intrinsics";
import { setHost } from "@/globals";
import type {
  DeviceInfo,
  FileDriver,
  MirrorInfo,
  PciInfo,
  UsbInfo,
} from "./agent";
import {
  Device,
  bindDrivers,
  deviceAt,
  eachDevice,
  forgetDrivers,
  needing,
  registerDrivers,
  removeDevice,
  root,
  starting,
  takeOver,
  unbind,
  watchTree,
} from "./device";
import type { Driver, DriverInstance } from "./device";
import type { Fact, Sensor } from "./facts";
import { fdt } from "./fdt";
import type { FdtNode } from "./fdt";
import { Phys } from "./io";
import { counts, dispatch, remoteMsi, setIrqRouter } from "./irq/irq";
import { askNow, becomeDriverAgent, handle, tell } from "./link";
import type { PciFunction, PciHost } from "./pci/pci";
import { outsideUsbDriver } from "./sdk/usbhost";
import { nextTimer, runTimers } from "./wait";

/** What agent 0 said of the machine when it last asked for a probe. */
let machine: Pick<DeviceInfo, "interrupts" | "screen"> = {
  interrupts: false,
  screen: null,
};

/** The screen the bootloader left (for display adapters), as agent 0 said. */
export function bootScreen(): DeviceInfo["screen"] {
  return machine.screen;
}

function fdtNode(path: string | null): FdtNode | null {
  if (path === null) return null;
  let n: FdtNode | null = fdt()?.root ?? null;
  for (const name of path.split("/")) {
    if (name === "" || n === null) continue;
    n = n.children.find((c) => c.name === name) ?? null;
  }
  return n;
}

function pciFunction(p: PciInfo, path: string): PciFunction {
  const host: PciHost = {
    name: p.host,
    segment: p.segment,
    busStart: 0,
    busEnd: 255,
    windows: [],
    config: () => null,
    msi: p.msi
      ? {
          name: p.host,
          alloc: (name, source, ops, handler) =>
            remoteMsi(path, name, source, ops, handler),
        }
      : null,
  };
  return {
    ...p,
    config: new Phys(p.configBase, 4096, true),
    host,
    upstream: null,
  };
}

/** The device at `path` made anew (and its parents, as names only), with what agent 0 said of it. */
function place(info: DeviceInfo): Device {
  const names = info.path.split("/").filter((n) => n !== "");
  let parent = root;
  for (const name of names.slice(0, -1)) {
    let next = parent.children.find((c) => c.name === name);
    if (next === undefined) next = parent.add(new Device("root", name, ""));
    parent = next;
  }
  const old = parent.children.find((c) => c.name === info.name);
  if (old !== undefined)
    parent.children.splice(parent.children.indexOf(old), 1);
  const dev = new Device(info.bus, info.name, info.description);
  dev.ids = info.ids;
  dev.resources = info.resources;
  dev.fdt = fdtNode(info.fdt);
  dev.pci = info.pci !== null ? pciFunction(info.pci, info.path) : null;
  return parent.add(dev);
}

function usbInfo(d: Device): UsbInfo | null {
  const u = d.usb;
  if (u === null) return null;
  const x = u.device;
  return {
    device: {
      title: x.title,
      manufacturer: x.manufacturer,
      descriptor: x.descriptor,
      hub: x.downstream !== null,
    },
    interface: u.interface,
  };
}

// ---------------------------------------------------------------- statuses

const said = new Map<string, string>();
let countsSaid = 0;
const COUNTS_EVERY = 500;

function statusOf(d: Device): string {
  const i = d.instance;
  if (i === null || !i.status) return "";
  try {
    return i.status();
  } catch (e) {
    return `(status threw: ${e})`;
  }
}

const idle: (() => void)[] = [];
/** `f` runs each time the agent has nothing to do, before it waits. */
export function beforeIdle(f: () => void): void {
  idle.push(f);
}

/** Tells agent 0 the statuses that changed (and, now and then, how often interrupts came). */
function sayStatuses(): void {
  const changed: [string, string][] = [];
  eachDevice((d) => {
    if (d.driver === null) return;
    const path = d.path();
    const s = statusOf(d);
    if (said.get(path) !== s) {
      said.set(path, s);
      changed.push([path, s]);
    }
  });
  const now = timeNow();
  const c = now - countsSaid >= COUNTS_EVERY || changed.length ? counts() : [];
  if (c.length) countsSaid = now;
  if (changed.length || c.length) tell(0, "status", changed, c);
}

/** How long what sensors said is good for (ms): however many ask, they're read no more often than that. */
const SENSORS_MS = 250;
const sensed = new WeakMap<DriverInstance, { at: number; sensors: Sensor[] }>();
/** What its driver says is measured of the device there (facts.ts). */
function sensorsAt(path: string): Sensor[] {
  const i = deviceAt(path)?.instance;
  if (i?.sensors === undefined) return [];
  const now = timeNow();
  const last = sensed.get(i);
  if (last !== undefined && now - last.at < SENSORS_MS) return last.sensors;
  const sensors = i.sensors();
  sensed.set(i, { at: now, sensors });
  return sensors;
}

/** Once `dev`'s driver has started (its `ready`, and those of what it found meanwhile). */
async function settled(dev: Device): Promise<void> {
  const seen = new Set<Promise<void>>();
  for (;;) {
    const pending = starting(dev).filter((r) => !seen.has(r));
    if (!pending.length) return;
    for (const r of pending) seen.add(r);
    await Promise.allSettled(pending);
  }
}

// ---------------------------------------------------------------- serving

/** What's registered in place of a driver that's in a file until a device matches it. */
function standIn({ name, matches, path, from }: FileDriver): Driver {
  const need = needing(() => import(/* @vite-ignore */ path));
  return {
    name,
    matches,
    standsIn: true,
    from,
    probe() {
      need(name);
      throw new Error(`${path}: there's no driver ${name} in it`);
    },
  };
}

/** The drivers served; null before there are any. */
let serving: Driver[] | null = null;

/** This agent's entry: serves `drivers`, which agent 0 matched (agent.ts registerAgentDrivers); or, in an agent that's running, those that join it. */
export function serveDrivers(drivers: Driver[]): void {
  if (serving !== null) {
    serving.push(...drivers);
    registerDrivers(drivers);
    return;
  }
  const all = (serving = [...drivers]);
  becomeDriverAgent();
  registerDrivers(drivers);
  // Devices its drivers add are bound as they come.
  bindDrivers();
  setIrqRouter({
    get running() {
      return machine.interrupts;
    },
    route: (irq, name, source) =>
      askNow(0, "irq.route", [irq, name, source]) as number,
    msi: (device, name, source) =>
      askNow(0, "irq.msi", [device, name, source]) as {
        vector: number;
        address: number;
        data: number;
      },
    mask: (vector, masked) => void tell(0, "irq.mask", vector, masked),
    free: (vector) => void tell(0, "irq.free", vector),
  });
  watchTree({
    added(d) {
      const p = d.parent!;
      const m: MirrorInfo = {
        parent: p.path(),
        bus: d.bus,
        name: d.name,
        description: d.description,
        ids: d.ids,
        resources: d.resources,
        usb: usbInfo(d),
      };
      tell(0, "device.added", m);
    },
    bound(d) {
      const s = statusOf(d);
      said.set(d.path(), s);
      tell(
        0,
        "device.bound",
        d.path(),
        d.driver !== null ? d.driver.name : null,
        d.problem,
        s,
        usbInfo(d),
      );
    },
    removed(d) {
      said.delete(d.path());
      tell(0, "device.removed", d.path());
    },
  });

  handle("probe", (_from, name: string, info: DeviceInfo) => {
    machine = { interrupts: info.interrupts, screen: info.screen };
    const driver = all.find((d) => d.name === name);
    if (driver === undefined) throw new Error(`no driver ${name} here`);
    const dev = place(info);
    const drop = (): void => {
      for (const l of dev.lines.splice(0)) l.free();
      const p = dev.parent!;
      p.children.splice(p.children.indexOf(dev), 1);
    };
    let inst;
    try {
      inst = driver.accepts?.(dev) === false ? null : driver.probe(dev);
    } catch (e) {
      drop();
      throw e;
    }
    if (inst === null) {
      drop();
      return null;
    }
    dev.driver = driver;
    dev.instance = inst;
    const status = statusOf(dev);
    said.set(info.path, status);
    if (inst.ready !== undefined)
      void settled(dev).then(() => tell(0, "ready", info.path));
    return { status, ready: inst.ready !== undefined };
  });

  // (Answered once those that devices were waiting for have started.)
  handle("drivers.files", (_from, files: FileDriver[]) => {
    registerDrivers(
      files.map((f) => (f.from.outside ? outsideUsbDriver(f) : standIn(f))),
    );
    return settled(root);
  });
  handle("drivers.forget", (_from, file: string) => forgetDrivers(file));
  handle("drivers.takeOver", async (_from, file: string) => {
    const { later, kept } = takeOver(file);
    const paths = (l: Device[]): string[] => l.map((d) => d.path());
    const not = { later: paths(later), kept: paths(kept) };
    await settled(root);
    return not;
  });

  handle(
    "driver.facts",
    (_from, path: string): Fact[] => deviceAt(path)?.instance?.facts?.() ?? [],
  );
  handle("driver.sensors", (_from, path: string) => sensorsAt(path));

  // Whether it hangs (agent.ts, watch).
  handle("alive", () => true);

  handle("remove", (_from, path: string) => {
    const dev = deviceAt(path);
    if (dev === null) return;
    for (const c of [...dev.children]) removeDevice(c);
    unbind(dev);
    said.delete(path);
    const p = dev.parent!;
    p.children.splice(p.children.indexOf(dev), 1);
  });

  handle("power.down", () => {
    eachDevice((d) => {
      try {
        d.instance?.powerDown?.();
      } catch (e) {
        print(`power down: ${d.path()}: ${e instanceof Error ? e.message : e}`);
      }
    });
  });

  // Real time (drivers' timers are devices'), and this agent's interrupts.
  setHost({
    now: () => timeNow(),
    poll() {
      dispatch();
      runTimers();
    },
    wait(until) {
      sayStatuses();
      for (const f of idle) f();
      irqWait(Math.min(until, nextTimer()));
    },
  });
}
