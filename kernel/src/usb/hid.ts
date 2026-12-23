// USB HID (Device Class Definition for HID 1.11): keyboards, mice,
// tablets, pens, touchscreens, touchpads and their media and power keys,
// as one driver for every HID interface. It reads the interface's report
// descriptor (hidreport.ts) rather than assuming the boot protocol's
// layouts (QEMU's usb-tablet has none), and handles whatever usages its
// input reports carry, by the innermost application collection each field
// is in:
// - keys: the keyboard page (7), consumer controls (page 12: volume, media,
//   browser and launch keys) and Generic Desktop's system controls (power,
//   sleep, wake) become key events (KeyboardEvent.code names), as they
//   appear in and leave the reports: each report says what's held of the
//   keys it has, whichever report pressed them. A phantom state (too many
//   keys at once) leaves its keys as they were. A power key presses the
//   power button;
// - buttons (page 9, the first 32, as variables or as an array) and
//   Generic Desktop X, Y and wheel, and AC Pan (a horizontal wheel):
//   relative ones (mice) become moves, absolute ones (tablets) positions;
// - digitizers (page 13): a pen's tip and barrel are buttons where it
//   points; a touchscreen's first finger down is the pointer, with the
//   left button held; a touchpad's moves it, two fingers scroll. Reports
//   of several fingers each, fingers spread over reports (hybrid mode), and
//   a finger a report are gathered into frames; a digitizer is asked for
//   its contacts (Device Mode) rather than its mouse emulation;
// and lights a keyboard's LEDs (page 8: the locks, Compose and Kana) when
// they change (hw/input/inputdev.ts), with output reports: on its
// interrupt OUT endpoint if it has one, else by SET_REPORT (HID 1.11 4.4).
// What changes while a report is on its way goes in one after it. Keys
// repeat in input.ts: USB keyboards don't. Joysticks, gamepads and the like
// are left alone: their axes aren't the pointer, nor their buttons keys.
//
// It starts as HID 1.11 has a host do: the report descriptor read (from
// where its HID descriptor says, which may come before the endpoints' or
// after them), SET_PROTOCOL on boot interfaces (the report protocol: the
// firmware may have left the boot one), SET_IDLE(0) (reports only when
// something changes), then a digitizer's Device Mode. A device that gets
// any but the first wrong is used even so. A boot keyboard or mouse whose
// report descriptor can't be read, or won't parse, is run in the boot
// protocol, with its layout. An interface without an interrupt IN
// endpoint, or with neither a report descriptor nor a boot layout, isn't
// taken. Quirks, by vendor and product ID (QUIRKS, and the usbhid.quirks=
// boot option: "046d:c52b:boot+noidle,..."): ignore (not bound at all:
// HID that isn't input, as UPSes are), boot (the boot protocol even so),
// noidle (no SET_IDLE: some hang on it), vendorbuttons (buttons on the
// vendor page), swapiso (two keys an Apple ISO keyboard swaps).
//
// It talks to the device only through the core (core.ts): control
// requests and its interrupt pipes, whatever the host controller. Parts
// are derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { Driver, DriverInstance } from "@/hw/device";
import { powerButton } from "@/hw/acpi/events";
import { emitInput, watchLeds } from "@/hw/input/inputdev";
import type { InputEvent, Leds } from "@/hw/input/inputdev";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "./core";
import type { UsbDevice } from "./core";
import type { Endpoint, Interface } from "./descriptors";
import { HALTS, UsbError, XFER_INTERRUPT } from "./hcd";
import {
  BOOT_KEYBOARD,
  BOOT_MOUSE,
  arrayUsage,
  fieldValue,
  isNull,
  parseReportDescriptor,
  reportBytes,
  setFieldValue,
  usage,
  usagePage,
  usageId,
} from "./hidreport";
import type {
  HidField,
  HidReport,
  ReportDescriptor,
  ReportKind,
} from "./hidreport";
import { quirksOf } from "./quirks";

const DESC_HID = 0x21;
const DESC_REPORT = 0x22;
// Class requests.
const GET_REPORT = 0x01;
const SET_REPORT = 0x09;
const SET_IDLE = 0x0a;
const SET_PROTOCOL = 0x0b;
/** GET_REPORT's and SET_REPORT's report types (HID 1.11 7.2.1). */
const REPORT_TYPE: Record<ReportKind, number> = {
  input: 1,
  output: 2,
  feature: 3,
};
const PROTOCOL_BOOT = 0;
const PROTOCOL_REPORT = 1;
const SUBCLASS_BOOT = 1;
const BOOT_KEYBOARD_PROTOCOL = 1;
const BOOT_MOUSE_PROTOCOL = 2;
/** How long a GET_REPORT may take (ms): it's only ever asked in passing. */
const GET_REPORT_MS = 1000;
/** How long an output report on an interrupt OUT endpoint may take (ms). */
const OUTPUT_MS = 5000;
/** How often a device whose reports keep failing is reset before one comes again. */
const RESETS = 3;

const PAGE_DESKTOP = 0x01;
const PAGE_KEYBOARD = 0x07;
const PAGE_LED = 0x08;
const PAGE_BUTTON = 0x09;
const PAGE_CONSUMER = 0x0c;
const PAGE_DIGITIZER = 0x0d;
/** The first vendor-defined page (HID Usage Tables 3). */
const PAGE_VENDOR = 0xff00;
const DESKTOP_X = usage(PAGE_DESKTOP, 0x30);
const DESKTOP_Y = usage(PAGE_DESKTOP, 0x31);
const DESKTOP_WHEEL = usage(PAGE_DESKTOP, 0x38);
const CONSUMER_PAN = usage(PAGE_CONSUMER, 0x238); // AC Pan: a horizontal wheel
const LED_NUM_LOCK = usage(PAGE_LED, 1);
const LED_CAPS_LOCK = usage(PAGE_LED, 2);
const LED_SCROLL_LOCK = usage(PAGE_LED, 3);
const LED_COMPOSE = usage(PAGE_LED, 4);
const LED_KANA = usage(PAGE_LED, 5);
// Digitizers.
const DIG_TOUCHSCREEN = usage(PAGE_DIGITIZER, 0x04);
const DIG_TOUCHPAD = usage(PAGE_DIGITIZER, 0x05);
const DIG_CONFIGURATION = usage(PAGE_DIGITIZER, 0x0e);
const DIG_STYLUS = usage(PAGE_DIGITIZER, 0x20);
const DIG_PUCK = usage(PAGE_DIGITIZER, 0x21);
const DIG_FINGER = usage(PAGE_DIGITIZER, 0x22);
const DIG_IN_RANGE = usage(PAGE_DIGITIZER, 0x32);
const DIG_TOUCH = usage(PAGE_DIGITIZER, 0x33); // what a pen's tip is, of a touchpad's finger
const DIG_TIP = usage(PAGE_DIGITIZER, 0x42);
const DIG_BARREL = usage(PAGE_DIGITIZER, 0x44);
const DIG_ERASER = usage(PAGE_DIGITIZER, 0x45);
const DIG_CONFIDENCE = usage(PAGE_DIGITIZER, 0x47);
const DIG_CONTACT_ID = usage(PAGE_DIGITIZER, 0x51);
const DIG_DEVICE_MODE = usage(PAGE_DIGITIZER, 0x52);
const DIG_DEVICE_ID = usage(PAGE_DIGITIZER, 0x53);
const DIG_CONTACT_COUNT = usage(PAGE_DIGITIZER, 0x54);
const DIG_SURFACE_SWITCH = usage(PAGE_DIGITIZER, 0x57);
const DIG_BUTTON_SWITCH = usage(PAGE_DIGITIZER, 0x58);
const DIG_SECONDARY_BARREL = usage(PAGE_DIGITIZER, 0x5a);
/** Device Mode's values (HID Usage Tables 16.7): a pen's (one input), a touchscreen's (several, each with its Contact Identifier), and a precision touchpad's. */
const MODE_SINGLE_INPUT = 1;
const MODE_MULTI_INPUT = 2;
const MODE_TOUCHPAD = 3;
/** The most contacts a frame may have, whatever a device says. */
const MAX_CONTACTS = 256;
/** A contact that isn't in what its digitizer reports for this long is gone: its last report was lost (ms). */
const CONTACT_GONE = 250;

// The keyboard page's usages (HID Usage Tables 10) as KeyboardEvent.code;
// those it has no code for (International6-9, Lang6-9, the mainframes'
// keys, most of the calculator keypad's) aren't keys here.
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
  0x74: "Open", // Execute
  0x75: "Help",
  0x76: "Props", // Menu
  0x77: "Select",
  0x79: "Again",
  0x7a: "Undo",
  0x7b: "Cut",
  0x7c: "Copy",
  0x7d: "Paste",
  0x7e: "Find",
  0x7f: "AudioVolumeMute",
  0x80: "AudioVolumeUp",
  0x81: "AudioVolumeDown",
  // Locking keys: down while they're locked.
  0x82: "CapsLock",
  0x83: "NumLock",
  0x84: "ScrollLock",
  0x85: "NumpadComma",
  0x86: "NumpadEqual", // the AS/400's
  0x87: "IntlRo",
  0x88: "KanaMode",
  0x89: "IntlYen",
  0x8a: "Convert",
  0x8b: "NonConvert",
  0x90: "Lang1",
  0x91: "Lang2",
  0x92: "Lang3", // Katakana
  0x93: "Lang4", // Hiragana
  0x94: "Lang5", // Zenkaku/Hankaku
  0x9b: "Abort", // Cancel
  0xb6: "NumpadParenLeft",
  0xb7: "NumpadParenRight",
  0xbb: "NumpadBackspace",
  0xcc: "NumpadHash",
  0xd0: "NumpadMemoryStore",
  0xd1: "NumpadMemoryRecall",
  0xd2: "NumpadMemoryClear",
  0xd3: "NumpadMemoryAdd",
  0xd4: "NumpadMemorySubtract",
  0xd8: "NumpadClear",
  0xd9: "NumpadClearEntry",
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
/** The keyboard page's Grave Accent and Non-US Backslash: the keys an Apple ISO keyboard swaps. */
const KEY_GRAVE = 0x35;
const KEY_NON_US_BACKSLASH = 0x64;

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

/**
 * Whether an application is a game controller's: Generic Desktop's
 * joystick, gamepad or multi-axis controller, or one of the simulation,
 * VR, sport or game controls pages'.
 */
function gameController(app: number): boolean {
  const page = usagePage(app);
  const id = usageId(app);
  return (
    (page === PAGE_DESKTOP && (id === 0x04 || id === 0x05 || id === 0x08)) ||
    (page >= 0x02 && page <= 0x05)
  );
}

/** Whether an application's fields are keys and the pointer: not a digitizer's (which has its own) or a game controller's. */
function plainApplication(app: number): boolean {
  return usagePage(app) !== PAGE_DIGITIZER && !gameController(app);
}

/** What's off about a HID device, by its IDs (the usbhid.quirks= boot option adds to the table). */
type HidQuirk =
  /** It isn't bound at all: HID that isn't input (a UPS, a display, a radio). */
  | "ignore"
  /** It's run in the boot protocol, whatever its report descriptor says. */
  | "boot"
  /** It isn't sent SET_IDLE: some hang on it. */
  | "noidle"
  /** The vendor page's usages 1 and 2 are its right and middle buttons (a trackball's). */
  | "vendorbuttons"
  /** An Apple ISO keyboard: the key left of 1 and the one right of the left Shift come swapped. */
  | "swapiso";

const HID_QUIRK_NAMES: readonly HidQuirk[] = [
  "ignore",
  "boot",
  "noidle",
  "vendorbuttons",
  "swapiso",
];

const QUIRKS: Readonly<Record<string, readonly HidQuirk[]>> = {
  // HID that isn't input: UPSes, displays, a GPS receiver, spectrum
  // analysers, phones.
  "0b05:1726": ["ignore"], // ASUS LCM
  "051d:0002": ["ignore"], // APC UPS
  "051d:0003": ["ignore"], // APC UPS 1000
  "050d:0375": ["ignore"], // Belkin F6H375-USB
  "050d:0551": ["ignore"], // Belkin F6C550-AVR
  "050d:0750": ["ignore"], // Belkin F6C1250-TW-RK
  "050d:0751": ["ignore"], // Belkin F6C1500-TW-RK
  "050d:0900": ["ignore"], // Belkin F6C900-UNV
  "050d:0910": ["ignore"], // Belkin F6C100-UNV
  "050d:0912": ["ignore"], // Belkin F6C120-UNV
  "050d:0980": ["ignore"], // Belkin F6C800-UNV
  "050d:1100": ["ignore"], // Belkin F6C1100-UNV
  "0764:0005": ["ignore"], // CyberPower BC900D
  "0764:0501": ["ignore"], // CyberPower 1500CAVRLCD
  "0764:0601": ["ignore"], // CyberPower OR2200LCDRM2U
  "047c:ffff": ["ignore"], // Dell's UPSes
  "04b4:fd13": ["ignore"], // Cypress SilverShield
  "1163:0100": ["ignore"], // DeLorme Earthmate
  "1d34:0004": ["ignore"], // Dream Link DL100B
  "04d8:0002": ["ignore"], // Microchip PicoLCD 20x2
  "04d8:c001": ["ignore"], // Microchip PicoLCD 4x20
  "06da:ffff": ["ignore"], // Liebert PowerSure PXT
  "10af:0004": ["ignore"], // Liebert PSI1000
  "10af:0001": ["ignore"], // Liebert PowerSure PSA
  "0463:0001": ["ignore"], // MGE UPS
  "0463:ffff": ["ignore"], // MGE UPS
  "0d9f:00a2": ["ignore"], // Powercom Imperial
  "0d9f:00a3": ["ignore"], // Powercom Smart King Pro
  "0d9f:00a4": ["ignore"], // Powercom WOW
  "0d9f:00a5": ["ignore"], // Powercom Vanguard
  "0d9f:00a6": ["ignore"], // Powercom Black Knight Pro
  "09ae:1003": ["ignore"], // Tripp Lite AVR550U
  "09ae:1007": ["ignore"], // Tripp Lite AVR750U
  "09ae:1008": ["ignore"], // Tripp Lite ECO550UPS
  "09ae:1f06": ["ignore"], // Tripp Lite T750 INTL
  "09ae:1f0a": ["ignore"], // Tripp Lite RT 2200 INTL
  "09ae:2005": ["ignore"], // Tripp Lite OMNI1000LCD
  "09ae:2007": ["ignore"], // Tripp Lite OMNI900LCD
  "09ae:3012": ["ignore"], // Tripp Lite SMART2200RMXL2U
  "09ae:3014": ["ignore"], // Tripp Lite UPS
  "09ae:4001": ["ignore"], // Tripp Lite SU1500RTXL2UA
  "09ae:4002": ["ignore"], // Tripp Lite SU6000RT4U
  "09ae:4003": ["ignore"], // Tripp Lite SU1500RTXL2UA
  "05ac:1290": ["ignore"], // Apple iPhone
  "05ac:1292": ["ignore"], // Apple iPhone 3G
  "0665:5161": ["ignore"], // Megatec UPS
  "04b4:0bad": ["ignore"], // MetaGeek Wi-Spy
  "1781:083e": ["ignore"], // MetaGeek Wi-Spy
  "1781:083f": ["ignore"], // MetaGeek Wi-Spy 2.4x
  "1dd5:5000": ["ignore"], // MetaGeek Wi-Spy DBx
  // Keyboards whose own reports are wrong.
  "046d:c22d": ["boot"], // Logitech G510s
  "045e:00db": ["boot"], // Microsoft Natural Ergonomic Keyboard 4000
  "1b1c:0a60": ["boot"], // Corsair K60
  "1b1c:1b3f": ["boot"], // Corsair K68
  "1b1c:1b09": ["boot"], // Corsair K70
  "1b1c:1b13": ["boot"], // Corsair K70 RGB
  "1b1c:1b15": ["boot"], // Corsair Strafe
  "1b1c:1b44": ["boot"], // Corsair Strafe
  "04d9:a030": ["boot"], // Holtek F85
  "047d:2041": ["vendorbuttons"], // Kensington SlimBlade
  // Apple's ISO keyboards.
  "05ac:020f": ["swapiso"], // Fountain
  "05ac:0215": ["swapiso"], // Geyser
  "05ac:0218": ["swapiso"], // Geyser 3
  "05ac:021b": ["swapiso"], // Geyser 4
  "05ac:022a": ["swapiso"], // Geyser 4
  "05ac:021e": ["swapiso"], // Aluminium Mini
  "05ac:0221": ["swapiso"], // Aluminium
  "05ac:0250": ["swapiso"], // Aluminium
  "05ac:0224": ["swapiso"], // Wellspring
  "05ac:0231": ["swapiso"], // Wellspring 2
  "05ac:0237": ["swapiso"], // Wellspring 3
  "05ac:0240": ["swapiso"], // Wellspring 4
  "05ac:0243": ["swapiso"], // Wellspring 4A
  "05ac:0246": ["swapiso"], // Wellspring 5
  "05ac:0253": ["swapiso"], // Wellspring 5A
  "05ac:024d": ["swapiso"], // Wellspring 6
  "05ac:024a": ["swapiso"], // Wellspring 6A
  "05ac:0263": ["swapiso"], // Wellspring 7
  "05ac:025a": ["swapiso"], // Wellspring 7A
  "05ac:0291": ["swapiso"], // Wellspring 8
  "05ac:0273": ["swapiso"], // Wellspring 9
};

/** The interface's HID descriptor (HID 1.11 6.2.1), wherever it is among its descriptors: some come after the endpoints'. */
function hidDescriptor(i: Interface): Uint8Array | null {
  const d = i.descriptors;
  for (let off = 0; off + 2 <= d.length && d[off] >= 2; off += d[off]) {
    if (d[off + 1] === DESC_HID && d[off] >= 9 && off + d[off] <= d.length)
      return d.subarray(off, off + d[off]);
  }
  return null;
}

/** How long its report descriptor is, as its HID descriptor says (null: it doesn't say). */
function reportDescriptorLength(i: Interface): number | null {
  const d = hidDescriptor(i);
  if (d === null) return null;
  for (let k = 0; 6 + k * 3 + 2 < d.length && k < d[5]; k++) {
    if (d[6 + k * 3] === DESC_REPORT) return d[7 + k * 3] | (d[8 + k * 3] << 8);
  }
  return null;
}

/** The boot protocol's layout, if the interface has one: a boot keyboard's or mouse's (HID 1.11 4.2, 4.3). */
function bootLayout(i: Interface): Uint8Array | null {
  if (i.subclass !== SUBCLASS_BOOT) return null;
  if (i.protocol === BOOT_KEYBOARD_PROTOCOL) return BOOT_KEYBOARD;
  if (i.protocol === BOOT_MOUSE_PROTOCOL) return BOOT_MOUSE;
  return null;
}

type Capabilities = {
  keyboard: boolean;
  media: boolean;
  system: boolean;
  buttons: number;
  relative: boolean;
  absolute: boolean;
  wheel: boolean;
  pan: boolean;
  leds: number;
  pen: boolean;
  touchscreen: boolean;
  touchpad: boolean;
  controller: boolean;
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
    pan: false,
    leds: 0,
    pen: false,
    touchscreen: false,
    touchpad: false,
    controller: false,
  };
  for (const rep of r.reports) {
    for (const f of rep.fields) {
      if (f.constant) continue;
      if (rep.kind === "input" && gameController(f.application)) {
        c.controller = true;
        continue;
      }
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
          c.buttons = Math.max(c.buttons, Math.min(usageId(u), 32));
        else if (u === DESKTOP_X || u === DESKTOP_Y) {
          if (f.relative) c.relative = true;
          else c.absolute = true;
        } else if (u === DESKTOP_WHEEL) c.wheel = true;
        else if (u === CONSUMER_PAN && f.relative) c.pan = true;
      }
    }
  }
  return c;
}

/** A digitizer's contact (a finger, or the pen), as one report says it. */
type Contact = {
  id: number;
  /** Its Contact Identifier said which it is. */
  identified: boolean;
  /** Touching (a pen's tip, or its eraser). */
  tip: boolean;
  inRange: boolean;
  /** The buttons of its barrel, as the pointer's. */
  barrel: number;
  confident: boolean;
  x: number;
  y: number;
  hasX: boolean;
  hasY: boolean;
};

/** The transducer (a finger, a stylus, a puck) a field is of: the innermost such collection it's in (0: none, HID Usage Tables 16.2). */
function transducer(f: HidField): number {
  for (let i = f.within.length - 1; i >= 0; i--) {
    const u = f.within[i].usage;
    if (u === DIG_FINGER || u === DIG_STYLUS || u === DIG_PUCK)
      return f.within[i].id;
  }
  return 0;
}

/** Which keys a report says anything of: every key usage its fields have, and those its variable fields have. */
type Coverage = { all: Set<number>; variable: Set<number> };

class HidDevice {
  readonly caps: Capabilities;
  /** Key usages held, as the reports that have them last said. */
  private keys = new Set<number>();
  /** Each input report's keys, worked out when it first comes. */
  private coverage = new Map<HidReport, Coverage>();
  private buttons = 0;
  /** The last absolute position, as fractions (a report may carry one axis). */
  private x = 0;
  private y = 0;
  private stopped = false;
  private stopLeds: (() => void) | null = null;
  /** The LEDs that are lit, those to light once the report on its way is done (null: none), and whether one is. */
  private leds: Leds | null = null;
  private ledsNext: Leds | null = null;
  private lighting = false;
  /** Reading its interrupt IN endpoint. */
  private reading = false;
  readonly kind: string;
  // A multi-touch frame being gathered (hybrid mode: over several reports), how many contacts of it are still to come, and what the last one did.
  private frame: Contact[] = [];
  private frameButtons = 0;
  private toCome = 0;
  /** The contacts there are, of digitizers that report one at a time. */
  private tracked: { app: number; contact: Contact; at: number }[] = [];
  /** The digitizer whose contact is the pointer, and when it last said so. */
  private pointing: { app: number; at: number } | null = null;
  private primary = -1;
  private lastX = 0;
  private lastY = 0;
  private scroll = 0;
  private touching = false;
  private penX = 0;
  private penY = 0;
  private penButtons = 0;

  constructor(
    readonly usb: UsbDevice,
    readonly iface: Interface,
    readonly descriptor: ReportDescriptor,
    /** In the boot protocol (its own report descriptor not used). */
    readonly boot: boolean,
    readonly quirks: Set<HidQuirk>,
    /** Its interrupt IN endpoint, and its interrupt OUT one if it has one. */
    readonly input: Endpoint,
    readonly output: Endpoint | null,
  ) {
    const c = capabilities(descriptor);
    this.caps = c;
    const parts: string[] = [];
    if (c.keyboard) parts.push(`keyboard${c.leds ? ` (${c.leds} LEDs)` : ""}`);
    if (c.media) parts.push("media keys");
    if (c.system) parts.push("power keys");
    if (c.relative || c.absolute) {
      const extras = [`${c.buttons} button${c.buttons === 1 ? "" : "s"}`];
      if (c.wheel) extras.push("wheel");
      if (c.pan) extras.push("horizontal wheel");
      parts.push(`${c.absolute ? "tablet" : "mouse"} (${extras.join(", ")})`);
    }
    if (c.pen) parts.push("pen");
    if (c.touchscreen) parts.push("touchscreen");
    if (c.touchpad) parts.push("touchpad");
    if (c.controller) parts.push("game controller (unused)");
    if (parts.length === 0) {
      const apps = descriptor.applications.map(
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

  async setUp(): Promise<void> {
    await this.configure();
    if (this.caps.leds > 0) this.stopLeds = watchLeds((l) => this.light(l));
  }

  /** Its device was reset, and is as it was when it started: nothing's held any more, and it's set up again. */
  async setUpAgain(): Promise<void> {
    this.letGo();
    await this.configure();
    if (this.leds !== null) this.light(this.leds);
  }

  /** SET_PROTOCOL on boot interfaces; SET_IDLE(0): reports only when something changes; a digitizer's Device Mode. */
  private async configure(): Promise<void> {
    const n = this.iface.number;
    // What the device gets wrong of these is gone on from: it works without them.
    const optional = async (f: () => Promise<void>): Promise<void> => {
      try {
        await f();
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone") throw e;
      }
    };
    if (this.iface.subclass === SUBCLASS_BOOT)
      await optional(() =>
        this.usb.controlOut(
          TYPE_CLASS | RECIPIENT_INTERFACE,
          SET_PROTOCOL,
          this.boot ? PROTOCOL_BOOT : PROTOCOL_REPORT,
          n,
        ),
      );
    if (!this.quirks.has("noidle"))
      await optional(() =>
        this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, SET_IDLE, 0, n),
      );
    await optional(() => this.deviceMode());
  }

  /** GET_REPORT (HID 1.11 7.2.1): a report as the device has it now, `length` bytes, its ID byte first if reports are numbered. */
  private async getReport(
    kind: ReportKind,
    id: number,
    length: number,
  ): Promise<Uint8Array> {
    const got = await this.usb.controlIn(
      TYPE_CLASS | RECIPIENT_INTERFACE,
      GET_REPORT,
      (REPORT_TYPE[kind] << 8) | id,
      this.iface.number,
      length,
      GET_REPORT_MS,
    );
    if (this.descriptor.numbered && got[0] !== id)
      throw new Error(`report ${id} came as ${got[0] ?? "nothing"}`);
    const data = new Uint8Array(length);
    data.set(got.subarray(0, length));
    return data;
  }

  /** A report to the device, its ID byte first if reports are numbered: an output report on its interrupt OUT endpoint if it has one (HID 1.11 4.4); else, or if that fails, SET_REPORT (7.2.2). */
  private async setReport(
    kind: ReportKind,
    id: number,
    data: Uint8Array,
  ): Promise<void> {
    if (kind === "output" && this.output !== null) {
      const { address } = this.output;
      try {
        await this.usb.transfer(address, data, { ms: OUTPUT_MS });
        return;
      } catch (e) {
        if (!(
          e instanceof UsbError &&
          (HALTS.has(e.status) || e.status === "timeout")
        ))
          throw e;
        // (It's halted until it's cleared, for the next report.)
        await this.usb.clearHalt(address).catch(() => {});
      }
    }
    await this.usb.controlOut(
      TYPE_CLASS | RECIPIENT_INTERFACE,
      SET_REPORT,
      (REPORT_TYPE[kind] << 8) | id,
      this.iface.number,
      data,
    );
  }

  /** What usage `u` of a digitizer's feature field is set to, if it's one that has it report its contacts; null for any other, or a mode the field has no value for. */
  private digitizerSetting(f: HidField, u: number): number | null {
    // (Device Identifier 0: all the digitizers of the device.)
    if (u === DIG_DEVICE_ID) return 0;
    if (u === DIG_SURFACE_SWITCH || u === DIG_BUTTON_SWITCH) return 1;
    if (u !== DIG_DEVICE_MODE) return null;
    const several = this.descriptor.reports.some(
      (r) =>
        r.kind === "input" &&
        r.fields.some((x) => x.usages.includes(DIG_CONTACT_ID)),
    );
    const mode = !several
      ? MODE_SINGLE_INPUT
      : this.caps.touchpad && f.logicalMax >= MODE_TOUCHPAD
        ? MODE_TOUCHPAD
        : MODE_MULTI_INPUT;
    return mode >= f.logicalMin && mode <= f.logicalMax ? mode : null;
  }

  /**
   * A digitizer starts as a mouse: its feature reports' Device Mode asks
   * for contacts, and a touchpad's Surface Switch and Button Switch have
   * it say them. What else such a report holds (a latency mode) keeps the
   * device's values, if it says them.
   */
  private async deviceMode(): Promise<void> {
    const d = this.descriptor;
    for (const r of d.reports) {
      if (r.kind !== "feature") continue;
      const usages = (f: HidField): number[] => f.usages.slice(0, f.count);
      const filled = r.fields.filter((f) => !f.constant);
      const fields = filled.filter((f) => f.variable);
      // (A Device Identifier alone sets nothing.)
      const sets = fields.some((f) =>
        usages(f).some(
          (u) => u !== DIG_DEVICE_ID && this.digitizerSetting(f, u) !== null,
        ),
      );
      if (!sets) continue;
      const length = reportBytes(d, r);
      const others = filled.some(
        (f) =>
          !f.variable ||
          usages(f).some((u) => this.digitizerSetting(f, u) === null),
      );
      const data = others
        ? await this.getReport("feature", r.id, length).catch(
            () => new Uint8Array(length),
          )
        : new Uint8Array(length);
      const body = d.numbered ? data.subarray(1) : data;
      if (d.numbered) data[0] = r.id;
      for (const f of fields) {
        for (let i = 0; i < f.count; i++) {
          const v = this.digitizerSetting(
            f,
            f.usages[Math.min(i, f.usages.length - 1)],
          );
          if (v !== null) setFieldValue(body, f, i, v);
        }
      }
      await this.setReport("feature", r.id, data);
    }
  }

  /** Reads its interrupt IN endpoint until it goes (or the driver does). One that keeps failing lets go of what it held, and its device is reset, which may make it answer again (RESETS times without a report, and not if that would end another interface's driver). */
  async run(): Promise<void> {
    if (this.stopped) return;
    let length = this.input.maxPacket;
    for (const r of this.descriptor.reports)
      if (r.kind === "input")
        length = Math.max(length, reportBytes(this.descriptor, r));
    this.reading = true;
    for (let resets = 0; ;) {
      try {
        for await (const data of this.usb.interruptIn(
          this.input.address,
          length,
        )) {
          if (this.stopped) break;
          resets = 0;
          this.report(data);
        }
        return;
      } catch (e) {
        if (this.stopped || this.usb.gone) return;
        this.letGo();
        if (++resets > RESETS || !this.usb.resettable(this.iface.number))
          throw e;
        print(
          `usbhid ${this.usb.name}: its reports: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      try {
        await this.usb.reset(this.iface.number);
        await this.setUpAgain();
      } catch (e) {
        // (A device that didn't come back from its reset is taken away, and found anew.)
        if (this.stopped || this.usb.gone) return;
        throw e;
      }
    }
  }

  /** An input report: the events it means. */
  private report(data: Uint8Array): void {
    const d = this.descriptor;
    // Numbered reports start with their ID: 0 is reserved (HID 1.11 6.2.2.7), and one no input report has is nothing to go by.
    const id = d.numbered ? (data[0] ?? 0) : 0;
    if (d.numbered && id === 0) return;
    const r = d.reports.find((x) => x.kind === "input" && x.id === id);
    if (r === undefined) return;
    const body = d.numbered ? data.subarray(1) : data;
    const out: InputEvent[] = [];
    this.keyboard(r, body, out);
    this.pointer(r, body, out);
    this.digitizer(r, body, out);
    if (out.length) emitInput(out);
  }

  /** A keyboard-page usage as the key it is: an Apple ISO keyboard's two swapped keys swapped back. */
  private swap(u: number): number {
    if (!this.quirks.has("swapiso") || usagePage(u) !== PAGE_KEYBOARD) return u;
    const id = usageId(u);
    return id === KEY_GRAVE
      ? usage(PAGE_KEYBOARD, KEY_NON_US_BACKSLASH)
      : id === KEY_NON_US_BACKSLASH
        ? usage(PAGE_KEYBOARD, KEY_GRAVE)
        : u;
  }

  private covers(r: HidReport): Coverage {
    let c = this.coverage.get(r);
    if (c !== undefined) return c;
    c = { all: new Set(), variable: new Set() };
    for (const f of r.fields) {
      if (f.constant || !plainApplication(f.application)) continue;
      for (const u of f.variable ? f.usages.slice(0, f.count) : f.usages) {
        if (!keyPage(u)) continue;
        c.all.add(this.swap(u));
        if (f.variable) c.variable.add(this.swap(u));
      }
    }
    this.coverage.set(r, c);
    return c;
  }

  private keyboard(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    const cover = this.covers(r);
    if (cover.all.size === 0) return;
    const now = new Set<number>();
    let phantom = false;
    for (const f of r.fields) {
      if (f.constant || !plainApplication(f.application)) continue;
      for (let i = 0; i < f.count; i++) {
        const v = fieldValue(body, f, i);
        if (f.variable) {
          const u = f.usages[Math.min(i, f.usages.length - 1)];
          if (u !== undefined && keyPage(u) && v !== 0 && !isNull(f, v))
            now.add(this.swap(u));
          continue;
        }
        const u = arrayUsage(f, v);
        if (u === undefined || !keyPage(u) || usageId(u) === 0) continue; // none
        // ErrorRollOver, POSTFail, ErrorUndefined (HID Usage Tables 10): too many keys, or a muddle.
        if (usagePage(u) === PAGE_KEYBOARD && usageId(u) <= 3) phantom = true;
        else now.add(this.swap(u));
      }
    }
    // A phantom state says nothing of its arrays' keys, which stay as they were; its modifiers are as it says (HID 1.11 appendix C).
    if (phantom)
      for (const k of this.keys) if (!cover.variable.has(k)) now.add(k);
    // Keys let go first, so that one let go and pressed again isn't lost.
    for (const k of [...this.keys]) {
      if (!cover.all.has(k) || now.has(k)) continue;
      this.keys.delete(k);
      const code = keyName(k);
      if (code !== undefined) out.push({ type: "key", code, down: false });
    }
    for (const k of now) {
      if (this.keys.has(k)) continue;
      this.keys.add(k);
      const code = keyName(k);
      if (code === undefined) continue;
      out.push({ type: "key", code, down: true });
      if (code === "Power") powerButton(`usbhid ${this.usb.name}`);
    }
  }

  /** Which button (from 1) a usage is, if it's one: the button page's first 32, and the vendor page's 1 and 2 (right and middle) for a device with vendorbuttons. */
  private button(u: number): number | null {
    const id = usageId(u);
    if (usagePage(u) === PAGE_BUTTON) return id >= 1 && id <= 32 ? id : null;
    if (usagePage(u) === PAGE_VENDOR && this.quirks.has("vendorbuttons"))
      return id === 1 ? 2 : id === 2 ? 3 : null;
    return null;
  }

  private pointer(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    let any = false;
    let absolute = false;
    let dx = 0;
    let dy = 0;
    let wheel = 0;
    let pan = 0;
    // The buttons this report says anything of, and those of them it says are down.
    let said = 0;
    let down = 0;
    for (const f of r.fields) {
      if (f.constant || !plainApplication(f.application)) continue;
      if (!f.variable) {
        // An array of buttons: those it lists are down, the rest of its choices up.
        for (const u of f.usages) said = withButton(said, this.button(u));
        for (let i = 0; i < f.count; i++) {
          const u = arrayUsage(f, fieldValue(body, f, i));
          if (u !== undefined) down = withButton(down, this.button(u));
        }
        continue;
      }
      for (let i = 0; i < f.count; i++) {
        const u = f.usages[Math.min(i, f.usages.length - 1)];
        if (u === undefined) continue;
        const v = fieldValue(body, f, i);
        if (isNull(f, v)) continue;
        const b = this.button(u);
        if (b !== null) {
          said = withButton(said, b);
          if (v !== 0) down = withButton(down, b);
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
        } else if (u === CONSUMER_PAN && f.relative) {
          any = true;
          pan += v; // positive to the right, as inputdev's
        }
      }
    }
    if (!any && said === 0) return;
    // Button 1 is the left, 2 the right, 3 the middle: inputdev's bits as they are.
    const buttons = ((this.buttons & ~said) | down) >>> 0;
    this.buttons = buttons;
    if (absolute)
      out.push({ type: "position", x: this.x, y: this.y, buttons, wheel, pan });
    else out.push({ type: "move", dx, dy, buttons, wheel, pan });
  }

  /** A digitizer's report: its contacts, and its own buttons (a touchpad's). */
  private digitizer(r: HidReport, body: Uint8Array, out: InputEvent[]): void {
    const contacts = new Map<number, Contact>();
    let count = -1;
    let buttons = 0;
    let app = 0;
    // How big the surface is (physically, where it says), across and down.
    let width = 0;
    let height = 0;
    for (const f of r.fields) {
      if (f.constant || usagePage(f.application) !== PAGE_DIGITIZER) continue;
      app = f.application;
      if (!f.variable) {
        for (let i = 0; i < f.count; i++) {
          const u = arrayUsage(f, fieldValue(body, f, i));
          if (u !== undefined) buttons = withButton(buttons, this.button(u));
        }
        continue;
      }
      const of = transducer(f);
      let c = contacts.get(of);
      for (let i = 0; i < f.count; i++) {
        const u = f.usages[Math.min(i, f.usages.length - 1)];
        if (u === undefined) continue;
        const v = fieldValue(body, f, i);
        if (isNull(f, v)) continue;
        if (u === DIG_CONTACT_COUNT) {
          const most = f.logicalMax > 0 ? f.logicalMax : MAX_CONTACTS;
          count = Math.max(0, Math.min(v, most, MAX_CONTACTS));
          continue;
        }
        const b = this.button(u);
        if (b !== null) {
          if (v !== 0) buttons = withButton(buttons, b);
          continue;
        }
        if (c === undefined) {
          c = {
            id: of,
            identified: false,
            tip: false,
            inRange: false,
            barrel: 0,
            confident: true,
            x: 0,
            y: 0,
            hasX: false,
            hasY: false,
          };
          contacts.set(of, c);
        }
        if (u === DIG_TIP || u === DIG_TOUCH || u === DIG_ERASER)
          c.tip = c.tip || v !== 0;
        else if (u === DIG_IN_RANGE) c.inRange = v !== 0;
        else if (u === DIG_BARREL) c.barrel |= v !== 0 ? 2 : 0;
        else if (u === DIG_SECONDARY_BARREL) c.barrel |= v !== 0 ? 4 : 0;
        else if (u === DIG_CONFIDENCE) c.confident = v !== 0;
        else if (u === DIG_CONTACT_ID) {
          c.id = v;
          c.identified = true;
        } else if (u === DESKTOP_X) {
          c.x = fraction(f, v);
          c.hasX = true;
          width = extent(f);
        } else if (u === DESKTOP_Y) {
          c.y = fraction(f, v);
          c.hasY = true;
          height = extent(f);
        }
      }
    }
    if (app === 0) return;
    const aspect = width > 0 && height > 0 ? height / width : 1;
    const list = [...contacts.values()].filter((c) => c.hasX && c.hasY);
    if (app === DIG_TOUCHSCREEN || app === DIG_TOUCHPAD) {
      let frame = list;
      if (count >= 0) {
        // A count starts a frame of that many contacts, which reports with a
        // count of 0 go on with where one doesn't hold them all; with nothing
        // to go on with, 0 is a frame of none.
        if (count > 0) {
          this.frame = [];
          this.frameButtons = 0;
          this.toCome = count;
        }
        const more = list.slice(0, this.toCome);
        this.frame.push(...more);
        this.frameButtons |= buttons;
        this.toCome -= more.length;
        if (this.toCome > 0) return;
        frame = this.frame;
        buttons = this.frameButtons;
        this.frame = [];
        this.frameButtons = 0;
      } else if (list.length === 1 && list[0].identified)
        frame = this.track(app, list[0]);
      if (app === DIG_TOUCHSCREEN) this.touchscreen(frame, buttons, out);
      else this.touchpad(frame, buttons, aspect, out);
      return;
    }
    // A pen: where it is while it's in range (or touching), its tip (or eraser) the left button, its barrel's the right and the middle.
    const pen = list[0];
    const here = pen !== undefined && (pen.inRange || pen.tip);
    if (!this.points(app, here)) return;
    if (here) {
      this.penX = pen.x;
      this.penY = pen.y;
      this.penButtons = (pen.tip ? 1 : 0) | pen.barrel | buttons;
    } else if (this.penButtons === 0) return;
    else this.penButtons = 0;
    out.push({
      type: "position",
      x: this.penX,
      y: this.penY,
      buttons: this.penButtons,
      wheel: 0,
    });
  }

  /** The contacts there are now that `c` was reported, by a digitizer that reports one at a time, with no count: those it reported before are still there until it says they left. */
  private track(app: number, c: Contact): Contact[] {
    const now = timeNow();
    this.tracked = this.tracked.filter(
      (t) =>
        t.app !== app || (t.contact.id !== c.id && now - t.at < CONTACT_GONE),
    );
    const others = this.tracked.filter((t) => t.app === app);
    if (c.tip || c.inRange) this.tracked.push({ app, contact: c, at: now });
    return [...others.map((t) => t.contact), c];
  }

  /**
   * Whether digitizer `app`, which has a contact on it or not (`here`), is
   * the one the pointer follows: another that has one keeps it until that
   * leaves (a palm on the screen moves nothing while the pen's there).
   */
  private points(app: number, here: boolean): boolean {
    const now = timeNow();
    const p = this.pointing;
    if (p !== null && p.app !== app && now - p.at < CONTACT_GONE) return false;
    this.pointing = here ? { app, at: now } : null;
    return true;
  }

  /** Which finger is the pointer: the one that was, while it's down, else the first. */
  private primaryOf(down: Contact[]): Contact | undefined {
    return down.find((c) => c.id === this.primary) ?? down[0];
  }

  private touchscreen(
    frame: Contact[],
    buttons: number,
    out: InputEvent[],
  ): void {
    const down = frame.filter((c) => c.tip && c.confident);
    const p = this.primaryOf(down);
    if (!this.points(DIG_TOUCHSCREEN, p !== undefined)) return;
    if (p !== undefined) {
      this.primary = p.id;
      this.lastX = p.x;
      this.lastY = p.y;
      this.touching = true;
      out.push({
        type: "position",
        x: p.x,
        y: p.y,
        buttons: 1 | buttons,
        wheel: 0,
      });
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

  /** The LEDs, from now on: lit by the report after the one on its way, if one is (what changes meanwhile comes to one report). */
  private light(l: Leds): void {
    this.leds = l;
    this.ledsNext = l;
    if (this.lighting) return;
    this.lighting = true;
    void (async () => {
      while (this.ledsNext !== null && !this.stopped) {
        const next = this.ledsNext;
        this.ledsNext = null;
        try {
          await this.lights(next);
        } catch (e) {
          if (!this.stopped)
            print(
              `usbhid ${this.usb.name}: setting the LEDs: ${e instanceof Error ? e.message : String(e)}`,
            );
        }
      }
      this.lighting = false;
    })();
  }

  /** The keyboard's LEDs, by its output reports that have them. */
  private async lights(l: Leds): Promise<void> {
    const d = this.descriptor;
    for (const r of d.reports) {
      if (r.kind !== "output") continue;
      const fields = r.fields.filter(
        (f) =>
          !f.constant &&
          f.variable &&
          f.usages.some((u) => usagePage(u) === PAGE_LED),
      );
      if (fields.length === 0) continue;
      const data = new Uint8Array(reportBytes(d, r));
      const body = d.numbered ? data.subarray(1) : data;
      if (d.numbered) data[0] = r.id;
      for (const f of fields)
        for (let i = 0; i < f.count; i++)
          setFieldValue(
            body,
            f,
            i,
            lit(f.usages[Math.min(i, f.usages.length - 1)], l) ? 1 : 0,
          );
      await this.setReport("output", r.id, data);
    }
  }

  /** The driver goes: its interrupt transfer is called off, keys still held come up, the LEDs are left alone. */
  stop(): void {
    this.stopped = true;
    if (this.reading) void this.usb.cancel(this.input.address);
    if (this.stopLeds !== null) this.stopLeds();
    this.letGo();
  }

  /** Nothing's held any more: keys, buttons, contacts. */
  private letGo(): void {
    const out: InputEvent[] = [];
    for (const k of this.keys) {
      const code = keyName(k);
      if (code !== undefined) out.push({ type: "key", code, down: false });
    }
    this.keys.clear();
    if (this.buttons !== 0 || this.touching || this.penButtons !== 0) {
      out.push({ type: "move", dx: 0, dy: 0, buttons: 0, wheel: 0 });
      this.buttons = 0;
      this.penButtons = 0;
      this.touching = false;
    }
    this.primary = -1;
    this.frame = [];
    this.toCome = 0;
    this.tracked = [];
    this.pointing = null;
    if (out.length) emitInput(out);
  }
}

/** `buttons` with button `b` (from 1) in, if it's one: bit b - 1. */
function withButton(buttons: number, b: number | null): number {
  return b === null ? buttons : (buttons | (2 ** (b - 1))) >>> 0;
}

/** Whether LED usage `u` is lit. */
function lit(u: number, l: Leds): boolean {
  switch (u) {
    case LED_NUM_LOCK:
      return l.numLock;
    case LED_CAPS_LOCK:
      return l.capsLock;
    case LED_SCROLL_LOCK:
      return l.scrollLock;
    case LED_COMPOSE:
      return l.compose === true;
    case LED_KANA:
      return l.kana === true;
    default:
      return false;
  }
}

/** An absolute value as a fraction of its range, in [0, 1). */
function fraction(f: HidField, v: number): number {
  return Math.max(
    0,
    Math.min(0.999999, (v - f.logicalMin) / (f.logicalMax - f.logicalMin + 1)),
  );
}

/** How far an absolute field's range goes: physically, in its units, where it says (else its logical range). */
function extent(f: HidField): number {
  return (f.physicalMax - f.physicalMin) * 10 ** f.unitExponent;
}

/** Its report descriptor, read from the device and parsed, or the boot protocol's layout where that fails (or the boot quirk says), if it has one. */
async function reportDescriptor(
  usb: UsbDevice,
  iface: Interface,
  length: number | null,
  quirks: Set<HidQuirk>,
): Promise<{ descriptor: ReportDescriptor; boot: boolean }> {
  const layout = bootLayout(iface);
  if (quirks.has("boot") && layout !== null)
    return { descriptor: parseReportDescriptor(layout), boot: true };
  let why: string;
  try {
    if (length === null)
      throw new Error("no report descriptor in its HID descriptor");
    const raw = await usb.getDescriptor(
      DESC_REPORT,
      0,
      length,
      iface.number,
      RECIPIENT_INTERFACE,
    );
    if (raw.length === 0) throw new Error("its report descriptor is empty");
    try {
      return { descriptor: parseReportDescriptor(raw), boot: false };
    } catch (e) {
      throw new Error(
        `its report descriptor won't do (${e instanceof Error ? e.message : String(e)})`,
      );
    }
  } catch (e) {
    if (e instanceof UsbError && e.status === "gone") throw e;
    why = e instanceof Error ? e.message : String(e);
  }
  if (layout === null) throw new Error(why);
  print(`usbhid ${usb.name}: ${why}: the boot protocol`);
  return { descriptor: parseReportDescriptor(layout), boot: true };
}

export const hidDriver: Driver = {
  name: "usbhid",
  matches: [{ usb: { class: 3 } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const usb = link.device;
    const iface = link.interface;
    const d = usb.descriptor;
    const quirks =
      d === null
        ? new Set<HidQuirk>()
        : quirksOf(
            QUIRKS,
            HID_QUIRK_NAMES,
            "usbhid.quirks",
            d.vendor,
            d.product,
            d.release,
          );
    if (quirks.has("ignore")) return null;
    // What it couldn't drive it doesn't take.
    const input = iface.endpoints.find(
      (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0,
    );
    if (input === undefined) throw new Error("no interrupt IN endpoint");
    const length = reportDescriptorLength(iface);
    if (length === null && bootLayout(iface) === null)
      throw new Error("no report descriptor in its HID descriptor");
    const output =
      iface.endpoints.find(
        (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) === 0,
      ) ?? null;
    let hid: HidDevice | null = null;
    let state = "starting";
    const ready = (async () => {
      const { descriptor, boot } = await reportDescriptor(
        usb,
        iface,
        length,
        quirks,
      );
      const h = new HidDevice(
        usb,
        iface,
        descriptor,
        boot,
        quirks,
        input,
        output,
      );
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
      reset: () =>
        void (hid as HidDevice | null)
          ?.setUpAgain()
          .catch((e: unknown) =>
            print(
              `usbhid ${dev.name}: after its reset: ${e instanceof Error ? e.message : String(e)}`,
            ),
          ),
      ready,
    };
  },
};
