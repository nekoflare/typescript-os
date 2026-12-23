// The driver's half of QEMU's ramfb (@/hw/display/ramfb.ts, which asks
// for it, says what it is): its memory, and its configuration, written
// to fw_cfg's file etc/ramfb by DMA: where (an address), the format (a DRM
// fourcc), the size and the stride, big-endian.
import { dmaChunk, dmaPages } from "@/hw/dma";
import { handle } from "@/hw/link";
import { fwCfg } from "./fwcfg";

const XRGB8888 = 0x34325258; // "XR24"
const CONFIG_BYTES = 28; // addr u64, fourcc, flags, width, height, stride

/** Configures the ramfb, with pixels of its own: where they are, or null without one. */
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
