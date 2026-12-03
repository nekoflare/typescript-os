// A driver's agent (hw/driver-agent.ts): USB: xHCI, UHCI and OHCI controllers and the class drivers of what's behind them, hubs, HID, storage and network adapters (usb/), which share the controllers' transfers.
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { cdcNetDriver } from "@/usb/cdcnet";
import { hidDriver } from "@/usb/hid";
import { hubDriver } from "@/usb/hub";
import { rndisDriver } from "@/usb/rndis";
import { storageDriver } from "@/usb/storage";
import { ohciDriver } from "@/usb/ohci";
import { uhciDriver } from "@/usb/uhci";
import { xhciDriver } from "@/usb/xhci";

serveDrivers([
  xhciDriver,
  uhciDriver,
  ohciDriver,
  hidDriver,
  hubDriver,
  storageDriver,
  cdcNetDriver,
  rndisDriver,
]);
