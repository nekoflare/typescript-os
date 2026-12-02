// USB HID (Device Class Definition for HID 1.11): keyboards, mice,
// tablets, pens, touchscreens, touchpads and their media and power keys,
// as one driver for every HID interface. It reads the interface's report
// descriptor (hidreport.ts) rather than assuming the boot protocol's
// layouts (QEMU's usb-tablet has none), and handles whatever usages its
// input reports carry:
// - keys: the keyboard page (7), consumer controls (page 12: volume, media,
//   browser and launch keys) and Generic Desktop's system controls (power,
//   sleep, wake) become key events (KeyboardEvent.code names), as they
//   appear in and leave the reports; a power key presses the power button;
// - buttons (page 9) and Generic Desktop X, Y and wheel: relative ones
//   (mice) become moves, absolute ones (tablets) positions;
// - digitizers (page 13): a pen's tip and barrel are buttons where it
//   points; a touchscreen's first finger down is the pointer, with the
//   left button held; a touchpad's moves it, two fingers scroll. Reports
//   of several fingers each, and fingers spread over reports (hybrid mode),
//   are gathered into frames; a multi-touch device is asked for them
//   (Input Mode) rather than its mouse emulation;
// and lights a keyboard's LEDs (page 8) with SET_REPORT when the locks
// change (hw/input/inputdev.ts). Keys repeat in input.ts: USB keyboards don't.
//
// A boot keyboard or mouse whose report descriptor can't be read is run in
// the boot protocol, with its layout. Quirks, by vendor and product ID
// (QUIRKS, and the usbhid.quirks= boot option: "046d:c52b:boot+noidle,..."):
// boot (the boot protocol even so), noidle (no SET_IDLE: some hang on it),
// ignore (not bound at all).
//
// It talks to the device only through the core (core.ts): control
// requests and an interrupt IN pipe, whatever the host controller.
import { bootOption, print } from "jsos:intrinsics";
import type { Driver, DriverInstance } from "@/hw/device";
import { powerButton } from "@/hw/acpi/events";
import { emitInput, watchLeds } from "@/hw/input/inputdev";
import type { InputEvent, Leds } from "@/hw/input/inputdev";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "./core";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { UsbError, XFER_INTERRUPT } from "./hcd";
import {
  BOOT_KEYBOARD,
  BOOT_MOUSE,
  fieldValue,
  parseReportDescriptor,
  reportBytes,
  setFieldValue,
  usage,
  usagePage,
  usageId,
} from "./hidreport";
import type { HidField, HidReport, ReportDescriptor } from "./hidreport";

const DESC_HID = 0x21;
const DESC_REPORT = 0x22;
// Class requests.
const SET_REPORT = 0x09;
const SET_IDLE = 0x0a;
const SET_PROTOCOL = 0x0b;
const REPORT_OUTPUT = 2;
const REPORT_FEATURE = 3;
const PROTOCOL_BOOT = 0;
const PROTOCOL_REPORT = 1;
const SUBCLASS_BOOT = 1;
const BOOT_KEYBOARD_PROTOCOL = 1;
const BOOT_MOUSE_PROTOCOL = 2;

const PAGE_DESKTOP = 0x01;
const PAGE_KEYBOARD = 0x07;
const PAGE_LED = 0x08;
const PAGE_BUTTON = 0x09;
const PAGE_CONSUMER = 0x0c;
const PAGE_DIGITIZER = 0x0d;
const DESKTOP_X = usage(PAGE_DESKTOP, 0x30);
const DESKTOP_Y = usage(PAGE_DESKTOP, 0x31);
const DESKTOP_WHEEL = usage(PAGE_DESKTOP, 0x38);
const CONSUMER_PAN = usage(PAGE_CONSUMER, 0x238); // AC Pan: a horizontal wheel
const KEY_ERROR_ROLLOVER = 0x01;
const LED_NUM_LOCK = usage(PAGE_LED, 1);
const LED_CAPS_LOCK = usage(PAGE_LED, 2);
const LED_SCROLL_LOCK = usage(PAGE_LED, 3);
// Digitizers.
const DIG_PEN = usage(PAGE_DIGITIZER, 0x02);
const DIG_TOUCHSCREEN = usage(PAGE_DIGITIZER, 0x04);
const DIG_TOUCHPAD = usage(PAGE_DIGITIZER, 0x05);
const DIG_CONFIGURATION = usage(PAGE_DIGITIZER, 0x0e);
const DIG_IN_RANGE = usage(PAGE_DIGITIZER, 0x32);
const DIG_INVERT = usage(PAGE_DIGITIZER, 0x3c);
const DIG_TIP = usage(PAGE_DIGITIZER, 0x42);
const DIG_BARREL = usage(PAGE_DIGITIZER, 0x44);
const DIG_ERASER = usage(PAGE_DIGITIZER, 0x45);
const DIG_CONFIDENCE = usage(PAGE_DIGITIZER, 0x47);
const DIG_CONTACT_ID = usage(PAGE_DIGITIZER, 0x51);
const DIG_INPUT_MODE = usage(PAGE_DIGITIZER, 0x52);
const DIG_CONTACT_COUNT = usage(PAGE_DIGITIZER, 0x54);
const DIG_SURFACE_SWITCH = usage(PAGE_DIGITIZER, 0x57);
const DIG_BUTTON_SWITCH = usage(PAGE_DIGITIZER, 0x58);
const DIG_SECONDARY_BARREL = usage(PAGE_DIGITIZER, 0x5a);
/** Input Mode's values: what a touchscreen (multi-input) and a touchpad (precision touchpad) are asked for. */
const MODE_MULTI_INPUT = 2;
const MODE_TOUCHPAD = 3;

// The keyboard page's usages (HID Usage Tables 10) as KeyboardEvent.code.
const KEYS: Record<number, string> = {
  0x28: "Enter",
  0x29: "Escape",
  0x2a: "Backspace",
  0x2b: "Tab",
  0x2c: "Space",
  0x2d: "Minus",
  0x2e: "Equal",
  0x2f: "BracketLeft",
  0x30: "BracketRight",
  0x31: "Backslash",
  0x32: "Backslash",
  0x33: "Semicolon",
  0x34: "Quote",
  0x35: "Backquote",
  0x36: "Comma",
  0x37: "Period",
  0x38: "Slash",
  0x39: "CapsLock",
  0x46: "PrintScreen",
  0x47: "ScrollLock",
  0x48: "Pause",
  0x49: "Insert",
  0x4a: "Home",
  0x4b: "PageUp",
  0x4c: "Delete",
  0x4d: "End",
  0x4e: "PageDown",
  0x4f: "ArrowRight",
  0x50: "ArrowLeft",
  0x51: "ArrowDown",
  0x52: "ArrowUp",
  0x53: "NumLock",
  0x54: "NumpadDivide",
  0x55: "NumpadMultiply",
  0x56: "NumpadSubtract",
  0x57: "NumpadAdd",
  0x58: "NumpadEnter",
  0x62: "Numpad0",
  0x63: "NumpadDecimal",
  0x64: "IntlBackslash",
  0x65: "ContextMenu",
  0x66: "Power",
  0x67: "NumpadEqual",
  0x7f: "AudioVolumeMute",
  0x80: "AudioVolumeUp",
  0x81: "AudioVolumeDown",
  0x85: "NumpadComma",
  0x87: "IntlRo",
  0x88: "KanaMode",
  0x89: "IntlYen",
  0x8a: "Convert",
  0x8b: "NonConvert",
  0x90: "Lang1",
  0x91: "Lang2",
  0xe0: "ControlLeft",
  0xe1: "ShiftLeft",
  0xe2: "AltLeft",
  0xe3: "MetaLeft",
  0xe4: "ControlRight",
  0xe5: "ShiftRight",
  0xe6: "AltRight",
  0xe7: "MetaRight",
};
for (let i = 0; i < 26; i++)
  KEYS[0x04 + i] = `Key${String.fromCharCode(65 + i)}`;
for (let i = 0; i < 10; i++) KEYS[0x1e + i] = `Digit${(i + 1) % 10}`;
for (let i = 0; i < 12; i++) KEYS[0x3a + i] = `F${i + 1}`;
for (let i = 0; i < 12; i++) KEYS[0x68 + i] = `F${i + 13}`;
for (let i = 0; i < 9; i++) KEYS[0x59 + i] = `Numpad${i + 1}`;

// Consumer controls (HID Usage Tables 15) that are KeyboardEvent.codes.
const CONSUMER: Record<number, string> = {
  0xb0: "MediaPlayPause",
  0xb1: "MediaPlayPause",
  0xb5: "MediaTrackNext",
  0xb6: "MediaTrackPrevious",
  0xb7: "MediaStop",
  0xb8: "Eject",
  0xcd: "MediaPlayPause",
  0xe2: "AudioVolumeMute",
  0xe9: "AudioVolumeUp",
  0xea: "AudioVolumeDown",
  0x183: "MediaSelect",
  0x18a: "LaunchMail",
  0x192: "LaunchApp2",
  0x194: "LaunchApp1",
  0x221: "BrowserSearch",
  0x223: "BrowserHome",
  0x224: "BrowserBack",
  0x225: "BrowserForward",
  0x226: "BrowserStop",
  0x227: "BrowserRefresh",
  0x22a: "BrowserFavorites",
};

// Generic Desktop's system controls.
const SYSTEM: Record<number, string> = {
  0x81: "Power",
  0x82: "Sleep",
  0x83: "WakeUp",
};

/** KeyboardEvent.code for a keyboard-page usage id, or undefined for one it doesn't name. */
export function keyCode(id: number): string | undefined {
  return KEYS[id];
}

/** The key a usage is (keyboard, consumer or system control), if it's one. */
function keyName(u: number): string | undefined {
  const page = usagePage(u);
  const id = usageId(u);
  if (page === PAGE_KEYBOARD) return KEYS[id];
  if (page === PAGE_CONSUMER) return CONSUMER[id];
  if (page === PAGE_DESKTOP) return SYSTEM[id];
  return undefined;
}

/** Whether a usage is on a page of keys (so a field of them says which are held). */
function keyPage(u: number): boolean {
  const page = usagePage(u);
  return (
    page === PAGE_KEYBOARD ||
    page === PAGE_CONSUMER ||
    (page === PAGE_DESKTOP && SYSTEM[usageId(u)] !== undefined)
  );
}

/** What's off about a device, by its vendor and product IDs ("0627:0001"). */
type Quirk = "boot" | "noidle" | "ignore";
const QUIRKS: Record<string, Quirk[]> = {};

function quirksOf(usb: UsbDevice): Set<Quirk> {
  const out = new Set<Quirk>(QUIRKS[usb.ids] ?? []);
  for (const entry of (bootOption("usbhid.quirks") ?? "").split(",")) {
    const [vendor, product, flags] = entry.split(":");
    if (flags === undefined || `${vendor}:${product}`.toLowerCase() !== usb.ids)
      continue;
    for (const f of flags.split("+"))
      if (f === "boot" || f === "noidle" || f === "ignore") out.add(f);
  }
  return out;
}

/** The HID descriptor (after the interface descriptor): how long the report descriptor is. */
function reportDescriptorLength(i: Interface): number {
  for (const d of i.extra) {
    if (d[1] !== DESC_HID || d.length < 9) continue;
    for (let k = 0; 6 + k * 3 + 2 < d.length && k < d[5]; k++) {
      if (d[6 + k * 3] === DESC_REPORT)
        return d[7 + k * 3] | (d[8 + k * 3] << 8);
    }
  }
  return 0;
}

type Capabilities = {
  keyboard: boolean;
  media: boolean;
  system: boolean;
  buttons: number;
  relative: boolean;
  absolute: boolean;
  wheel: boolean;
  leds: number;
  pen: boolean;
  touchscreen: boolean;
  touchpad: boolean;
};

/** What an interface's reports can say, for the status line. */
function capabilities(r: ReportDescriptor): Capabilities {
  const c: Capabilities = {
    keyboard: false,
    media: false,
    system: false,
    buttons: 0,
    relative: false,
    absolute: false,
    wheel: false,
    leds: 0,
    pen: false,
    touchscreen: false,
    touchpad: false,
  };
  for (const rep of r.reports) {
    for (const f of rep.fields) {
      if (f.constant) continue;
      if (rep.kind === "input" && usagePage(f.application) === PAGE_DIGITIZER) {
        if (f.application === DIG_TOUCHSCREEN) c.touchscreen = true;
        else if (f.application === DIG_TOUCHPAD) c.touchpad = true;
        else if (f.application !== DIG_CONFIGURATION) c.pen = true;
        continue;
      }
      for (const u of f.usages) {
        if (rep.kind === "output" && usagePage(u) === PAGE_LED) c.leds++;
        if (rep.kind !== "input") continue;
        if (usagePage(u) === PAGE_KEYBOARD) c.keyboard = true;
        else if (
          usagePage(u) === PAGE_CONSUMER &&
          CONSUMER[usageId(u)] !== undefined
        )
          c.media = true;
        else if (
          usagePage(u) === PAGE_DESKTOP &&
          SYSTEM[usageId(u)] !== undefined
        )
          c.system = true;
        else if (usagePage(u) === PAGE_BUTTON)
          c.buttons = Math.max(c.buttons, usageId(u));
        else if (u === DESKTOP_X || u === DESKTOP_Y) {
          if (f.relative) c.relative = true;
          else c.absolute = true;
        } else if (u === DESKTOP_WHEEL) c.wheel = true;
      }
    }
  }
  return c;
}

/** A digitizer's contact (a finger, or the pen), as one report says it. */
type Contact = {
  id: number;
  tip: boolean;
  inRange: boolean;
  barrel: boolean;
  eraser: boolean;
  confident: boolean;
  x: number;
  y: number;
  hasX: boolean;
  hasY: boolean;
};

class HidDevice {
  readonly descriptor: ReportDescriptor;
  readonly caps: Capabilities;
  /** Key usages held, by input report ID, as of each one's last report. */
  private keys = new Map<number, Set<number>>();
  private buttons = 0;
  /** The last absolute position, as fractions (a report may carry one axis). */
  private x = 0;
  private y = 0;
  private stopped = false;
  private stopLeds: (() => void) | null = null;
  /** Its interrupt IN endpoint, while it's read. */
  private endpoint = -1;
  readonly kind: string;
  // A multi-touch frame being gathered (hybrid mode: over several reports), and what the last one did.
  private frame: Contact[] = [];
  private expected = 0;
  private primary = -1;
  private lastX = 0;
  private lastY = 0;
  private scroll = 0;
  private touching = false;
  private penButtons = 0;

  constructor(
    readonly usb: UsbDevice,
    readonly iface: Interface,
    raw: Uint8Array,
    /** In the boot protocol (its own report descriptor not used). */
    readonly boot: boolean,
    readonly quirks: Set<Quirk>,
  ) {
    this.descriptor = parseReportDescriptor(raw);
    const c = capabilities(this.descriptor);
    this.caps = c;
    const parts: string[] = [];
    if (c.keyboard) parts.push(`keyboard${c.leds ? ` (${c.leds} LEDs)` : ""}`);
    if (c.media) parts.push("media keys");
    if (c.system) parts.push("power keys");
    if (c.relative || c.absolute) {
      const extras = [`${c.buttons} button${c.buttons === 1 ? "" : "s"}`];
      if (c.wheel) extras.push("wheel");
      parts.push(`${c.absolute ? "tablet" : "mouse"} (${extras.join(", ")})`);
    }
    if (c.pen) parts.push("pen");
    if (c.touchscreen) parts.push("touchscreen");
    if (c.touchpad) parts.push("touchpad");
    if (parts.length === 0) {
      const apps = this.descriptor.applications.map(
        (a) => `${usagePage(a).toString(16)}:${usageId(a).toString(16)}`,
      );
      parts.push(
        `nothing it knows (applications ${apps.join(", ") || "none"})`,
      );
    }
    this.kind = parts.join(", ") + (boot ? ", boot protocol" : "");
  }

  /** Whether its input reports have anything for it to do. */
  get useful(): boolean {
    const c = this.caps;
    return (
      c.keyboard ||
      c.media ||
      c.system ||
      c.relative ||
      c.absolute ||
      c.pen ||
      c.touchscreen ||
      c.touchpad
    );
  }

  /** SET_IDLE(0): reports only when something changes; SET_PROTOCOL on boot interfaces; a digitizer's Input Mode; the LEDs. */
  async setUp(): Promise<void> {
    const n = this.iface.number;
    const optional = async (f: () => Promise<void>): Promise<void> => {
      try {
        await f();
      } catch (e) {
        if (!(
          e instanceof UsbError &&
          (e.status === "stall" || e.status === "timeout")
        ))
          throw e; // optional for the device
      }
    };
    if (!this.quirks.has("noidle"))
      await optional(() =>
        this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, SET_IDLE, 0, n),
      );
    if (this.iface.subclass === SUBCLASS_BOOT)
      await optional(() =>
        this.usb.controlOut(
          TYPE_CLASS | RECIPIENT_INTERFACE,
          SET_PROTOCOL,
          this.boot ? PROTOCOL_BOOT : PROTOCOL_REPORT,
          n,
        ),
      );
    await optional(() => this.inputMode());
    if (this.caps.leds > 0) {
      this.stopLeds = watchLeds((l) => {
        this.lights(l).catch((e: unknown) => {
          if (!this.stopped)
            print(
              `usbhid ${this.usb.name}: setting the LEDs: ${e instanceof Error ? e.message : String(e)}`,
            );
        });
      });
    }
  }

  /** A multi-touch device starts as a mouse (or single-touch): its feature reports' Input Mode asks for contacts. */
  private async inputMode(): Promise<void> {
    const d = this.descriptor;
    const mode = this.caps.touchpad ? MODE_TOUCHPAD : MODE_MULTI_INPUT;
    for (const r of d.reports) {
      if (r.kind !== "feature") continue;
      const fields = r.fields.filter(
        (f) =>
          !f.constant &&
          f.variable &&
          f.usages.some(
            (u) =>
              u === DIG_INPUT_MODE ||
              u === DIG_SURFACE_SWITCH ||
              u === DIG_BUTTON_SWITCH,
          ),
      );
      if (fields.length === 0) continue;
      const data = new Uint8Array(reportBytes(d, r));
      const body = d.numbered ? data.subarray(1) : data;
      if (d.numbered) data[0] = r.id;
      for (const f of fields) {
        for (let i = 0; i < f.count; i++) {
          const u = f.usages[Math.min(i, f.usages.length - 1)];
          if (u === DIG_INPUT_MODE) setFieldValue(body, f, i, mode);
          else if (u === DIG_SURFACE_SWITCH || u === DIG_BUTTON_SWITCH)
            setFieldValue(body, f, i, 1);
        }
      }
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        SET_REPORT,
        (REPORT_FEATURE << 8) | r.id,
        this.iface.number,
        data,
      );
    }
  }

  /** Reads its interrupt IN endpoint until it goes (or the driver does). */
  async run(): Promise<void> {
    const ep = this.iface.endpoints.find(
      (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0,
    );
    if (ep === undefined) throw new Error("no interrupt IN endpoint");
    let length = ep.maxPacket;
    for (const r of this.descriptor.reports)
      if (r.kind === "input")
        length = Math.max(length, reportBytes(this.descriptor, r));
    this.endpoint = ep.address;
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
    this.digitizer(r, body, out);
    if (out.length) emitInput(out);
  }

  private keyboard(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    const now = new Set<number>();
    let any = false;
    for (const f of r.fields) {
      if (f.constant || usagePage(f.application) === PAGE_DIGITIZER) continue;
      for (let i = 0; i < f.count; i++) {
        const v = fieldValue(body, f, i);
        let u: number;
        if (f.variable) {
          u = f.usages[Math.min(i, f.usages.length - 1)];
          if (u === undefined || !keyPage(u)) continue;
          any = true;
          if (v === 0) continue;
        } else {
          const k = v - f.logicalMin;
          if (k < 0 || k >= f.usages.length) {
            // (An array's out-of-range value is "nothing", as is the first usage of pages that have one.)
            if (f.usages.some(keyPage)) any = true;
            continue;
          }
          u = f.usages[k];
          if (!keyPage(u)) continue;
          any = true;
          if (
            usagePage(u) === PAGE_KEYBOARD &&
            usageId(u) === KEY_ERROR_ROLLOVER
          )
            return; // too many keys: this report says nothing
          if (
            usagePage(u) === PAGE_KEYBOARD ? usageId(u) <= 3 : usageId(u) === 0
          )
            continue; // none, POST fail, undefined; unassigned
        }
        now.add(u);
      }
    }
    if (!any) return;
    const held = this.keys.get(r.id) ?? new Set<number>();
    for (const k of held) {
      const code = keyName(k);
      if (!now.has(k) && code !== undefined)
        out.push({ type: "key", code, down: false });
    }
    for (const k of now) {
      const code = keyName(k);
      if (held.has(k) || code === undefined) continue;
      out.push({ type: "key", code, down: true });
      if (code === "Power") powerButton(`usbhid ${this.usb.name}`);
    }
    this.keys.set(r.id, now);
  }

  private pointer(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    let any = false;
    let absolute = false;
    let dx = 0;
    let dy = 0;
    let wheel = 0;
    let buttons = this.buttons;
    for (const f of r.fields) {
      if (
        f.constant ||
        !f.variable ||
        usagePage(f.application) === PAGE_DIGITIZER
      )
        continue;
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
            const frac = fraction(f, v);
            if (u === DESKTOP_X) this.x = frac;
            else this.y = frac;
          }
        } else if (u === DESKTOP_WHEEL && f.relative) {
          any = true;
          wheel -= v; // HID's wheel is positive away from the user; inputdev's toward
        } else if (u === CONSUMER_PAN) {
          any = true; // (no horizontal scrolling yet)
        }
      }
    }
    if (!any) return;
    this.buttons = buttons;
    if (absolute)
      out.push({ type: "position", x: this.x, y: this.y, buttons, wheel });
    else out.push({ type: "move", dx, dy, buttons, wheel });
  }

  /** A digitizer's report: its contacts, and the buttons of a touchpad. */
  private digitizer(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    const contacts = new Map<number, Contact>();
    let count = -1;
    let buttons = 0;
    let app = 0;
    let aspect = 1;
    for (const f of r.fields) {
      if (
        f.constant ||
        !f.variable ||
        usagePage(f.application) !== PAGE_DIGITIZER
      )
        continue;
      app = f.application;
      let c = contacts.get(f.collection);
      for (let i = 0; i < f.count; i++) {
        const u = f.usages[Math.min(i, f.usages.length - 1)];
        if (u === undefined) continue;
        const v = fieldValue(body, f, i);
        if (u === DIG_CONTACT_COUNT) {
          count = v;
          continue;
        }
        if (usagePage(u) === PAGE_BUTTON) {
          if (v && usageId(u) >= 1 && usageId(u) <= 3)
            buttons |= 1 << (usageId(u) - 1);
          continue;
        }
        if (c === undefined) {
          c = {
            id: f.collection,
            tip: false,
            inRange: false,
            barrel: false,
            eraser: false,
            confident: true,
            x: 0,
            y: 0,
            hasX: false,
            hasY: false,
          };
          contacts.set(f.collection, c);
        }
        if (u === DIG_TIP) c.tip = v !== 0;
        else if (u === DIG_IN_RANGE) c.inRange = v !== 0;
        else if (u === DIG_BARREL || u === DIG_SECONDARY_BARREL)
          c.barrel = c.barrel || v !== 0;
        else if (u === DIG_ERASER || u === DIG_INVERT)
          c.eraser = c.eraser || v !== 0;
        else if (u === DIG_CONFIDENCE) c.confident = v !== 0;
        else if (u === DIG_CONTACT_ID) c.id = v;
        else if (u === DESKTOP_X) {
          c.x = fraction(f, v);
          c.hasX = true;
          aspect = f.logicalMax - f.logicalMin;
        } else if (u === DESKTOP_Y) {
          c.y = fraction(f, v);
          c.hasY = true;
          if (aspect > 0) aspect = (f.logicalMax - f.logicalMin) / aspect;
        }
      }
    }
    if (app === 0) return;
    const list = [...contacts.values()].filter((c) => c.hasX && c.hasY);
    if (app === DIG_TOUCHSCREEN || app === DIG_TOUCHPAD) {
      // A frame: this report's fingers (as many as its count says, if it says), or the rest of one that came in pieces.
      if (count > 0) {
        this.frame = [];
        this.expected = count;
      } else if (count < 0) this.expected = list.length;
      const room = Math.max(0, this.expected - this.frame.length);
      this.frame.push(...list.slice(0, room));
      if (this.frame.length < this.expected) return;
      const frame = this.frame;
      this.frame = [];
      if (app === DIG_TOUCHSCREEN) this.touchscreen(frame, out);
      else this.touchpad(frame, buttons, aspect, out);
      return;
    }
    // A pen: where it is while it's in range (or touching), its tip (or eraser) the left button, its barrel the right.
    const pen = list[0];
    if (pen === undefined) return;
    if (pen.inRange || pen.tip) {
      const b = (pen.tip ? 1 : 0) | (pen.barrel ? 2 : 0);
      this.penButtons = b;
      out.push({ type: "position", x: pen.x, y: pen.y, buttons: b, wheel: 0 });
    } else if (this.penButtons !== 0) {
      this.penButtons = 0;
      out.push({ type: "position", x: pen.x, y: pen.y, buttons: 0, wheel: 0 });
    }
  }

  /** Which finger is the pointer: the one that was, while it's down, else the first. */
  private primaryOf(down: Contact[]): Contact | undefined {
    return down.find((c) => c.id === this.primary) ?? down[0];
  }

  private touchscreen(frame: Contact[], out: InputEvent[]): void {
    const down = frame.filter((c) => c.tip && c.confident);
    const p = this.primaryOf(down);
    if (p !== undefined) {
      this.primary = p.id;
      this.lastX = p.x;
      this.lastY = p.y;
      this.touching = true;
      out.push({ type: "position", x: p.x, y: p.y, buttons: 1, wheel: 0 });
    } else if (this.touching) {
      this.touching = false;
      this.primary = -1;
      out.push({
        type: "position",
        x: this.lastX,
        y: this.lastY,
        buttons: 0,
        wheel: 0,
      });
    }
  }

  /** A touchpad: one finger moves the pointer (by how far it went), two scroll; its buttons are the mouse's. */
  private touchpad(
    frame: Contact[],
    buttons: number,
    aspect: number,
    out: InputEvent[],
  ): void {
    const down = frame.filter((c) => c.tip && c.confident);
    // About a thousand counts across it.
    const SCALE = 1000;
    let dx = 0;
    let dy = 0;
    let wheel = 0;
    const p = this.primaryOf(down);
    if (p === undefined) this.primary = -1;
    else if (p.id !== this.primary) {
      // A new finger: it moves nothing until it moves.
      this.primary = p.id;
      this.scroll = 0;
    } else if (down.length >= 2) {
      // Two fingers: a notch a twentieth of the way down it.
      this.scroll += (p.y - this.lastY) * 20;
      wheel = Math.trunc(this.scroll + Math.sign(this.scroll) * 0.01); // (a whole notch that came out a hair short is one)
      this.scroll -= wheel;
    } else {
      dx = Math.round((p.x - this.lastX) * SCALE);
      dy = Math.round((p.y - this.lastY) * SCALE * aspect);
    }
    if (p !== undefined) {
      this.lastX = p.x;
      this.lastY = p.y;
    }
    if (dx === 0 && dy === 0 && wheel === 0 && buttons === this.buttons) return;
    this.buttons = buttons;
    out.push({ type: "move", dx, dy, buttons, wheel: -wheel });
  }

  /** The keyboard's LEDs, by an output report through SET_REPORT. */
  private async lights(l: Leds): Promise<void> {
    const d = this.descriptor;
    for (const r of d.reports) {
      if (r.kind !== "output") continue;
      const fields = r.fields.filter(
        (f) => !f.constant && f.usages.some((u) => usagePage(u) === PAGE_LED),
      );
      if (fields.length === 0) continue;
      const data = new Uint8Array(reportBytes(d, r));
      const body = d.numbered ? data.subarray(1) : data;
      if (d.numbered) data[0] = r.id;
      for (const f of fields) {
        for (let i = 0; i < f.count && f.variable; i++) {
          const u = f.usages[Math.min(i, f.usages.length - 1)];
          const on =
            (u === LED_NUM_LOCK && l.numLock) ||
            (u === LED_CAPS_LOCK && l.capsLock) ||
            (u === LED_SCROLL_LOCK && l.scrollLock);
          setFieldValue(body, f, i, on ? 1 : 0);
        }
      }
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        SET_REPORT,
        (REPORT_OUTPUT << 8) | r.id,
        this.iface.number,
        data,
      );
    }
  }

  /** The driver goes: its interrupt transfer is called off, keys still held come up, the LEDs are left alone. */
  stop(): void {
    this.stopped = true;
    if (this.endpoint >= 0) void this.usb.cancel(this.endpoint);
    if (this.stopLeds !== null) this.stopLeds();
    const out: InputEvent[] = [];
    for (const held of this.keys.values()) {
      for (const k of held) {
        const code = keyName(k);
        if (code !== undefined) out.push({ type: "key", code, down: false });
      }
    }
    this.keys.clear();
    if (this.buttons !== 0 || this.touching || this.penButtons !== 0) {
      out.push({ type: "move", dx: 0, dy: 0, buttons: 0, wheel: 0 });
      this.buttons = 0;
    }
    if (out.length) emitInput(out);
  }
}

/** An absolute value as a fraction of its range, in [0, 1). */
function fraction(f: HidField, v: number): number {
  return Math.max(
    0,
    Math.min(0.999999, (v - f.logicalMin) / (f.logicalMax - f.logicalMin + 1)),
  );
}

/** The report descriptor, read from the device, or a boot protocol's (null: neither). */
async function reportDescriptor(
  usb: UsbDevice,
  iface: Interface,
  quirks: Set<Quirk>,
): Promise<{ raw: Uint8Array; boot: boolean }> {
  const bootLayout =
    iface.subclass === SUBCLASS_BOOT
      ? iface.protocol === BOOT_KEYBOARD_PROTOCOL
        ? BOOT_KEYBOARD
        : iface.protocol === BOOT_MOUSE_PROTOCOL
          ? BOOT_MOUSE
          : null
      : null;
  if (quirks.has("boot") && bootLayout !== null)
    return { raw: bootLayout, boot: true };
  let why: string;
  try {
    const length = reportDescriptorLength(iface);
    if (length === 0)
      throw new Error("no report descriptor in its HID descriptor");
    const raw = await usb.getDescriptor(
      DESC_REPORT,
      0,
      length,
      iface.number,
      RECIPIENT_INTERFACE,
    );
    if (raw.length > 0) return { raw, boot: false };
    why = "its report descriptor is empty";
  } catch (e) {
    if (e instanceof UsbError && e.status === "gone") throw e;
    why = e instanceof Error ? e.message : String(e);
  }
  if (bootLayout === null) throw new Error(why);
  print(`usbhid ${usb.name}: ${why}: the boot protocol`);
  return { raw: bootLayout, boot: true };
}

export const hidDriver: Driver = {
  name: "usbhid",
  matches: [{ usb: { class: 3 } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const usb = link.device;
    const iface = link.interface;
    const quirks = quirksOf(usb);
    if (quirks.has("ignore")) return null;
    let hid: HidDevice | null = null;
    let state = "starting";
    const ready = (async () => {
      const { raw, boot } = await reportDescriptor(usb, iface, quirks);
      const h = new HidDevice(usb, iface, raw, boot, quirks);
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
