// GPIO lines as the device tree wires them (`gpios = <&controller pin
// flags>`): a controller's driver (pl061.ts) offers its pins by its node's
// phandle, and what watches a pin (gpio-keys, below) asks for it, before or
// after the controller is bound. Edges only, as interrupts from the
// controller's own line.
//
// gpio-keys: buttons on GPIO lines, each a child node with `gpios` and a
// Linux input code: KEY_POWER (116) is the power button (QEMU virt's,
// pressed by system_powerdown), the rest are only counted, yet.
import { print } from "jsos:intrinsics";
import { type Device, type Driver, type DriverInstance } from "@/hw/device";
import { powerButton } from "@/hw/acpi/events";

export interface GpioController {
  readonly name: string;
  /** Calls `onEdge` on each rising (or falling) edge of pin `pin`; returns how to stop. */
  watch(pin: number, rising: boolean, onEdge: () => void): () => void;
}

type Watch = {
  pin: number;
  rising: boolean;
  onEdge: () => void;
  /** Stops it at the controller; null while that isn't there. */
  stop: (() => void) | null;
};

const controllers = new Map<number, GpioController>();
/** Who watches which pins, by their controller's phandle, whether that's there or not: it may go and come back. */
const watches = new Map<number, Watch[]>();

/** A controller's driver: its pins are here from now on (and what's to be watched of them is wired). */
export function addGpioController(phandle: number, c: GpioController): void {
  controllers.set(phandle, c);
  for (const w of watches.get(phandle) ?? [])
    w.stop = c.watch(w.pin, w.rising, w.onEdge);
}

export function removeGpioController(phandle: number): void {
  controllers.delete(phandle);
  for (const w of watches.get(phandle) ?? []) w.stop = null;
}

/** Watches pin `pin` of the controller with this phandle, now or once its driver comes; returns how to stop. */
export function watchGpio(
  phandle: number,
  pin: number,
  rising: boolean,
  onEdge: () => void,
): () => void {
  const stop = controllers.get(phandle)?.watch(pin, rising, onEdge) ?? null;
  const w: Watch = { pin, rising, onEdge, stop };
  const list = watches.get(phandle) ?? [];
  list.push(w);
  watches.set(phandle, list);
  return () => {
    list.splice(list.indexOf(w), 1);
    w.stop?.();
  };
}

const KEY_POWER = 116;
const GPIO_ACTIVE_LOW = 1;

export const gpioKeysDriver: Driver = {
  name: "gpio-keys",
  matches: [{ compatible: "gpio-keys" }],
  about: {
    title: "GPIO Buttons",
    manufacturer: "(Standard system devices)",
    class: "HIDClass",
  },
  probe(dev: Device): DriverInstance | null {
    const node = dev.fdt;
    if (node === null) return null;
    const keys: string[] = [];
    const stops: (() => void)[] = [];
    let presses = 0;
    for (const k of node.children) {
      const g = k.cells("gpios");
      const code = k.u32("linux,code");
      if (g.length < 3 || code === null) continue;
      const label = k.strings("label")[0] ?? k.name;
      // Pressed: the line goes active (high, unless it's active low).
      const stop = watchGpio(g[0], g[1], (g[2] & GPIO_ACTIVE_LOW) === 0, () => {
        presses++;
        if (code === KEY_POWER) powerButton(`gpio-keys ${label}`);
        else print(`gpio-keys: ${label} (code ${code}) pressed`);
      });
      stops.push(stop);
      keys.push(code === KEY_POWER ? `${label} (power)` : label);
    }
    return keys.length
      ? {
          status: () => `${keys.join(", ")}; ${presses} presses`,
          remove: () => stops.forEach((stop) => stop()),
        }
      : null;
  },
};
