// `regulator-fixed`: a rail at one voltage (`regulator-min-microvolt`, the
// same as the max), from `vin-supply` if it says. One with an enable GPIO
// is taken to be on, as firmware left it: nothing drives the GPIO yet.
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { provide, supplyOf } from "./dt";
import { power } from "./pwr";

const nothing = { name: "regulator-fixed", apply(): void {} };

export const fixedRegulatorDriver: Driver = {
  name: "regulator-fixed",
  matches: [{ compatible: "regulator-fixed" }],
  probe(dev: Device): DriverInstance | null {
    const n = dev.fdt;
    if (n === null) return null;
    const lo = n.u32("regulator-min-microvolt");
    const hi = n.u32("regulator-max-microvolt");
    if (lo !== null && hi !== null && lo !== hi)
      throw new Error(`${lo} to ${hi} µV isn't one voltage`);
    const uV = lo ?? hi ?? 0;
    let supply: string | undefined;
    try {
      supply = supplyOf(n, "vin") ?? undefined;
    } catch {
      // What supplies it has no driver: it's as firmware left it, and so is this.
    }
    const gpio = n.has("gpio") || n.has("gpios");
    const name = n.path();
    const label = n.str("regulator-name") ?? n.name;
    const delay = n.u32("startup-delay-us") ?? 0;
    power.add(
      nothing,
      {
        kind: "rail",
        name,
        unit: "uV",
        values: [uV],
        min: uV,
        max: uV,
        supply,
        enableUs: delay,
        critical: true,
      },
      { on: true, value: uV, load: 0 },
    );
    provide(n, { rail: () => name });
    return {
      status: () =>
        `${label}, ${uV / 1e6} V${gpio ? " (its enable GPIO isn't driven: taken to be on)" : ""}`,
    };
  },
};
