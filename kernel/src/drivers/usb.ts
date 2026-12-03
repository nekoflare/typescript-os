// A driver's agent (hw/driver-agent.ts): USB: xHCI, EHCI, UHCI and OHCI controllers and the class drivers of what's behind them, hubs, HID, storage, network adapters and serial ports (usb/), which share the controllers' transfers.
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { acmDriver } from "@/usb/acm";
import { cdcNetDriver } from "@/usb/cdcnet";
import { ch34xDriver } from "@/usb/ch34x";
import { cp210xDriver } from "@/usb/cp210x";
import { ehciDriver } from "@/usb/ehci";
import { ftdiDriver } from "@/usb/ftdi";
import { hidDriver } from "@/usb/hid";
import { hubDriver } from "@/usb/hub";
import { pl2303Driver } from "@/usb/pl2303";
import { rndisDriver } from "@/usb/rndis";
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
  cdcNetDriver,
  rndisDriver,
  ftdiDriver,
  pl2303Driver,
  ch34xDriver,
  cp210xDriver,
  acmDriver,
]);
