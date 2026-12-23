// A device that a driver from outside has, whatever its bus: what the driver took
// of it is written down here, and taken back when it stops, or when its start
// failed, in an order in which nothing is used after it's gone. Every function
// of the driver's is called through `Bound.call`: a throw is the device's
// problem, once, and never the kernel's. A PCI function's is in v1.ts, a USB
// interface's in usb.ts; the network cards that both may be are here.
import { print, runMicrotasks } from "jsos:intrinsics";
import type { Device, DriverInstance } from "@/hw/device";
import { tell } from "@/hw/link";
import { sleep } from "@/hw/wait";
import { addNic, removeNic } from "@/net/nic";
import type { Nic } from "@/net/nic";
import {
  bytes,
  callback,
  describe,
  finite,
  options,
  text,
  whole,
} from "./check";
import type * as Sdk from "tsos:driver";

/** What a driver's `start` may give. */
type Started = ReturnType<Sdk.Driver["start"]>;

/** The Bound of each device a driver was given. */
const bound = new WeakMap<object, Bound>();

/** That of what a driver gives as its device; `kind`: which it has to be. */
export function boundOf<B extends Bound>(
  what: string,
  dev: unknown,
  kind: abstract new (...args: never[]) => B,
): B {
  const b =
    typeof dev === "object" && dev !== null ? bound.get(dev) : undefined;
  if (b === undefined)
    throw new TypeError(`${what}: its device isn't one that start was given`);
  if (!(b instanceof kind))
    throw new TypeError(`${what}: it isn't for a device on this bus`);
  return b;
}

export abstract class Bound {
  readonly path: string;
  /** Takes away what it has in the layers (NICs, sound outputs, serial ports). */
  protected readonly layers: (() => void)[] = [];
  private readonly thrown = new Map<string, number>();
  /** Its driver's `status` and `stop`, once it has started. */
  private running: Sdk.Running | null = null;
  private starting = true;
  protected gone = false;
  protected released = false;
  private problem: string | null = null;
  private saying = false;

  constructor(
    protected readonly name: string,
    protected readonly dev: Device,
  ) {
    this.path = dev.path();
  }

  /** Has the driver know it by `device`. */
  protected known<D extends object>(device: D): Readonly<D> {
    bound.set(device, this);
    return Object.freeze(device);
  }

  /** That the driver still has the device, for what it can only do then. */
  alive(what: string): void {
    if (this.gone)
      throw new Error(`${what}: ${this.path} isn't the driver's any more`);
  }

  /** That nobody else may have the device yet: `stop` may still use it. (By itself, for registers.) */
  protected readonly there = (what: string): void => {
    if (this.released)
      throw new Error(`${what}: ${this.path} isn't the driver's any more`);
  };

  log(line: string): void {
    print(`${this.name}: ${this.path}: ${line}`);
  }

  /** Calls the driver's function `what`: a throw of it is the device's problem, and gives `otherwise`. */
  call<T>(what: string, f: () => T, otherwise: T): T {
    try {
      return f();
    } catch (e) {
      const n = this.thrown.get(what) ?? 0;
      this.thrown.set(what, n + 1);
      if (n === 0) {
        const why = `${what}: ${describe(e)}`;
        this.log(why);
        this.say(why);
      }
      return otherwise;
    }
  }

  /** What the driver says is wrong, or null: nothing any more. In the log, too, when it's something new. */
  protected wrong(why: string | null): void {
    if (why !== null && text("problem", why) !== this.problem)
      this.log(`problem: ${why}`);
    this.say(why);
  }

  /** Who shows devices' problems hears of it: agent 0. */
  protected tellProblem(why: string | null): void {
    tell(0, "device.problem", this.path, why);
  }

  /** The device's problem is `why` now, for Devices. */
  protected say(why: string | null): void {
    this.problem = why;
    if (this.saying) return;
    // (Not at once: while it's being probed, agent 0 hasn't got it bound yet.)
    this.saying = true;
    void sleep(0).then(() => {
      this.saying = false;
      this.tellProblem(this.problem);
    });
  }

  // -------------------------------------------------------------- a network card

  network(given: Sdk.NetworkCard): Sdk.Network {
    const what = "addNetwork";
    this.alive(what);
    const o = options(what, given, [
      "description",
      "mac",
      "mtu",
      "send",
      "multicast",
    ]);
    const description = text(`${what}: description`, o.description);
    const mac = bytes(`${what}: mac`, o.mac).slice();
    if (mac.length !== 6) throw new RangeError(`${what}: mac is 6 bytes`);
    const mtu = whole(`${what}: mtu`, o.mtu ?? 1500, 68, 65535);
    const send = callback<Sdk.NetworkCard["send"]>(`${what}: send`, o.send);
    const multicast =
      o.multicast === undefined
        ? undefined
        : callback<NonNullable<Sdk.NetworkCard["multicast"]>>(
            `${what}: multicast`,
            o.multicast,
          );
    const nic: Nic = addNic(this.dev, {
      mac,
      mtu,
      describe: () => description,
      // (What 1.d.ts says of a frame, whatever the stack comes to send.)
      transmit: (frame) =>
        !this.released &&
        nic.link &&
        frame.length >= 60 &&
        frame.length <= mtu + 14 &&
        this.call("send", () => send(frame) === true, false),
      ...(multicast !== undefined && {
        multicast: (groups: Uint8Array[]) => {
          if (!this.released)
            this.call("multicast", () => void multicast(groups), undefined);
        },
      }),
    });
    this.layers.push(() => removeNic(nic));
    return {
      name: nic.name,
      received: (frame) => {
        const f = bytes("received: a frame", frame);
        if (!this.released) nic.received(f.slice());
      },
      link: (l) => {
        if (this.released) return;
        if (l === null) return nic.setLink(false);
        const { mbps, fullDuplex } = options("link", l, ["mbps", "fullDuplex"]);
        nic.setLink(
          true,
          `${finite("link: mbps", mbps)} Mb/s ${fullDuplex === true ? "full" : "half"} duplex`,
        );
      },
      dropped: (frames) => {
        const n = whole("dropped: how many", frames, 0, 2 ** 32);
        if (!this.released && n > 0) nic.droppedByCard(n);
      },
    };
  }

  // -------------------------------------------------------------- its start and its end

  /** What `start` gave, once it's done: whether it takes the device. */
  private started(r: unknown): boolean {
    if (r === null) return false;
    const { status, stop } = options("start", r, ["status", "stop"]);
    this.running = {
      ...(status !== undefined && {
        status: callback<() => string>("start: status", status),
      }),
      ...(stop !== undefined && {
        stop: callback<() => void>("start: stop", stop),
      }),
    };
    this.starting = false;
    if (this.gone) this.end();
    else this.log("started");
    return true;
  }

  /** It hasn't started, and won't. */
  private failed(e: unknown): void {
    const why = describe(e);
    this.starting = false;
    if (!this.gone) this.log(`failed: ${why}`);
    this.gone = true;
    this.release();
    this.say(why);
  }

  /** Starts the driver, by `start`: null if it doesn't take the device; a throw is why it doesn't. */
  start(start: () => Started): DriverInstance | null {
    // How it went, once that's known: whether it took the device, or a throw.
    let outcome: { took: boolean } | { threw: unknown } | null = null;
    let early = true;
    const settle = (f: () => boolean): void => {
      try {
        const took = f();
        outcome = { took };
        if (!took && !early) this.failed(new Error("start gave null, late"));
      } catch (e) {
        outcome = { threw: e };
        if (!early) this.failed(e);
      }
    };
    let ready: Promise<void> | undefined;
    try {
      const r: unknown = start();
      if (r instanceof Promise) {
        ready = r.then(
          (v) => settle(() => this.started(v)),
          (e: unknown) =>
            settle(() => {
              throw e;
            }),
        );
        // What it does before it waits for something is done by now: that's
        // known once the promises that are settled already have been heard.
        drain();
      } else settle(() => this.started(r));
    } catch (e) {
      outcome = { threw: e };
    }
    early = false;
    const now = outcome as { took: boolean } | { threw: unknown } | null;
    if (now !== null) {
      ready = undefined;
      if ("threw" in now || !now.took) {
        this.gone = true;
        this.release();
        if ("threw" in now) {
          this.log(`failed: ${describe(now.threw)}`);
          throw now.threw;
        }
        this.log("not taken");
        return null;
      }
    }
    return {
      status: () => this.status(),
      remove: () => this.end(),
      ...(ready !== undefined && { ready }),
    };
  }

  private status(): string {
    if (this.problem !== null) return this.problem;
    if (this.starting) return "starting";
    if (this.gone) return "stopped";
    const status = this.running?.status;
    if (status === undefined) return "";
    return String(this.call("status", () => status(), "")).slice(0, 200);
  }

  /** The driver lets the device go. */
  private end(): void {
    this.gone = true;
    const stop = this.running?.stop;
    this.running = null;
    if (stop !== undefined) this.call("stop", () => stop(), undefined);
    this.release();
  }

  /** Takes back all that the driver took of the device: what others call first, then what the device does itself. */
  private release(): void {
    if (this.released) return;
    this.released = true;
    const tidy = (f: () => void): void => {
      try {
        f();
      } catch (e) {
        this.log(describe(e));
      }
    };
    for (const f of this.layers.splice(0)) tidy(f);
    for (const l of this.dev.lines.splice(0)) tidy(() => l.free());
    tidy(() => this.takeBack());
  }

  /** The last of it: what's of the device's bus. */
  protected abstract takeBack(): void;
}

/** Runs the promise jobs there are. */
function drain(): void {
  for (;;) {
    try {
      runMicrotasks();
      return;
    } catch (e) {
      print(`Uncaught ${describe(e)}`);
    }
  }
}
