// A driver's agent (hw/driver-agent.ts): NVMe controllers and their namespaces (block/nvme.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { nvmeDriver } from "../block/nvme";

serveDrivers([nvmeDriver]);
