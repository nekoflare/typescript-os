// USB modems and boards that speak CDC ACM (acm.ts), which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { acmDriver } from "./acm";

serveDrivers([acmDriver]);
