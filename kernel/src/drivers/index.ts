// The drivers, each in an agent of its own (hw/agent.ts), which starts
// when a device first matches one: drivers that need each other share
// one. Matched in this order (first come, as device.ts binds), after the
// buses' (pcihost.ts), which are agent 0's. Those of devices a driver
// finds (USB's hubs, HID, storage, network adapters and serial ports,
// behind xHCI, EHCI, UHCI and OHCI) are only the agent's (usb.ts).
//
// On x86-64, drivers that nothing needs to read a disk are files
// (/boot/drivers), and aren't here: loader/loader.ts registers those once
// it has read what they're for. (kernel/libraries.json says which are.)
import { Worker } from "@/globals";
import { registerAgentDrivers } from "@/hw/agent";
import { bochsDriver } from "@/hw/display/bochs";
import { virtioGpuDriver } from "@/hw/display/virtio-gpu";
import { e1000Driver } from "@/hw/net/e1000";
import { fwCfgDriver } from "@/hw/fwcfg";
import { gpioKeysDriver } from "@/hw/gpio/gpio";
import { hdaDriver } from "@/hw/sound/hda";
import { virtioNetDriver } from "@/hw/net/virtio-net";
import { pl061Driver } from "@/hw/gpio/pl061";
import { keyboardDriver, mouseDriver } from "@/hw/input/ps2";
import { ahciDriver } from "@/block/ata/ahci";
import { nvmeDriver } from "@/block/nvme";
import { ehciDriver } from "@/usb/ehci";
import { ohciDriver } from "@/usb/ohci";
import { uhciDriver } from "@/usb/uhci";
import { xhciDriver } from "@/usb/xhci";

export function registerDrivers(): void {
  if (__JSOS_ARCH__ === "x86_64")
    registerAgentDrivers(
      "ps2",
      () =>
        new Worker(new URL("./ps2.ts", import.meta.url), {
          name: "ps2",
          driver: true,
        }),
      [keyboardDriver, mouseDriver],
    );
  registerAgentDrivers(
    "usb",
    () =>
      new Worker(new URL("./usb.ts", import.meta.url), {
        name: "usb",
        driver: true,
      }),
    [xhciDriver, ehciDriver, uhciDriver, ohciDriver],
  );
  if (__JSOS_ARCH__ !== "x86_64")
    registerAgentDrivers(
      "e1000",
      () =>
        new Worker(new URL("./e1000.ts", import.meta.url), {
          name: "e1000",
          driver: true,
        }),
      [e1000Driver],
    );
  registerAgentDrivers(
    "virtio-net",
    () =>
      new Worker(new URL("./virtio-net.ts", import.meta.url), {
        name: "virtio-net",
        driver: true,
      }),
    [virtioNetDriver],
  );
  registerAgentDrivers(
    "fw_cfg",
    () =>
      new Worker(new URL("./fwcfg.ts", import.meta.url), {
        name: "fw_cfg",
        driver: true,
      }),
    [fwCfgDriver],
  );
  registerAgentDrivers(
    "bochs-display",
    () =>
      new Worker(new URL("./bochs.ts", import.meta.url), {
        name: "bochs-display",
        driver: true,
      }),
    [bochsDriver],
  );
  registerAgentDrivers(
    "virtio-gpu",
    () =>
      new Worker(new URL("./virtio-gpu.ts", import.meta.url), {
        name: "virtio-gpu",
        driver: true,
      }),
    [virtioGpuDriver],
  );
  registerAgentDrivers(
    "gpio",
    () =>
      new Worker(new URL("./gpio.ts", import.meta.url), {
        name: "gpio",
        driver: true,
      }),
    [pl061Driver, gpioKeysDriver],
  );
  registerAgentDrivers(
    "hda",
    () =>
      new Worker(new URL("./hda.ts", import.meta.url), {
        name: "hda",
        driver: true,
      }),
    [hdaDriver],
  );
  registerAgentDrivers(
    "ahci",
    () =>
      new Worker(new URL("./ahci.ts", import.meta.url), {
        name: "ahci",
        driver: true,
      }),
    [ahciDriver],
  );
  registerAgentDrivers(
    "nvme",
    () =>
      new Worker(new URL("./nvme.ts", import.meta.url), {
        name: "nvme",
        driver: true,
      }),
    [nvmeDriver],
  );
}
