// WCH's USB serial converters (ch34x.ts), which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { ch34xDriver } from "./ch34x";

serveDrivers([ch34xDriver]);
