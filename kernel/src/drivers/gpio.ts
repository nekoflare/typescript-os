// A driver's agent (hw/driver-agent.ts): GPIO: PL061 controllers and the gpio-keys on their pins (hw/gpio/pl061.ts, hw/gpio/gpio.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { gpioKeysDriver } from "@/hw/gpio/gpio";
import { pl061Driver } from "@/hw/gpio/pl061";

serveDrivers([pl061Driver, gpioKeysDriver]);
