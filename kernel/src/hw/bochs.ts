// QEMU's Bochs display (bochs-display, and the std VGA's PCI side: PCI
// 1234:1111): a linear framebuffer in BAR 0 whose mode is set through the
// Bochs VBE ("DISPI") registers, memory-mapped in BAR 2 at 0x500 (16-bit,
// one per index). QEMU tracks which framebuffer pages the guest writes, so
// a display backend redraws only those (ramfb can't: every refresh is the
// whole screen, which under TCG starves the guest; TODO.md). For machines
// whose firmware gave no framebuffer (aarch64's Image); where one exists
// (Limine's, on x86 often this very device) it declines.
import { fbAttach, print } from "jsos:intrinsics";
import { refreshScreen, screen } from "../fb";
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
const LFB_ENABLED = 0x40;
const ID_MIN = 0xb0c0;

const WIDTH = 1280; // limine.conf's
const HEIGHT = 800;

const bochsDriver: Driver = {
  name: "bochs-display",
  matches: [{ pci: { vendor: 0x1234, device: 0x1111 } }],
  probe(dev: Device): DriverInstance | null {
    const f = dev.pci;
    if (f === null || screen() !== null) return null;
    const fb = pciBar(f, 0);
    if (fb === null || fb.kind !== "memory" || fb.size < WIDTH * HEIGHT * 4) return null;
    dev.pciEnable(false);
    const regs = dev.bar(2);
    if (regs === null || !("u16" in regs)) return null;
    const get = (i: number): number => regs.u16(DISPI + i * 2);
    const set = (i: number, v: number): void => regs.w16(DISPI + i * 2, v);
    const id = get(INDEX_ID);
    if (id < ID_MIN) throw new Error(`DISPI version ${id.toString(16)} is too old`);
    set(INDEX_ENABLE, 0);
    set(INDEX_XRES, WIDTH);
    set(INDEX_YRES, HEIGHT);
    set(INDEX_BPP, 32);
    set(INDEX_VIRT_WIDTH, WIDTH);
    set(INDEX_VIRT_HEIGHT, HEIGHT);
    set(INDEX_X_OFFSET, 0);
    set(INDEX_Y_OFFSET, 0);
    set(INDEX_ENABLE, ENABLED | LFB_ENABLED);
    const pitch = get(INDEX_VIRT_WIDTH) * 4;
    if (get(INDEX_XRES) !== WIDTH || get(INDEX_YRES) !== HEIGHT) throw new Error("the mode didn't take");
    if (!fbAttach(fb.address, WIDTH, HEIGHT, pitch)) return null;
    refreshScreen();
    const mode = `${WIDTH}x${HEIGHT} XRGB8888 at 0x${fb.address.toString(16)}`;
    print(`bochs-display ${dev.name}: ${mode}`);
    return { status: () => mode };
  },
};

export function registerBochsDisplay(): void {
  registerDriver(bochsDriver);
}
