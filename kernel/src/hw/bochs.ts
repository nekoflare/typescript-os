// QEMU's Bochs display (bochs-display, and the std VGA's PCI side: PCI
// 1234:1111): a linear framebuffer in BAR 0 whose mode is set through the
// Bochs VBE ("DISPI") registers, memory-mapped in BAR 2 at 0x500 (16-bit,
// one per index). QEMU tracks which framebuffer pages the guest writes, so
// a display backend redraws only those (ramfb can't: every refresh is the
// whole screen, which under TCG starves the guest; TODO.md). On machines
// whose firmware gave no framebuffer (aarch64's Image) it sets 1280x800;
// where the bootloader's framebuffer is this device's (Limine's, on x86's
// std VGA) it keeps that mode and takes the screen over; another device's,
// it declines. Either way it registers with ../display as the adapter that
// can set modes (Display Properties' Settings): any of MODES that the
// device's limits (DISPI's GETCAPS) and video memory allow, at 16, 24 or
// 32 bits a pixel.
import { fbAddress, fbScreenHeight, fbScreenWidth, fbSetMode, print } from "jsos:intrinsics";
import { refreshScreen, screen } from "../fb";
import { registerDisplayAdapter } from "../display";
import type { Mode } from "../display";
import { type Device, type Driver, type DriverInstance, registerDriver } from "./device";
import { pciBar } from "./pci";

const DISPI = 0x500;
const INDEX_ID = 0;
const INDEX_XRES = 1;
const INDEX_YRES = 2;
const INDEX_BPP = 3;
const INDEX_ENABLE = 4;
const INDEX_VIRT_WIDTH = 6;
const INDEX_VIRT_HEIGHT = 7;
const INDEX_X_OFFSET = 8;
const INDEX_Y_OFFSET = 9;
const ENABLED = 0x01;
const GETCAPS = 0x02;
const LFB_ENABLED = 0x40;
const ID_MIN = 0xb0c0;

const WIDTH = 1280; // limine.conf's
const HEIGHT = 800;

/** The desktop areas offered (Windows 95's steps, and a few wide ones), where they fit. */
const SIZES: [number, number][] = [
  [640, 480],
  [800, 600],
  [1024, 768],
  [1152, 864],
  [1280, 720],
  [1280, 800],
  [1280, 960],
  [1280, 1024],
  [1440, 900],
  [1600, 900],
  [1600, 1200],
  [1680, 1050],
  [1920, 1080],
  [1920, 1200],
];
const DEPTHS = [16, 24, 32];

const bochsDriver: Driver = {
  name: "bochs-display",
  matches: [{ pci: { vendor: 0x1234, device: 0x1111 } }],
  probe(dev: Device): DriverInstance | null {
    const f = dev.pci;
    if (f === null) return null;
    const fb = pciBar(f, 0);
    if (fb === null || fb.kind !== "memory") return null;
    // The bootloader's screen, if any, must be this framebuffer.
    const takeover = screen() !== null;
    if (takeover && fbAddress() !== fb.address) return null;
    if (!takeover && fb.size < WIDTH * HEIGHT * 4) return null;
    dev.pciEnable(false);
    const regs = dev.bar(2);
    if (regs === null || !("u16" in regs)) return null;
    const get = (i: number): number => regs.u16(DISPI + i * 2);
    const put = (i: number, v: number): void => regs.w16(DISPI + i * 2, v);
    const id = get(INDEX_ID);
    if (id < ID_MIN) throw new Error(`DISPI version ${id.toString(16)} is too old`);

    // The limits: GETCAPS makes XRES, YRES and BPP read as the maximums.
    const enable = get(INDEX_ENABLE);
    put(INDEX_ENABLE, enable | GETCAPS);
    const maxW = get(INDEX_XRES);
    const maxH = get(INDEX_YRES);
    const maxBpp = get(INDEX_BPP);
    put(INDEX_ENABLE, enable);
    const modes: Mode[] = [];
    for (const bpp of DEPTHS)
      for (const [w, h] of SIZES) if (w <= maxW && h <= maxH && bpp <= maxBpp && w * h * (bpp / 8) <= fb.size) modes.push({ width: w, height: h, bpp });

    const set = (m: Mode): boolean => {
      put(INDEX_ENABLE, 0);
      put(INDEX_XRES, m.width);
      put(INDEX_YRES, m.height);
      put(INDEX_BPP, m.bpp);
      put(INDEX_VIRT_WIDTH, m.width);
      put(INDEX_VIRT_HEIGHT, m.height);
      put(INDEX_X_OFFSET, 0);
      put(INDEX_Y_OFFSET, 0);
      put(INDEX_ENABLE, ENABLED | LFB_ENABLED);
      if (get(INDEX_XRES) !== m.width || get(INDEX_YRES) !== m.height || get(INDEX_BPP) !== m.bpp) return false;
      // VIRT_WIDTH may come back wider (the device rounds it up).
      const pitch = get(INDEX_VIRT_WIDTH) * (m.bpp / 8);
      return fbSetMode(fb.address, m.width, m.height, pitch, m.bpp);
    };

    let now: Mode;
    if (takeover) {
      // Limine's mode stays (its depth as DISPI says, if it is a known one).
      const bpp = get(INDEX_BPP);
      now = { width: fbScreenWidth(), height: fbScreenHeight(), bpp: DEPTHS.indexOf(bpp) >= 0 && get(INDEX_XRES) === fbScreenWidth() ? bpp : 32 };
    } else {
      now = { width: WIDTH, height: HEIGHT, bpp: 32 };
      if (!set(now)) throw new Error("the mode didn't take");
      refreshScreen();
    }
    if (!modes.some((m) => m.width === now.width && m.height === now.height && m.bpp === now.bpp)) {
      modes.push(now);
      modes.sort((a, b) => a.bpp - b.bpp || a.width * a.height - b.width * b.height);
    }
    const name = dev.pci !== null && dev.pci.classCode === 0x03 && dev.pci.subclass === 0x00 ? "Standard VGA (Bochs display)" : "Bochs display";
    registerDisplayAdapter({ name, modes, set }, now);
    const status = () => {
      const s = screen();
      return `${s ? s.width : 0}x${s ? s.height : 0} at 0x${fb.address.toString(16)}, ${fb.size >> 20} MiB`;
    };
    print(`bochs-display ${dev.name}: ${status()}${takeover ? " (the bootloader's)" : ""}`);
    return { status };
  },
};

export function registerBochsDisplay(): void {
  registerDriver(bochsDriver);
}
