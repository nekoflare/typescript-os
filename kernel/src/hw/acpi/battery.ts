// Batteries (PNP0C0A), AC adapters (ACPI0003) and lids (PNP0C0D), through
// acpi.js's batteryInfo(), batteryStatus(), powerSourceOnline() and
// lidOpen() (on a laptop they're the EC's, mostly). Each is read at boot,
// and again when it says it changed: a battery's Notify 0x80 is its
// status, 0x81 its information (and whether it's there); an adapter's and
// a lid's 0x80 is theirs, and batteries' status every 30 s besides
// (firmware tells when they start or stop charging, not every percent),
// as upower polls them. What a Notify changed is printed (what a poll
// finds isn't); powerSupplies() says what there is now, and watchers hear
// of each change.
import { print } from "jsos:intrinsics";
import {
  DEVICE,
  PACKAGE,
  batteryInfo,
  batteryStatus,
  lidOpen,
  powerSourceOnline,
  walk,
} from "acpi.js";
import type { BatteryInfo, BatteryStatus } from "acpi.js";
import { aml, deviceStatus, evaluateNode, hardwareId } from "./aml";
import { sleep } from "@/hw/wait";
import type { Node } from "./aml";

/** _STA's bit 4: a battery's in. */
const STA_BATTERY = 0x10;

export type Battery = {
  node: Node;
  /** Whether it's in (_STA's battery bit). */
  present: boolean;
  info: BatteryInfo | null;
  status: BatteryStatus | null;
};

export type PowerSupplies = {
  batteries: Battery[];
  /** Each adapter: whether it's online (null if that can't be read). */
  adapters: { node: Node; online: boolean | null }[];
  lids: { node: Node; open: boolean | null }[];
};

const state: PowerSupplies = { batteries: [], adapters: [], lids: [] };
const watchers = new Set<() => void>();
/** How often batteries' status is read besides their Notifies, in milliseconds. */
const POLL_MS = 30000;

/** Calls `f` after each change; what it returns stops that. */
export function watchPowerSupplies(f: () => void): () => void {
  watchers.add(f);
  return () => void watchers.delete(f);
}

function changed(): void {
  for (const f of [...watchers]) f();
}

async function poll(): Promise<void> {
  for (;;) {
    await sleep(POLL_MS);
    let any = false;
    for (const b of state.batteries) {
      if (!b.present) continue;
      const before = JSON.stringify(b.status);
      readBattery(b, false);
      if (JSON.stringify(b.status) !== before) any = true;
    }
    if (any) changed();
  }
}

/** What there is, as last read. */
export function powerSupplies(): PowerSupplies {
  return state;
}

/** A device's _HID, and its _CIDs. */
function ids(n: Node): string[] {
  const out: string[] = [];
  for (const name of ["_HID", "_CID"]) {
    const c = n.child(name);
    const v = c === undefined ? null : evaluateNode(c);
    if (v === null) continue;
    if (v.type === PACKAGE)
      for (const item of v.items) out.push(hardwareId(item));
    else out.push(hardwareId(v));
  }
  return out;
}

/** A battery's charge, as a percentage of what it holds when full (null if either isn't known). */
export function batteryPercent(b: Battery): number | null {
  const full = b.info?.lastFullCapacity ?? b.info?.designCapacity ?? null;
  const left = b.status?.remaining ?? null;
  if (full === null || left === null || full === 0) return null;
  return Math.max(0, Math.min(100, Math.round((left * 100) / full)));
}

function describeBattery(b: Battery): string {
  if (!b.present) return `battery: ${b.node.path()} not there`;
  const i = b.info;
  const s = b.status;
  const unit = i === null ? "" : i.unit === "mW" ? "mWh" : "mAh";
  const parts: string[] = [];
  if (i !== null) {
    const what = [i.oem, i.model, i.type].filter((x) => x !== "").join(" ");
    if (what !== "") parts.push(what);
    if (i.lastFullCapacity !== null)
      parts.push(`${i.lastFullCapacity} ${unit} full`);
    if (i.designCapacity !== null)
      parts.push(`${i.designCapacity} ${unit} designed`);
  }
  if (s !== null) {
    const pct = batteryPercent(b);
    if (s.remaining !== null)
      parts.push(
        `${s.remaining} ${unit} left${pct === null ? "" : ` (${pct}%)`}`,
      );
    parts.push(
      s.charging ? "charging" : s.discharging ? "discharging" : "not charging",
    );
    if (s.critical) parts.push("critical");
  }
  return `battery: ${b.node.path()}${parts.length ? " " + parts.join(", ") : ""}`;
}

function onOff(v: boolean | null, yes: string, no: string): string {
  return v === null ? "unknown" : v ? yes : no;
}

function readBattery(b: Battery, info: boolean): void {
  const it = aml();
  if (it === null) return;
  b.present = (deviceStatus(b.node) & STA_BATTERY) !== 0;
  if (!b.present) {
    b.info = null;
    b.status = null;
    return;
  }
  if (info || b.info === null) b.info = batteryInfo(it, b.node);
  b.status = batteryStatus(it, b.node);
}

/** Finds and reads them. Lines for the boot log: none if there are none. */
export function startPowerSupplies(): string[] {
  const it = aml();
  if (it === null) return [];
  const lines: string[] = [];
  walk(it.root, (n) => {
    if (n.obj.type !== DEVICE) return true;
    const these = ids(n);
    if (these.includes("PNP0C0A")) {
      const b: Battery = { node: n, present: false, info: null, status: null };
      readBattery(b, true);
      state.batteries.push(b);
      lines.push(describeBattery(b));
    } else if (these.includes("ACPI0003")) {
      const online = powerSourceOnline(it, n);
      state.adapters.push({ node: n, online });
      lines.push(
        `ac adapter: ${n.path()} ${onOff(online, "online", "offline")}`,
      );
    } else if (these.includes("PNP0C0D")) {
      const open = lidOpen(it, n);
      state.lids.push({ node: n, open });
      lines.push(`lid: ${n.path()} ${onOff(open, "open", "closed")}`);
    }
    return true;
  });
  if (state.batteries.length) void poll();
  return lines;
}

/** A Notify of one of theirs: true if it was (and it's been read again, and what changed printed). */
export function powerSupplyNotify(node: Node, value: number): boolean {
  const it = aml();
  if (it === null) return false;
  const b = state.batteries.find((x) => x.node === node);
  if (b !== undefined) {
    if (value === 0x80 || value === 0x81) {
      const before = describeBattery(b);
      readBattery(b, value === 0x81);
      const after = describeBattery(b);
      if (after !== before) print(after);
      changed();
    }
    return true;
  }
  const a = state.adapters.find((x) => x.node === node);
  if (a !== undefined) {
    if (value === 0x80) {
      const online = powerSourceOnline(it, node);
      if (online !== a.online)
        print(
          `ac adapter: ${node.path()} ${onOff(online, "online", "offline")}`,
        );
      a.online = online;
      // Batteries start or stop charging with it.
      for (const x of state.batteries) powerSupplyNotify(x.node, 0x80);
      changed();
    }
    return true;
  }
  const l = state.lids.find((x) => x.node === node);
  if (l !== undefined) {
    if (value === 0x80) {
      const open = lidOpen(it, node);
      if (open !== l.open)
        print(`lid: ${node.path()} ${onOff(open, "open", "closed")}`);
      l.open = open;
      changed();
    }
    return true;
  }
  return false;
}
