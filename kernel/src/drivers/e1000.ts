// A driver's agent (hw/driver-agent.ts): Intel's gigabit Ethernet cards (hw/e1000.ts).
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { e1000Driver } from "../hw/e1000";

serveDrivers([e1000Driver]);
