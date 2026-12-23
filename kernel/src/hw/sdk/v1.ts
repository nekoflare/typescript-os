// Interface 1 of tsos:driver, the module that drivers from outside this
// repository have the kernel by (../../../../packages/driver-sdk/api/1.d.ts says
// what's in it, and is what they're written against). What's there is a
// promise: a driver built for it once has to run on every kernel after. So this
// is, with usb.ts, all that knows both sides: nothing of the kernel's own
// (hw/device.ts, net/nic.ts, ...) goes through it, and what those become, it
// keeps. Here are PCI's devices, sound, and the module itself; what a driver
// took of a device, and how that's taken back, is in bound.ts.
import { print, timeNow } from "jsos:intrinsics";
import { addPcm, removePcm } from "@/aud/pcm";
import type { Pcm, PcmOps } from "@/aud/pcm";
import type { Device, Driver } from "@/hw/device";
import { DmaBuffer, dmaBarrier, dmaPages } from "@/hw/dma";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { Line } from "@/hw/irq/irq";
import type { PciIrqKind } from "@/hw/pci/msi";
import {
  COMMAND_BUS_MASTER,
  COMMAND_IO,
  COMMAND_MEMORY,
  pciBar,
  pciCommand,
} from "@/hw/pci/pci";
import type { PciConfig, PciFunction } from "@/hw/pci/pci";
import { sleep, timer } from "@/hw/wait";
import { NEWEST } from "@/loader/sdk-names";
import { Bound, boundOf } from "./bound";
import {
  callback,
  describe,
  finite,
  list,
  oneOf,
  options,
  text,
  whole,
} from "./check";
import { defined } from "./definition";
import { UsbBound } from "./usb";
import type * as Sdk from "tsos:driver";

const PAGE = 4096;
/** The most that's given at once (dmaAlloc's own limit). */
const MAX_DMA = 1 << 30;
/** Where a page's first small piece is: not at 0, where a driver that takes the page for the piece is right by chance. */
const FIRST = 64;
/** The most vectors a device gets: the machine has some 170, for all of them. */
const MAX_VECTORS = 32;

// What 1.d.ts says of a sound's ring, whatever the mixer comes to ask for.
const MAX_RATE = 384000;
const PERIOD_BYTES = 128;
const MAX_PERIODS = 32;
const MAX_RING = 1 << 20;

// ---------------------------------------------------------------- memory
//
// The platform's DMA memory is never given back to it. What a device's driver
// had is kept here once it's stopped, for the next that starts in this agent.

type Pages = { buffer: DmaBuffer; shared: boolean };
const spare: Pages[] = [];

/** `size` bytes (whole pages) that a device with `bits` address bits reaches, zeroed. */
function takePages(size: number, bits: number, shared: boolean): Pages {
  const i = spare.findIndex(
    ({ buffer, shared: s }) =>
      s === shared &&
      buffer.size === size &&
      buffer.phys + size <= 2 ** Math.min(bits, 53),
  );
  if (i >= 0) {
    const [p] = spare.splice(i, 1);
    p.buffer.clear();
    return p;
  }
  return { buffer: dmaPages(size, bits, shared), shared };
}

const pagesOf = (size: number): number => Math.ceil(size / PAGE) * PAGE;

const dmaOf = (b: DmaBuffer): Sdk.Dma => ({
  address: b.phys,
  bytes: b.u8,
  words: b.u32,
});

// ---------------------------------------------------------------- registers

type Access = {
  size: number;
  read: [
    (at: number) => number,
    (at: number) => number,
    (at: number) => number,
  ];
  write: [
    (at: number, v: number) => void,
    (at: number, v: number) => void,
    (at: number, v: number) => void,
  ];
};

/** `there` throws once the device has been taken back: another driver may have it. */
function registers(
  what: string,
  a: Access,
  there: (what: string) => void,
): Sdk.Registers {
  const check = (at: number, width: number): void => {
    there(what);
    // (NaN isn't an integer, either.)
    if (
      !Number.isInteger(at) ||
      at < 0 ||
      at + width > a.size ||
      at % width !== 0
    )
      throw new RangeError(
        `${what}: there's no ${width * 8}-bit register at ${typeof at === "number" ? `0x${at.toString(16)}` : String(at)} (${a.size} bytes)`,
      );
  };
  const read = (i: 0 | 1 | 2) => (at: number) => {
    check(at, 1 << i);
    return a.read[i](at) >>> 0;
  };
  const write = (i: 0 | 1 | 2) => (at: number, v: number) => {
    check(at, 1 << i);
    a.write[i](at, v >>> 0);
  };
  return {
    size: a.size,
    read8: read(0),
    read16: read(1),
    read32: read(2),
    write8: write(0),
    write16: write(1),
    write32: write(2),
  };
}

const memory = (m: PciConfig, size: number): Access => ({
  size,
  read: [(at) => m.u8(at), (at) => m.u16(at), (at) => m.u32(at)],
  write: [
    (at, v) => m.w8(at, v),
    (at, v) => m.w16(at, v),
    (at, v) => m.w32(at, v),
  ],
});

// ---------------------------------------------------------------- a device

const PCI_STATUS = 0x06;
/** Of it: the function raises its pin (PCI 2.3). */
const STATUS_INTERRUPT = 0x08;
/** Each so many interrupts by a pin, there's a look at whether it's still raised; so many in a row are too many. */
const LOOK_AT = 64;
const MANY_PINS = 1 << 16;

class PciBound extends Bound {
  readonly device: Sdk.Device;
  private readonly pci: PciFunction;
  private readonly pages: Pages[] = [];
  /** Where small pieces of memory come from: a page, how much of it is used. */
  private page: DmaBuffer | null = null;
  private used = 0;
  private hasInterrupts = false;

  constructor(name: string, dev: Device) {
    super(name, dev);
    const f = dev.pci;
    if (f === null) throw new Error(`${dev.path()} isn't a PCI function`);
    this.pci = f;
    const isGone = (): boolean => this.gone;
    const config = registers("config", memory(f.config, PAGE), this.there);
    const bars = new Map<number, Sdk.Registers>();
    this.device = this.known({
      path: this.path,
      vendor: f.vendorId,
      device: f.deviceId,
      revision: f.revision,
      subsystemVendor: f.subsystemVendor,
      subsystemDevice: f.subsystemId,
      classCode: f.classCode,
      subclass: f.subclass,
      progIf: f.progIf,
      get gone(): boolean {
        return isGone();
      },
      config,
      bar: (n: number): Sdk.Registers => {
        this.alive("bar");
        let r = bars.get(n);
        if (r === undefined) bars.set(n, (r = this.bar(n)));
        return r;
      },
      busMaster: () => {
        this.alive("busMaster");
        pciCommand(f, COMMAND_BUS_MASTER);
      },
      dma: (size: number, o?: Sdk.DmaOptions) => this.dma(size, o),
      interrupts: (
        handler: (vector: number) => void,
        o?: Sdk.InterruptOptions,
      ) => this.interrupts(handler, o),
      problem: (why: string | null) => this.wrong(why),
    });
  }

  private bar(n: number): Sdk.Registers {
    const b = pciBar(this.pci, whole("bar: its number", n, 0, 5));
    if (b === null) throw new Error(`${this.path} has no BAR ${n}`);
    pciCommand(this.pci, b.kind === "io" ? COMMAND_IO : COMMAND_MEMORY);
    const what = `BAR ${n}`;
    const r = this.dev.bar(n)!;
    if ("in8" in r)
      return registers(
        what,
        {
          size: r.size,
          read: [(at) => r.in8(at), (at) => r.in16(at), (at) => r.in32(at)],
          write: [
            (at, v) => r.out8(at, v),
            (at, v) => r.out16(at, v),
            (at, v) => r.out32(at, v),
          ],
        },
        this.there,
      );
    return registers(what, memory(r, r.length), this.there);
  }

  private dma(size: number, o: Sdk.DmaOptions = {}): Sdk.Dma {
    this.alive("dma");
    whole("dma: its size", size, 1, MAX_DMA);
    const given = options("dma", o, ["align", "addressBits"]);
    const align = whole("dma: align", given.align ?? 64, 1, PAGE);
    if ((align & (align - 1)) !== 0)
      throw new RangeError(`dma: align is a power of two, not ${align}`);
    const bits = whole("dma: addressBits", given.addressBits ?? 32, 24, 64);
    if (size > PAGE) {
      const all = this.keep(takePages(pagesOf(size), bits, false));
      return dmaOf(new DmaBuffer(all.u8.subarray(0, size), all.phys));
    }
    // (Words are whole: the next piece starts at a multiple of 4.)
    let at = Math.ceil(this.used / Math.max(align, 4)) * Math.max(align, 4);
    if (
      this.page === null ||
      at + size > PAGE ||
      this.page.phys + PAGE > 2 ** Math.min(bits, 53)
    ) {
      this.page = this.keep(takePages(PAGE, bits, false));
      at = Math.max(FIRST, align);
      if (at + size > PAGE) at = 0;
    }
    this.used = at + size;
    return dmaOf(
      new DmaBuffer(this.page.u8.subarray(at, at + size), this.page.phys + at),
    );
  }

  /** Pages that are the device's until it's released. */
  private keep(p: Pages): DmaBuffer {
    this.pages.push(p);
    return p.buffer;
  }

  private interrupts(
    handler: (vector: number) => void,
    o: Sdk.InterruptOptions = {},
  ): Sdk.Interrupts {
    this.alive("interrupts");
    const f = callback<typeof handler>("interrupts: its handler", handler);
    const given = options("interrupts", o, ["max", "kinds"]);
    const max = whole("interrupts: max", given.max ?? 1, 1, 2048);
    const kinds =
      given.kinds === undefined
        ? undefined
        : list("interrupts: kinds", given.kinds).map((k) =>
            oneOf<PciIrqKind>("interrupts: a kind", k, ["msix", "msi", "intx"]),
          );
    if (this.hasInterrupts)
      throw new Error("interrupts: the driver has the device's already");
    const v = pciVectors(
      this.dev,
      this.name,
      (vector) => {
        if (this.released) return;
        const done = this.call("interrupt", () => (f(vector), true), false);
        if (v.kind === "intx") this.pin(v.lines[0], done);
      },
      { max: Math.min(max, MAX_VECTORS), kinds },
    );
    this.hasInterrupts = true;
    return {
      kind: v.kind,
      count: v.lines.length,
      description: describeVectors(this.dev, v),
    };
  }

  /**
   * After each interrupt by its pin, which comes again for as long as the device
   * raises it: with a handler that never has it stop, this agent would do nothing
   * else, and nothing that comes after drivers would run. So it's off once the
   * handler threw (which is the device's problem already), or when the device
   * still raised it after each of a great many in a row.
   */
  private pin(line: Line, done: boolean): void {
    if (!done) return line.mask();
    if (++this.pins % LOOK_AT !== 0) return;
    const now = timeNow();
    const raised = (this.pci.config.u16(PCI_STATUS) & STATUS_INTERRUPT) !== 0;
    if (!raised || now - this.looked > 1000) {
      this.raised = now;
      this.pins = 0;
    }
    this.looked = now;
    if (this.pins < MANY_PINS || now - this.raised < 2000) return;
    line.mask();
    this.wrong("Its interrupt never stops, so it's off.");
  }
  /** Interrupts since the pin was last seen not to be raised, when that was, and when there was a look at it. */
  private pins = 0;
  private raised = 0;
  private looked = 0;

  // -------------------------------------------------------------- layers

  sound(given: Sdk.SoundOutput): Sdk.Sound {
    const what = "addSound";
    this.alive(what);
    const o = options(what, given, [
      "description",
      "rates",
      "channels",
      "addressBits",
      "start",
      "position",
      "stop",
      "setVolume",
    ]);
    const description = text(`${what}: description`, o.description);
    const rates = list(`${what}: rates`, o.rates).map((r) =>
      whole(`${what}: a rate`, r, 1000, MAX_RATE),
    );
    if (!rates.length) throw new RangeError(`${what}: it has no rates`);
    const channels = whole(`${what}: channels`, o.channels, 1, 8);
    const bits = whole(`${what}: addressBits`, o.addressBits ?? 32, 24, 64);
    type Output = Sdk.SoundOutput;
    const start = callback<Output["start"]>(`${what}: start`, o.start);
    const position = callback<Output["position"]>(
      `${what}: position`,
      o.position,
    );
    const stop = callback<Output["stop"]>(`${what}: stop`, o.stop);
    const setVolume =
      o.setVolume === undefined
        ? undefined
        : callback<NonNullable<Output["setVolume"]>>(
            `${what}: setVolume`,
            o.setVolume,
          );
    /** The ring there was last, for the next start. */
    let ring: DmaBuffer | null = null;
    /** Whether it's to be stopped: `stop` follows a `start` that worked, and that alone (the layer's also comes after one that failed). */
    let playing = false;
    const ops: PcmOps = {
      describe: () => description,
      rates,
      channels,
      start: (format, frames, period) => {
        this.alive("start");
        const size = frames * format.channels * 2;
        const piece = period * format.channels * 2;
        if (
          piece % PERIOD_BYTES !== 0 ||
          !(frames >= 2 * period && frames <= MAX_PERIODS * period) ||
          size > MAX_RING
        )
          throw new Error(
            `${what}: no driver is asked for ${frames} frames of ${period} each`,
          );
        // (Shared memory: agent 0 fills it.)
        if (ring === null || ring.size < size)
          ring = this.keep(takePages(pagesOf(size), bits, true));
        ring.clear();
        const { u8, phys } = ring;
        playing = false;
        start({
          rate: format.rate,
          channels: format.channels,
          frames,
          period,
          ring: dmaOf(
            new DmaBuffer(new Uint8Array(u8.buffer, u8.byteOffset, size), phys),
          ),
        });
        playing = true;
        return new Int16Array(u8.buffer, u8.byteOffset, size / 2);
      },
      position: () => {
        const at = this.call("position", () => position(), 0);
        return Number.isFinite(at) && at > 0 ? Math.floor(at) : 0;
      },
      stop: () => {
        if (!playing) return;
        playing = false;
        this.call("stop (sound)", () => void stop(), undefined);
      },
      ...(setVolume !== undefined && {
        setVolume: (volume: number, muted: boolean) =>
          this.call(
            "setVolume",
            () => void setVolume(volume, muted),
            undefined,
          ),
      }),
    };
    const pcm: Pcm = addPcm(this.dev, ops);
    this.layers.push(() => removePcm(pcm));
    return {
      name: pcm.name,
      elapsed: () => {
        if (!this.released) pcm.elapsed();
      },
    };
  }

  protected takeBack(): void {
    pciCommand(this.pci, 0, COMMAND_BUS_MASTER);
    this.page = null;
    spare.push(...this.pages.splice(0));
  }
}

// ---------------------------------------------------------------- the module

// (What a driver matches is agent 0's to know, which has it of the .inf.)
function pciDriver(d: Sdk.Driver): Driver {
  const { name, start } = defined<Sdk.Driver["start"]>("defineDriver", d);
  return {
    name,
    matches: [],
    probe(dev) {
      const b = new PciBound(name, dev);
      return b.start(() => start(b.device));
    },
  };
}

function usbDriver(d: Sdk.UsbDriver): Driver {
  const { name, start } = defined<Sdk.UsbDriver["start"]>("defineUsbDriver", d);
  return {
    name,
    matches: [],
    probe(dev) {
      const b = new UsbBound(name, dev);
      return b.start(() => start(b.device));
    },
  };
}

/**
 * tsos:driver, for the file of the driver `name` in this agent; and what that
 * gave defineDriver or defineUsbDriver, or null.
 */
export function interface1(name: string): {
  module: typeof Sdk;
  driver(): Driver | null;
} {
  let driver: Driver | null = null;
  const define = (what: string, d: () => Driver): void => {
    if (driver !== null)
      throw new Error(`${what}: called twice: a file has one driver`);
    driver = d();
  };
  const module: typeof Sdk = {
    kernelInterface: NEWEST,
    defineDriver: (d) => define("defineDriver", () => pciDriver(d)),
    defineUsbDriver: (d) => define("defineUsbDriver", () => usbDriver(d)),
    barrier: () => dmaBarrier(),
    now: () => timeNow(),
    sleep: (ms) => sleep(finite("sleep: how long", ms)),
    timer: (ms, f) => {
      const run = callback<() => void>("timer: its function", f);
      const t = timer(finite("timer: how long", ms));
      void t.done.then(() => {
        try {
          run();
        } catch (e) {
          print(`${name}: timer: ${describe(e)}`);
        }
      });
      return { cancel: () => t.cancel() };
    },
    log: (line) => {
      for (const l of String(line).split("\n")) print(`${name}: ${l}`);
    },
    addNetwork: (dev, card) => boundOf("addNetwork", dev, Bound).network(card),
    addSound: (dev, out) => boundOf("addSound", dev, PciBound).sound(out),
    addSerial: (dev, port) => boundOf("addSerial", dev, UsbBound).serial(port),
  };
  return { module, driver: () => driver };
}
