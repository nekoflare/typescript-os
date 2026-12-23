// Drivers' .inf files (/boot/drivers, and other/ there): what a driver is, what devices it's
// for, and the file it's in (its ServiceBinary, NAME.sys: loader.ts). Text
// of the kind Windows 95's setup reads:
//
//   ; Intel PRO/1000 Ethernet.
//   [Version]
//   Signature="$TypeScriptOS$"
//   Class=Net
//   Provider=%TSOS%
//   Abi=<which kernel the .sys is for>, or
//   Interface=<which driver interface it's made for: a driver made with the SDK>
//   [Manufacturer]
//   %Mfg%=Models
//   [Models]
//   %e1000.100E%=e1000, PCI\VEN_8086&DEV_100E
//   [e1000]
//   Driver=e1000
//   ServiceBinary=e1000.sys
//   Module=drivers/e1000/main
//   Sha256=<of the .sys>
//   [Strings]
//   TSOS="TypeScriptOS"
//   ...
//
// A file has one of Abi and Interface. With Interface (packages/driver-sdk/),
// the .sys is one driver, for PCI devices or for USB's, and has no Module or
// Agent (what USB's are asked for by is the loader's); and Sha256 has to be there.
// One for a later interface than this kernel has may say things that aren't known
// here: its drivers are had for the devices that are, so that those can say what
// it needs (elf.ts refuses the .sys), and what's wrong with it is only that.
//
// A driver that loads firmware into its device has a Firmware=NAME, ...: files
// in the same directory (hw/firmware.ts), which may be missing.
//
// A driver of devices that another's agent finds (USB's) has Agent=usb: it
// joins that agent. One of another class than the file's has a Class= of
// its own.
//
// [Manufacturer] names sections of models, a model names the section that
// says which driver it has, and the hardware IDs it has that driver for.
// Names of sections, keys and strings are the same whatever their case; a
// section that's there twice goes on. ; starts a comment, but in "", where
// a " is "". %NAME% is a string of [Strings], %% a %. What isn't known here
// (sections, keys, a manufacturer's further fields) is skipped. What's
// known and wrong makes the file one that isn't used: an InfError, which
// says the line. The file is text somebody wrote: its size, lines and IDs
// are limited.
import type { Match, PciMatch, UsbMatch } from "@/hw/device";
import { NEWEST } from "./sdk-names";

/** What's wrong with an .inf, for people: "line 7: ...". */
export class InfError extends Error {}

export type InfModel = {
  /** What it's called. */
  name: string;
  manufacturer: string;
  /** Its hardware IDs, as they're written. */
  ids: string[];
};
export type InfDriver = {
  /** The driver's name, by which its module knows it. */
  name: string;
  /** Its file, in the .inf's directory. */
  file: string;
  /** The ID of the module in it that serves the driver ("": it's made with the SDK, and has none). */
  module: string;
  /** The driver interface it's made for, or null: it's of this kernel's own. */
  interface: number | null;
  /** The kernel's agent it joins, or null: it has one of its own. */
  agent: string | null;
  /** What it drives, as Windows names it: "Net". */
  class: string;
  /** What the file's bytes have to hash to (hexadecimal, lower case), or null. */
  sha256: string | null;
  /** The firmware it may ask for: files' names, in the .inf's directory. */
  firmware: string[];
  matches: Match[];
  models: InfModel[];
};
export type Inf = {
  class: string;
  provider: string;
  /** The kernel its files are for, or the driver interface: one's null. */
  abi: string | null;
  interface: number | null;
  drivers: InfDriver[];
};

export const MAX_INF = 64 << 10;
const MAX_LINES = 4096;
const MAX_LINE = 1024;
const MAX_IDS = 4096;

type Line = {
  number: number;
  key: string;
  /** Its fields, which commas part; not yet looked through for %strings%. */
  values: string[];
};
type Sections = Map<string, Line[]>;

const fail = (line: number, why: string): never => {
  throw new InfError(line > 0 ? `line ${line}: ${why}` : why);
};

/** A line without its comment, parted at `at` (outside of ""), at most into `most` parts. */
function part(text: string, at: string, most: number, n: number): string[] {
  const out = [""];
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    if (!quoted && c === ";") break;
    if (!quoted && c === at && out.length < most) out.push("");
    else out[out.length - 1] += c;
  }
  if (quoted) fail(n, 'a " is missing');
  return out.map((s) => s.trim());
}
/** What's written in quotes, or without. */
function unquote(s: string, n: number): string {
  if (!s.includes('"')) return s;
  if (!/^"([^"]|"")*"$/.test(s)) fail(n, 'a " in the middle');
  return s.slice(1, -1).replaceAll('""', '"');
}

function readSections(text: string): Sections {
  const out: Sections = new Map();
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > MAX_LINES) fail(0, `more than ${MAX_LINES} lines`);
  let section: Line[] | null = null;
  lines.forEach((raw, i) => {
    const n = i + 1;
    if (raw.length > MAX_LINE) fail(n, `longer than ${MAX_LINE} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b-\x1f\x7f\ufffd]/.test(raw))
      fail(n, "a character that isn't text");
    const [line] = part(raw, "\n", 1, n);
    if (line === "") return;
    if (line.startsWith("[")) {
      const name = /^\[([^[\]"]+)\]$/.exec(line)?.[1].trim().toLowerCase();
      if (!name) return fail(n, "a section's name isn't right");
      section = out.get(name) ?? [];
      out.set(name, section);
      return;
    }
    if (section === null) return fail(n, "it's in no section");
    const [key, value] = part(line, "=", 2, n);
    // (A line that's no key and value is what sections not known here have.)
    if (value === undefined)
      section.push({ number: n, key: "", values: [key] });
    else
      section.push({
        number: n,
        key: unquote(key, n),
        values: part(value, ",", Infinity, n).map((v) => unquote(v, n)),
      });
  });
  return out;
}

const hex = (s: string): number => parseInt(s, 16);

/** What a driver matches (hw/device.ts) by a hardware ID, or null if it's none that can be matched. */
export function matchOf(id: string): Match | null {
  const slash = id.indexOf("\\");
  const rest = id.slice(slash + 1);
  /** NAME_xxxx parts, joined by &, each once: their values by name; null if there's another. */
  const parts = (known: RegExp): Map<string, string> | null => {
    const out = new Map<string, string>();
    for (const p of rest.toUpperCase().split("&")) {
      const m = known.exec(p);
      if (m === null) return null;
      const [name, value] = p.split("_");
      if (out.has(name)) return null;
      out.set(name, value);
    }
    return out;
  };
  switch (id.slice(0, Math.max(0, slash)).toUpperCase()) {
    case "PCI": {
      const p = parts(
        /^(VEN_[0-9A-F]{4}|DEV_[0-9A-F]{4}|CC_[0-9A-F]{2}([0-9A-F]{2}){0,2})$/,
      );
      if (p === null || (p.has("DEV") && !p.has("VEN"))) return null;
      const pci: PciMatch = {};
      if (p.has("VEN")) pci.vendor = hex(p.get("VEN")!);
      if (p.has("DEV")) pci.device = hex(p.get("DEV")!);
      const cc = p.get("CC") ?? "";
      if (cc.length >= 2) pci.classCode = hex(cc.slice(0, 2));
      if (cc.length >= 4) pci.subclass = hex(cc.slice(2, 4));
      if (cc.length >= 6) pci.progIf = hex(cc.slice(4, 6));
      return { pci };
    }
    case "USB": {
      const p = parts(
        /^(VID_[0-9A-F]{4}|PID_[0-9A-F]{4}|(CLASS|SUBCLASS|PROT)_[0-9A-F]{2})$/,
      );
      if (
        p === null ||
        (p.has("PID") && !p.has("VID")) ||
        (p.has("SUBCLASS") && !p.has("CLASS")) ||
        (p.has("PROT") && !p.has("SUBCLASS"))
      )
        return null;
      const usb: UsbMatch = {};
      if (p.has("VID")) usb.vendor = hex(p.get("VID")!);
      if (p.has("PID")) usb.product = hex(p.get("PID")!);
      if (p.has("CLASS")) usb.class = hex(p.get("CLASS")!);
      if (p.has("SUBCLASS")) usb.subclass = hex(p.get("SUBCLASS")!);
      if (p.has("PROT")) usb.protocol = hex(p.get("PROT")!);
      return { usb };
    }
    case "ACPI":
      return /^[A-Z][A-Z0-9]{2,3}[0-9A-F]{4}$/i.test(rest)
        ? { acpi: rest.toUpperCase() }
        : null;
    case "OF":
      return /^[\x21-\x7e]{1,128}$/.test(rest) ? { compatible: rest } : null;
    default:
      return null;
  }
}

/** Whether that's the name of a driver's file, and nothing but a name. */
export const isDriverFile = (name: string): boolean =>
  /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}\.sys$/i.test(name);

/** Whether that's the name of a file of firmware: nothing but a name, and no driver's. */
export const isFirmwareFile = (name: string): boolean =>
  /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/.test(name) &&
  !/\.(sys|inf)$/i.test(name);

/** Reads an .inf. Throws an InfError. */
export function parseInf(bytes: Uint8Array): Inf {
  const later = { needs: 0 };
  try {
    return parse(bytes, later);
  } catch (e) {
    if (later.needs === 0 || !(e instanceof InfError)) throw e;
    throw new InfError(
      `needs driver interface ${later.needs}; this kernel has ${NEWEST}`,
    );
  }
}

/** `later.needs`: the interface it's for, once that's known to be a later one than there is. */
function parse(bytes: Uint8Array, later: { needs: number }): Inf {
  if (bytes.length > MAX_INF) fail(0, `bigger than ${MAX_INF >> 10} KiB`);
  const sections = readSections(new TextDecoder().decode(bytes));

  const strings = new Map<string, string>();
  for (const { key, values, number } of sections.get("strings") ?? []) {
    const name = key.toLowerCase();
    if (name === "") fail(number, "a string without a name");
    if (strings.has(name)) fail(number, `there's a string ${key} already`);
    strings.set(name, values.join(", "));
  }
  const expand = (s: string, n: number): string =>
    s.replace(/%([^%]*)(%?)/g, (_, name: string, end: string) => {
      if (end === "") return fail(n, "a % is missing");
      if (name === "") return "%";
      return (
        strings.get(name.toLowerCase()) ??
        fail(n, `there's no string ${name} in [Strings]`)
      );
    });

  /** A section's only line with that key: its value and its line's number; the section has to have it, unless there's something to take instead. */
  const value = (
    name: string,
    key: string,
    otherwise?: string,
  ): [string, number] => {
    const lines = (sections.get(name.toLowerCase()) ?? []).filter(
      (l) => l.key.toLowerCase() === key.toLowerCase(),
    );
    if (lines.length > 1) fail(lines[1].number, `[${name}] has ${key} already`);
    if (lines.length === 0) {
      if (otherwise === undefined) return fail(0, `[${name}] has no ${key}`);
      return [otherwise, 0];
    }
    const [{ values, number }] = lines;
    if (values.length > 1) fail(number, `${key} is one value`);
    const v = expand(values[0], number);
    if (v === "" && otherwise === undefined) fail(number, `${key} is empty`);
    return [v, number];
  };

  const [signature, line] = value("Version", "Signature");
  if (signature.toLowerCase() !== "$typescriptos$")
    fail(line, `Signature is ${signature}: it isn't for TypeScriptOS`);
  const [needs, atNeeds] = value("Version", "Interface", "");
  if (atNeeds > 0 && !/^[1-9]\d{0,8}$/.test(needs))
    fail(atNeeds, "Interface isn't a number");
  if (atNeeds > 0 && Number(needs) > NEWEST) later.needs = Number(needs);
  const [abi, atAbi] = value("Version", "Abi", ...(atNeeds > 0 ? [""] : []));
  if (atNeeds > 0 && atAbi > 0)
    fail(Math.max(atAbi, atNeeds), "[Version] has both Abi and Interface");
  const inf: Inf = {
    class: value("Version", "Class", "")[0],
    provider: value("Version", "Provider", "")[0],
    abi: atNeeds > 0 ? null : abi,
    interface: atNeeds > 0 ? Number(needs) : null,
    drivers: [],
  };

  const bySection = new Map<string, InfDriver>();
  const driverOf = (section: string, n: number): InfDriver => {
    const had = bySection.get(section.toLowerCase());
    if (had !== undefined) return had;
    if (!sections.has(section.toLowerCase()))
      fail(n, `there's no section [${section}]`);
    const [name, atName] = value(section, "Driver");
    if (!/^[\w.+-]{1,64}$/.test(name)) fail(atName, "Driver isn't a name");
    if (inf.drivers.some((d) => d.name === name))
      fail(atName, `there's a driver ${name} already`);
    const [file, atFile] = value(section, "ServiceBinary");
    if (!isDriverFile(file))
      fail(atFile, "ServiceBinary isn't the name of a .sys file");
    const sdk = inf.interface !== null;
    const [module, atModule] = value(section, "Module", ...(sdk ? [""] : []));
    if (sdk) {
      if (atModule > 0) fail(atModule, "Module isn't for one with Interface");
      if (inf.drivers.some((d) => d.file.toLowerCase() === file.toLowerCase()))
        fail(atFile, `${file} has a driver already`);
    } else if (!/^[\w.@+-]+(\/[\w.@+-]+)*$/.test(module) || module.length > 200)
      fail(atModule, "Module isn't a module's ID");
    const [sum, atSum] = value(section, "Sha256", ...(sdk ? [] : [""]));
    if (atSum > 0 && !/^[0-9a-f]{64}$/i.test(sum))
      fail(atSum, "Sha256 isn't 64 hexadecimal digits");
    const [agent, atAgent] = value(section, "Agent", "");
    if (atAgent > 0 && sdk) fail(atAgent, "Agent isn't for one with Interface");
    if (atAgent > 0 && !/^[\w-]{1,32}$/.test(agent))
      fail(atAgent, "Agent isn't an agent's name");
    const firmware: string[] = [];
    for (const l of sections.get(section.toLowerCase()) ?? []) {
      if (l.key.toLowerCase() !== "firmware") continue;
      if (firmware.length > 0)
        fail(l.number, `[${section}] has Firmware already`);
      if (sdk) fail(l.number, "Firmware isn't for one with Interface");
      for (const v of l.values) {
        const file = expand(v, l.number);
        if (!isFirmwareFile(file))
          fail(l.number, "Firmware isn't names of files");
        firmware.push(file);
      }
      if (firmware.length > 16) fail(l.number, "more than 16 files");
    }
    const d: InfDriver = {
      name,
      file,
      module,
      interface: inf.interface,
      agent: atAgent > 0 ? agent : null,
      class: value(section, "Class", inf.class)[0],
      sha256: atSum > 0 ? sum.toLowerCase() : null,
      firmware,
      matches: [],
      models: [],
    };
    bySection.set(section.toLowerCase(), d);
    inf.drivers.push(d);
    return d;
  };

  let ids = 0;
  const seen = new Set<string>();
  for (const m of sections.get("manufacturer") ?? []) {
    const manufacturer = expand(m.key, m.number);
    const models = m.values[0];
    const lines = sections.get(models.toLowerCase());
    if (lines === undefined)
      return fail(m.number, `there's no section [${models}]`);
    if (seen.has(models.toLowerCase())) continue;
    seen.add(models.toLowerCase());
    for (const { key, values, number } of lines) {
      if (key === "" || values.length < 2)
        fail(number, "a model is NAME=SECTION, ID");
      const d = driverOf(values[0], number);
      const model: InfModel = {
        name: expand(key, number),
        manufacturer,
        ids: values.slice(1),
      };
      for (const id of model.ids) {
        if (++ids > MAX_IDS) fail(number, `more than ${MAX_IDS} IDs`);
        const match = matchOf(id);
        if (
          later.needs > 0 &&
          (match === null ||
            !("pci" in match || "usb" in match) ||
            (d.matches.length > 0 && "usb" in d.matches[0] !== "usb" in match))
        )
          continue;
        if (match === null)
          return fail(number, `${id || "nothing"} isn't a hardware ID`);
        if (inf.interface !== null) {
          if (!("pci" in match || "usb" in match))
            fail(number, `${id}: a driver with Interface is for PCI or USB`);
          if (d.matches.length && "usb" in d.matches[0] !== "usb" in match)
            fail(
              number,
              `${id}: a driver with Interface is for PCI or USB, not both`,
            );
        }
        d.matches.push(match);
      }
      d.models.push(model);
    }
  }
  if (later.needs > 0)
    inf.drivers = inf.drivers.filter((d) => d.matches.length > 0);
  if (inf.drivers.length === 0) fail(0, "it's for no device");
  return inf;
}
