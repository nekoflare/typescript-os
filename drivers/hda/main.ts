// The driver's agent (hw/driver-agent.ts): Intel High Definition Audio (hda.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { hdaDriver } from "./hda";

serveDrivers([hdaDriver]);
