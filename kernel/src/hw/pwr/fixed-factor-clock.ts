// `fixed-factor-clock`: its parent's rate times `clock-mult`, divided by
// `clock-div`; a rate asked of it is asked of the parent.
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { clockOf, provide } from "./dt";
import { power } from "./pwr";

const nothing = { name: "fixed-factor-clock", apply(): void {} };

export const fixedFactorClockDriver: Driver = {
  name: "fixed-factor-clock",
  matches: [{ compatible: "fixed-factor-clock" }],
  probe(dev: Device): DriverInstance | null {
    const n = dev.fdt;
    if (n === null) return null;
    const mult = n.u32("clock-mult");
    const div = n.u32("clock-div");
    if (mult === null || div === null || div === 0)
      throw new Error("no clock-mult or clock-div");
    const parent = clockOf(n, 0);
    const name = n.path();
    power.add(
      nothing,
      {
        kind: "clock",
        name,
        parents: [parent],
        mult,
        fixedDiv: div,
        followParent: true,
      },
      { on: true, sel: 0, div: 1, m: 1, n: 1, hz: 0 },
    );
    provide(n, { clock: () => name });
    return { status: () => `×${mult}/${div} of ${parent}` };
  },
};
