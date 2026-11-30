// A driver's agent (hw/driver-agent.ts): The PS/2 controller's keyboard and mouse (hw/ps2.ts), which share the controller.
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { keyboardDriver, mouseDriver } from "../hw/ps2";

serveDrivers([keyboardDriver, mouseDriver]);
