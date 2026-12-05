// ACPI thermal zones (ACPI 6.5, chapter 11), through acpi.js's
// thermalZone(): each zone's temperature is read when it says it changed
// (Notify 0x80), every _TZP if it has one, and its trip points again when
// it says they changed (0x81). At its critical temperature (_CRT) the
// machine is powered off, as Linux powers it off; at _HOT, where Linux
// would hibernate (S4, which there isn't), it's printed. A critical
// temperature of 0 °C or less is the firmware's mistake, and ignored, as
// Linux ignores it. Cooling (_PSV, _ACx) is left to the firmware.
import { print } from "jsos:intrinsics";
import { INTEGER, THERMAL_ZONE, thermalZone, u64ToNumber, walk } from "acpi.js";
import type { ThermalZone } from "acpi.js";
import { aml, evaluateNode } from "./aml";
import type { Node } from "./aml";
import { powerOff } from "@/hw/power";
import { sleep } from "@/hw/wait";

type Zone = {
  node: Node;
  info: ThermalZone;
  /** _HOT's been printed since it was last below it. */
  hotSaid: boolean;
};

const zones = new Map<Node, Zone>();

/** A degree Celsius, as printed. */
function deg(t: number | null): string {
  return t === null ? "?" : `${t.toFixed(1)} °C`;
}

function describe(z: Zone): string {
  const i = z.info;
  const trips: string[] = [];
  if (i.critical !== null)
    trips.push(
      `critical ${deg(i.critical)}${i.critical > 0 ? "" : " (ignored)"}`,
    );
  if (i.hot !== null) trips.push(`hot ${deg(i.hot)}`);
  if (i.passive !== null) trips.push(`passive ${deg(i.passive)}`);
  if (i.active.length) trips.push(`active ${i.active.map(deg).join("/")}`);
  return `${z.node.path()} ${deg(i.temperature)}${trips.length ? ", " + trips.join(", ") : ""}`;
}

/** Reads the zone (its trip points too, if `trips`), and acts on what it is. */
function check(z: Zone, trips: boolean): void {
  const it = aml();
  if (it === null) return;
  if (trips) z.info = thermalZone(it, z.node);
  else {
    const now = thermalZone(it, z.node);
    z.info = { ...z.info, temperature: now.temperature };
  }
  const { temperature: t, critical, hot } = z.info;
  if (t === null) return;
  if (critical !== null && critical > 0 && t >= critical) {
    print(
      `thermal: ${z.node.path()} is at ${deg(t)}, its critical temperature is ${deg(critical)}: powering off`,
    );
    powerOff();
  }
  if (hot !== null && hot > 0 && t >= hot) {
    if (!z.hotSaid)
      print(
        `thermal: ${z.node.path()} is at ${deg(t)}, past its hot temperature (${deg(hot)})`,
      );
    z.hotSaid = true;
  } else z.hotSaid = false;
}

/** Every _TZP (tenths of a second; 0: not polled). */
async function poll(z: Zone, tenths: number): Promise<void> {
  for (;;) {
    await sleep(tenths * 100);
    check(z, false);
  }
}

/**
 * Finds the thermal zones and reads them (acting on a critical one at
 * once), and polls those that ask to be. Lines for the boot log: none
 * without a zone.
 */
export function startThermal(): string[] {
  const it = aml();
  if (it === null) return [];
  const found: Node[] = [];
  walk(it.root, (n) => {
    if (n.obj.type === THERMAL_ZONE) found.push(n);
    return true;
  });
  const lines: string[] = [];
  for (const node of found) {
    const z: Zone = { node, info: thermalZone(it, node), hotSaid: false };
    zones.set(node, z);
    lines.push(`thermal: ${describe(z)}`);
    check(z, false);
    const tzp = node.child("_TZP");
    const v = tzp === undefined ? null : evaluateNode(tzp);
    const tenths = v !== null && v.type === INTEGER ? u64ToNumber(v) : 0;
    // (No faster than a second, whatever it says.)
    if (tenths > 0) void poll(z, Math.max(10, tenths));
  }
  return lines;
}

/** A Notify of a thermal zone's: true if it was one's (and it's been read again). */
export function thermalNotify(node: Node, value: number): boolean {
  const z = zones.get(node);
  if (z === undefined) return false;
  // 0x80: the temperature changed; 0x81: the trip points did; 0x82: the
  // devices it lists did (nothing here keeps those).
  if (value === 0x80 || value === 0x81) check(z, value === 0x81);
  return true;
}
