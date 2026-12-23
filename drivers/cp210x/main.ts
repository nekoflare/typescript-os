// Silicon Labs' USB serial converters (cp210x.ts), which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { cp210xDriver } from "./cp210x";

serveDrivers([cp210xDriver]);
