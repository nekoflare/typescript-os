// The driver's agent (hw/driver-agent.ts): QEMU's fw_cfg (fwcfg.ts), and the ramfb set up through it (ramfb.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { fwCfgDriver } from "./fwcfg";
import "./ramfb";

serveDrivers([fwCfgDriver]);
