// System Properties, as Windows 95 has it, in Windows 95's chrome whatever
// the look: the General, Device Manager, Hardware Profiles and Performance
// tabs, the Device Manager's tab open. Its tree shows hw/device.ts's devices
// (what ACPI, PCI, a device tree and USB describe, and the drivers bound) by
// type, in Windows 95's device classes with their icons, or by connection,
// as the tree itself is. Properties opens a device's General, Driver and
// Resources pages (Computer's: every device's resources, by kind); Refresh
// binds drivers again; Remove unbinds a device's driver and hides it until
// Refresh; Print has no printer. Add, and a device's Update Driver, install
// a driver from a disk (./have-disk.tsx). In the aero look it's Windows 7's System page
// and, in a window of its own, its Device Manager (./system.tsx).
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { AppIcon } from "@/shell/ui";
import { gcStats, machineInfo } from "jsos:intrinsics";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { bitmap } from "@/fb";
import type { IconName } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import { bindDrivers, eachDevice, root, unbind } from "@/hw/device";
import type { Device } from "@/hw/device";
import type { Resource } from "@/hw/resource";
import { deviceName, vendorName } from "@/hw/pci/pci";
import type { AppProps } from "@/shell/app-list";
import { useWM } from "@/shell/wm";
import { clearInterval, setInterval } from "@/globals";
import {
  BLACK,
  CheckBox,
  Dialog,
  Etched,
  FACE,
  FONT,
  Group,
  MessageBox,
  NAVY,
  Pixels,
  PushButton,
  Radio,
  SHADOW,
  ScrollBar,
  TabControl,
  WHITE,
} from "./paint/widgets";
import type { MessageSpec } from "./paint/widgets";
import { HaveDisk, canInstall } from "./have-disk";
import { DeviceManager7, System7 } from "./system";

// ---------------------------------------------------------------- device classes

type ClassId =
  | "cdrom"
  | "disk"
  | "display"
  | "floppy"
  | "hdc"
  | "hid"
  | "infrared"
  | "keyboard"
  | "modem"
  | "monitor"
  | "mouse"
  | "network"
  | "other"
  | "pcmcia"
  | "ports"
  | "printer"
  | "processor"
  | "scsi"
  | "sound"
  | "system"
  | "usb";

/** Windows 95's device classes (and 98's Human Interface Devices and USB), as it lists them, and who makes the standard ones. */
const CLASSES: {
  id: ClassId;
  name: string;
  icon: IconName;
  standard: string;
}[] = [
  {
    id: "cdrom",
    name: "CDROM",
    icon: "dev_cdrom",
    standard: "(Standard CD-ROM drives)",
  },
  {
    id: "disk",
    name: "Disk drives",
    icon: "dev_disk",
    standard: "(Standard disk drives)",
  },
  {
    id: "display",
    name: "Display adapters",
    icon: "dev_display",
    standard: "(Standard display types)",
  },
  {
    id: "floppy",
    name: "Floppy disk controllers",
    icon: "dev_floppy",
    standard: "(Standard floppy disk controllers)",
  },
  {
    id: "hdc",
    name: "Hard disk controllers",
    icon: "dev_hdc",
    standard: "(Standard hard disk controllers)",
  },
  {
    id: "hid",
    name: "Human Interface Devices",
    icon: "dev_hid",
    standard: "(Standard system devices)",
  },
  {
    id: "infrared",
    name: "Infrared devices",
    icon: "dev_infrared",
    standard: "(Standard infrared devices)",
  },
  {
    id: "keyboard",
    name: "Keyboard",
    icon: "dev_keyboard",
    standard: "(Standard keyboards)",
  },
  {
    id: "modem",
    name: "Modem",
    icon: "dev_modem",
    standard: "(Standard modem types)",
  },
  {
    id: "monitor",
    name: "Monitor",
    icon: "dev_monitor",
    standard: "(Standard monitor types)",
  },
  {
    id: "mouse",
    name: "Mouse",
    icon: "dev_mouse",
    standard: "(Standard mouse types)",
  },
  {
    id: "network",
    name: "Network adapters",
    icon: "dev_network",
    standard: "(Standard network adapters)",
  },
  {
    id: "other",
    name: "Other devices",
    icon: "dev_other",
    standard: "Unknown",
  },
  {
    id: "pcmcia",
    name: "PCMCIA socket",
    icon: "dev_pcmcia",
    standard: "(Standard PCMCIA controllers)",
  },
  {
    id: "ports",
    name: "Ports (COM & LPT)",
    icon: "dev_ports",
    standard: "(Standard port types)",
  },
  {
    id: "printer",
    name: "Printer",
    icon: "dev_printer",
    standard: "(Standard printers)",
  },
  {
    id: "processor",
    name: "Processors",
    icon: "dev_processor",
    standard: "(Standard processor types)",
  },
  {
    id: "scsi",
    name: "SCSI controllers",
    icon: "dev_scsi",
    standard: "(Standard SCSI controllers)",
  },
  {
    id: "sound",
    name: "Sound, video and game controllers",
    icon: "dev_sound",
    standard: "(Standard media devices)",
  },
  {
    id: "system",
    name: "System devices",
    icon: "dev_system",
    standard: "(Standard system devices)",
  },
  {
    id: "usb",
    name: "Universal serial bus controllers",
    icon: "dev_usb",
    standard: "(Standard USB host controllers)",
  },
];
const classOf = (id: ClassId) =>
  CLASSES.find((c) => c.id === id) ?? CLASSES[CLASSES.length - 2];

function acpiClass(ids: string[]): ClassId | null {
  for (const id of ids) {
    if (/^PNP03[0-9A-F]{2}$/.test(id)) return "keyboard";
    if (/^PNP0F[0-9A-F]{2}$/.test(id)) return "mouse";
    if (
      id === "PNP0500" ||
      id === "PNP0501" ||
      id === "PNP0400" ||
      id === "PNP0401"
    )
      return "ports";
    if (id === "PNP0700") return "floppy";
    if (id === "PNP0600" || id === "PNP0603") return "hdc";
    if (id === "PNP0510" || id === "PNP0511") return "infrared";
    if (id === "ACPI0007") return "processor";
  }
  return ids.length ? "system" : null;
}

function pciClass(cls: number, sub: number): ClassId {
  switch (cls) {
    case 0x01:
      return sub === 0x00 || sub === 0x07 ? "scsi" : "hdc";
    case 0x02:
      return "network";
    case 0x03:
      return "display";
    case 0x04:
      return "sound";
    case 0x07:
      return sub === 0x00 || sub === 0x01
        ? "ports"
        : sub === 0x03
          ? "modem"
          : "system";
    case 0x09:
      return "hid";
    case 0x0c:
      return sub === 0x03 ? "usb" : "system";
    case 0x0d:
      return sub === 0x00 ? "infrared" : "network";
    case 0x00:
    case 0xff:
      return "other";
    default:
      return "system";
  }
}

/**
 * The class a device is listed under by type, or null for what Windows
 * wouldn't list: the root, namespace nodes with no IDs, a USB device whose
 * interfaces are listed instead, a hub's interface (the hub is).
 */
function classify(d: Device): ClassId | null {
  if (d === root) return null;
  // ATA: a port's node isn't listed, its device is.
  if (d.bus === "ata")
    return d.ids[0] === "atapi-cdrom"
      ? "cdrom"
      : d.ids[0] === "ata-disk"
        ? "disk"
        : null;
  if (d.bus === "nvme") return "disk";
  if (d.bus === "display") return "monitor";
  const u = d.usb;
  if (u !== null) {
    const i = u.interface;
    if (i === null) {
      const desc = u.device.descriptor;
      if (
        u.device.downstream !== null ||
        (desc !== null && desc.class === 0x09)
      )
        return "usb";
      return d.children.length ? null : "other";
    }
    switch (i.class) {
      case 0x09:
        return null;
      case 0x03: {
        const what = d.instance && d.instance.status ? d.instance.status() : "";
        if (
          what.startsWith("keyboard") ||
          (i.subclass === 1 && i.protocol === 1)
        )
          return "keyboard";
        if (/mouse|tablet/.test(what) || (i.subclass === 1 && i.protocol === 2))
          return "mouse";
        return "hid";
      }
      case 0x01:
      case 0x0e:
        return "sound";
      case 0x02:
      case 0x0a:
        return "modem";
      case 0x07:
        return "printer";
      case 0x08:
        return "disk";
      case 0xe0:
        return "network";
      default:
        return "other";
    }
  }
  if (d.pci !== null) return pciClass(d.pci.classCode, d.pci.subclass);
  if (d.fdt !== null) return "system";
  return acpiClass(d.ids);
}

/** Ports by Windows' names: COM1-4 and LPT1-3 by their usual addresses, the rest in order. */
function portName(d: Device, serial: boolean): string {
  const io = d.resources.find((r) => r.kind === "io");
  const base = io && io.kind === "io" ? io.base : -1;
  const known = serial ? [0x3f8, 0x2f8, 0x3e8, 0x2e8] : [0x378, 0x278, 0x3bc];
  let n = known.indexOf(base) + 1;
  if (n === 0) {
    n = known.length;
    eachDevice((x) => {
      if (
        x !== d &&
        x.ids.some((id) =>
          serial
            ? id === "PNP0501" || id === "PNP0500"
            : id === "PNP0400" || id === "PNP0401",
        )
      )
        n++;
    });
  }
  return serial ? `Communications Port (COM${n})` : `Printer Port (LPT${n})`;
}

/** What Device Manager calls a device. */
export function deviceTitle(d: Device): string {
  if (d === root) return "Computer";
  const u = d.usb;
  if (u !== null) {
    if (u.interface === null) return u.device.title;
    const many = u.device.node !== null && u.device.node.children.length > 1;
    return many ? `${u.device.title} (${d.description})` : u.device.title;
  }
  if (d.pci !== null)
    return `${vendorName(d.pci.vendorId)} ${deviceName(d.pci)}`;
  if (d.ids.indexOf("PNP0501") >= 0 || d.ids.indexOf("PNP0500") >= 0)
    return portName(d, true);
  if (d.ids.indexOf("PNP0400") >= 0 || d.ids.indexOf("PNP0401") >= 0)
    return portName(d, false);
  return d.description || d.name;
}

function manufacturer(d: Device, cls: ClassId): string {
  if (d.pci !== null) return vendorName(d.pci.vendorId);
  if (d.usb !== null && d.usb.device.manufacturer)
    return d.usb.device.manufacturer;
  return classOf(cls).standard;
}

function hardwareVersion(d: Device): string {
  if (d.pci !== null) return String(d.pci.revision).padStart(3, "0");
  const desc = d.usb !== null ? d.usb.device.descriptor : null;
  if (desc !== null)
    return `${(desc.release >> 8).toString(16)}.${(desc.release & 0xff).toString(16).padStart(2, "0")}`;
  return "Not available";
}

export const iconOf = (d: Device): IconName =>
  d === root ? "dev_computer" : classOf(classify(d) ?? "system").icon;

// ---------------------------------------------------------------- resources

const hexn = (v: number, n: number) =>
  v.toString(16).toUpperCase().padStart(n, "0");
const pad2 = (v: number) => String(v).padStart(2, "0");

type Kind = "irq" | "io" | "dma" | "mem";
const KIND_NAMES: Record<Kind, string> = {
  irq: "Interrupt Request",
  io: "Input/Output Range",
  dma: "Direct Memory Access",
  mem: "Memory Range",
};

/** A resource as Windows shows it, or null for what it doesn't (bridges' windows, bus numbers, device tree interrupts). */
function setting(r: Resource): {
  kind: Kind;
  text: string;
  lo: number;
  hi: number;
  shared: boolean;
} | null {
  switch (r.kind) {
    case "io":
      return r.window || r.size === 0
        ? null
        : {
            kind: "io",
            text: `${hexn(r.base, 4)}-${hexn(r.base + r.size - 1, 4)}`,
            lo: r.base,
            hi: r.base + r.size - 1,
            shared: false,
          };
    case "mem":
      return r.window || r.size === 0
        ? null
        : {
            kind: "mem",
            text: `${hexn(r.base, 8)}-${hexn(r.base + r.size - 1, 8)}`,
            lo: r.base,
            hi: r.base + r.size - 1,
            shared: false,
          };
    case "dma":
      return {
        kind: "dma",
        text: pad2(r.channel),
        lo: r.channel,
        hi: r.channel,
        shared: false,
      };
    case "irq": {
      const i = r.irq;
      if (i.type === "isa")
        return {
          kind: "irq",
          text: pad2(i.irq),
          lo: i.irq,
          hi: i.irq,
          shared: i.shared,
        };
      if (i.type === "gsi")
        return {
          kind: "irq",
          text: pad2(i.gsi),
          lo: i.gsi,
          hi: i.gsi,
          shared: i.shared,
        };
      return null;
    }
    case "bus":
      return null;
  }
}

/** Every listed device's settings: [device, setting], in tree order. */
function allSettings(hidden: Set<Device>) {
  const out: { d: Device; s: NonNullable<ReturnType<typeof setting>> }[] = [];
  eachDevice((d) => {
    if (d === root || hidden.has(d)) return;
    for (const r of d.resources) {
      const s = setting(r);
      if (s !== null) out.push({ d, s });
    }
  });
  return out;
}

const isReservation = (d: Device) =>
  d.ids.indexOf("PNP0C01") >= 0 || d.ids.indexOf("PNP0C02") >= 0;
function related(a: Device, b: Device): boolean {
  for (let p: Device | null = a; p !== null; p = p.parent)
    if (p === b) return true;
  for (let p: Device | null = b; p !== null; p = p.parent)
    if (p === a) return true;
  return false;
}

/** Other devices using what `d` uses (motherboard reservations, which overlap by design, aside). */
function conflicts(d: Device, hidden: Set<Device>): string[] {
  const out: string[] = [];
  const all = allSettings(hidden);
  for (const r of d.resources) {
    const s = setting(r);
    if (s === null) continue;
    for (const o of all) {
      if (
        o.d === d ||
        related(o.d, d) ||
        isReservation(o.d) ||
        isReservation(d) ||
        o.s.kind !== s.kind
      )
        continue;
      if (o.s.hi < s.lo || o.s.lo > s.hi) continue;
      if (s.kind === "irq" && s.shared && o.s.shared) continue;
      out.push(`${KIND_NAMES[s.kind]} ${s.text}: used by ${deviceTitle(o.d)}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- the tree

type Node = {
  key: string;
  label: string;
  icon: IconName;
  device: Device | null;
  children: Node[];
  problem: boolean;
};

const byLabel = (a: Node, b: Node) =>
  a.label < b.label ? -1 : a.label > b.label ? 1 : 0;

function deviceNode(d: Device, children: Node[]): Node {
  return {
    key: `dev:${d.path()}`,
    label: deviceTitle(d),
    icon: iconOf(d),
    device: d,
    children,
    problem: d.problem !== null,
  };
}

function treeByType(hidden: Set<Device>): Node {
  const groups = new Map<ClassId, Node[]>();
  eachDevice((d) => {
    if (hidden.has(d)) return;
    const c = classify(d);
    if (c === null) return;
    const list = groups.get(c) ?? [];
    list.push(deviceNode(d, []));
    groups.set(c, list);
  });
  const classes: Node[] = [];
  for (const c of CLASSES) {
    const list = groups.get(c.id);
    if (list === undefined) continue;
    list.sort(byLabel);
    classes.push({
      key: `class:${c.id}`,
      label: c.name,
      icon: c.icon,
      device: null,
      children: list,
      problem: list.some((n) => n.problem),
    });
  }
  return {
    key: "computer",
    label: "Computer",
    icon: "dev_computer",
    device: root,
    children: classes,
    problem: false,
  };
}

function treeByConnection(hidden: Set<Device>): Node {
  const walk = (d: Device): Node =>
    deviceNode(d, d.children.filter((c) => !hidden.has(c)).map(walk));
  const top = walk(root);
  return { ...top, key: "computer", label: "Computer", icon: "dev_computer" };
}

type Row = {
  node: Node;
  depth: number;
  parent: Node | null;
  /** For each depth from 1 to its own: whether the node there on its path is the last of its siblings. */ last: boolean[];
};

function flatten(top: Node, open: Set<string>): Row[] {
  const rows: Row[] = [];
  const visit = (
    n: Node,
    depth: number,
    parent: Node | null,
    last: boolean[],
  ) => {
    rows.push({ node: n, depth, parent, last });
    if (!open.has(n.key)) return;
    n.children.forEach((c, i) =>
      visit(c, depth + 1, n, [...last, i === n.children.length - 1]),
    );
  };
  visit(top, 0, null, []);
  return rows;
}

const ROW_H = 18;
const INDENT = 19;
const X0 = 3;
/** Windows 7's rows begin with room for the first one's triangle. */
const X0_7 = 21;
const lineX = (depth: number) => X0 + INDENT * depth + 8;

/** Windows' dotted tree lines: every other pixel gray. */
const dotted = (s: Style): Style => ({
  position: "absolute",
  dither: [SHADOW, WHITE],
  ...s,
});

const MINUS = bitmap(
  [
    "sssssssss",
    "s.......s",
    "s.......s",
    "s.......s",
    "s.kkkkk.s",
    "s.......s",
    "s.......s",
    "s.......s",
    "sssssssss",
  ],
  { s: SHADOW, ".": WHITE, k: BLACK },
);
/** Windows 7's: a triangle on its side, dark and turned once it's open. */
const CLOSED_7 = bitmap(
  [
    "a....",
    "aa...",
    "a.a..",
    "a..a.",
    "a...a",
    "a..a.",
    "a.a..",
    "aa...",
    "a....",
  ],
  { a: 0xa6a6a6 },
);
const OPEN_7 = bitmap(
  [".....a", "....ak", "...akk", "..akkk", ".akkkk", "akkkkk"],
  { a: 0x7f7f7f, k: 0x404040 },
);
const PLUS = bitmap(
  [
    "sssssssss",
    "s.......s",
    "s...k...s",
    "s...k...s",
    "s.kkkkk.s",
    "s...k...s",
    "s...k...s",
    "s.......s",
    "sssssssss",
  ],
  { s: SHADOW, ".": WHITE, k: BLACK },
);
/** Windows 95's mark on a device with a problem: a black ! on a yellow disc, over the icon's bottom left. */
const PROBLEM = bitmap(
  [
    "..kkkkk..",
    ".kyyyyyk.",
    "kyyykyyyk",
    "kyyykyyyk",
    "kyyykyyyk",
    "kyyyyyyyk",
    "kyyykyyyk",
    ".kyyyyyk.",
    "..kkkkk..",
  ],
  { k: BLACK, y: 0xffff00 },
);

function TreeRow({
  row,
  top,
  selected,
  open,
  onPick,
  onToggle,
  onActivate,
}: {
  row: Row;
  top: number;
  selected: boolean;
  open: boolean;
  onPick: () => void;
  onToggle: () => void;
  onActivate: () => void;
}) {
  const { NAVY, FONT, WHITE, BLACK } = useControlColors();
  const seven = useSeven();
  const { picked, ink } = useControlColors();
  const { node, depth, last } = row;
  const iconX = (d: number) => (seven ? X0_7 : X0) + INDENT * d;
  const mid = ROW_H / 2;
  const lines: ReactNode[] = [];
  for (let k = 1; k < depth; k++)
    if (!last[k - 1])
      lines.push(
        <View
          key={`v${k}`}
          style={dotted({
            left: lineX(k - 1),
            top: 0,
            width: 1,
            height: ROW_H,
          })}
        />,
      );
  if (depth > 0) {
    const me = last[depth - 1];
    lines.push(
      <View
        key="up"
        style={dotted({
          left: lineX(depth - 1),
          top: 0,
          width: 1,
          height: me ? mid + 1 : ROW_H,
        })}
      />,
    );
    lines.push(
      <View
        key="across"
        style={dotted({
          left: lineX(depth - 1),
          top: mid,
          width: iconX(depth) - lineX(depth - 1) - 1,
          height: 1,
        })}
      />,
    );
  }
  if (open && node.children.length)
    lines.push(
      <View
        key="down"
        style={dotted({
          left: lineX(depth),
          top: mid + 8,
          width: 1,
          height: ROW_H - mid - 8,
        })}
      />,
    );
  return (
    <View
      testID={`dm-${node.key}`}
      style={{ position: "absolute", left: 0, right: 0, top, height: ROW_H }}
      onMouseDown={onPick}
      onDoubleClick={onActivate}
    >
      {seven ? null : lines}
      {seven && node.children.length ? (
        <View
          testID={`dm-${node.key}-toggle`}
          style={{
            position: "absolute",
            left: iconX(depth) - 16,
            top: 0,
            width: 14,
            height: ROW_H,
            alignItems: "center",
            justifyContent: "center",
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.button === 0) onToggle();
          }}
        >
          <Pixels img={open ? OPEN_7 : CLOSED_7} />
        </View>
      ) : null}
      {!seven && depth > 0 && node.children.length ? (
        <View
          testID={`dm-${node.key}-toggle`}
          style={{
            position: "absolute",
            left: lineX(depth - 1) - 4,
            top: mid - 4,
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.button === 0) onToggle();
          }}
        >
          <Pixels img={open ? MINUS : PLUS} />
        </View>
      ) : null}
      <View
        style={{
          position: "absolute",
          left: iconX(depth),
          top: 1,
          width: 16,
          height: 16,
        }}
      >
        <AppIcon icon={node.icon} size={16} />
        {node.problem && seven ? (
          <View style={{ position: "absolute", left: 0, top: 6 }}>
            <AppIcon icon="aero_warning" size={10} />
          </View>
        ) : node.problem ? (
          <Pixels
            img={PROBLEM}
            style={{ position: "absolute", left: -1, top: 8 }}
          />
        ) : null}
      </View>
      <View
        style={{
          position: "absolute",
          left: iconX(depth) + 18,
          ...(seven ? { top: 0, height: ROW_H } : { top: 1, height: 16 }),
          paddingX: 2,
          justifyContent: "center",
          ...(selected || seven ? picked(selected) : {}),
        }}
      >
        <Text
          numberOfLines={1}
          style={{ fontSize: FONT, color: ink(selected) }}
        >
          {node.label}
        </Text>
      </View>
    </View>
  );
}

/** Windows 95's tree view: a sunken white box of rows, a scroll bar when they don't fit, the keyboard as Windows has it. */
export function TreeView({
  top,
  open,
  setOpen,
  selected,
  setSelected,
  onActivate,
  testID,
}: {
  top: Node;
  open: Set<string>;
  setOpen: (s: Set<string>) => void;
  selected: string;
  setSelected: (k: string) => void;
  onActivate: (n: Node) => void;
  testID?: string;
}) {
  const { WHITE, SUNKEN } = useControlColors();
  const seven = useSeven();
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [scroll, setScroll] = useState(0);
  const rows = flatten(top, open);
  const inner = Math.max(0, box.h - 4);
  const fits = Math.max(1, Math.floor(inner / ROW_H));
  const maxScroll = Math.max(0, rows.length - fits);
  const at = Math.min(scroll, maxScroll);
  const sel = Math.max(
    0,
    rows.findIndex((r) => r.node.key === selected),
  );
  const bar = rows.length > fits;

  const toggle = (n: Node) => {
    const next = new Set(open);
    if (next.has(n.key)) next.delete(n.key);
    else next.add(n.key);
    setOpen(next);
  };
  const pick = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
    setSelected(r.node.key);
    const idx = rows.indexOf(r);
    if (idx < at) setScroll(idx);
    else if (idx >= at + fits) setScroll(idx - fits + 1);
  };
  const onKeyDown = (e: KeyEvent) => {
    const r = rows[sel];
    const k = e.key;
    if (k === "ArrowDown") pick(sel + 1);
    else if (k === "ArrowUp") pick(sel - 1);
    else if (k === "Home") pick(0);
    else if (k === "End") pick(rows.length - 1);
    else if (k === "PageDown") pick(sel + fits - 1);
    else if (k === "PageUp") pick(sel - fits + 1);
    else if (k === "ArrowRight" || k === "+") {
      if (!r.node.children.length) return;
      if (!open.has(r.node.key)) toggle(r.node);
      else if (k === "ArrowRight") pick(sel + 1);
    } else if (k === "ArrowLeft" || k === "-") {
      if (open.has(r.node.key) && r.node.children.length) toggle(r.node);
      else if (k === "ArrowLeft" && r.parent !== null)
        pick(rows.findIndex((x) => x.node === r.parent));
    } else if (k === "Enter") {
      if (r.node.device === null) toggle(r.node);
      else onActivate(r.node);
    } else return;
    e.stopPropagation();
  };

  return (
    <View
      testID={testID}
      style={{
        flexGrow: 1,
        backgroundColor: WHITE,
        // (Windows 7's console has no edge around it.)
        ...(seven ? { padding: 2 } : SUNKEN),
        flexDirection: "row",
      }}
      onLayout={(r) =>
        setBox((p) => (p.w === r.w && p.h === r.h ? p : { w: r.w, h: r.h }))
      }
      onKeyDown={onKeyDown}
      onWheel={(e) =>
        setScroll(
          Math.max(0, Math.min(maxScroll, at + (e.deltaY > 0 ? 3 : -3))),
        )
      }
    >
      <View style={{ flexGrow: 1 }}>
        {rows.slice(at, at + fits + 1).map((r, i) => (
          <TreeRow
            key={r.node.key}
            row={r}
            top={i * ROW_H}
            selected={r.node.key === selected}
            open={open.has(r.node.key)}
            onPick={() => setSelected(r.node.key)}
            onToggle={() => toggle(r.node)}
            onActivate={() =>
              r.node.device === null ? toggle(r.node) : onActivate(r.node)
            }
          />
        ))}
      </View>
      {bar ? (
        <ScrollBar
          vertical
          length={inner}
          view={fits * ROW_H}
          content={rows.length * ROW_H}
          pos={at * ROW_H}
          line={ROW_H}
          onScroll={(p) => setScroll(Math.round(p / ROW_H))}
          testID={testID && `${testID}-scroll`}
        />
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------- list views

/** A sunken white list with a header of columns (as Windows 95's resource lists). */
function ListBox({
  columns,
  rows,
  style,
  testID,
}: {
  columns?: { title: string; width: number }[];
  rows: ReactNode[][];
  style?: Style;
  testID?: string;
}) {
  const { WHITE, SUNKEN, FACE, RAISED, FONT } = useControlColors();
  return (
    <View
      testID={testID}
      style={{ backgroundColor: WHITE, ...SUNKEN, ...style }}
    >
      {columns ? (
        <View style={{ flexDirection: "row", height: 17, flexShrink: 0 }}>
          {columns.map((c, i) => (
            <View
              key={c.title}
              style={{
                width: i === columns.length - 1 ? undefined : c.width,
                flexGrow: i === columns.length - 1 ? 1 : 0,
                backgroundColor: FACE,
                ...RAISED,
                paddingX: 5,
                justifyContent: "center",
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: FONT }}>
                {c.title}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {rows.map((cells, r) => (
        <View
          key={r}
          style={{
            flexDirection: "row",
            height: 17,
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          {cells.map((cell, i) => (
            <View
              key={i}
              style={{
                paddingX: 4,
                ...(columns && i < columns.length - 1
                  ? { width: columns[i].width }
                  : { flexGrow: 1, flexShrink: 1 }),
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
              }}
            >
              {typeof cell === "string" ? (
                <Text numberOfLines={1} style={{ fontSize: FONT }}>
                  {cell}
                </Text>
              ) : (
                cell
              )}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

const Icon = ({ icon, size }: { icon: IconName; size: number }) => (
  <AppIcon icon={icon} size={size} />
);

/** A small icon and a label, in a list. */
function Labeled({ icon, text }: { icon: IconName; text: string }) {
  const { FONT } = useControlColors();
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 4,
        alignItems: "center",
        flexShrink: 1,
      }}
    >
      <Icon icon={icon} size={16} />
      <Text numberOfLines={1} style={{ fontSize: FONT }}>
        {text}
      </Text>
    </View>
  );
}

/** A label and its value, in a property page's two columns. */
function Field({
  label,
  children,
  width,
}: {
  label: string;
  children: string;
  width?: number;
}) {
  const { FONT } = useControlColors();
  return (
    <View style={{ flexDirection: "row", height: 16 }}>
      <View style={{ width: width ?? 104 }}>
        <Text style={{ fontSize: FONT }}>{label}</Text>
      </View>
      <Text numberOfLines={1} style={{ fontSize: FONT, flexShrink: 1 }}>
        {children}
      </Text>
    </View>
  );
}

/** A property page's head: the device's big icon and name, an etched line under them. */
function Head({ d }: { d: Device }) {
  const { FONT } = useControlColors();
  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 18,
          height: 32,
        }}
      >
        <Icon icon={iconOf(d)} size={32} />
        <Text numberOfLines={1} style={{ fontSize: FONT }}>
          {deviceTitle(d)}
        </Text>
      </View>
      <Etched />
    </View>
  );
}

// ---------------------------------------------------------------- property sheets

export type Area = { w: number; h: number };

function GeneralPage({ d }: { d: Device }) {
  // (Windows 7 has no hardware profiles for a device to be used in.)
  const seven = useSeven();
  const { FACE, SUNKEN, FONT } = useControlColors();
  const cls = classify(d) ?? "system";
  const status =
    d.problem !== null
      ? `This device is not working properly.\n${d.problem}`
      : d.driver === null && cls === "other"
        ? "The drivers for this device are not installed."
        : "This device is working properly.";
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <Head d={d} />
      <View style={{ gap: 2 }}>
        <Field label="Device type:">{classOf(cls).name}</Field>
        <Field label="Manufacturer:">{manufacturer(d, cls)}</Field>
        <Field label="Hardware version:">{hardwareVersion(d)}</Field>
      </View>
      <Group label="Device status">
        <View
          style={{
            height: 70,
            backgroundColor: FACE,
            ...SUNKEN,
            padding: 4,
            gap: 1,
          }}
        >
          {status.split("\n").map((l, i) => (
            <Text key={i} style={{ fontSize: FONT }}>
              {l}
            </Text>
          ))}
        </View>
      </Group>
      {seven ? null : (
        <Group label="Device usage">
          <CheckBox
            label="Original Configuration (Current)"
            on
            onToggle={() => {}}
          />
        </Group>
      )}
    </View>
  );
}

function DriverPage({ d, onUpdate }: { d: Device; onUpdate: () => void }) {
  const seven = useSeven();
  const { FONT } = useControlColors();
  const st = d.instance && d.instance.status ? d.instance.status() : "";
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <Head d={d} />
      {d.driver === null ? (
        <Text style={{ fontSize: FONT }}>
          No driver files are required or have been loaded for this device.
        </Text>
      ) : (
        <>
          <Text style={{ fontSize: FONT }}>Driver files:</Text>
          <ListBox
            rows={[
              [<Labeled key="d" icon="dev_system" text={d.driver.name} />],
            ]}
            style={{ height: 80 }}
          />
          <View style={{ gap: 2 }}>
            <Field label="Provider:">
              {d.driver.from?.provider || "TypeScriptOS"}
            </Field>
            <Field label="Bound to:">{d.path()}</Field>
            <Field label="Status:">{st || "Running"}</Field>
          </View>
        </>
      )}
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", justifyContent: "end" }}>
        <PushButton
          label={seven ? "&Update Driver..." : "&Change Driver..."}
          width={100}
          disabled={!canInstall}
          onClick={onUpdate}
          testID="dm-update"
        />
      </View>
    </View>
  );
}

function ResourcesPage({ d, hidden }: { d: Device; hidden: Set<Device> }) {
  const { FONT, FACE, SUNKEN } = useControlColors();
  const settings = d.resources.map(setting).filter((s) => s !== null);
  const clash = conflicts(d, hidden);
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <Head d={d} />
      {settings.length === 0 ? (
        <Text style={{ fontSize: FONT }}>
          This device is not using any resources.
        </Text>
      ) : (
        <>
          <CheckBox label="&Use automatic settings" on onToggle={() => {}} />
          <ListBox
            testID="dm-resources"
            columns={[
              { title: "Resource type", width: 150 },
              { title: "Setting", width: 0 },
            ]}
            rows={settings.map((s) => [KIND_NAMES[s.kind], s.text])}
            style={{ height: 110 }}
          />
          <View style={{ flexDirection: "row", justifyContent: "end" }}>
            <PushButton label="&Change Setting..." width={100} disabled />
          </View>
          <Text style={{ fontSize: FONT }}>Conflicting device list:</Text>
          <View
            style={{
              flexGrow: 1,
              backgroundColor: FACE,
              ...SUNKEN,
              padding: 4,
            }}
          >
            {(clash.length ? clash : ["No conflicts."]).map((c, i) => (
              <Text key={i} numberOfLines={1} style={{ fontSize: FONT }}>
                {c}
              </Text>
            ))}
          </View>
        </>
      )}
    </View>
  );
}

const SHEET_W = 404;
const SHEET_H = 447;
const SHEET_BODY = { paddingX: 6, paddingTop: 6 };

/** A device's property sheet: General, Driver and Resources. */
function DeviceProperties({
  d,
  area,
  hidden,
  onUpdate,
  onClose,
}: {
  d: Device;
  area: Area;
  hidden: Set<Device>;
  onUpdate: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState("General");
  const tabs = d.resources.length
    ? ["General", "Driver", "Resources"]
    : ["General", "Driver"];
  return (
    <Dialog
      title={`${deviceTitle(d)} Properties`}
      area={area}
      width={SHEET_W}
      height={SHEET_H}
      onClose={onClose}
      onEnter={onClose}
      bodyStyle={SHEET_BODY}
      testID="dm-properties"
    >
      <View style={{ flexGrow: 1, gap: 8 }}>
        <TabControl
          tabs={tabs}
          selected={tab}
          onSelect={setTab}
          testID="dm-proptabs"
        >
          <View style={{ flexGrow: 1, padding: 12 }}>
            {tab === "General" ? (
              <GeneralPage d={d} />
            ) : tab === "Driver" ? (
              <DriverPage d={d} onUpdate={onUpdate} />
            ) : (
              <ResourcesPage d={d} hidden={hidden} />
            )}
          </View>
        </TabControl>
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={onClose}
            testID="dm-prop-ok"
          />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </View>
    </Dialog>
  );
}

const VIEWS: { kind: Kind; label: string }[] = [
  { kind: "irq", label: "&Interrupt request (IRQ)" },
  { kind: "dma", label: "&Direct memory access (DMA)" },
  { kind: "io", label: "I&nput/output (I/O)" },
  { kind: "mem", label: "&Memory" },
];

function ResourceKinds({
  kind,
  setKind,
}: {
  kind: Kind;
  setKind: (k: Kind) => void;
}) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 2 }}>
      {VIEWS.map((v) => (
        <View key={v.kind} style={{ width: "50%" }}>
          <Radio
            label={v.label}
            on={kind === v.kind}
            onPick={() => setKind(v.kind)}
            testID={`dm-view-${v.kind}`}
          />
        </View>
      ))}
    </View>
  );
}

/** Computer's property sheet: every device's resources by kind (View Resources), and nothing reserved (Reserve Resources). */
function ComputerProperties({
  area,
  hidden,
  onClose,
}: {
  area: Area;
  hidden: Set<Device>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState("View Resources");
  const [kind, setKind] = useState<Kind>("irq");
  const [scroll, setScroll] = useState(0);
  const all = allSettings(hidden)
    .filter((x) => x.s.kind === kind)
    .sort((a, b) => a.s.lo - b.s.lo);
  const LIST_H = 232;
  const fits = Math.floor((LIST_H - 4 - 17) / 17);
  const at = Math.min(scroll, Math.max(0, all.length - fits));
  return (
    <Dialog
      title="Computer Properties"
      area={area}
      width={SHEET_W}
      height={SHEET_H}
      onClose={onClose}
      onEnter={onClose}
      bodyStyle={SHEET_BODY}
      testID="dm-computer-props"
    >
      <View style={{ flexGrow: 1, gap: 8 }}>
        <TabControl
          tabs={["View Resources", "Reserve Resources"]}
          selected={tab}
          onSelect={setTab}
        >
          <View style={{ flexGrow: 1, padding: 12, gap: 10 }}>
            <ResourceKinds
              kind={kind}
              setKind={(k) => (setKind(k), setScroll(0))}
            />
            {tab === "View Resources" ? (
              <View style={{ flexDirection: "row", height: LIST_H }}>
                <ListBox
                  testID="dm-allresources"
                  columns={[
                    {
                      title: "Setting",
                      width: kind === "mem" ? 150 : kind === "io" ? 90 : 60,
                    },
                    { title: "Hardware using the setting", width: 0 },
                  ]}
                  rows={all
                    .slice(at, at + fits)
                    .map((x) => [
                      x.s.text,
                      <Labeled
                        key="d"
                        icon={iconOf(x.d)}
                        text={deviceTitle(x.d)}
                      />,
                    ])}
                  style={{ flexGrow: 1 }}
                />
                {all.length > fits ? (
                  <ScrollBar
                    vertical
                    length={LIST_H}
                    view={fits}
                    content={all.length}
                    pos={at}
                    line={1}
                    onScroll={setScroll}
                  />
                ) : null}
              </View>
            ) : (
              <>
                <ListBox
                  columns={[
                    { title: "Setting", width: 150 },
                    { title: "Hardware using the setting", width: 0 },
                  ]}
                  rows={[]}
                  style={{ height: 200 }}
                />
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <PushButton label="&Add..." disabled />
                  <PushButton label="&Modify..." disabled />
                  <PushButton label="&Remove" disabled />
                </View>
              </>
            )}
          </View>
        </TabControl>
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={onClose}
            testID="dm-computer-ok"
          />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </View>
    </Dialog>
  );
}

// ---------------------------------------------------------------- the tabs

/** The devices as a tree, the one that's chosen, and what can be done with it; `popup` shows a dialog. */
export function useDevices(
  popup: (n: ((area: Area) => ReactNode) | null) => void,
) {
  const [view, setView] = useState<"type" | "connection">("type");
  const [hidden, setHidden] = useState<Set<Device>>(() => new Set());
  const [openType, setOpenType] = useState<Set<string> | null>(null);
  const [openConn, setOpenConn] = useState<Set<string>>(
    () => new Set(["computer"]),
  );
  const [selected, setSelected] = useState("computer");
  const [, setRefreshes] = useState(0);
  const top = view === "type" ? treeByType(hidden) : treeByConnection(hidden);
  // By type, Windows opens the classes with a device that has a problem.
  const open =
    view === "type"
      ? (openType ??
        new Set([
          "computer",
          ...top.children.filter((c) => c.problem).map((c) => c.key),
        ]))
      : openConn;
  const setOpen = view === "type" ? setOpenType : setOpenConn;
  const find = (n: Node): Node | null =>
    n.key === selected
      ? n
      : n.children.reduce<Node | null>((f, c) => f ?? find(c), null);
  const sel = find(top) ?? top;

  /** Finds a driver for `d` on a disk, or adds one for whatever it's for (null). */
  const installFor = (d: Device | null) =>
    popup((area) => (
      <HaveDisk
        device={d}
        area={area}
        onClose={(changed) => {
          popup(null);
          if (changed) setRefreshes((n) => n + 1);
        }}
      />
    ));
  const properties = (n: Node) => {
    const d = n.device;
    if (d === null) return;
    popup((area) =>
      d === root ? (
        <ComputerProperties
          area={area}
          hidden={hidden}
          onClose={() => popup(null)}
        />
      ) : (
        <DeviceProperties
          d={d}
          area={area}
          hidden={hidden}
          onUpdate={() => installFor(d)}
          onClose={() => popup(null)}
        />
      ),
    );
  };
  const message = (spec: MessageSpec) =>
    popup((area) => (
      <MessageBox spec={spec} area={area} onClose={() => popup(null)} />
    ));
  const remove = () => {
    const d = sel.device;
    if (d === null || d === root) return;
    message({
      title: "Confirm Device Removal",
      icon: "warning",
      text: `${deviceTitle(d)}\n\nWarning: You are about to remove this device from your system.`,
      buttons: [
        {
          label: "OK",
          onClick: () => {
            const gone = new Set(hidden);
            const visit = (x: Device) => {
              x.children.forEach(visit);
              unbind(x);
              gone.add(x);
            };
            visit(d);
            setHidden(gone);
            setSelected("computer");
          },
        },
        { label: "Cancel", onClick: () => {} },
      ],
    });
  };
  const refresh = () => {
    setHidden(new Set());
    bindDrivers();
    setRefreshes((n) => n + 1);
  };
  return {
    view,
    show: (v: "type" | "connection") => (setView(v), setSelected("computer")),
    tree: {
      top,
      open,
      setOpen,
      selected: sel.key,
      setSelected,
      onActivate: properties,
    },
    sel,
    /** It's one of the devices, not Computer or a class of them. */
    isDevice: sel.device !== null && sel.device !== root,
    properties,
    /** Computer's: every device's resources. */
    resources: () => properties(top),
    message,
    remove,
    refresh,
    /** Installs a driver for the device that's chosen. */
    update: () => installFor(sel.device),
    add: () => installFor(null),
  };
}

function DeviceManager({
  popup,
}: {
  popup: (n: ((area: Area) => ReactNode) | null) => void;
}) {
  const {
    view,
    show,
    tree,
    sel,
    isDevice,
    properties,
    message,
    remove,
    refresh,
    add,
  } = useDevices(popup);
  return (
    <View
      style={{ flexGrow: 1, paddingX: 18, paddingTop: 12, paddingBottom: 14 }}
    >
      <View style={{ flexDirection: "row", height: 18, marginLeft: 6 }}>
        <View style={{ width: 150 }}>
          <Radio
            label="View devices by &type"
            on={view === "type"}
            onPick={() => show("type")}
            testID="dm-bytype"
          />
        </View>
        <Radio
          label="View devices by &connection"
          on={view === "connection"}
          onPick={() => show("connection")}
          testID="dm-byconnection"
        />
      </View>
      <View style={{ flexGrow: 1, marginTop: 7, flexDirection: "column" }}>
        <TreeView testID="devices" {...tree} />
      </View>
      <View
        style={{ flexDirection: "row", gap: 6, marginTop: 9, marginLeft: 2 }}
      >
        <PushButton
          label="P&roperties"
          width={62}
          disabled={sel.device === null}
          onClick={() => properties(sel)}
          testID="dm-properties-button"
        />
        <PushButton
          label="R&efresh"
          width={62}
          onClick={refresh}
          testID="dm-refresh"
        />
        <PushButton
          label="R&emove"
          width={62}
          disabled={!isDevice}
          onClick={remove}
          testID="dm-remove"
        />
        <PushButton
          label="A&dd..."
          width={62}
          disabled={!canInstall}
          onClick={add}
          testID="dm-add"
        />
        <PushButton
          label="Pri&nt..."
          width={62}
          onClick={() =>
            message({
              title: "Print",
              icon: "error",
              text: "There is no printer installed.",
              buttons: [{ label: "OK", onClick: () => {} }],
            })
          }
          testID="dm-print"
        />
      </View>
    </View>
  );
}

function GeneralTab() {
  const { FONT } = useControlColors();
  const m = machineInfo();
  return (
    <View style={{ flexGrow: 1, flexDirection: "row", padding: 16, gap: 24 }}>
      <View style={{ width: 150, alignItems: "center", paddingTop: 24 }}>
        <Icon icon="dev_computer" size={96} />
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, gap: 2, paddingTop: 8 }}>
        <Text style={{ fontSize: FONT }}>System:</Text>
        <View style={{ paddingLeft: 14, gap: 1, marginBottom: 16 }}>
          <Text style={{ fontSize: FONT }}>TypeScriptOS</Text>
          <Text style={{ fontSize: FONT }}>
            TypeScript, compiled ahead of time
          </Text>
        </View>
        <Text style={{ fontSize: FONT }}>Registered to:</Text>
        <View style={{ paddingLeft: 14, gap: 1, marginBottom: 16 }}>
          <Text style={{ fontSize: FONT }}>root</Text>
        </View>
        <Text style={{ fontSize: FONT }}>Computer:</Text>
        <View style={{ paddingLeft: 14, gap: 1 }}>
          <Text style={{ fontSize: FONT }}>{m.cpu}</Text>
          <Text
            style={{ fontSize: FONT }}
          >{`${(m.memory / 1048576).toFixed(1)}MB RAM`}</Text>
        </View>
      </View>
    </View>
  );
}

function HardwareProfilesTab() {
  const { FONT } = useControlColors();
  return (
    <View style={{ flexGrow: 1, padding: 16, gap: 12 }}>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Icon icon="dev_system" size={32} />
        <View style={{ flexShrink: 1 }}>
          <Text style={{ fontSize: FONT }}>
            You can create hardware profiles to select different hardware
            configurations at startup. TypeScriptOS has only the one it found
            when it started.
          </Text>
        </View>
      </View>
      <ListBox rows={[["Original Configuration"]]} style={{ height: 180 }} />
      <View style={{ flexDirection: "row", gap: 12 }}>
        <PushButton label="&Copy..." disabled />
        <PushButton label="&Rename..." disabled />
        <PushButton label="&Delete" disabled />
      </View>
    </View>
  );
}

function PerformanceTab() {
  const { WHITE, SUNKEN, FONT } = useControlColors();
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const m = machineInfo();
  const g = gcStats();
  const free = g.heap > 0 ? Math.round((100 * (g.heap - g.inUse)) / g.heap) : 0;
  return (
    <View style={{ flexGrow: 1, padding: 16, gap: 10 }}>
      <Group label="Performance status">
        <View style={{ gap: 2, paddingBottom: 4 }}>
          <Field
            label="Memory:"
            width={130}
          >{`${(m.memory / 1048576).toFixed(1)} MB of RAM`}</Field>
          <Field label="System Resources:" width={130}>{`${free}% free`}</Field>
          <Field label="File System:" width={130}>
            In memory
          </Field>
          <Field label="Virtual Memory:" width={130}>
            None
          </Field>
          <Field label="Disk Compression:" width={130}>
            Not installed
          </Field>
          <Field label="PC Cards (PCMCIA):" width={130}>
            No PC Card sockets are installed.
          </Field>
        </View>
        <View
          style={{
            height: 80,
            backgroundColor: WHITE,
            ...SUNKEN,
            padding: 4,
          }}
        >
          <Text style={{ fontSize: FONT }}>
            Your system is configured for optimal performance.
          </Text>
        </View>
      </Group>
      <Group label="Advanced settings">
        <View style={{ flexDirection: "row", gap: 12, paddingY: 4 }}>
          <PushButton label="&File System..." width={100} disabled />
          <PushButton label="&Graphics..." width={100} disabled />
          <PushButton label="&Virtual Memory..." width={110} disabled />
        </View>
      </Group>
    </View>
  );
}

// ---------------------------------------------------------------- the window

const W = 401;
const H = 420;
const TABS = ["General", "Device Manager", "Hardware Profiles", "Performance"];

export function Devices(props: AppProps) {
  return useSeven() ? (
    <System7 {...props} />
  ) : (
    <SystemProperties id={props.id} />
  );
}
/** The Device Manager by itself, as the aero look has it (in the others it's a tab of System Properties). */
export function DeviceManagerWindow(props: AppProps) {
  return useSeven() ? (
    <DeviceManager7 {...props} />
  ) : (
    <SystemProperties id={props.id} />
  );
}

function SystemProperties({ id }: { id: number }) {
  const { FACE, BLACK, FAMILY, FONT } = useControlColors();
  const wm = useWM();
  const [tab, setTab] = useState("Device Manager");
  const [overlay, setOverlay] = useState<((area: Area) => ReactNode) | null>(
    null,
  );
  useLayoutEffect(() => wm.fit(id, W, H), []);

  // Property sheets and message boxes are dialog windows over this one, as Windows' are.
  const popup = (n: ((area: Area) => ReactNode) | null) => setOverlay(() => n);
  return (
    <View
      testID="system-properties"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
        padding: 6,
        paddingBottom: 8,
        gap: 7,
      }}
    >
      <TabControl tabs={TABS} selected={tab} onSelect={setTab} testID="sp-tabs">
        {tab === "Device Manager" ? (
          <DeviceManager popup={popup} />
        ) : tab === "General" ? (
          <GeneralTab />
        ) : tab === "Hardware Profiles" ? (
          <HardwareProfilesTab />
        ) : (
          <PerformanceTab />
        )}
      </TabControl>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="OK"
          isDefault
          onClick={() => wm.close(id)}
          testID="sp-ok"
        />
        <PushButton
          label="Cancel"
          onClick={() => wm.close(id)}
          testID="sp-cancel"
        />
      </View>
      {overlay === null ? null : overlay(wm.state().area)}
    </View>
  );
}
