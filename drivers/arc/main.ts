// The driver's agent (hw/driver-agent.ts): Intel's Arc B580 (arc.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { arcDriver } from "./arc";

serveDrivers([arcDriver]);
