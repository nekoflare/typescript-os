// The driver's agent (hw/driver-agent.ts): QEMU's Bochs display and its std VGA (bochs.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { bochsDriver } from "./bochs";

serveDrivers([bochsDriver]);
