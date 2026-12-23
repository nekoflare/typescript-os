// QEMU's Bochs display (bochs-display, and the std VGA's PCI side: PCI
// 1234:1111): a linear framebuffer in BAR 0 whose mode is set through the
// Bochs VBE ("DISPI") registers, memory-mapped in BAR 2 at 0x500 (16-bit,
// one per index). QEMU tracks which framebuffer pages the guest writes, so
// a display backend redraws only those (ramfb can't: every refresh is the
// whole screen, which under TCG starves the guest; TODO.md). On machines
// whose firmware gave no framebuffer (aarch64's Image) it sets 1280x800;
// where the bootloader's framebuffer is this device's (Limine's, on x86's
// std VGA) it keeps that mode and takes the screen over; another device's,
// it declines. Either way it registers with @/display as the adapter that
// can set modes (Display Properties' Settings): any of SIZES that the
// device's limits (DISPI's GETCAPS, which bochs-display doesn't have) and
// video memory allow, at each depth it shows. The std VGA shows them all:
// 4 bits a pixel (16 colors, in the VGA's planes, through its attribute
// controller), 8 (256 colors), 15, 16, 24 and 32; for the indexed ones
// fb.c's fixed palette goes into the DAC, whose and the attribute
// controller's I/O ports the device also maps into BAR 2, at 0x400 (port
// 0x3c0 there). bochs-display has no VGA: 16 and 32
// bits only (QEMU won't show anything else). The monitor's EDID (QEMU's
// made-up one, with `edid=on`, the default) is the first 1 KiB of BAR 2:
// its name and size go with the adapter, it's put in the tree, and its
// sizes are offered with the standard ones where they fit.
import { fbPalette, print } from "jsos:intrinsics";
import {
  STANDARD_SIZES,
  bootFramebuffer,
  registerDisplayAdapter,
} from "@/display-adapter";
import type { Framebuffer, Mode } from "@/display-adapter";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { pciBar } from "@/hw/pci/pci";
import { addMonitor, monitorName, parseEdid } from "@/hw/display/edid";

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
/** What makes a mode, the first three as they have to be read back. */
const MODE = [
  INDEX_XRES,
  INDEX_YRES,
  INDEX_BPP,
  INDEX_VIRT_WIDTH,
  INDEX_VIRT_HEIGHT,
  INDEX_X_OFFSET,
  INDEX_Y_OFFSET,
];
const ENABLED = 0x01;
const GETCAPS = 0x02;
const LFB_ENABLED = 0x40;
/** What's in video memory stays when it's enabled. */
const KEEP_MEMORY = 0x80;
const ID_MIN = 0xb0c0;

const WIDTH = 1280; // limine.conf's
const HEIGHT = 800;

const SIZES = STANDARD_SIZES;
/** The depths, in bits a pixel: the std VGA's, and bochs-display's. */
const VGA_DEPTHS = [4, 8, 15, 16, 24, 32];
const DISPLAY_DEPTHS = [16, 32];

/** VGA port `port`'s place in BAR 2. */
const VGA_PORTS = (port: number): number => 0x400 + port - 0x3c0;
const ATTR = 0x3c0; // the attribute controller: an index, then its value
const MISC_WRITE = 0x3c2;
const MISC_READ = 0x3cc;
const MISC_COLOR = 0x01; // the ports are a color display's: STATUS is there
const DAC_WRITE = 0x3c8;
const DAC_DATA = 0x3c9;
const STATUS = 0x3da; // reading it makes ATTR's next write an index
const ATTR_SCREEN_ON = 0x20; // in ATTR's index: the palette is the display's again (the screen is blank without it)

/** The VGA's planes show only their first 64 KiB each (QEMU wraps there, as a real VGA): 16 colors fit 640x480 and 800x600. */
const PLANAR_MEMORY = 256 * 1024;

/** Bytes a row of `width` pixels at `bpp` bits takes in the device's memory (4: 8 pixels in 4 bytes, a plane each). */
const rowBytes = (width: number, bpp: number): number =>
  bpp === 4 ? width / 2 : width * Math.ceil(bpp / 8);

export const bochsDriver: Driver = {
  name: "bochs-display",
  matches: [{ pci: { vendor: 0x1234, device: 0x1111 } }],
  about: {
    title: "Standard VGA (Bochs display)",
    manufacturer: "QEMU",
    class: "Display",
  },
  probe(dev: Device): DriverInstance | null {
    const f = dev.pci;
    if (f === null) return null;
    const fb = pciBar(f, 0);
    if (fb === null || fb.kind !== "memory") return null;
    // The bootloader's screen, if any, must be this framebuffer.
    const boot = bootFramebuffer();
    const takeover = boot !== null;
    if (boot !== null && boot.address !== fb.address) return null;
    if (!takeover && fb.size < WIDTH * HEIGHT * 4) return null;
    dev.pciEnable(false);
    const regs = dev.bar(2);
    if (regs === null || !("u16" in regs)) return null;
    const get = (i: number): number => regs.u16(DISPI + i * 2);
    const put = (i: number, v: number): void => regs.w16(DISPI + i * 2, v);
    // Block 0, and the extensions it says there are (1 KiB at most).
    const blocks = Math.min(8, 1 + regs.u8(126));
    const edid = new Uint8Array(128 * blocks);
    for (let i = 0; i < edid.length; i++) edid[i] = regs.u8(i);
    const monitor = parseEdid(edid) ?? undefined;
    // A VGA (secondary-vga too, whose class isn't one's) has widths of whole characters only, 8 pixels.
    const ports = regs.u8(VGA_PORTS(MISC_READ)) !== 0xff;
    // The standard sizes and the monitor's (from 640x480 up), smallest first.
    const sizes: [number, number][] = [...SIZES];
    for (const s of monitor?.sizes ?? []) {
      const width = ports ? s.width - (s.width % 8) : s.width;
      if (
        width >= 640 &&
        s.height >= 480 &&
        !sizes.some(([w, h]) => w === width && h === s.height)
      )
        sizes.push([width, s.height]);
    }
    sizes.sort((a, b) => a[0] * a[1] - b[0] * b[1]);
    const id = get(INDEX_ID);
    if (id < ID_MIN)
      throw new Error(`DISPI version ${id.toString(16)} is too old`);
    const vga = f.classCode === 0x03 && f.subclass === 0x00;
    const depths = vga ? VGA_DEPTHS : DISPLAY_DEPTHS;

    // The limits: GETCAPS makes XRES, YRES and BPP read as the maximums. Where
    // they read as before, it isn't there: the video memory is the limit.
    const limits = (): number[] => MODE.slice(0, 3).map(get);
    const enable = get(INDEX_ENABLE);
    const before = limits();
    put(INDEX_ENABLE, enable | GETCAPS);
    const caps = limits();
    put(INDEX_ENABLE, enable);
    const [maxW, maxH, maxBpp] = caps.some((v, i) => v !== before[i])
      ? caps
      : [0xffff, 0xffff, 32];
    const modes: Mode[] = [];
    for (const bpp of depths)
      for (const [w, h] of sizes)
        if (
          w <= maxW &&
          h <= maxH &&
          bpp <= maxBpp &&
          rowBytes(w, bpp) * h <= (bpp === 4 ? PLANAR_MEMORY : fb.size)
        )
          modes.push({ width: w, height: h, bpp });

    const out = (port: number, v: number): void => regs.w8(VGA_PORTS(port), v);
    /**
     * Loads fb.c's palette for an indexed depth into the DAC (6 bits a
     * channel); at 4 bits, the attribute controller's 16 entries are made
     * to pick the DAC's first 16 as they are, with all 4 planes shown.
     */
    const loadPalette = (bpp: number): void => {
      const pal = fbPalette(bpp);
      if (pal === undefined) return;
      out(DAC_WRITE, 0);
      for (let i = 0; i < pal.length; i++) {
        const c = pal[i];
        out(DAC_DATA, (c >> 18) & 0x3f);
        out(DAC_DATA, (c >> 10) & 0x3f);
        out(DAC_DATA, (c >> 2) & 0x3f);
      }
      if (bpp !== 4) return;
      regs.u8(VGA_PORTS(STATUS));
      const attr = (i: number, v: number): void => {
        out(ATTR, i);
        out(ATTR, v);
      };
      for (let i = 0; i < 16; i++) attr(i, i);
      attr(0x10, 0x01); // mode control: graphics
      attr(0x11, 0x00); // overscan: black
      attr(0x12, 0x0f); // all 4 planes
      attr(0x13, 0x00); // no panning
      attr(0x14, 0x00); // color select: the DAC's first 16
    };
    /** Shows the picture, which only a VGA's BIOS has done otherwise. */
    const unblank = (): void => {
      regs.u8(VGA_PORTS(STATUS));
      out(ATTR, ATTR_SCREEN_ON);
    };

    let now: Mode;
    const program = (values: number[], enable: number): void => {
      put(INDEX_ENABLE, 0);
      MODE.forEach((index, i) => put(index, values[i]));
      put(INDEX_ENABLE, enable);
    };
    const set = (m: Mode): Framebuffer | null => {
      // Tried with the picture kept: where it doesn't take, the mode before is there again, as it was.
      const old = MODE.map(get);
      const enabled = get(INDEX_ENABLE);
      const mode = [m.width, m.height, m.bpp, m.width, m.height, 0, 0];
      program(mode, ENABLED | LFB_ENABLED | KEEP_MEMORY);
      if (limits().some((v, i) => v !== mode[i])) {
        program(old, enabled | KEEP_MEMORY);
        return null;
      }
      program(mode, ENABLED | LFB_ENABLED);
      // VIRT_WIDTH may come back wider (the device rounds it up).
      const pitch = rowBytes(get(INDEX_VIRT_WIDTH), m.bpp);
      if (ports) out(MISC_WRITE, regs.u8(VGA_PORTS(MISC_READ)) | MISC_COLOR);
      if (vga) loadPalette(m.bpp);
      if (ports) unblank();
      now = { ...m };
      return { address: fb.address, pitch };
    };

    let set0: Framebuffer | null = null;
    if (boot !== null) {
      // Limine's mode stays (its depth as DISPI says, if it is a known one).
      const bpp = get(INDEX_BPP);
      now = {
        width: boot.width,
        height: boot.height,
        bpp:
          depths.indexOf(bpp) >= 0 && get(INDEX_XRES) === boot.width ? bpp : 32,
      };
    } else {
      now = { width: WIDTH, height: HEIGHT, bpp: 32 };
      set0 = set(now);
      if (set0 === null) throw new Error("the mode didn't take");
    }
    if (
      !modes.some(
        (m) =>
          m.width === now.width && m.height === now.height && m.bpp === now.bpp,
      )
    ) {
      modes.push(now);
      modes.sort(
        (a, b) => a.bpp - b.bpp || a.width * a.height - b.width * b.height,
      );
    }
    const name = vga ? "Standard VGA (Bochs display)" : "Bochs display";
    registerDisplayAdapter(
      { name, file: "drivers/bochs-display/bochs.ts", modes, monitor, set },
      now,
      set0,
    );
    if (monitor !== undefined) addMonitor(dev, monitor);
    const status = () =>
      `${now.width}x${now.height} at 0x${fb.address.toString(16)}, ${fb.size >> 20} MiB` +
      (monitor !== undefined ? `, ${monitorName(monitor)}` : "");
    print(
      `bochs-display ${dev.name}: ${status()}${takeover ? " (the bootloader's)" : ""}`,
    );
    return { status };
  },
};
