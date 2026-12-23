// What's off about USB devices and host controllers, by their IDs, as
// hid.ts keeps its own: the core's (strings, configurations, power),
// controllers' names for theirs (each driver has its table, by PCI vendor
// and device), and how a table is looked up, with what a boot option adds.
// The tables are derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { bootOption } from "jsos:intrinsics";

const hex4 = (v: number): string => v.toString(16).padStart(4, "0");

/**
 * What `table` says of a device: its quirks by "vvvv:pppp", by
 * "vvvv:pppp:rrrr" (bcdDevice rrrr only), by "vvvv:pppp:rrrr-ssss"
 * (bcdDevice rrrr to ssss) and by "vvvv:*" (every product of the
 * vendor's), and what boot option `option` adds, of those `known`
 * ("046d:c52b:nostrings+buspowered,0bda:*:secondconfig").
 */
export function quirksOf<Q extends string>(
  table: Readonly<Record<string, readonly Q[]>>,
  known: readonly Q[],
  option: string,
  vendor: number,
  product: number,
  release?: number,
): Set<Q> {
  const v = hex4(vendor);
  const p = hex4(product);
  const out = new Set<Q>([
    ...(table[`${v}:${p}`] ?? []),
    ...(table[`${v}:*`] ?? []),
  ]);
  if (release !== undefined) {
    for (const q of table[`${v}:${p}:${hex4(release)}`] ?? []) out.add(q);
    const ranged = `${v}:${p}:`;
    for (const key in table) {
      if (!key.startsWith(ranged)) continue;
      const r = /^([0-9a-f]{4})-([0-9a-f]{4})$/.exec(key.slice(ranged.length));
      if (
        r !== null &&
        release >= parseInt(r[1], 16) &&
        release <= parseInt(r[2], 16)
      )
        for (const q of table[key]) out.add(q);
    }
  }
  for (const entry of (bootOption(option) ?? "").toLowerCase().split(",")) {
    const [ev, ep, names] = entry.split(":");
    if (names === undefined || ev !== v || (ep !== p && ep !== "*")) continue;
    for (const name of names.split("+"))
      for (const q of known) if (q === name) out.add(q);
  }
  return out;
}

/** What's off about a device, as the core sees to it (the usb.quirks= boot option adds to the table). */
export type DeviceQuirk =
  /** Its string descriptors aren't read (asking for them hangs it). */
  | "nostrings"
  /** Its strings' UTF-16 units come with their bytes swapped. */
  | "swapunicode"
  /** It's put in its first or second configuration, whatever the others are. */
  | "firstconfig"
  | "secondconfig"
  /** It says it's self-powered, but isn't. */
  | "buspowered"
  /** A label printer that starts as storage, until its HID interface is told to switch. */
  | "labelprinter";

export const DEVICE_QUIRK_NAMES: readonly DeviceQuirk[] = [
  "nostrings",
  "swapunicode",
  "firstconfig",
  "secondconfig",
  "buspowered",
  "labelprinter",
];

export const DEVICE_QUIRKS: Readonly<Record<string, readonly DeviceQuirk[]>> = {
  "1608:0001:0094": ["swapunicode"], // Inside Out Networks Edgeport/4
  "046d:c032": ["nostrings"], // Logitech UN53B
  "0bda:8196": ["secondconfig"], // Realtek RTL8196EU
  "05cc:2265": ["secondconfig"], // ELSA modem
  "2019:ab2f": ["secondconfig"], // Planex MZK-UE150N
  "13b1:0041": ["secondconfig"], // Linksys USB3GIGV1
  "19d2:1420": ["firstconfig"], // ZTE MF730M
  "0a4a:c150": ["secondconfig"], // Ploytec SPL Crimson
  "17ef:3069": ["secondconfig"], // Lenovo Thunderbolt 3 LAN
  "0bda:8153:31fd": ["secondconfig"], // Realtek RTL8153
  "0711:0100:0102": ["buspowered"], // MCT hub
  "0711:0210:0102": ["buspowered"], // MCT USB232
  "0922:1001": ["labelprinter"], // Dymo LabelManager PnP
};

/** What's off about a host controller, as its driver sees to it (the usbhc.quirks= boot option adds to its table). */
export type HcQuirk =
  /** Neither its structures nor transfers' memory may be above 4 GiB, whatever it says. */
  | "no64bit"
  /** Its firmware isn't asked to let go of it (it never does). */
  | "nohandoff"
  /** Its MSI and MSI-X are broken: INTx it is. */
  | "intx"
  /** Intel's: its ports go to the EHCI controller until they're switched over. */
  | "portrouting"
  /** A root port isn't disabled when it's asked to be (that loses the device). */
  | "noportdisable"
  /** It has no streams to give. */
  | "nostreams"
  /** xHCI: a control transfer's status stage goes on the ring once its data stage is done. */
  | "ctrlstep"
  /** xHCI: at most 4000 interrupts a second rather than 8000. */
  | "slowimod"
  /** xHCI: a transfer lost to a transaction error can't be tried again in place (it breaks the endpoint). */
  | "nosoftretry"
  /** EHCI: its interrupts get lost: it's looked at again shortly after each. */
  | "lostinterrupts"
  /** EHCI: its QHs, iTDs and siTDs have to be below 2 GiB (qTDs and transfers' memory needn't). */
  | "below2g";

export const HC_QUIRK_NAMES: readonly HcQuirk[] = [
  "no64bit",
  "nohandoff",
  "intx",
  "portrouting",
  "noportdisable",
  "nostreams",
  "ctrlstep",
  "slowimod",
  "nosoftretry",
  "lostinterrupts",
  "below2g",
];
