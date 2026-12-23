// The drivers' agent (hw/driver-agent.ts): GPIO: PL061 controllers and the gpio-keys on their pins (pl061.ts, gpio.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { gpioKeysDriver } from "./gpio";
import { pl061Driver } from "./pl061";

serveDrivers([pl061Driver, gpioKeysDriver]);
