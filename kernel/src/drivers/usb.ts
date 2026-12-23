// A driver's agent (hw/driver-agent.ts): USB: xHCI, EHCI, UHCI and OHCI controllers and the class drivers of what's behind them, hubs, HID and storage (usb/), which share the controllers' transfers.
// Those in ../../../drivers/ (network adapters, serial ports) join it: from their files, or where they're in the kernel, from builtin-usb.ts.
import "@/globals";
import "./builtin-usb";
import { serveDrivers } from "@/hw/driver-agent";
import { ehciDriver } from "@/usb/ehci";
import { hidDriver } from "@/usb/hid";
import { hubDriver } from "@/usb/hub";
import { storageDriver } from "@/usb/storage";
import { ohciDriver } from "@/usb/ohci";
import { uhciDriver } from "@/usb/uhci";
import { xhciDriver } from "@/usb/xhci";

serveDrivers([
  xhciDriver,
  ehciDriver,
  uhciDriver,
  ohciDriver,
  hidDriver,
  hubDriver,
  storageDriver,
]);
