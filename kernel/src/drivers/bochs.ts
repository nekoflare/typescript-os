// A driver's agent (hw/driver-agent.ts): QEMU's Bochs display (hw/display/bochs.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { bochsDriver } from "@/hw/display/bochs";

serveDrivers([bochsDriver]);
