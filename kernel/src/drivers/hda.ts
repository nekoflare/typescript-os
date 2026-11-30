// A driver's agent (hw/driver-agent.ts): Intel High Definition Audio (hw/hda.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { hdaDriver } from "../hw/hda";

serveDrivers([hdaDriver]);
