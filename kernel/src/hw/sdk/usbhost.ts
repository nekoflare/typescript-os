// USB devices for drivers from outside (loader/sdk.ts), the side of the agent
// that has USB's controllers. The other drivers of USB devices join that agent;
// one from outside doesn't: it has an agent of its own, as those of PCI devices
// have, so that if it hangs, or ends, the keyboard and the disks go on. Here is
// what stands in for it: a driver that matches what it does, and asks its agent
// (usb.ts) whether it takes an interface; and what the driver asks of its device
// from there, which comes as calls and is done here:
//
//   sdk.usb (to agent 0)     which agent the driver in FILE has: it's started
//   sdk.usb.hangs            that it doesn't answer: agent 0 ends it (../agent.ts)
//   agent.ended (from there) that an agent has ended, and why
//   sdk.usb.start, .stop     to the driver: an interface, by a number (its
//                            token), which all the others say
//   sdk.usb.control, .transfer, .cancel, .clear    from the driver
//   sdk.usb.says, .ready, .problem                 news from the driver
//
// A driver can only reach the interface it has: its endpoints, and the default
// pipe, where standard requests may only ask (the core keeps the device's
// address, configuration and interfaces).
import { NotYet, deviceAt, driverEnded, needing } from "@/hw/device";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { ask, handle, tell } from "@/hw/link";
import { timer } from "@/hw/wait";
import type { UsbDevice } from "@/usb/core";
import type { Setup } from "@/usb/hcd";

/** What a driver is told of the interface it's asked about. */
export type UsbAbout = {
  path: string;
  vendor: number;
  product: number;
  release: number;
  manufacturerName: string;
  productName: string;
  serialNumber: string;
  speed: "low" | "full" | "high" | "super";
  number: number;
  class: number;
  subclass: number;
  protocol: number;
  /** `type`: as the endpoint's descriptor has it (usb/hcd.ts's XFER_...). */
  endpoints: { address: number; type: number; packetSize: number }[];
  descriptors: Uint8Array;
};
/** What it answers: null if it doesn't take it. `ready`: it says so once it has started. */
export type UsbAnswer = { status: string; ready: boolean } | null;

/** How long a driver may take until it has said whether it takes a device. */
const START_MS = 10000;
/** What a driver may have under way with a device at once. */
const MAX_UNDER_WAY = 256;

/** An interface a driver from outside has, or is asked about. */
type Given = {
  agent: number;
  dev: Device;
  usb: UsbDevice;
  endpoints: number[];
  status: string;
  underWay: number;
  started: () => void;
};
const given = new Map<number, Given>();
let last = 0;

function about(dev: Device): UsbAbout {
  const { device: u, interface: i } = dev.usb!;
  const d = u.descriptor!;
  return {
    path: dev.path(),
    vendor: d.vendor,
    product: d.product,
    release: d.release,
    manufacturerName: u.manufacturer,
    productName: u.product,
    serialNumber: u.serial,
    speed: u.speed === "super+" || u.speed === "super++" ? "super" : u.speed,
    number: i!.number,
    class: i!.class,
    subclass: i!.subclass,
    protocol: i!.protocol,
    endpoints: i!.endpoints.map((e) => ({
      address: e.address,
      type: e.type,
      packetSize: e.maxPacket,
    })),
    descriptors: i!.descriptors,
  };
}

/** `p`, or a throw if that takes longer than the driver in `file` may. */
function inTime<T>(file: string, p: Promise<T>): Promise<T> {
  const t = timer(START_MS);
  return Promise.race([
    p.finally(() => t.cancel()),
    t.done.then(() => {
      tell(0, "sdk.usb.hangs", file);
      throw new Error("it doesn't say whether it takes the device");
    }),
  ]);
}

/** The driver lets go of the interface, or has to. */
function letGo(token: number): void {
  const g = given.get(token);
  if (g === undefined) return;
  given.delete(token);
  tell(g.agent, "sdk.usb.stop", token);
  g.started();
  if (!g.usb.gone)
    for (const e of g.endpoints) void g.usb.cancel(e).catch(() => {});
}

/** The drivers' agents that have ended, and why. */
const ended = new Map<number, string>();
handle("agent.ended", (from, agent: number, why: string) => {
  if (from !== 0) return;
  ended.set(agent, why);
  const had = [...given].filter(([, g]) => g.agent === agent);
  for (const [token] of had) letGo(token);
  // (One that was only asked about has no driver yet.)
  for (const [, { dev }] of had) if (dev.driver !== null) driverEnded(dev);
});

/** What stands in for the driver `name`, from outside, in this agent. */
export function outsideUsbDriver({
  name,
  matches,
  from,
}: Pick<Driver, "name" | "matches" | "from">): Driver {
  let agent = 0;
  const need = needing(async () => {
    agent = (await ask(0, "sdk.usb", from!.file)) as number;
  });
  // What it said of each device: it's asked once, and the device probed again
  // then. (A device it had, and let go of, it's asked about again.)
  const said = new WeakMap<
    Device,
    { took: DriverInstance | null } | { threw: Error }
  >();

  async function start(dev: Device): Promise<void> {
    const token = ++last;
    const usb = dev.usb!.device;
    let started = (): void => {};
    const ready = new Promise<void>((resolve) => (started = resolve));
    const g: Given = {
      agent,
      dev,
      usb,
      endpoints: dev.usb!.interface!.endpoints.map((e) => e.address),
      status: "",
      underWay: 0,
      started,
    };
    given.set(token, g);
    try {
      const why = ended.get(agent);
      if (why !== undefined) throw new Error(why);
      const answer = (await inTime(
        from!.file,
        ask(agent, "sdk.usb.start", token, about(dev)),
      )) as UsbAnswer;
      if (answer === null) {
        given.delete(token);
        said.set(dev, { took: null });
        return;
      }
      // (It may be unplugged by now, and nobody probe it again.)
      if (usb.gone || deviceAt(dev.path()) !== dev) return letGo(token);
      // (What it has said since is newer.)
      g.status ||= answer.status;
      said.set(dev, {
        took: {
          status: () => g.status,
          remove: () => letGo(token),
          ...(answer.ready && { ready }),
        },
      });
    } catch (e) {
      letGo(token);
      said.set(dev, { threw: e instanceof Error ? e : new Error(String(e)) });
    }
  }

  return {
    name,
    matches,
    from,
    probe(dev) {
      need(name);
      const s = said.get(dev);
      if (s === undefined)
        throw new NotYet(`Its driver, ${name}, is being started.`, start(dev));
      if ("threw" in s) throw s.threw;
      if (s.took !== null) said.delete(dev);
      return s.took;
    },
  };
}

// ---------------------------------------------------------------- what drivers ask

/** An Error the driver gets with the reason (link.ts passes `fault` on). */
const failure = (message: string, fault: string): Error =>
  Object.assign(new Error(message), { fault });

/** Does `f` with what `from` knows by `token`; what fails says why. */
async function use<T>(
  from: number,
  token: number,
  f: (g: Given) => Promise<T>,
): Promise<T> {
  const g = given.get(token);
  if (g === undefined || g.agent !== from)
    throw failure("the device is gone", "gone");
  try {
    return await f(g);
  } catch (e) {
    const status = (e as { status?: unknown }).status;
    throw failure(
      e instanceof Error ? e.message : String(e),
      typeof status === "string" ? status : "error",
    );
  }
}

/** The same with a transfer, of which there may be so many at once. */
const transfer = <T>(
  from: number,
  token: number,
  f: (g: Given) => Promise<T>,
): Promise<T> =>
  use(from, token, async (g) => {
    if (g.underWay >= MAX_UNDER_WAY)
      throw new RangeError(`${MAX_UNDER_WAY} transfers are under way already`);
    g.underWay++;
    try {
      return await f(g);
    } finally {
      g.underWay--;
    }
  });

function endpointOf(g: Given, address: number): number {
  if (!g.endpoints.includes(address))
    throw new RangeError(`the interface has no endpoint ${address}`);
  return address;
}

handle(
  "sdk.usb.control",
  (from, token: number, s: Setup, bytes: Uint8Array | null) =>
    transfer(from, token, async ({ usb }) => {
      if ((s.requestType & 0xe0) === 0)
        throw new RangeError("standard requests that set are the system's");
      return bytes === null
        ? usb.controlIn(s.requestType, s.request, s.value, s.index, s.length)
        : usb
            .controlOut(
              s.requestType,
              s.request,
              s.value,
              s.index,
              bytes.length ? bytes : undefined,
            )
            .then(() => null);
    }),
);
handle(
  "sdk.usb.transfer",
  (from, token: number, address: number, data: number | Uint8Array) =>
    transfer(from, token, async (g) => {
      const got = await g.usb.transfer(endpointOf(g, address), data);
      return typeof data === "number" ? got : null;
    }),
);
handle("sdk.usb.cancel", (from, token: number, address: number) =>
  use(from, token, (g) => g.usb.cancel(endpointOf(g, address))),
);
handle("sdk.usb.clear", (from, token: number, address: number) =>
  use(from, token, (g) => g.usb.clearHalt(endpointOf(g, address))),
);

/** What the driver of `token` says, if it's `from`'s. */
const of = (from: number, token: number): Given | undefined => {
  const g = given.get(token);
  return g?.agent === from ? g : undefined;
};
handle("sdk.usb.says", (from, token: number, status: string) => {
  const g = of(from, token);
  if (g !== undefined) g.status = status;
});
handle("sdk.usb.ready", (from, token: number) => of(from, token)?.started());
handle("sdk.usb.problem", (from, token: number, why: string | null) => {
  // (The device is this agent's, for agent 0.)
  const g = of(from, token);
  if (g !== undefined) tell(0, "device.problem", g.dev.path(), why);
});
