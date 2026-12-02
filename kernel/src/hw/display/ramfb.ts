// QEMU's ramfb (-device ramfb): a framebuffer in guest RAM that QEMU scans
// out once its configuration is written to the fw_cfg file etc/ramfb (by
// DMA): where (an address), the format (a DRM fourcc), the size and the
// stride, big-endian. The memory is ours (DMA pages: physically
// contiguous); fb.c draws to it once attached (fbAttach). For machines
// whose firmware gives no framebuffer: aarch64's virt booted through the
// Linux protocol. (Booted by edk2 and Limine, ramfb is already the GOP
// framebuffer Limine reports, and this finds a screen and does nothing.)
// fw_cfg's driver runs in an agent of its own (hw/agent.ts), which sets
// the ramfb up when agent 0 asks; drawing to it is agent 0's.
import { fbAttach } from "jsos:intrinsics";
import { screenAttached } from "@/display";
import { screen } from "@/fb";
import { agentOfDevice } from "@/hw/agent";
import { findDevice } from "@/hw/device";
import { dmaChunk, dmaPages } from "@/hw/dma";
import { fwCfg } from "@/hw/fwcfg";
import { askNow, handle } from "@/hw/link";

const XRGB8888 = 0x34325258; // "XR24"
const CONFIG_BYTES = 28; // addr u64, fourcc, flags, width, height, stride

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

/** In fw_cfg's agent: configures the ramfb, with pixels of its own: where they are, or null without one. */
handle("ramfb", (_from, width: number, height: number) => {
  const fw = fwCfg();
  const file = fw?.file("etc/ramfb") ?? null;
  if (fw === null || file === null) return null;
  const stride = width * 4;
  const pixels = dmaPages(stride * height);
  const cfg = dmaChunk(32, 8);
  const v = new DataView(cfg.u8.buffer, cfg.u8.byteOffset, CONFIG_BYTES);
  v.setUint32(0, Math.floor(pixels.phys / 4294967296));
  v.setUint32(4, pixels.phys % 4294967296);
  v.setUint32(8, XRGB8888);
  v.setUint32(12, 0);
  v.setUint32(16, width);
  v.setUint32(20, height);
  v.setUint32(24, stride);
  fw.write(file, cfg, CONFIG_BYTES);
  return pixels.phys;
});
