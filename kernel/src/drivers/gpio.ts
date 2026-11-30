// A driver's agent (hw/driver-agent.ts): GPIO: PL061 controllers and the gpio-keys on their pins (hw/pl061.ts, hw/gpio.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { gpioKeysDriver } from "../hw/gpio";
import { pl061Driver } from "../hw/pl061";

serveDrivers([pl061Driver, gpioKeysDriver]);
