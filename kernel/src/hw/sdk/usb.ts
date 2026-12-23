// USB interfaces, for a driver from outside in its own agent, and the serial
// ports it may make of them: the side of tsos:driver (v1.ts) that defineUsbDriver
// and addSerial are. The devices are another agent's, which has their
// controllers: it asks this one whether the driver takes an interface, and does
// what the driver asks of it (usbhost.ts, which says how the two talk).
import { Device } from "@/hw/device";
import type { Driver } from "@/hw/device";
import { ask, handle, tell } from "@/hw/link";
import { addSerial, removeSerial } from "@/serial";
import type { LineEvent, LineSettings, ModemStatus, Parity } from "@/serial";
import { Bound } from "./bound";
import {
  bytes,
  callback,
  describe,
  finite,
  oneOf,
  options,
  text,
  whole,
} from "./check";
import type { UsbAbout, UsbAnswer } from "./usbhost";
import type * as Sdk from "tsos:driver";

/** The most a transfer moves (usb/hcd.ts's MAX_TRANSFER). */
const MAX_TRANSFER = 1 << 20;

/** What the agent of USB's controllers said of a device: that agent, its token there. */
type Given = { host: number; token: number; about: UsbAbout };
const given = new WeakMap<Device, Given>();

const STATUSES = ["stall", "timeout", "cancelled", "gone"] as const;
class UsbError extends Error implements Sdk.UsbError {
  override readonly name = "UsbError";
  constructor(
    message: string,
    readonly status: Sdk.UsbError["status"],
  ) {
    super(message);
  }
}

const TYPES = { standard: 0, class: 0x20, vendor: 0x40 } as const;
const RECIPIENTS = { device: 0, interface: 1, endpoint: 2 } as const;
const DIR_IN = 0x80;

/** A request as it goes to the device, but for its length. */
function request(what: string, setup: Sdk.UsbSetup, way: number) {
  const o = options(what, setup, ["type", "to", "request", "value", "index"]);
  const type = oneOf(`${what}: type`, o.type, ["standard", "class", "vendor"]);
  const to = oneOf(`${what}: to`, o.to, ["device", "interface", "endpoint"]);
  return {
    requestType: way | TYPES[type] | RECIPIENTS[to],
    request: whole(`${what}: request`, o.request, 0, 0xff),
    value: whole(`${what}: value`, o.value ?? 0, 0, 0xffff),
    index: whole(`${what}: index`, o.index ?? 0, 0, 0xffff),
  };
}

export class UsbBound extends Bound {
  readonly device: Sdk.UsbInterface;
  private readonly from: Given;

  constructor(name: string, dev: Device) {
    super(name, dev);
    const g = given.get(dev);
    if (g === undefined) throw new Error(`${dev.path()} isn't a USB interface`);
    this.from = g;
    const isGone = (): boolean => this.gone;
    const { endpoints, path: _, ...about } = g.about;
    this.device = this.known({
      ...about,
      path: this.path,
      endpoints: Object.freeze(
        endpoints.map(({ address, type, packetSize }) =>
          Object.freeze<Sdk.UsbEndpoint>({
            address,
            direction: address & DIR_IN ? "in" : "out",
            type:
              type === 1 ? "isochronous" : type === 2 ? "bulk" : "interrupt",
            packetSize,
          }),
        ),
      ),
      get gone(): boolean {
        return isGone();
      },
      controlIn: async (setup: Sdk.UsbSetup, length: number) => {
        const s = request("controlIn", setup, DIR_IN);
        whole("controlIn: its length", length, 0, 0xffff);
        return (await this.ask(
          "control",
          { ...s, length },
          null,
        )) as Uint8Array;
      },
      controlOut: async (setup: Sdk.UsbSetup, b?: Uint8Array) => {
        const s = request("controlOut", setup, 0);
        const data =
          b === undefined ? new Uint8Array(0) : bytes("controlOut: bytes", b);
        whole("controlOut: how many bytes", data.length, 0, 0xffff);
        await this.ask("control", { ...s, length: data.length }, data);
      },
      read: async (e: Sdk.UsbEndpoint, length: number) => {
        const at = this.endpoint("read", e, "in");
        whole("read: its length", length, 1, MAX_TRANSFER);
        return (await this.ask("transfer", at, length)) as Uint8Array;
      },
      write: async (e: Sdk.UsbEndpoint, b: Uint8Array) => {
        const at = this.endpoint("write", e, "out");
        whole("write: how many", bytes("write", b).length, 0, MAX_TRANSFER);
        await this.ask("transfer", at, b);
      },
      cancel: async (e: Sdk.UsbEndpoint) => {
        await this.ask("cancel", this.endpoint("cancel", e));
      },
      clearHalt: async (e: Sdk.UsbEndpoint) => {
        await this.ask("clear", this.endpoint("clearHalt", e));
      },
      problem: (why: string | null) => this.wrong(why),
    });
  }

  /** The address of an endpoint that's this interface's, and goes that way. */
  private endpoint(what: string, e: unknown, way?: "in" | "out"): number {
    const mine = this.device.endpoints.find((x) => x === e);
    if (mine === undefined)
      throw new TypeError(`${what}: it isn't one of the interface's endpoints`);
    if (mine.type === "isochronous")
      throw new TypeError(`${what}: not on an isochronous endpoint`);
    if (way !== undefined && mine.direction !== way)
      throw new TypeError(`${what}: the endpoint goes ${mine.direction}`);
    return mine.address;
  }

  private async ask(what: string, ...args: unknown[]): Promise<unknown> {
    if (this.gone) throw new UsbError(`${this.path} is gone`, "gone");
    try {
      return await ask(
        this.from.host,
        `sdk.usb.${what}`,
        this.from.token,
        ...args,
      );
    } catch (e) {
      const fault = (e as { fault?: unknown }).fault;
      throw new UsbError(
        e instanceof Error ? e.message : String(e),
        this.gone ? "gone" : (STATUSES.find((s) => s === fault) ?? "error"),
      );
    }
  }

  serial(hardware: Sdk.SerialHardware): Sdk.Serial {
    const what = "addSerial";
    this.alive(what);
    const o = options(what, hardware, [
      "description",
      "open",
      "close",
      "setLine",
      "setModem",
      "setBreak",
      "write",
    ]);
    type Hardware = Sdk.SerialHardware;
    const f = <K extends Exclude<keyof Hardware, "description">>(name: K) =>
      callback<Hardware[K]>(`${what}: ${name}`, o[name]);
    const description = text(`${what}: description`, o.description);
    const open = f("open");
    const close = f("close");
    const setLine = f("setLine");
    const setModem = f("setModem");
    const setBreak = f("setBreak");
    const write = f("write");
    const control = queue();
    const writes = queue();
    const line = (asked: LineSettings, set: unknown): LineSettings =>
      set === undefined ? asked : lineOf(set);
    const port = addSerial(this.dev, "ttyUSB", {
      describe: () => description,
      open: (l, dtr, rts) =>
        control(async () => line(l, await open({ ...l }, dtr, rts))),
      close: () => control(async () => void (await close())),
      setLine: (l) => control(async () => line(l, await setLine({ ...l }))),
      setModem: (dtr, rts) =>
        control(async () => void (await setModem(dtr, rts))),
      setBreak: (on) => control(async () => void (await setBreak(on))),
      write: (b) => writes(async () => void (await write(b))),
    });
    this.layers.push(() => removeSerial(port));
    const changed = (s: Partial<ModemStatus>, e: LineEvent[]): void => {
      if (!this.released) port.changed(s, e);
    };
    return {
      name: port.name,
      room: (n) => port.room(whole("room: how many", n, 1, MAX_ROOM)),
      received: (b) => {
        const data = bytes("received", b);
        if (!this.released) port.received(data.slice());
      },
      lines: (l) => {
        const names = ["cts", "dsr", "dcd", "ri"] as const;
        const given = options("lines", l, names);
        const s: Partial<ModemStatus> = {};
        for (const n of names)
          if (given[n] !== undefined) s[n] = given[n] === true;
        changed(s, []);
      },
      event: (e) =>
        changed({}, [
          oneOf("event", e, ["break", "framing", "parity", "overrun"]),
        ]),
    };
  }

  protected override tellProblem(why: string | null): void {
    tell(this.from.host, "sdk.usb.problem", this.from.token, why);
  }

  protected takeBack(): void {
    // (What was under way is called off by whoever has the controller.)
  }
}

/** What a port has room for at most (serial.ts's SERIAL_WINDOW): more would never settle. */
const MAX_ROOM = 16384;

/** Functions run one after another: each once those before it have settled. */
function queue(): <T>(f: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (f) => {
    const run = last.then(f);
    last = run.catch(() => undefined);
    return run;
  };
}

function lineOf(set: unknown): LineSettings {
  const o = options("a line", set, [
    "rate",
    "dataBits",
    "parity",
    "stopBits",
    "rtscts",
  ]);
  // (serial.ts checks what they are.)
  return {
    rate: finite("a line: rate", o.rate),
    dataBits: o.dataBits as LineSettings["dataBits"],
    parity: o.parity as Parity,
    stopBits: o.stopBits as LineSettings["stopBits"],
    rtscts: o.rtscts === true,
  };
}

// ---------------------------------------------------------------- the agent

/** A device of this agent's for the one at `path`: what the layers know it by. */
function deviceOf(path: string): Device {
  let d = new Device("root", "", "");
  for (const name of path.split("/"))
    if (name !== "") d = d.add(new Device("usb", name, ""));
  return d;
}

/** Answers the agent of USB's controllers for `driver`, whose probe is of a UsbBound; what's given `beforeIdle` runs each time the agent has nothing to do. */
export function serveUsb(
  driver: Driver,
  beforeIdle: (f: () => void) => void,
): void {
  type Bound = { from: number; status: () => string; stop: () => void };
  const bound = new Map<number, Bound>();
  const said = new Map<number, string>();

  handle("sdk.usb.start", (from, token: number, about: UsbAbout): UsbAnswer => {
    const dev = deviceOf(about.path);
    given.set(dev, { host: from, token, about });
    const inst = driver.probe(dev);
    if (inst === null) return null;
    const status = (): string => inst.status?.() ?? "";
    bound.set(token, { from, status, stop: () => inst.remove?.() });
    const now = status();
    said.set(token, now);
    void inst.ready?.then(() => tell(from, "sdk.usb.ready", token));
    return { status: now, ready: inst.ready !== undefined };
  });
  handle("sdk.usb.stop", (from, token: number) => {
    const b = bound.get(token);
    if (b === undefined || b.from !== from) return;
    bound.delete(token);
    said.delete(token);
    b.stop();
  });
  beforeIdle(() => {
    for (const [token, b] of bound) {
      const s = b.status();
      if (said.get(token) === s) continue;
      said.set(token, s);
      tell(b.from, "sdk.usb.says", token, s);
    }
  });
}
