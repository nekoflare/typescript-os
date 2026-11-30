// A driver's agent (hw/driver-agent.ts): QEMU's Bochs display (hw/bochs.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { bochsDriver } from "../hw/bochs";

serveDrivers([bochsDriver]);
