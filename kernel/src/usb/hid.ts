// USB HID (Device Class Definition for HID 1.11): keyboards, mice,
// tablets, as one driver for every HID interface. It reads the interface's
// report descriptor (hidreport.ts) rather than assuming the boot protocol's
// layouts (QEMU's usb-tablet has none), and handles whatever usages its
// input reports carry:
// - the keyboard page (7): modifier bits and key arrays become key events
//   (KeyboardEvent.code names), as keys appear in and leave the reports;
// - buttons (page 9) and Generic Desktop X, Y and wheel: relative ones
//   (mice) become moves, absolute ones (tablets) positions;
// and lights a keyboard's LEDs (page 8) with SET_REPORT when the locks
// change (hw/inputdev.ts). Keys repeat in input.ts: USB keyboards don't.
//
// It talks to the device only through the core (core.ts): control
// requests and an interrupt IN pipe, whatever the host controller.
import { print } from "jsos:intrinsics";
import { registerDriver } from "../hw/device";
import type { Driver, DriverInstance } from "../hw/device";
import { emitInput, watchLeds } from "../hw/inputdev";
import type { InputEvent, Leds } from "../hw/inputdev";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "./core";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { UsbError, XFER_INTERRUPT } from "./hcd";
import { fieldValue, parseReportDescriptor, reportBytes, setFieldValue, usage, usagePage, usageId } from "./hidreport";
import type { HidReport, ReportDescriptor } from "./hidreport";

const DESC_HID = 0x21;
const DESC_REPORT = 0x22;
// Class requests.
const SET_REPORT = 0x09;
const SET_IDLE = 0x0a;
const SET_PROTOCOL = 0x0b;
const REPORT_OUTPUT = 2;
const PROTOCOL_REPORT = 1;

const PAGE_DESKTOP = 0x01;
const PAGE_KEYBOARD = 0x07;
const PAGE_LED = 0x08;
const PAGE_BUTTON = 0x09;
const DESKTOP_X = usage(PAGE_DESKTOP, 0x30);
const DESKTOP_Y = usage(PAGE_DESKTOP, 0x31);
const DESKTOP_WHEEL = usage(PAGE_DESKTOP, 0x38);
const APP_POINTER = usage(PAGE_DESKTOP, 0x01);
const APP_MOUSE = usage(PAGE_DESKTOP, 0x02);
const APP_KEYBOARD = usage(PAGE_DESKTOP, 0x06);
const APP_KEYPAD = usage(PAGE_DESKTOP, 0x07);
const KEY_ERROR_ROLLOVER = 0x01;
const LED_NUM_LOCK = usage(PAGE_LED, 1);
const LED_CAPS_LOCK = usage(PAGE_LED, 2);
const LED_SCROLL_LOCK = usage(PAGE_LED, 3);

// The keyboard page's usages (HID Usage Tables 10) as KeyboardEvent.code.
const KEYS: Record<number, string> = {
  0x28: "Enter", 0x29: "Escape", 0x2a: "Backspace", 0x2b: "Tab", 0x2c: "Space", 0x2d: "Minus", 0x2e: "Equal",
  0x2f: "BracketLeft", 0x30: "BracketRight", 0x31: "Backslash", 0x32: "Backslash", 0x33: "Semicolon", 0x34: "Quote",
  0x35: "Backquote", 0x36: "Comma", 0x37: "Period", 0x38: "Slash", 0x39: "CapsLock",
  0x46: "PrintScreen", 0x47: "ScrollLock", 0x48: "Pause", 0x49: "Insert", 0x4a: "Home", 0x4b: "PageUp", 0x4c: "Delete",
  0x4d: "End", 0x4e: "PageDown", 0x4f: "ArrowRight", 0x50: "ArrowLeft", 0x51: "ArrowDown", 0x52: "ArrowUp",
  0x53: "NumLock", 0x54: "NumpadDivide", 0x55: "NumpadMultiply", 0x56: "NumpadSubtract", 0x57: "NumpadAdd",
  0x58: "NumpadEnter", 0x62: "Numpad0", 0x63: "NumpadDecimal", 0x64: "IntlBackslash", 0x65: "ContextMenu",
  0x66: "Power", 0x67: "NumpadEqual", 0x85: "NumpadComma", 0x87: "IntlRo", 0x88: "KanaMode", 0x89: "IntlYen",
  0x8a: "Convert", 0x8b: "NonConvert", 0x90: "Lang1", 0x91: "Lang2",
  0xe0: "ControlLeft", 0xe1: "ShiftLeft", 0xe2: "AltLeft", 0xe3: "MetaLeft",
  0xe4: "ControlRight", 0xe5: "ShiftRight", 0xe6: "AltRight", 0xe7: "MetaRight",
};
for (let i = 0; i < 26; i++) KEYS[0x04 + i] = `Key${String.fromCharCode(65 + i)}`;
for (let i = 0; i < 10; i++) KEYS[0x1e + i] = `Digit${(i + 1) % 10}`;
for (let i = 0; i < 12; i++) KEYS[0x3a + i] = `F${i + 1}`;
for (let i = 0; i < 12; i++) KEYS[0x68 + i] = `F${i + 13}`;
for (let i = 0; i < 9; i++) KEYS[0x59 + i] = `Numpad${i + 1}`;

/** KeyboardEvent.code for a keyboard-page usage id, or undefined for one it doesn't name. */
export function keyCode(id: number): string | undefined {
  return KEYS[id];
}

/** The HID descriptor (after the interface descriptor): how long the report descriptor is. */
function reportDescriptorLength(i: Interface): number {
  for (const d of i.extra) {
    if (d[1] !== DESC_HID || d.length < 9) continue;
    for (let k = 0; 6 + k * 3 + 2 < d.length && k < d[5]; k++) {
      if (d[6 + k * 3] === DESC_REPORT) return d[7 + k * 3] | (d[8 + k * 3] << 8);
    }
  }
  return 0;
}

/** What an interface's reports can say, for the status line. */
function capabilities(r: ReportDescriptor): { keyboard: boolean; buttons: number; relative: boolean; absolute: boolean; wheel: boolean; leds: number } {
  const c = { keyboard: false, buttons: 0, relative: false, absolute: false, wheel: false, leds: 0 };
  for (const rep of r.reports) {
    for (const f of rep.fields) {
      if (f.constant) continue;
      for (const u of f.usages) {
        if (rep.kind === "output" && usagePage(u) === PAGE_LED) c.leds++;
        if (rep.kind !== "input") continue;
        if (usagePage(u) === PAGE_KEYBOARD) c.keyboard = true;
        else if (usagePage(u) === PAGE_BUTTON) c.buttons = Math.max(c.buttons, usageId(u));
        else if (u === DESKTOP_X || u === DESKTOP_Y) {
          if (f.relative) c.relative = true;
          else c.absolute = true;
        } else if (u === DESKTOP_WHEEL) c.wheel = true;
      }
    }
  }
  return c;
}

class HidDevice {
  readonly descriptor: ReportDescriptor;
  /** Keyboard-page usages held, as of the last report. */
  private keys = new Set<number>();
  private buttons = 0;
  /** The last absolute position, as fractions (a report may carry one axis). */
  private x = 0;
  private y = 0;
  private stopped = false;
  private stopLeds: (() => void) | null = null;
  readonly kind: string;

  constructor(
    readonly usb: UsbDevice,
    readonly iface: Interface,
    raw: Uint8Array,
  ) {
    this.descriptor = parseReportDescriptor(raw);
    const c = capabilities(this.descriptor);
    const parts: string[] = [];
    if (c.keyboard) parts.push(`keyboard${c.leds ? ` (${c.leds} LEDs)` : ""}`);
    if (c.relative || c.absolute) {
      const extras = [`${c.buttons} button${c.buttons === 1 ? "" : "s"}`];
      if (c.wheel) extras.push("wheel");
      parts.push(`${c.absolute ? "tablet" : "mouse"} (${extras.join(", ")})`);
    }
    if (parts.length === 0) {
      const apps = this.descriptor.applications.map((a) => `${usagePage(a).toString(16)}:${usageId(a).toString(16)}`);
      parts.push(`nothing it knows (applications ${apps.join(", ") || "none"})`);
    }
    this.kind = parts.join(", ");
  }

  /** Whether its input reports have anything for it to do. */
  get useful(): boolean {
    const c = capabilities(this.descriptor);
    return c.keyboard || c.relative || c.absolute;
  }

  /** SET_IDLE(0): reports only when something changes; SET_PROTOCOL(report) on boot interfaces (which may start in boot protocol). */
  async setUp(): Promise<void> {
    const n = this.iface.number;
    const optional = async (f: () => Promise<void>): Promise<void> => {
      try {
        await f();
      } catch (e) {
        if (!(e instanceof UsbError && e.status === "stall")) throw e; // optional for the device
      }
    };
    await optional(() => this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, SET_IDLE, 0, n));
    if (this.iface.subclass === 1) await optional(() => this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, SET_PROTOCOL, PROTOCOL_REPORT, n));
    if (capabilities(this.descriptor).leds > 0) {
      this.stopLeds = watchLeds((l) => {
        this.lights(l).catch((e: unknown) => {
          if (!this.stopped) print(`usbhid ${this.usb.name}: setting the LEDs: ${e instanceof Error ? e.message : String(e)}`);
        });
      });
    }
  }

  /** Reads its interrupt IN endpoint until it goes (or the driver does). */
  async run(): Promise<void> {
    const ep = this.iface.endpoints.find((e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0);
    if (ep === undefined) throw new Error("no interrupt IN endpoint");
    let length = ep.maxPacket;
    for (const r of this.descriptor.reports) if (r.kind === "input") length = Math.max(length, reportBytes(this.descriptor, r));
    for await (const data of this.usb.interruptIn(ep.address, length)) {
      if (this.stopped) break;
      this.report(data);
    }
  }

  /** An input report: the events it means. */
  private report(data: Uint8Array): void {
    const d = this.descriptor;
    const id = d.numbered ? data[0] : 0;
    const r = d.reports.find((x) => x.kind === "input" && x.id === id);
    if (r === undefined) return;
    const body = d.numbered ? data.subarray(1) : data;
    const out: InputEvent[] = [];
    this.keyboard(r, body, out);
    this.pointer(r, body, out);
    if (out.length) emitInput(out);
  }

  private keyboard(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    const now = new Set<number>();
    let any = false;
    for (const f of r.fields) {
      if (f.constant) continue;
      for (let i = 0; i < f.count; i++) {
        const v = fieldValue(body, f, i);
        let u: number;
        if (f.variable) {
          u = f.usages[Math.min(i, f.usages.length - 1)];
          if (usagePage(u) !== PAGE_KEYBOARD) continue;
          any = true;
          if (v === 0) continue;
        } else {
          const k = v - f.logicalMin;
          if (k < 0 || k >= f.usages.length) continue;
          u = f.usages[k];
          if (usagePage(u) !== PAGE_KEYBOARD) continue;
          any = true;
          if (usageId(u) === KEY_ERROR_ROLLOVER) return; // too many keys: this report says nothing
          if (usageId(u) <= 3) continue; // none, POST fail, undefined
        }
        now.add(usageId(u));
      }
    }
    if (!any) return;
    for (const k of this.keys) {
      const code = KEYS[k];
      if (!now.has(k) && code !== undefined) out.push({ type: "key", code, down: false });
    }
    for (const k of now) {
      const code = KEYS[k];
      if (!this.keys.has(k) && code !== undefined) out.push({ type: "key", code, down: true });
    }
    this.keys = now;
  }

  private pointer(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    let any = false;
    let absolute = false;
    let dx = 0;
    let dy = 0;
    let wheel = 0;
    let buttons = this.buttons;
    for (const f of r.fields) {
      if (f.constant || !f.variable) continue;
      for (let i = 0; i < f.count; i++) {
        const u = f.usages[Math.min(i, f.usages.length - 1)];
        if (u === undefined) continue;
        const v = fieldValue(body, f, i);
        if (usagePage(u) === PAGE_BUTTON) {
          const b = usageId(u);
          if (b < 1 || b > 31) continue;
          any = true;
          // Button 1 is the left, 2 the right, 3 the middle: inputdev's bits as they are.
          buttons = v ? buttons | (1 << (b - 1)) : buttons & ~(1 << (b - 1));
        } else if (u === DESKTOP_X || u === DESKTOP_Y) {
          any = true;
          if (f.relative) {
            if (u === DESKTOP_X) dx += v;
            else dy += v;
          } else {
            absolute = true;
            const frac = Math.max(0, Math.min(0.999999, (v - f.logicalMin) / (f.logicalMax - f.logicalMin + 1)));
            if (u === DESKTOP_X) this.x = frac;
            else this.y = frac;
          }
        } else if (u === DESKTOP_WHEEL && f.relative) {
          any = true;
          wheel -= v; // HID's wheel is positive away from the user; inputdev's toward
        }
      }
    }
    if (!any) return;
    this.buttons = buttons;
    if (absolute) out.push({ type: "position", x: this.x, y: this.y, buttons, wheel });
    else out.push({ type: "move", dx, dy, buttons, wheel });
  }

  /** The keyboard's LEDs, by an output report through SET_REPORT. */
  private async lights(l: Leds): Promise<void> {
    const d = this.descriptor;
    for (const r of d.reports) {
      if (r.kind !== "output") continue;
      const fields = r.fields.filter((f) => !f.constant && f.usages.some((u) => usagePage(u) === PAGE_LED));
      if (fields.length === 0) continue;
      const data = new Uint8Array(reportBytes(d, r));
      const body = d.numbered ? data.subarray(1) : data;
      if (d.numbered) data[0] = r.id;
      for (const f of fields) {
        for (let i = 0; i < f.count && f.variable; i++) {
          const u = f.usages[Math.min(i, f.usages.length - 1)];
          const on = (u === LED_NUM_LOCK && l.numLock) || (u === LED_CAPS_LOCK && l.capsLock) || (u === LED_SCROLL_LOCK && l.scrollLock);
          setFieldValue(body, f, i, on ? 1 : 0);
        }
      }
      await this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, SET_REPORT, (REPORT_OUTPUT << 8) | r.id, this.iface.number, data);
    }
  }

  /** The driver goes: keys still held come up, the LEDs are left alone. */
  stop(): void {
    this.stopped = true;
    if (this.stopLeds !== null) this.stopLeds();
    const out: InputEvent[] = [];
    for (const k of this.keys) {
      const code = KEYS[k];
      if (code !== undefined) out.push({ type: "key", code, down: false });
    }
    this.keys.clear();
    if (this.buttons !== 0) {
      out.push({ type: "move", dx: 0, dy: 0, buttons: 0, wheel: 0 });
      this.buttons = 0;
    }
    if (out.length) emitInput(out);
  }
}

const hidDriver: Driver = {
  name: "usbhid",
  matches: [{ usb: { class: 3 } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const usb = link.device;
    const iface = link.interface;
    let hid: HidDevice | null = null;
    let state = "starting";
    const ready = (async () => {
      const length = reportDescriptorLength(iface);
      if (length === 0) throw new Error("no report descriptor in its HID descriptor");
      const raw = await usb.getDescriptor(DESC_REPORT, 0, length, iface.number, RECIPIENT_INTERFACE);
      const h = new HidDevice(usb, iface, raw);
      hid = h;
      await h.setUp();
      state = h.kind;
      print(`usbhid ${dev.name}: ${h.kind}`);
      if (!h.useful) return;
      // Its reports, from now on (not part of starting).
      void h.run().catch((e: unknown) => {
        state = `stopped: ${e instanceof Error ? e.message : String(e)}`;
        print(`usbhid ${dev.name}: ${state}`);
      });
    })().catch((e: unknown) => {
      state = `failed: ${e instanceof Error ? e.message : String(e)}`;
      dev.problem = `usbhid: ${e instanceof Error ? e.message : String(e)}`;
      print(`usbhid ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => state,
      remove: () => {
        if (hid !== null) (hid as HidDevice).stop();
      },
      ready,
    };
  },
};

export function registerHid(): void {
  registerDriver(hidDriver);
}
