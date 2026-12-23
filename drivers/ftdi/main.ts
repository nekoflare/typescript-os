// FTDI's USB serial converters (ftdi.ts), which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { ftdiDriver } from "./ftdi";

serveDrivers([ftdiDriver]);
