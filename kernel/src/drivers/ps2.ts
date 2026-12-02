// A driver's agent (hw/driver-agent.ts): The PS/2 controller's keyboard and mouse (hw/input/ps2.ts), which share the controller.
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { keyboardDriver, mouseDriver } from "@/hw/input/ps2";

serveDrivers([keyboardDriver, mouseDriver]);
