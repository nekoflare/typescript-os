// The drivers, each in an agent of its own (hw/agent.ts), which starts
// when a device first matches one: drivers that need each other share
// one. They're matched after the buses' (pcihost.ts), which are agent 0's.
// Those of devices a driver finds (USB's hubs, HID, storage, network
// adapters and serial ports, behind xHCI, EHCI, UHCI and OHCI) are only the
// agent's (usb.ts).
//
// Here are those that reading a disk takes. The others are in
// ../../../drivers/, and kernel/libraries.json lists them: on x86-64 they're
// files (/boot/drivers), which loader/loader.ts registers once it has read
// what they're for; elsewhere they're in the kernel (builtin.ts).
import { Worker } from "@/globals";
import { registerAgentDrivers } from "@/hw/agent";
import { ahciDriver } from "@/block/ata/ahci";
import { nvmeDriver } from "@/block/nvme";
import { ehciDriver } from "@/usb/ehci";
import { ohciDriver } from "@/usb/ohci";
import { uhciDriver } from "@/usb/uhci";
import { xhciDriver } from "@/usb/xhci";
import { builtIn } from "./builtin";

export function registerKernelDrivers(): void {
  registerAgentDrivers([
    {
      name: "usb",
      spawn: () =>
        new Worker(new URL("./usb.ts", import.meta.url), {
          name: "usb",
          driver: true,
        }),
      drivers: [xhciDriver, ehciDriver, uhciDriver, ohciDriver],
    },
    {
      name: "ahci",
      spawn: () =>
        new Worker(new URL("./ahci.ts", import.meta.url), {
          name: "ahci",
          driver: true,
        }),
      drivers: [ahciDriver],
    },
    {
      name: "nvme",
      spawn: () =>
        new Worker(new URL("./nvme.ts", import.meta.url), {
          name: "nvme",
          driver: true,
        }),
      drivers: [nvmeDriver],
    },
    ...builtIn,
  ]);
}
