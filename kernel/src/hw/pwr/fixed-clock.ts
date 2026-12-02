// `fixed-clock`: a clock that always runs at `clock-frequency` (a crystal,
// an oscillator, QEMU virt's apb-pclk).
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { provide } from "./dt";
import { fmtHz } from "./model";
import { power } from "./pwr";

const nothing = { name: "fixed-clock", apply(): void {} };

export const fixedClockDriver: Driver = {
  name: "fixed-clock",
  matches: [{ compatible: "fixed-clock" }],
  probe(dev: Device): DriverInstance | null {
    const n = dev.fdt;
    if (n === null) return null;
    const f = n.cells("clock-frequency");
    if (f.length === 0) throw new Error("no clock-frequency");
    const hz = f.length >= 2 ? f[0] * 4294967296 + f[1] : f[0];
    const name = n.path();
    power.add(
      nothing,
      { kind: "clock", name, hz },
      { on: true, sel: 0, div: 1, m: 1, n: 1, hz: 0 },
    );
    provide(n, { clock: () => name });
    return { status: () => fmtHz(hz) };
  },
};
