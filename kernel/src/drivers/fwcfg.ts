// A driver's agent (hw/driver-agent.ts): QEMU's fw_cfg (hw/fwcfg.ts), and the ramfb set up through it (hw/display/ramfb.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { fwCfgDriver } from "@/hw/fwcfg";
import "@/hw/display/ramfb";

serveDrivers([fwCfgDriver]);
