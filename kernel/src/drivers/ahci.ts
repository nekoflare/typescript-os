// A driver's agent (hw/driver-agent.ts): AHCI SATA controllers and their disks (block/ata/ahci.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { ahciDriver } from "../block/ata/ahci";

serveDrivers([ahciDriver]);
