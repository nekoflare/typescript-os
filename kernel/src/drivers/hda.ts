// A driver's agent (hw/driver-agent.ts): Intel High Definition Audio (hw/sound/hda.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { hdaDriver } from "@/hw/sound/hda";

serveDrivers([hdaDriver]);
