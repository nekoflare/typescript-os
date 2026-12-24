// Drivers' agents, agent 0's side. Every driver runs in an agent of its
// own (drivers that need each other share one: xHCI and the USB class
// drivers, PS/2's keyboard and mouse), which agent 0 starts when a device
// first matches: it keeps the buses and the interrupt controllers, finds
// the devices, matches drivers as ever (device.ts), and then asks the
// driver's agent to probe (driver-agent.ts), with what the device is.
//
// Agent 0 also routes the agent's interrupts (irq.route, irq.msi) and makes
// their vectors the agent's, whose own dispatch runs them; mirrors what
// the agent's drivers add to the tree (an ATA port's disk, USB devices:
// device.added, .bound, .removed) so the Devices app sees one tree;
// keeps the statuses the agent says; and says what PCI functions it found
// (pci.functions), for a driver that looks at another function than its
// own (a chipset's, those of its slot). What a driver gives the layers above
// it (NICs, PCM outputs, disks, input, the display) comes as calls and news
// too, which each layer's agent-0 half handles (net/nic.ts, ...).
//
// An agent may end before the system does: one that runs out of memory, and one
// that hangs, if its driver is from outside this repository. What it had is taken
// back here (ended).
//
//   registerAgentDrivers([{
//     name: "nvme",
//     spawn: () => new Worker(new URL("../drivers/nvme.ts", import.meta.url), { name: "nvme", driver: true }),
//     drivers: [nvmeDriver],
//   }]);
import {
  agentAlive,
  fbAddress,
  fbScreenHeight,
  fbScreenWidth,
  irqOwner,
  print,
} from "jsos:intrinsics";
import type { Worker } from "@/globals";
import {
  Device,
  allDevices,
  deviceAt,
  driverEnded,
  memoryOwner,
  needing,
  registerDrivers,
  removeDevice,
} from "./device";
import type {
  Bus,
  Driver,
  DriverInstance,
  DriverSource,
  Match,
  NotTaken,
} from "./device";
import {
  interruptStats,
  interruptsRunning,
  requestIrq,
  setCount,
} from "./irq/irq";
import type { Line } from "./irq/irq";
import { Phys } from "./io";
import {
  NoAnswer,
  addDriverAgent,
  ask,
  askNow,
  endedAgent,
  handle,
  tell,
  tellDriverAgents,
} from "./link";
import { controllerFor, pciQuiet } from "./pci/msi";
import { BRIDGES } from "./pci/bridges";
import type { BridgeCommand } from "./pci/bridges";
import { COMMAND_BUS_MASTER, address, pciCommand, pciDevices } from "./pci/pci";
import { emptyVirtioSlot } from "./virtio/mmio";
import type { Bar, Capability, PciFunction } from "./pci/pci";
import type { Irq, Resource } from "./resource";
import { sleep } from "./wait";
import type { Interface } from "@/usb/descriptors";
import type { DeviceDescriptor } from "@/usb/descriptors";

/** A PCI function as a driver's agent gets it: configuration space by its (ECAM) address. */
export type PciInfo = {
  segment: number;
  bus: number;
  device: number;
  fn: number;
  vendorId: number;
  deviceId: number;
  classCode: number;
  subclass: number;
  progIf: number;
  revision: number;
  headerType: number;
  subsystemVendor: number;
  subsystemId: number;
  bars: Bar[];
  capabilities: Capability[];
  interruptPin: number;
  interruptLine: number;
  secondaryBus: number | null;
  subordinateBus: number | null;
  configBase: number;
  host: string;
  /** Whether its host has an MSI controller (agent 0's, which irq.msi allocates from). */
  msi: boolean;
};

/** A PCI function's IDs and class, as agent 0 found it: for a driver that looks at others than its own (pci.functions: a chipset's, or those of its slot). */
export type PciIds = Pick<
  PciFunction,
  | "segment"
  | "bus"
  | "device"
  | "fn"
  | "vendorId"
  | "deviceId"
  | "revision"
  | "classCode"
  | "subclass"
  | "progIf"
>;

/** What a device is, for a driver's agent to probe. */
export type DeviceInfo = {
  path: string;
  bus: Bus;
  name: string;
  description: string;
  ids: string[];
  resources: Resource[];
  /** Its device tree node's path (the agent reads the tree itself). */
  fdt: string | null;
  pci: PciInfo | null;
  /** Whether interrupts are running (else drivers poll). */
  interrupts: boolean;
  /** The screen the bootloader left, if any (a display adapter takes it over), and the device whose memory it's in (its path; null: RAM's). */
  screen: {
    address: number;
    width: number;
    height: number;
    owner: string | null;
  } | null;
};

/** A USB device's or interface's node, as Devices shows it. */
export type UsbInfo = {
  device: {
    title: string;
    manufacturer: string;
    descriptor: DeviceDescriptor | null;
    hub: boolean;
  };
  interface: Interface | null;
};

/** A device a driver's agent added to the tree. */
export type MirrorInfo = {
  parent: string;
  bus: Bus;
  name: string;
  description: string;
  ids: string[];
  resources: Resource[];
  usb: UsbInfo | null;
};

/** How long a probe may take. */
const PROBE_MS = 10000;
/** How long an agent has to end what its devices do by themselves before the power goes. */
const DOWN_MS = 1000;

/** Drivers that share an agent. */
export type AgentDrivers = {
  /** The agent's name. */
  name: string;
  /** Starts it (once, when a device first matches one of its drivers). */
  spawn: () => Worker;
  drivers: Pick<Driver, "name" | "matches" | "from">[];
  /** Where their code isn't in the kernel: gets it. */
  load?: () => Promise<void>;
  /** The firmware their .inf names (firmware.ts). */
  firmware?: string[];
};

/** A driver in a file (`path`), for what the drivers of an agent that's in the kernel find. */
export type FileDriver = {
  name: string;
  matches: Match[];
  path: string;
  /** (One from outside has an agent of its own: sdk/usbhost.ts.) */
  from: DriverSource;
};

type Agent = {
  name: string;
  spawn: () => Worker;
  worker: Worker | null;
  /** Those that join its own drivers, when a device it finds matches. */
  files: FileDriver[];
  /** Its driver is from outside this repository: it's ended if it hangs. */
  outside: boolean;
  /** Why it ended, if it has: it isn't started again. */
  ended: string | null;
  /** What its drivers may ask for (firmwareOf). */
  firmware: readonly string[];
};

/** By their names, all that drivers were registered for. */
const named = new Map<string, Agent>();
/** Drivers' agents by number. */
const agents = new Map<number, Agent>();
/** What their drivers say of how they're going, by device path. */
const statuses = new Map<string, string>();
/** Drivers whose start the boot waits for (settleDevices), by device path. */
const readies = new Map<string, () => void>();
/** Interrupts routed for agents: vector -> its owner and the lines (one each time it was asked). */
const routed = new Map<number, { agent: number; lines: Line[] }>();

/** The drivers' agents there are. */
export function driverAgents(): number[] {
  return [...agents.keys()];
}

/** The firmware that agent's drivers may ask for. */
export function firmwareOf(agent: number): readonly string[] {
  return agents.get(agent)?.firmware ?? [];
}

const whenEnded: ((agent: number, why: string) => void)[] = [];

/** `f` hears of a driver's agent that ended by itself or was ended, once, and why. */
export function onDriverEnded(f: (agent: number, why: string) => void): void {
  whenEnded.push(f);
}

/** Before the power goes, or the machine starts again, when nothing else is to be done: drivers whose devices do things by themselves end that (DriverInstance.powerDown). */
export function powerDownDrivers(): void {
  for (const [agent, a] of agents) {
    if (!agentAlive(agent)) continue;
    try {
      askNow(agent, "power.down", [], DOWN_MS);
    } catch (e) {
      print(`power down: ${a.name}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

function agentOf(a: Agent): number {
  if (a.ended !== null) throw new Error(a.ended);
  if (a.worker === null) {
    const w = a.spawn();
    w.onerror = (e) => {
      print(`${a.name}: ${e.message}`);
      e.preventDefault();
      // (It ran out of memory; and it says so before it's gone.)
      const gone = (): void => {
        if (!agentAlive(w.agent)) ended(a, `its agent ended: ${e.message}`);
      };
      gone();
      void sleep(20).then(gone);
    };
    a.worker = w;
    agents.set(w.agent, a);
    addDriverAgent(w.agent);
    if (a.files.length) tell(w.agent, "drivers.files", a.files);
    if (a.outside) void watch(a, w.agent);
  }
  return a.worker.agent;
}

// ---------------------------------------------------------------- agents that end

/** How often a driver from outside is asked whether it still answers (ms), and for how many seconds it may not. */
const LOOK_MS = 5000;
const PATIENCE = 10;

/**
 * Ends an agent whose driver is from outside once it hangs. As long as one
 * never waits, nothing runs that comes after drivers: not the filesystem, so
 * nobody could log on, or take the driver away.
 */
async function watch(a: Agent, agent: number): Promise<void> {
  while (a.ended === null) {
    let there = false;
    ask(agent, "alive").then(
      () => (there = true),
      // (It has no answer yet, but it's there to say so.)
      () => (there = agentAlive(agent)),
    );
    // (Second by second: a machine that was stopped for a while goes on with one of them.)
    for (let i = 0; i < PATIENCE && !there; i++) await sleep(i ? 1000 : 100);
    if (a.ended !== null) return;
    if (!there) return hangs(a);
    await sleep(LOOK_MS);
  }
}

/** Ends an agent that hangs, wherever it is. */
function hangs(a: Agent): void {
  if (a.worker === null || a.ended !== null) return;
  print(`${a.name}: it hangs, and is ended`);
  a.worker.terminate();
  ended(a, "it hung, and was ended");
}

/** An agent is there no more, and took nothing back itself: its interrupts are freed, what its drivers gave the layers goes, and its devices are quieted, and say why. */
function ended(a: Agent, why: string): void {
  const agent = a.worker?.agent;
  if (agent === undefined || a.ended !== null) return;
  a.ended = why;
  agents.delete(agent);
  for (const [v, r] of [...routed]) {
    if (r.agent !== agent) continue;
    routed.delete(v);
    irqOwner(v, 0);
    for (const line of r.lines) line.free();
  }
  const had = allDevices().filter((d) => agentOfDevice(d) === agent);
  // (Before others have the devices.)
  for (const d of had) if (d.pci !== null) pciQuiet(d.pci);
  endedAgent(agent);
  for (const f of whenEnded) f(agent, why);
  for (const d of had) {
    const path = d.path();
    statuses.delete(path);
    readies.get(path)?.();
    readies.delete(path);
    // (What it found, its parent's agent knew.)
    if (d.mirror) {
      if (d.parent !== null && !(d.parent.mirror && had.includes(d.parent)))
        removeDevice(d);
    } else driverEnded(d);
  }
  // (USB's: hw/sdk/usbhost.ts.)
  tellDriverAgents("agent.ended", agent, why);
}

/** An agent for a driver from outside, of devices that another agent finds (sdk/usbhost.ts): `start` starts it, the first time, and says its number; `hangs` ends it, wherever it is. */
export function agentOnItsOwn(
  name: string,
  spawn: () => Worker,
): { start(): number; hangs(): void } {
  const a = newAgent(name, spawn, true);
  return { start: () => agentOf(a), hangs: () => hangs(a) };
}

const newAgent = (
  name: string,
  spawn: () => Worker,
  outside: boolean,
  firmware: readonly string[] = [],
): Agent => ({
  name,
  spawn,
  worker: null,
  files: [],
  outside,
  ended: null,
  firmware,
});

function pciInfo(f: PciFunction): PciInfo {
  if (!(f.config instanceof Phys))
    throw new Error("its configuration space isn't memory (ECAM)");
  return {
    segment: f.segment,
    bus: f.bus,
    device: f.device,
    fn: f.fn,
    vendorId: f.vendorId,
    deviceId: f.deviceId,
    classCode: f.classCode,
    subclass: f.subclass,
    progIf: f.progIf,
    revision: f.revision,
    headerType: f.headerType,
    subsystemVendor: f.subsystemVendor,
    subsystemId: f.subsystemId,
    bars: f.bars,
    capabilities: f.capabilities,
    interruptPin: f.interruptPin,
    interruptLine: f.interruptLine,
    secondaryBus: f.secondaryBus,
    subordinateBus: f.subordinateBus,
    configBase: f.config.base,
    host: f.host.name,
    msi: controllerFor(f) !== null,
  };
}

function describe(dev: Device): DeviceInfo {
  return {
    path: dev.path(),
    bus: dev.bus,
    name: dev.name,
    description: dev.description,
    ids: dev.ids,
    resources: dev.resources,
    fdt: dev.fdt !== null ? dev.fdt.path() : null,
    pci: dev.pci !== null ? pciInfo(dev.pci) : null,
    interrupts: interruptsRunning(),
    screen:
      fbScreenWidth() > 0
        ? {
            address: fbAddress(),
            width: fbScreenWidth(),
            height: fbScreenHeight(),
            owner: memoryOwner(fbAddress())?.path() ?? null,
          }
        : null,
  };
}

/** A driver's instance in another agent: what it said its status was, and how to let it go. */
export type AgentInstance = DriverInstance & { agent: number };

/** The agent a device's driver runs in, or null (none, or agent 0's own: a bus). */
export function agentOfDevice(dev: Device): number | null {
  const i = dev.instance as AgentInstance | null;
  return i !== null && typeof i.agent === "number" ? i.agent : null;
}

/** (facts.ts: apps ask a device's driver themselves.) */
handle("driver.agent", (_from, path: string): number | null => {
  const dev = deviceAt(path);
  return dev === null ? null : agentOfDevice(dev);
});

/** Devices being probed, by path: the agent probing each (which may ask for things for it meanwhile). */
const probing = new Map<string, number>();

/** The agent that has `dev` (or is probing it), or null. */
export function agentHaving(dev: Device): number | null {
  return probing.get(dev.path()) ?? agentOfDevice(dev);
}

function probe(a: Agent, driver: string, dev: Device): AgentInstance | null {
  const agent = agentOf(a);
  const path = dev.path();
  probing.set(path, agent);
  let r: { status: string; ready: boolean } | null;
  try {
    r = askNow(agent, "probe", [driver, describe(dev)], PROBE_MS) as {
      status: string;
      ready: boolean;
    } | null;
  } catch (e) {
    // (What it had of the device it has no longer.)
    if (a.outside && e instanceof NoAnswer) {
      hangs(a);
      if (dev.pci !== null) pciQuiet(dev.pci);
      throw new Error("it hung as it started, and was ended");
    }
    throw e;
  } finally {
    probing.delete(path);
  }
  if (r === null) return null;
  statuses.set(path, r.status);
  const inst: AgentInstance = {
    agent,
    status: () => statuses.get(path) ?? "",
    remove: () => {
      try {
        askNow(agent, "remove", [path], PROBE_MS);
      } catch (e) {
        if (!a.outside || !(e instanceof NoAnswer)) throw e;
        // (It has let go of it then, too.)
        inst.agent = 0;
        hangs(a);
        if (dev.pci !== null) pciQuiet(dev.pci);
      }
    },
  };
  if (r.ready)
    inst.ready = new Promise<void>((resolve) => readies.set(path, resolve));
  return inst;
}

/**
 * Drivers that run in agents of their own: each matched here by its `name`
 * and `matches`, and probed there. (Only those for devices agent 0 finds:
 * what drivers there find, the agent's other drivers bind.) Where the
 * drivers' code has to be loaded, that's when a device first matches: that
 * device, and others that come meanwhile, wait for it.
 */
export function registerAgentDrivers(list: AgentDrivers[]): void {
  const all: Driver[] = [];
  for (const { name, spawn, drivers, load, firmware = [] } of list) {
    const outside = drivers.some((d) => d.from?.outside === true);
    const a = newAgent(name, spawn, outside, firmware);
    // (A file's doesn't take the place of the kernel's: those came first.)
    if (!named.has(name)) named.set(name, a);
    const need = load !== undefined ? needing(load) : null;
    for (const d of drivers)
      all.push({
        name: d.name,
        matches: d.matches,
        from: d.from,
        probe: (dev) => {
          if (emptyVirtioSlot(dev)) return null;
          need?.(d.name);
          return probe(a, d.name, dev);
        },
      });
  }
  registerDrivers(all);
}

/**
 * Drivers that are files, for what the drivers of agent `name` find (USB's
 * controllers, interfaces): that agent has them loaded, and serves them
 * besides its own. Settles once those that devices were waiting for have
 * started.
 */
export async function registerJoiningDrivers(
  name: string,
  files: FileDriver[],
): Promise<void> {
  const a = named.get(name);
  if (a === undefined) throw new Error(`no drivers' agent is called ${name}`);
  a.files.push(...files);
  if (a.worker !== null) await ask(a.worker.agent, "drivers.files", files);
}

/** Device.ts's forgetDrivers, for those of `file` that joined agents. */
export function forgetJoiningDrivers(file: string): void {
  for (const a of named.values()) {
    const left = a.files.filter((f) => f.from.file !== file);
    if (left.length === a.files.length) continue;
    a.files = left;
    if (a.worker !== null) tell(a.worker.agent, "drivers.forget", file);
  }
}

/** Device.ts's takeOver, for those of `file` that joined agents. Settles once what they took has started. */
export async function takeOverJoined(file: string): Promise<NotTaken> {
  const all: NotTaken = { later: [], kept: [] };
  for (const a of named.values()) {
    if (a.worker === null || !a.files.some((f) => f.from.file === file))
      continue;
    const paths = (await ask(
      a.worker.agent,
      "drivers.takeOver",
      file,
    )) as Record<keyof NotTaken, string[]>;
    for (const what of ["later", "kept"] as const)
      for (const path of paths[what]) {
        const dev = deviceAt(path);
        if (dev !== null) all[what].push(dev);
      }
  }
  return all;
}

// ---------------------------------------------------------------- what agents ask

function route(
  from: number,
  line: Line,
  before: Set<number>,
  what: string,
): number {
  const v = line.vector;
  const had = routed.get(v);
  if (
    (before.has(v) && had === undefined) ||
    (had !== undefined && had.agent !== from)
  ) {
    line.free();
    throw new Error(
      `${what}: its interrupt is shared with a device another agent has`,
    );
  }
  if (had !== undefined) had.lines.push(line);
  else routed.set(v, { agent: from, lines: [line] });
  irqOwner(v, from);
  return v;
}

const busy = (): Set<number> => new Set(interruptStats().map((s) => s.vector));

handle("irq.route", (from, irq: Irq, name: string, source: string) => {
  if (!agents.has(from)) throw new Error("not a driver's agent");
  const before = busy();
  return route(
    from,
    requestIrq(irq, name, source, () => {}),
    before,
    source,
  );
});

handle("irq.msi", (from, path: string, name: string, source: string) => {
  if (!agents.has(from)) throw new Error("not a driver's agent");
  const f = deviceAt(path)?.pci ?? null;
  const mc = f !== null ? controllerFor(f) : null;
  if (mc === null) throw new Error(`${path}: no MSI controller`);
  const before = busy();
  // Masking and turning it off are at the device: the agent's.
  const m = mc.alloc(
    name,
    source,
    { mask: () => {}, release: () => {} },
    () => {},
  );
  route(from, m.line, before, source);
  return { vector: m.line.vector, address: m.address, data: m.data };
});

handle("pci.functions", (from): PciIds[] => {
  if (!agents.has(from)) throw new Error("not a driver's agent");
  return pciDevices().map((f) => ({
    segment: f.segment,
    bus: f.bus,
    device: f.device,
    fn: f.fn,
    vendorId: f.vendorId,
    deviceId: f.deviceId,
    revision: f.revision,
    classCode: f.classCode,
    subclass: f.subclass,
    progIf: f.progIf,
  }));
});

handle(BRIDGES, (from, path: string, master: boolean): BridgeCommand[] => {
  const dev = deviceAt(path);
  if (dev === null || dev.pci === null || agentHaving(dev) !== from)
    throw new Error(`${path}: not a PCI function of that agent's`);
  const out: BridgeCommand[] = [];
  for (let up = dev.pci.upstream; up !== null; up = up.upstream) {
    const before = pciCommand(up, master ? COMMAND_BUS_MASTER : 0);
    out.unshift({ address: address(up), before, after: up.config.u16(4) });
  }
  return out;
});

handle("irq.mask", (from, v: number, masked: boolean) => {
  const r = routed.get(v);
  if (r === undefined || r.agent !== from) return;
  if (masked) r.lines[0].mask();
  else r.lines[0].unmask();
});

handle("irq.free", (from, v: number) => {
  const r = routed.get(v);
  if (r === undefined || r.agent !== from) return;
  const line = r.lines.pop();
  if (r.lines.length === 0) {
    routed.delete(v);
    irqOwner(v, 0);
  }
  line?.free();
});

function mirrorUsb(u: UsbInfo | null, node: Device): Device["usb"] {
  if (u === null) return null;
  const d = u.device;
  // What Devices reads of the core's UsbDevice.
  const device = {
    title: d.title,
    manufacturer: d.manufacturer,
    descriptor: d.descriptor,
    downstream: d.hub ? {} : null,
    node,
  };
  return { device, interface: u.interface } as unknown as Device["usb"];
}

handle("device.added", (from, m: MirrorInfo) => {
  if (!agents.has(from)) return;
  const parent = deviceAt(m.parent);
  if (parent === null) return;
  const d = new Device(m.bus, m.name, m.description);
  d.mirror = true;
  d.ids = m.ids;
  d.resources = m.resources;
  d.usb = mirrorUsb(m.usb, d);
  // (Not addDevice: its drivers are the agent's, not agent 0's to bind.)
  parent.add(d);
});

handle(
  "device.bound",
  (
    from,
    path: string,
    driver: string | null,
    problem: string | null,
    status: string,
    usb: UsbInfo | null,
  ) => {
    const d = deviceAt(path);
    if (d === null || !agents.has(from)) return;
    statuses.set(path, status);
    d.driver =
      driver === null ? null : { name: driver, matches: [], probe: () => null };
    d.instance =
      driver === null
        ? null
        : ({
            agent: from,
            status: () => statuses.get(path) ?? "",
          } as AgentInstance);
    d.problem = problem;
    if (usb !== null) d.usb = mirrorUsb(usb, d);
  },
);

handle("device.removed", (from, path: string) => {
  const d = deviceAt(path);
  if (d === null || !agents.has(from)) return;
  removeDevice(d);
  statuses.delete(path);
});

handle(
  "status",
  (from, changed: [string, string][], counts: [number, number][]) => {
    if (!agents.has(from)) return;
    for (const [path, s] of changed) statuses.set(path, s);
    for (const [v, n] of counts)
      if (routed.get(v)?.agent === from) setCount(v, n);
  },
);

handle("ready", (from, path: string) => {
  if (!agents.has(from)) return;
  readies.get(path)?.();
  readies.delete(path);
});
