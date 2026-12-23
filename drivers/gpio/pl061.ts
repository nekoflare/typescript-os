// Arm's PL061 GPIO controller (QEMU virt's, whose pin 3 is the power
// button): 8 pins, each an interrupt source on the controller's one line.
// Here only for edges on inputs (gpio.ts's watch).
import { type Device, type Driver, type DriverInstance } from "@/hw/device";
import {
  addGpioController,
  removeGpioController,
  type GpioController,
} from "./gpio";
import type { Phys } from "@/hw/io";
import { powerOf } from "@/hw/pwr/use";

const GPIODIR = 0x400; // 1: output
const GPIOIS = 0x404; // 1: level, 0: edge
const GPIOIBE = 0x408; // 1: both edges
const GPIOIEV = 0x40c; // 1: rising (high)
const GPIOIE = 0x410; // 1: enabled
const GPIOMIS = 0x418; // masked status
const GPIOIC = 0x41c; // write 1: clear

class Pl061 implements GpioController {
  private readonly handlers: (() => void)[][] = [
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    [],
  ];
  interrupts = 0;

  constructor(
    readonly name: string,
    private regs: Phys,
  ) {}

  start(): void {
    this.regs.w32(GPIOIE, 0);
    this.regs.w32(GPIOIC, 0xff);
  }

  watch(pin: number, rising: boolean, onEdge: () => void): () => void {
    if (pin < 0 || pin > 7) throw new Error(`${this.name}: no pin ${pin}`);
    const bit = 1 << pin;
    this.handlers[pin].push(onEdge);
    const r = this.regs;
    r.w32(GPIOIE, r.u32(GPIOIE) & ~bit);
    r.w32(GPIODIR, r.u32(GPIODIR) & ~bit);
    r.w32(GPIOIS, r.u32(GPIOIS) & ~bit);
    r.w32(GPIOIBE, r.u32(GPIOIBE) & ~bit);
    r.w32(GPIOIEV, rising ? r.u32(GPIOIEV) | bit : r.u32(GPIOIEV) & ~bit);
    r.w32(GPIOIC, bit);
    r.w32(GPIOIE, r.u32(GPIOIE) | bit);
    return () => {
      const hs = this.handlers[pin];
      hs.splice(hs.indexOf(onEdge), 1);
      if (!hs.length) r.w32(GPIOIE, r.u32(GPIOIE) & ~bit);
    };
  }

  service(): void {
    const pending = this.regs.u32(GPIOMIS) & 0xff;
    if (pending === 0) return;
    this.interrupts++;
    this.regs.w32(GPIOIC, pending);
    for (let pin = 0; pin < 8; pin++)
      if (pending & (1 << pin)) for (const h of this.handlers[pin]) h();
  }

  stop(): void {
    this.regs.w32(GPIOIE, 0);
  }
}

export const pl061Driver: Driver = {
  name: "pl061",
  matches: [{ compatible: "arm,pl061" }],
  about: {
    title: "PL061 GPIO Controller",
    manufacturer: "Arm",
    class: "System",
  },
  probe(dev: Device): DriverInstance | null {
    const regs = dev.mem(0);
    const phandle =
      dev.fdt?.u32("phandle") ?? dev.fdt?.u32("linux,phandle") ?? null;
    if (regs === null || phandle === null) return null;
    const g = new Pl061(dev.name, regs);
    let started = false;
    let removed = false;
    let problem: string | null = null;
    // Its clock (apb_pclk) first.
    const ready = powerOf(dev)
      .up()
      .then(() => {
        if (removed) return;
        g.start();
        dev.irq(0, "pl061", () => g.service());
        addGpioController(phandle, g);
        started = true;
      })
      .catch((e) => {
        problem = e instanceof Error ? e.message : String(e);
      });
    return {
      status: () =>
        problem !== null
          ? problem
          : started
            ? `8 pins, ${g.interrupts} interrupts`
            : "starting",
      remove: () => {
        removed = true;
        if (!started) return;
        g.stop();
        removeGpioController(phandle);
      },
      ready,
    };
  },
};
