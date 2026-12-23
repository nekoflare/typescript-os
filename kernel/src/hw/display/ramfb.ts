// QEMU's ramfb (-device ramfb): a framebuffer in guest RAM that QEMU scans
// out once fw_cfg's driver has told it where that is (its agent does, when
// it's asked from here: ../../../../drivers/fw_cfg/ramfb.ts). The memory
// is DMA pages (physically contiguous); fb.c draws to it once attached
// (fbAttach). For machines whose firmware gives no framebuffer: aarch64's
// virt booted through the Linux protocol. (Booted by edk2 and Limine, ramfb
// is already the GOP framebuffer Limine reports, and this finds a screen and
// does nothing.)
import { fbAttach } from "jsos:intrinsics";
import { screenAttached } from "@/display";
import { screen } from "@/fb";
import { agentOfDevice } from "@/hw/agent";
import { findDevice } from "@/hw/device";
import { askNow } from "@/hw/link";

/** Sets the ramfb up at width x height and makes it the screen: a line for the boot log, or null without one. */
export function startRamfb(width: number, height: number): string | null {
  if (screen() !== null) return null;
  const dev = findDevice("qemu,fw-cfg-mmio");
  const agent = dev !== null ? agentOfDevice(dev) : null;
  if (agent === null) return null;
  const at = askNow(agent, "ramfb", [width, height], 5000) as number | null;
  if (at === null) return null;
  if (!fbAttach(at, width, height, width * 4))
    return "ramfb: the screen is taken";
  screenAttached();
  return `ramfb: ${width}x${height} XRGB8888 at 0x${at.toString(16)}`;
}
