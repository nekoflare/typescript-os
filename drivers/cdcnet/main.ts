// USB network adapters: CDC's (cdcnet.ts) and RNDIS's (rndis.ts, on what the other has),
// which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { cdcNetDriver } from "./cdcnet";
import { rndisDriver } from "./rndis";

serveDrivers([cdcNetDriver, rndisDriver]);
