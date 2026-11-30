// A driver's agent (hw/driver-agent.ts): USB: xHCI controllers and the class drivers of what's behind them, hubs and HID (usb/), which share the controllers' transfers.
import "../globals";
import { serveDrivers } from "../hw/driver-agent";
import { hidDriver } from "../usb/hid";
import { hubDriver } from "../usb/hub";
import { xhciDriver } from "../usb/xhci";

serveDrivers([xhciDriver, hidDriver, hubDriver]);
