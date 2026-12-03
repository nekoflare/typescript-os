// Virtio's GPU device (§5.7 of the virtio specification), in 2D: QEMU's
// `virtio-gpu-pci` and `virtio-vga` (the same, with a VGA's BAR in front
// for firmware), and `virtio-gpu-device` in a virtio-mmio slot. No virgl
// or Venus: programs' GL and Vulkan are drawn by the CPU (DESIGN.md).
//
// The device shows resources: images it keeps on the host, made here
// (RESOURCE_CREATE_2D) and given memory of ours as their backing
// (RESOURCE_ATTACH_BACKING). The screen is a resource on scanout 0
// (SET_SCANOUT), whose backing is the framebuffer fb.c presents to; the
// host sees none of that until told: what fb.c wrote is copied to the
// resource (TRANSFER_TO_HOST_2D) and shown (RESOURCE_FLUSH), a rectangle
// at a time, as ../../display passes it on (flush). Only what changed is
// copied, so an idle desktop costs the host nothing (ramfb's is redrawn
// whole at every refresh).
//
// Commands go on the control queue (0), each a request and a response the
// device writes, a slot of one DMA page; they're answered in order. A
// flush is a transfer and a flush together, one pair at a time, what's
// drawn meanwhile joining the next.
//
// The pointer is the device's cursor plane: a 64x64 resource of its own,
// shown at a position (UPDATE_CURSOR, MOVE_CURSOR on the cursor queue, 1,
// whose commands get no response), so moving it redraws nothing. The
// display layer gives it the image (enlarged by the UI scale) and the
// position, in screen pixels.
//
// Modes are XRGB8888 (B8G8R8X8 in the device's terms) only: the standard
// sizes and the one the host prefers (GET_DISPLAY_INFO: its window's).
// With EDID (VIRTIO_GPU_F_EDID), the monitor the host makes up says its
// name, size and modes too (GET_EDID, parsed by ./edid.ts): it's put in
// the tree under the device, and its sizes are offered as well. When
// that changes (the window was resized: a display event in the
// configuration), the layer is told, and follows if the display was in the
// one preferred before. A mode is a new resource on the same backing,
// which is allocated again only for a bigger one (DMA memory is never
// freed).
//
// The panic screen is drawn when no TypeScript runs, so the driver keeps
// commands ready for it, in descriptors kept aside (a transfer and a
// flush of the whole screen, and the pointer hidden), which fb.c makes
// available and notifies the device of when it panics (fbPanicKick).
//
// The bootloader's framebuffer is taken over when it's this device's (a
// virtio-vga's VGA side, which BIOSes use) or RAM (ramfb's); when it's
// another adapter's, that one is the display, and this one is left alone.
// (edk2's GOP over virtio-gpu-pci only blits: a UEFI boot has no
// framebuffer, and the screen is this driver's from the start.)
import { fbPanicKick, print } from "jsos:intrinsics";
import {
  STANDARD_SIZES,
  bootFramebuffer,
  displayModesChanged,
  registerDisplayAdapter,
} from "@/display";
import type { DisplayAdapter, Framebuffer, Mode } from "@/display";
import { removeDevice } from "@/hw/device";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { interruptsRunning } from "@/hw/irq/irq";
import {
  VIRTIO_MMIO_MATCHES,
  VirtioMmio,
  virtioMmioId,
} from "@/hw/virtio/mmio";
import { virtioPci, virtioPciIds } from "@/hw/virtio/pci";
import { Features } from "@/hw/virtio/virtio";
import type { Transport, Virtqueue, VirtioCause } from "@/hw/virtio/virtio";
import { sleep } from "@/hw/wait";
import { addMonitor, monitorName, parseEdid } from "./edid";
import type { Monitor } from "./edid";

const DEVICE_GPU = 16;

// Its configuration: events_read, events_clear, num_scanouts.
const CONFIG_EVENTS_READ = 0;
const CONFIG_EVENTS_CLEAR = 4;
const CONFIG_NUM_SCANOUTS = 8;
const EVENT_DISPLAY = 1;

// Features (§5.7.3).
const F_EDID = 1;

// Commands (§5.7.6.7) and responses.
const GET_DISPLAY_INFO = 0x0100;
const RESOURCE_CREATE_2D = 0x0101;
const RESOURCE_UNREF = 0x0102;
const SET_SCANOUT = 0x0103;
const RESOURCE_FLUSH = 0x0104;
const TRANSFER_TO_HOST_2D = 0x0105;
const RESOURCE_ATTACH_BACKING = 0x0106;
const RESOURCE_DETACH_BACKING = 0x0107;
const GET_EDID = 0x010a;
const UPDATE_CURSOR = 0x0300;
const MOVE_CURSOR = 0x0301;
const OK_NODATA = 0x1100;
const OK_DISPLAY_INFO = 0x1101;
const OK_EDID = 0x1104;
const ERRORS: Record<number, string> = {
  0x1200: "unspecified error",
  0x1201: "out of memory",
  0x1202: "invalid scanout",
  0x1203: "invalid resource",
  0x1204: "invalid context",
  0x1205: "invalid parameter",
};

/** virtio_gpu_ctrl_hdr: type, flags, fence_id (8), ctx_id, ring_idx and padding. */
const HDR = 24;
/** The display info's: a rectangle, enabled and flags for each of 16 scanouts. */
const DISPLAY_INFO = HDR + 16 * 24;
/** GET_EDID's response: its size, padding and up to 1 KiB of EDID. */
const EDID_RESPONSE = HDR + 8 + 1024;
// Formats: 0xAARRGGBB / 0x00RRGGBB in little-endian memory.
const B8G8R8A8 = 1;
const B8G8R8X8 = 2;

const CONTROLQ = 0;
const CURSORQ = 1;
/** A command's slot: its request, then its response half a page on. */
const SLOT = 4096;
const RESPONSE = 2048;
const SLOTS = 16;
/** A cursor command (virtio_gpu_update_cursor). */
const CURSOR_CMD = 56;
const CURSOR = 64;
/** The screen's two resources (a mode's, and the one before it while it changes) and the pointer's. */
const SCREEN_IDS = [1, 2];
const CURSOR_ID = 3;
/** How long a command may take before the device is given up on. */
const COMMAND_MS = 2000;
/** The size taken when neither the host nor the bootloader says one. */
const DEFAULT: Mode = { width: 1280, height: 800, bpp: 32 };

const sameSize = (a: Mode, b: Mode): boolean =>
  a.width === b.width && a.height === b.height;

/** The standard sizes, the monitor's (from 640x480 up) and `preferred`, at 32 bits, smallest first. */
function modeList(preferred: Mode, monitor: Monitor | undefined): Mode[] {
  const modes: Mode[] = STANDARD_SIZES.map(([width, height]) => ({
    width,
    height,
    bpp: 32,
  }));
  const add = (m: Mode): void => {
    if (!modes.some((x) => sameSize(x, m))) modes.push(m);
  };
  for (const z of monitor?.sizes ?? [])
    if (
      z.width >= 640 &&
      z.height >= 480 &&
      z.width <= 16384 &&
      z.height <= 16384
    )
      add({ width: z.width, height: z.height, bpp: 32 });
  add(preferred);
  return modes.sort((a, b) => a.width * a.height - b.width * b.height);
}

/** A command's request, written into its slot: what each command fills in after the header. */
type Request = { type: number; bytes: number; fill?: (v: DataView) => void };

class VirtioGpu {
  private readonly t: Transport;
  private ctrl: Virtqueue | null = null;
  private cursorq: Virtqueue | null = null;
  private slots: DmaBuffer | null = null;
  private freeSlots: number[] = [];
  /** Commands waiting for a slot. */
  private slotWaiters: (() => void)[] = [];
  /** Commands the device has, by their chains' heads. */
  private inFlight = new Map<
    number,
    { slot: number; done: (resp: DataView | null) => void }
  >();
  private cursorSlots: DmaBuffer | null = null;
  /** The panic's commands: a transfer, a flush (their responses after each) and the pointer hidden. */
  private panic: DmaBuffer | null = null;
  private cursorInFlight = new Map<number, number>();
  private freeCursorSlots: number[] = [];

  /** The backing of the screen's resource, and the resource now. */
  private backing: DmaBuffer | null = null;
  private screen: { id: number; width: number; height: number } | null = null;
  /** What's waiting to be flushed, [x0, y0, x1, y1] (empty when x0 >= x1), and whether a flush is going. */
  private damage = [0, 0, 0, 0];
  private flushing = false;

  // The pointer: its image's backing, its hot spot, where it is, and
  // whether it's shown. A move the cursor queue had no room for waits.
  private cursorBacking: DmaBuffer | null = null;
  private hot = [0, 0];
  private pos = [0, 0];
  private cursorShown = false;
  private cursorHasImage = false;
  private cursorWaiting = false;
  private nextImage: {
    px: Uint32Array;
    w: number;
    h: number;
    hx: number;
    hy: number;
  } | null = null;
  private uploading = false;

  private modes: Mode[] = [];
  /** The monitor its EDID describes, and its node in the tree. */
  private monitor: Monitor | undefined;
  private monitorNode: Device | null = null;
  private preferred: Mode | undefined;
  private mode: Mode = DEFAULT;
  private adapter: DisplayAdapter | null = null;
  private scanouts = 0;
  private stopped = false;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    this.t = dev.pci !== null ? virtioPci(dev) : new VirtioMmio(dev);
  }

  async start(): Promise<void> {
    const t = this.t;
    t.negotiate(new Features([F_EDID]));
    this.scanouts = t.config((c) => c.u32(CONFIG_NUM_SCANOUTS));
    t.interrupts("virtio-gpu", 2, (cause) => this.service(cause));
    this.ctrl = t.queue(CONTROLQ, 64);
    this.cursorq = t.queue(CURSORQ, 16);
    this.keepPanic();
    this.slots = dmaPages(SLOTS * SLOT);
    for (let i = SLOTS - 1; i >= 0; i--) this.freeSlots.push(i);
    this.cursorSlots = dmaPages(this.cursorq.size * CURSOR_CMD);
    for (let i = this.cursorq.size - 1; i >= 0; i--)
      this.freeCursorSlots.push(i);
    t.ready();

    this.monitor = await this.edid();
    this.preferred = await this.hostMode();
    if (this.preferred === undefined && this.monitor?.preferred)
      this.preferred = { ...this.monitor.preferred, bpp: 32 };
    const boot = bootFramebuffer();
    const first =
      this.preferred ??
      (boot !== null
        ? { width: boot.width, height: boot.height, bpp: 32 }
        : DEFAULT);
    this.modes = modeList(this.preferred ?? first, this.monitor);

    // The pointer's resource, 64x64 with alpha.
    this.cursorBacking = dmaPages(CURSOR * CURSOR * 4);
    await this.command(create2d(CURSOR_ID, B8G8R8A8, CURSOR, CURSOR));
    await this.command(
      attach(CURSOR_ID, this.cursorBacking.phys, CURSOR * CURSOR * 4),
    );

    const fb = await this.set(first);
    if (fb === null)
      throw new Error(`${first.width}x${first.height} didn't take`);
    if (this.stopped) return;
    const adapter: DisplayAdapter = {
      name: "Virtio GPU",
      file: "hw/display/virtio-gpu.ts",
      modes: this.modes,
      preferred: this.preferred,
      monitor: this.monitor,
      set: (m) => this.set(m),
      flush: (x0, y0, x1, y1) => this.flush(x0, y0, x1, y1),
      cursor: {
        size: CURSOR,
        image: (px, w, h, hx, hy) => this.cursorImage(px, w, h, hx, hy),
        move: (x, y) => this.cursorMove(x, y),
      },
    };
    this.adapter = adapter;
    registerDisplayAdapter(adapter, this.mode, fb);
    this.showMonitor();
    print(
      `virtio-gpu ${this.dev.name}: ${this.status()}${boot !== null ? " (the bootloader's screen taken over)" : ""}`,
    );
  }

  // ---------------------------------------------------------------- commands

  /** Sends a command (after those before it): its response, checked; throws the device's error, or if it took too long. */
  private async command(req: Request, respBytes = HDR): Promise<DataView> {
    if (this.stopped) throw new Error("stopped");
    let slot = this.freeSlots.pop();
    while (slot === undefined) {
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
      if (this.stopped) throw new Error("stopped");
      slot = this.freeSlots.pop();
    }
    const q = this.ctrl!;
    const b = this.slots!;
    const at = slot * SLOT;
    b.u8.fill(0, at, at + req.bytes);
    const v = new DataView(b.u8.buffer, b.u8.byteOffset + at, SLOT);
    v.setUint32(0, req.type, true);
    req.fill?.(v);
    v.setUint32(RESPONSE, 0, true);
    let timedOut = false;
    const resp = await new Promise<DataView | null>((resolve) => {
      const head = q.add([
        { phys: b.phys + at, length: req.bytes, write: false },
        { phys: b.phys + at + RESPONSE, length: respBytes, write: true },
      ]);
      if (head === null) throw new Error("no descriptors");
      this.inFlight.set(head, { slot: slot!, done: resolve });
      q.kick();
      void sleep(COMMAND_MS).then(() => {
        if (!this.inFlight.has(head)) return;
        // (The slot stays the device's: it may yet write it.)
        this.inFlight.delete(head);
        timedOut = true;
        resolve(null);
      });
      // Some devices answer at once, before any interrupt.
      this.reapControl();
    });
    if (resp === null) {
      if (timedOut) this.problem = "virtio-gpu: the device stopped answering";
      throw new Error(this.problem ?? "stopped");
    }
    const type = resp.getUint32(0, true);
    if (type !== OK_NODATA && type !== OK_DISPLAY_INFO && type !== OK_EDID)
      throw new Error(
        `command 0x${req.type.toString(16)}: ${ERRORS[type] ?? `response 0x${type.toString(16)}`}`,
      );
    return resp;
  }

  /** The commands the device is done with: their responses to whoever waits. */
  private reapControl(): void {
    const q = this.ctrl;
    if (q === null) return;
    for (let u = q.takeUsed(); u !== null; u = q.takeUsed()) {
      const c = this.inFlight.get(u.head);
      if (c === undefined) continue;
      this.inFlight.delete(u.head);
      // A copy: the slot is free for the next command at once.
      const b = this.slots!;
      const at = c.slot * SLOT + RESPONSE;
      c.done(new DataView(b.u8.slice(at, at + EDID_RESPONSE).buffer));
      this.freeSlots.push(c.slot);
      this.slotWaiters.shift()?.();
    }
  }

  private service(cause: VirtioCause): void {
    if (cause.queue === "all" || cause.queue === CONTROLQ) this.reapControl();
    if (cause.queue === "all" || cause.queue === CURSORQ) this.reapCursor();
    if (cause.config) void this.displayEvent();
  }

  // ---------------------------------------------------------------- modes

  /** The size the host would have scanout 0 at (its window's), if it says. */
  private async hostMode(): Promise<Mode | undefined> {
    const r = await this.command(
      { type: GET_DISPLAY_INFO, bytes: HDR },
      DISPLAY_INFO,
    );
    // pmodes[0]: x, y, width, height, enabled, flags.
    const w = r.getUint32(HDR + 8, true);
    const h = r.getUint32(HDR + 12, true);
    const enabled = r.getUint32(HDR + 16, true);
    if (enabled === 0 || w < 320 || h < 200 || w > 16384 || h > 16384)
      return undefined;
    return { width: w, height: h, bpp: 32 };
  }

  /** Scanout 0's EDID, parsed; undefined without (no F_EDID, or not one). */
  private async edid(): Promise<Monitor | undefined> {
    if (!this.t.accepted.has(F_EDID)) return undefined;
    const r = await this.command(
      {
        type: GET_EDID,
        bytes: HDR + 8,
        fill: (v) => v.setUint32(HDR, 0, true), // scanout 0
      },
      EDID_RESPONSE,
    );
    const size = Math.min(1024, r.getUint32(HDR, true));
    const bytes = new Uint8Array(r.buffer, r.byteOffset + HDR + 8, size);
    return parseEdid(bytes) ?? undefined;
  }

  /** The monitor's node under the device, made again when it changed. */
  private showMonitor(): void {
    const m = this.monitor;
    const node = this.monitorNode;
    if (node !== null && m !== undefined && node.description === monitorName(m))
      return;
    if (node !== null) removeDevice(node);
    this.monitorNode = m !== undefined ? addMonitor(this.dev, m) : null;
  }

  /** The host's display changed (its window was resized): new modes, which the layer follows if it was in the preferred one. */
  private async displayEvent(): Promise<void> {
    const events = this.t.config((c) => c.u32(CONFIG_EVENTS_READ));
    if ((events & EVENT_DISPLAY) === 0) return;
    this.t.config((c) => c.w32(CONFIG_EVENTS_CLEAR, EVENT_DISPLAY));
    let p: Mode | undefined;
    let monitor: Monitor | undefined;
    try {
      monitor = await this.edid();
      p = await this.hostMode();
    } catch {
      return;
    }
    if (p === undefined && monitor?.preferred)
      p = { ...monitor.preferred, bpp: 32 };
    if (p === undefined || this.adapter === null) return;
    const same =
      this.preferred !== undefined &&
      sameSize(p, this.preferred) &&
      monitorName(monitor ?? null) === monitorName(this.monitor ?? null);
    this.monitor = monitor;
    this.showMonitor();
    if (same) return;
    this.preferred = p;
    this.modes = modeList(p, monitor);
    displayModesChanged(this.adapter, this.modes, p, monitor);
  }

  /** Puts scanout 0 in mode `m`: a new resource on the backing (a bigger one if it needs it), the old one let go. */
  private async set(m: Mode): Promise<Framebuffer | null> {
    if (m.bpp !== 32 || m.width < 1 || m.height < 1) return null;
    if (!this.modes.some((x) => sameSize(x, m))) return null;
    const bytes = m.width * m.height * 4;
    if (this.backing === null || this.backing.size < bytes)
      this.backing = dmaPages(bytes);
    const backing = this.backing;
    const old = this.screen;
    const id =
      old !== null && old.id === SCREEN_IDS[0] ? SCREEN_IDS[1] : SCREEN_IDS[0];
    await this.command(create2d(id, B8G8R8X8, m.width, m.height));
    await this.command(attach(id, backing.phys, bytes));
    await this.command({
      type: SET_SCANOUT,
      bytes: HDR + 24,
      fill: (v) => {
        rect(v, HDR, 0, 0, m.width, m.height);
        v.setUint32(HDR + 16, 0, true); // scanout 0
        v.setUint32(HDR + 20, id, true);
      },
    });
    this.screen = { id, width: m.width, height: m.height };
    this.panicScreen();
    this.mode = { ...m };
    this.damage[0] = this.damage[2] = 0;
    if (old !== null) {
      await this.command({
        type: RESOURCE_DETACH_BACKING,
        bytes: HDR + 8,
        fill: (v) => v.setUint32(HDR, old.id, true),
      });
      await this.command({
        type: RESOURCE_UNREF,
        bytes: HDR + 8,
        fill: (v) => v.setUint32(HDR, old.id, true),
      });
    }
    return { address: backing.phys, pitch: m.width * 4 };
  }

  // ---------------------------------------------------------------- the panic screen

  /** The panic's chains, kept aside in both queues, for fb.c (fbPanicKick). */
  private keepPanic(): void {
    const ctrl = this.ctrl!;
    const cur = this.cursorq!;
    const b = (this.panic = dmaPages(4096));
    const at = (off: number, length: number, write = false) => ({
      phys: b.phys + off,
      length,
      write,
    });
    const transfer = ctrl.keepAside([at(0, HDR + 32), at(256, HDR, true)]);
    const flush = ctrl.keepAside([at(512, HDR + 24), at(768, HDR, true)]);
    const hide = cur.keepAside([at(1024, CURSOR_CMD)]);
    // The pointer hidden: UPDATE_CURSOR with no resource.
    const v = new DataView(b.u8.buffer, b.u8.byteOffset, 4096);
    v.setUint32(1024, UPDATE_CURSOR, true);
    fbPanicKick();
    for (const [q, head] of [
      [ctrl, transfer],
      [ctrl, flush],
      [cur, hide],
    ] as const) {
      const n = this.t.notifyTarget(q.index);
      if (!fbPanicKick(q.avail.phys, q.size, head, n.address, n.how, n.value))
        print(`virtio-gpu ${this.dev.name}: the panic screen won't be shown`);
    }
  }

  /** The panic's transfer and flush: the whole of the screen's resource now. */
  private panicScreen(): void {
    const s = this.screen;
    const b = this.panic;
    if (s === null || b === null) return;
    const v = new DataView(b.u8.buffer, b.u8.byteOffset, 1024);
    v.setUint32(0, TRANSFER_TO_HOST_2D, true);
    rect(v, HDR, 0, 0, s.width, s.height);
    setU64(v, HDR + 16, 0);
    v.setUint32(HDR + 24, s.id, true);
    v.setUint32(512, RESOURCE_FLUSH, true);
    rect(v, 512 + HDR, 0, 0, s.width, s.height);
    v.setUint32(512 + HDR + 16, s.id, true);
  }

  // ---------------------------------------------------------------- flushing

  /** Screen pixels [x0, x1) x [y0, y1) were written: copied to the host and shown, with whatever else was meanwhile. */
  private flush(x0: number, y0: number, x1: number, y1: number): void {
    const d = this.damage;
    if (x0 >= x1 || y0 >= y1) return;
    if (d[0] >= d[2]) {
      d[0] = x0;
      d[1] = y0;
      d[2] = x1;
      d[3] = y1;
    } else {
      d[0] = Math.min(d[0], x0);
      d[1] = Math.min(d[1], y0);
      d[2] = Math.max(d[2], x1);
      d[3] = Math.max(d[3], y1);
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (;;) {
        const s = this.screen;
        const d = this.damage;
        if (s === null || this.stopped || d[0] >= d[2]) return;
        const x0 = Math.max(0, d[0]);
        const y0 = Math.max(0, d[1]);
        const x1 = Math.min(s.width, d[2]);
        const y1 = Math.min(s.height, d[3]);
        d[0] = d[2] = 0;
        if (x0 >= x1 || y0 >= y1) continue;
        const w = x1 - x0;
        const h = y1 - y0;
        const transfer = this.command({
          type: TRANSFER_TO_HOST_2D,
          bytes: HDR + 32,
          fill: (v) => {
            rect(v, HDR, x0, y0, w, h);
            // Where the rectangle starts in the backing.
            setU64(v, HDR + 16, y0 * s.width * 4 + x0 * 4);
            v.setUint32(HDR + 24, s.id, true);
          },
        });
        const shown = this.command({
          type: RESOURCE_FLUSH,
          bytes: HDR + 24,
          fill: (v) => {
            rect(v, HDR, x0, y0, w, h);
            v.setUint32(HDR + 16, s.id, true);
          },
        });
        try {
          await Promise.all([transfer, shown]);
        } catch (e) {
          // A mode changing meanwhile let the resource go; anything else is the device's.
          if (this.problem !== null) {
            print(this.problem);
            return;
          }
          if (s === this.screen)
            print(`virtio-gpu ${this.dev.name}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  // ---------------------------------------------------------------- the pointer

  /** The pointer looks like this (straight alpha, at most 64x64): copied to its resource, then shown. */
  private cursorImage(
    px: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ): void {
    this.nextImage = { px, w, h, hx, hy };
    void this.upload();
  }

  private async upload(): Promise<void> {
    if (this.uploading) return;
    this.uploading = true;
    try {
      for (let img = this.nextImage; img !== null; img = this.nextImage) {
        this.nextImage = null;
        const b = this.cursorBacking!;
        b.u32.fill(0);
        const w = Math.min(img.w, CURSOR);
        const h = Math.min(img.h, CURSOR);
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++)
            b.u32[y * CURSOR + x] = img.px[y * img.w + x];
        await this.command({
          type: TRANSFER_TO_HOST_2D,
          bytes: HDR + 32,
          fill: (v) => {
            rect(v, HDR, 0, 0, CURSOR, CURSOR);
            v.setUint32(HDR + 24, CURSOR_ID, true);
          },
        });
        this.hot[0] = img.hx;
        this.hot[1] = img.hy;
        this.cursorHasImage = true;
        // A new image needs UPDATE_CURSOR, even where it was shown already.
        if (this.cursorShown) this.cursorCommand(UPDATE_CURSOR);
      }
    } catch (e) {
      print(
        `virtio-gpu ${this.dev.name}: the pointer: ${(e as Error).message}`,
      );
    } finally {
      this.uploading = false;
    }
  }

  /** The pointer's hot spot is at (x, y), shown; with no arguments, hidden. */
  private cursorMove(x?: number, y?: number): void {
    if (x === undefined || y === undefined) {
      if (!this.cursorShown) return;
      this.cursorShown = false;
      this.cursorCommand(UPDATE_CURSOR);
      return;
    }
    this.pos[0] = Math.max(0, x);
    this.pos[1] = Math.max(0, y);
    if (!this.cursorHasImage) {
      this.cursorShown = true;
      return;
    }
    if (!this.cursorShown) {
      this.cursorShown = true;
      this.cursorCommand(UPDATE_CURSOR);
    } else this.cursorCommand(MOVE_CURSOR);
  }

  /** UPDATE_CURSOR (the image, its hot spot and whether it's shown) or MOVE_CURSOR, now or (moves) when the queue has room. */
  private cursorCommand(type: number): void {
    const q = this.cursorq;
    const b = this.cursorSlots;
    if (q === null || b === null || this.stopped) return;
    const slot = this.freeCursorSlots.pop();
    if (slot === undefined) {
      // Only where it ends up matters; an update waits as a move would (reapCursor sends the latest).
      this.cursorWaiting = true;
      return;
    }
    const at = slot * CURSOR_CMD;
    b.u8.fill(0, at, at + CURSOR_CMD);
    const v = new DataView(b.u8.buffer, b.u8.byteOffset + at, CURSOR_CMD);
    v.setUint32(0, type, true);
    // pos: scanout_id, x, y; then resource_id, hot_x, hot_y.
    v.setUint32(HDR, 0, true);
    v.setUint32(HDR + 4, this.pos[0], true);
    v.setUint32(HDR + 8, this.pos[1], true);
    if (type === UPDATE_CURSOR) {
      v.setUint32(HDR + 16, this.cursorShown ? CURSOR_ID : 0, true);
      v.setUint32(HDR + 20, this.hot[0], true);
      v.setUint32(HDR + 24, this.hot[1], true);
    }
    const head = q.add([
      { phys: b.phys + at, length: CURSOR_CMD, write: false },
    ]);
    if (head === null) {
      this.freeCursorSlots.push(slot);
      this.cursorWaiting = true;
      return;
    }
    this.cursorInFlight.set(head, slot);
    q.kick();
  }

  private reapCursor(): void {
    const q = this.cursorq;
    if (q === null) return;
    for (let u = q.takeUsed(); u !== null; u = q.takeUsed()) {
      const slot = this.cursorInFlight.get(u.head);
      if (slot === undefined) continue;
      this.cursorInFlight.delete(u.head);
      this.freeCursorSlots.push(slot);
    }
    if (this.cursorWaiting) {
      this.cursorWaiting = false;
      // Whatever waited, the latest state in full.
      this.cursorCommand(UPDATE_CURSOR);
    }
  }

  // ----------------------------------------------------------------

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.panic !== null) fbPanicKick();
    this.t.reset();
    if (this.monitorNode !== null) removeDevice(this.monitorNode);
    this.monitorNode = null;
    for (const c of this.inFlight.values()) c.done(null);
    this.inFlight.clear();
    for (const w of this.slotWaiters) w();
    this.slotWaiters = [];
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    if (this.stopped) return "stopped";
    if (this.screen === null) return "starting";
    const p = this.preferred;
    return (
      `${this.mode.width}x${this.mode.height} on scanout 0 of ${this.scanouts}` +
      (p !== undefined ? ` (the host's ${p.width}x${p.height})` : "") +
      (this.monitor !== undefined ? `, ${monitorName(this.monitor)}` : "") +
      `, hardware cursor, ${this.t.describeInterrupts()}`
    );
  }
}

/** A rectangle (x, y, width, height) at `off`. */
function rect(
  v: DataView,
  off: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  v.setUint32(off, x, true);
  v.setUint32(off + 4, y, true);
  v.setUint32(off + 8, w, true);
  v.setUint32(off + 12, h, true);
}

function setU64(v: DataView, off: number, n: number): void {
  v.setUint32(off, n % 4294967296, true);
  v.setUint32(off + 4, Math.floor(n / 4294967296), true);
}

function create2d(id: number, format: number, w: number, h: number): Request {
  return {
    type: RESOURCE_CREATE_2D,
    bytes: HDR + 16,
    fill: (v) => {
      v.setUint32(HDR, id, true);
      v.setUint32(HDR + 4, format, true);
      v.setUint32(HDR + 8, w, true);
      v.setUint32(HDR + 12, h, true);
    },
  };
}

/** RESOURCE_ATTACH_BACKING: one entry, as the memory is contiguous. */
function attach(id: number, phys: number, bytes: number): Request {
  return {
    type: RESOURCE_ATTACH_BACKING,
    bytes: HDR + 8 + 16,
    fill: (v) => {
      v.setUint32(HDR, id, true);
      v.setUint32(HDR + 4, 1, true); // nr_entries
      setU64(v, HDR + 8, phys);
      v.setUint32(HDR + 16, bytes, true);
    },
  };
}

export const virtioGpuDriver: Driver = {
  name: "virtio-gpu",
  matches: [...virtioPciIds(DEVICE_GPU), ...VIRTIO_MMIO_MATCHES],
  // A virtio-mmio slot is one of ours if a GPU is in it.
  accepts: (dev) => dev.pci !== null || virtioMmioId(dev) === DEVICE_GPU,
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    // Another adapter's screen stays that one's.
    const boot = bootFramebuffer();
    if (
      boot !== null &&
      boot.owner !== undefined &&
      boot.owner !== null &&
      boot.owner !== dev.path()
    )
      return null;
    const g = new VirtioGpu(dev);
    const ready = g.start().catch((err: unknown) => {
      g.problem = `virtio-gpu: ${err instanceof Error ? err.message : String(err)}`;
      print(`virtio-gpu ${dev.name}: ${g.problem}`);
      g.stop();
    });
    return { status: () => g.status(), remove: () => g.stop(), ready };
  },
};
