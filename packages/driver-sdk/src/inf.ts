// A driver's .inf, of what it gives defineDriver and what its package.json says:
// what the kernel's loader reads before it loads the driver itself
// (kernel/src/loader/inf.ts).
import type { PciMatch, UsbMatch } from "tsos:driver";
import type { Defined } from "./build.ts";

export type About = {
  /** What the driver defined. */
  driver: Defined;
  provider: string;
  version: string;
  interface: number;
  /** Of the .sys, in hexadecimal. */
  sha256: string;
};

const hex = (what: string, n: unknown, digits: number): string => {
  if (
    !Number.isInteger(n) ||
    (n as number) < 0 ||
    (n as number) >= 16 ** digits
  )
    throw new Error(
      `${what} is ${String(n)}, which isn't ${digits} hexadecimal digits`,
    );
  return (n as number).toString(16).toUpperCase().padStart(digits, "0");
};

/** The hardware ID that matches what `m` does: "PCI\VEN_10EC&DEV_8139". */
function pciId(m: PciMatch): string {
  const out: string[] = [];
  if (m.device !== undefined && m.vendor === undefined)
    throw new Error("a match has `device` without `vendor`");
  if (m.subclass !== undefined && m.classCode === undefined)
    throw new Error("a match has `subclass` without `classCode`");
  if (m.progIf !== undefined && m.subclass === undefined)
    throw new Error("a match has `progIf` without `subclass`");
  if (m.vendor !== undefined) out.push(`VEN_${hex("vendor", m.vendor, 4)}`);
  if (m.device !== undefined) out.push(`DEV_${hex("device", m.device, 4)}`);
  if (m.classCode !== undefined)
    out.push(
      `CC_${hex("classCode", m.classCode, 2)}` +
        (m.subclass !== undefined ? hex("subclass", m.subclass, 2) : "") +
        (m.progIf !== undefined ? hex("progIf", m.progIf, 2) : ""),
    );
  if (out.length === 0)
    throw new Error("a match says nothing: it's of every device");
  return `PCI\\${out.join("&")}`;
}

/** The same of a USB one: "USB\\VID_0403&PID_6001". */
function usbId(m: UsbMatch): string {
  const out: string[] = [];
  const part = (
    key: "vendor" | "product" | "class" | "subclass" | "protocol",
    name: string,
    digits: number,
    needs?: "vendor" | "class" | "subclass",
  ): void => {
    if (m[key] === undefined) return;
    if (needs !== undefined && m[needs] === undefined)
      throw new Error(`a match has \`${key}\` without \`${needs}\``);
    out.push(`${name}_${hex(key, m[key], digits)}`);
  };
  part("vendor", "VID", 4);
  part("product", "PID", 4, "vendor");
  part("class", "CLASS", 2);
  part("subclass", "SUBCLASS", 2, "class");
  part("protocol", "PROT", 2, "subclass");
  if (out.length === 0)
    throw new Error("a match says nothing: it's of every device");
  return `USB\\${out.join("&")}`;
}

/** A string of [Strings]. */
function quoted(what: string, s: unknown): string {
  if (typeof s !== "string" || s === "" || /["%\p{Cc}]/u.test(s))
    throw new Error(
      `${what} is a text without ", % or control characters, not ${JSON.stringify(s)}`,
    );
  return `"${s}"`;
}

export function infOf(a: About): string {
  const { driver: d } = a;
  if (/^(version|manufacturer|models|strings)$/.test(d.name))
    throw new Error(`name can't be ${d.name}`);
  if (!/^[\w.+-]{1,32}$/.test(a.version))
    throw new Error(`version can't be ${a.version}`);
  const strings: [string, string][] = [
    ["Provider", quoted("package.json's tsos.provider", a.provider)],
    ["Mfg", quoted("manufacturer", d.manufacturer)],
  ];
  const ids = d.bus === "PCI" ? d.matches.map(pciId) : d.matches.map(usbId);
  const models = d.matches.map((m, i) => {
    const key = `${d.name}.${i + 1}`;
    strings.push([key, quoted("a match's name", m.name ?? d.title)]);
    return `%${key}%=${d.name}, ${ids[i]}`;
  });
  return `; ${quoted("title", d.title).slice(1, -1)}. Made by tsos-driver.
[Version]
Signature="$TypeScriptOS$"
Class=${d.class}
Provider=%Provider%
Interface=${a.interface}
DriverVer=${a.version}

[Manufacturer]
%Mfg%=Models

[Models]
${models.join("\n")}

[${d.name}]
Driver=${d.name}
ServiceBinary=${d.name}.sys
Sha256=${a.sha256}

[Strings]
${strings.map(([k, v]) => `${k}=${v}`).join("\n")}
`;
}
