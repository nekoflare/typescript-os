// The power graph's providers, agent 0's drivers (like the interrupt
// controllers): each adds its hardware's clocks, rails, power domains or
// resets to the graph, and says how the device tree names them.
import { registerDriver } from "@/hw/device";
import { fixedClockDriver } from "./fixed-clock";
import { fixedFactorClockDriver } from "./fixed-factor-clock";
import { fixedRegulatorDriver } from "./regulator-fixed";

export function registerPowerDrivers(): void {
  registerDriver(fixedClockDriver);
  registerDriver(fixedFactorClockDriver);
  registerDriver(fixedRegulatorDriver);
}
