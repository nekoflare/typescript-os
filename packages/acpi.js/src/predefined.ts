// ACPI's predefined names: what each takes and gives back, and the
// layout of the packages it gives back, as ACPICA's table has them
// (acpredef.h, from which this table was generated), and iasl's checks of
// a reserved name's object (aslpredef.c, aslprepkg.c), which compile()
// makes.

import { type Pos, fail } from "./aslparse.js";

/**
 * Types, a letter each: Integer, String, Buffer, Package, Reference, and
 * N for nothing (a method that may return no value). An argument's type
 * is one of I, S, B, P or * (any).
 */
type Types = string;

/** How a package that's returned is laid out (ACPICA's ACPI_PTYPE*). */
type Layout =
  /** Elements of the first type and then of the second, so many of each. */
  | ["fixed", Types, number, Types, number]
  /** Any number of elements of one type. */
  | ["var", Types]
  /** Elements of these types first, then any number of the last. */
  | ["option", Types[], Types]
  /** Subpackages, each of so many of the first type and then of the second. */
  | ["packages", Types, number, Types, number]
  /** Subpackages, each with its count first and then (at least so many) elements of a type. */
  | ["counted", Types, number]
  /** The number of subpackages, then subpackages as "packages" has them. */
  | ["countedPackages", Types, number, Types, number]
  /** Subpackages, each with an element of each type. */
  | ["fixedPackages", Types[]]
  /** Subpackages of at least so many elements of a type. */
  | ["minPackages", Types, number]
  /** A revision (an Integer), then subpackages as "packages" has them. */
  | ["revisionPackages", Types, number, Types, number]
  /** Subpackages of so many elements of the first type, and then any of the second. */
  | ["optionalPackages", Types, number, Types]
  /** So many elements of the first type, then subpackages of at least so many (0: any) of the second. */
  | ["headedPackages", Types, number, Types, number]
  /** Pairs of a UUID (a Buffer) and a package. */
  | ["uuidPairs", Types, Types]
  /** _BIX's, which has a revision. */
  | ["bix"];

/**
 * Its arguments' types (a + after them: it may take more), what it
 * returns ("": nothing), and the layout of the package it returns.
 */
type Predefined = [string, Types, Layout?];

// prettier-ignore
const PREDEFINED: Record<string, Predefined> = {
  _AC0: ["", "I"],
  _AC1: ["", "I"],
  _AC2: ["", "I"],
  _AC3: ["", "I"],
  _AC4: ["", "I"],
  _AC5: ["", "I"],
  _AC6: ["", "I"],
  _AC7: ["", "I"],
  _AC8: ["", "I"],
  _AC9: ["", "I"],
  _ADR: ["", "I"],
  _AEI: ["", "B"],
  _AL0: ["", "P", ["var","R"]],
  _AL1: ["", "P", ["var","R"]],
  _AL2: ["", "P", ["var","R"]],
  _AL3: ["", "P", ["var","R"]],
  _AL4: ["", "P", ["var","R"]],
  _AL5: ["", "P", ["var","R"]],
  _AL6: ["", "P", ["var","R"]],
  _AL7: ["", "P", ["var","R"]],
  _AL8: ["", "P", ["var","R"]],
  _AL9: ["", "P", ["var","R"]],
  _ALC: ["", "I"],
  _ALI: ["", "I"],
  _ALP: ["", "I"],
  _ALR: ["", "P", ["packages","I",2,"",0]],
  _ALT: ["", "I"],
  _ART: ["", "P", ["revisionPackages","R",2,"I",11]],
  _BBN: ["", "I"],
  _BCL: ["", "P", ["var","I"]],
  _BCM: ["I", ""],
  _BCT: ["I", "I"],
  _BDN: ["", "I"],
  _BFS: ["I", ""],
  _BIF: ["", "P", ["fixed","I",9,"S",4]],
  _BIX: ["", "P", ["bix"]],
  _BLT: ["III", ""],
  _BMA: ["I", "I"],
  _BMC: ["I", ""],
  _BMD: ["", "P", ["fixed","I",5,"",0]],
  _BMS: ["I", "I"],
  _BPC: ["", "P", ["fixed","I",4,"",0]],
  _BPS: ["", "P", ["fixed","I",5,"",0]],
  _BPT: ["P", "I"],
  _BQC: ["", "I"],
  _BST: ["", "P", ["fixed","I",4,"",0]],
  _BTH: ["I", ""],
  _BTM: ["I", "I"],
  _BTP: ["I", ""],
  _CBA: ["", "I"],
  _CBR: ["", "P", ["fixed","I",3,"",0]],
  _CCA: ["", "I"],
  _CDM: ["", "I"],
  _CID: ["", "ISP", ["var","IS"]],
  _CLS: ["", "P", ["fixed","I",3,"",0]],
  _CPC: ["", "P", ["var","IBP"]],
  _CR3: ["", "I"],
  _CRS: ["", "B"],
  _CRT: ["", "I"],
  _CSD: ["", "P", ["counted","I",0]],
  _CST: ["", "P", ["countedPackages","B",1,"I",3]],
  _CWS: ["I", "I"],
  _DCK: ["I", "I"],
  _DCS: ["", "I"],
  _DDC: ["I", "IB"],
  _DDN: ["", "S"],
  _DEP: ["", "P", ["var","R"]],
  _DGS: ["", "I"],
  _DIS: ["", ""],
  _DLM: ["", "P", ["optionalPackages","R",1,"BR"]],
  _DMA: ["", "B"],
  _DOD: ["", "P", ["var","I"]],
  _DOS: ["I", ""],
  _DSC: ["", "I"],
  _DSD: ["", "P", ["uuidPairs","B","P"]],
  _DSM: ["BII*+", "NISBPR"],
  _DSS: ["I", ""],
  _DSW: ["III", ""],
  _DTI: ["I", ""],
  _EC_: ["", "I"],
  _EDL: ["", "P", ["var","R"]],
  _EJ0: ["I", ""],
  _EJ1: ["I", ""],
  _EJ2: ["I", ""],
  _EJ3: ["I", ""],
  _EJ4: ["I", ""],
  _EJD: ["", "S"],
  _ERR: ["ISI", "I"],
  _EVT: ["I", ""],
  _FDE: ["", "B"],
  _FDI: ["", "P", ["fixed","I",16,"",0]],
  _FDM: ["I", ""],
  _FIF: ["", "P", ["fixed","I",4,"",0]],
  _FIT: ["", "B"],
  _FIX: ["", "P", ["var","I"]],
  _FPS: ["", "P", ["revisionPackages","I",5,"",0]],
  _FSL: ["I", ""],
  _FST: ["", "P", ["fixed","I",3,"",0]],
  _GAI: ["", "I"],
  _GCP: ["", "I"],
  _GHL: ["", "I"],
  _GLK: ["", "I"],
  _GPD: ["", "I"],
  _GPE: ["", "I"],
  _GRT: ["", "B"],
  _GSB: ["", "I"],
  _GTF: ["", "B"],
  _GTM: ["", "B"],
  _GTS: ["I", ""],
  _GWS: ["I", "I"],
  _HID: ["", "IS"],
  _HMA: ["", "B"],
  _HOT: ["", "I"],
  _HPP: ["", "P", ["fixed","I",4,"",0]],
  _HPX: ["", "P", ["minPackages","I",5]],
  _VDM: ["", "I"],
  _HRV: ["", "I"],
  _IFT: ["", "I"],
  _INI: ["", ""],
  _IRC: ["", ""],
  _LCK: ["I", ""],
  _LID: ["", "I"],
  _LPD: ["", "P", ["revisionPackages","I",2,"",0]],
  _LPI: ["", "P", ["headedPackages","I",3,"ISB",10]],
  _LSI: ["", "P", ["fixed","I",3,"",0]],
  _LSR: ["II", "P", ["fixed","I",1,"B",1]],
  _LSW: ["IIB", "I"],
  _MAT: ["", "B"],
  _MBM: ["", "P", ["fixed","I",8,"",0]],
  _MLS: ["", "P", ["packages","S",1,"B",1]],
  _MSG: ["I", ""],
  _MSM: ["IIII", "I"],
  _MTL: ["", "I"],
  _NBS: ["", "B"],
  _NCH: ["", "B"],
  _NIC: ["", "B"],
  _NIG: ["", "B"],
  _NIH: ["B", "B"],
  _NTT: ["", "I"],
  _OFF: ["", ""],
  _ON_: ["", ""],
  _OS_: ["", "S"],
  _OSC: ["BIIB", "B"],
  _OST: ["IIB", ""],
  _PAI: ["I", "I"],
  _PCL: ["", "P", ["var","R"]],
  _PCT: ["", "P", ["fixed","B",2,"",0]],
  _PDC: ["B", ""],
  _PDL: ["", "I"],
  _PIC: ["I", ""],
  _PIF: ["", "P", ["fixed","I",3,"S",3]],
  _PLD: ["", "P", ["var","B"]],
  _PMC: ["", "P", ["fixed","I",11,"S",3]],
  _PMD: ["", "P", ["var","R"]],
  _PMM: ["", "I"],
  _PPC: ["", "I"],
  _PPE: ["", "I"],
  _PR0: ["", "P", ["var","R"]],
  _PR1: ["", "P", ["var","R"]],
  _PR2: ["", "P", ["var","R"]],
  _PR3: ["", "P", ["var","R"]],
  _PRE: ["", "P", ["var","R"]],
  _PRL: ["", "P", ["var","R"]],
  _PRR: ["", "P", ["fixed","R",1,"",0]],
  _PRS: ["", "B"],
  _PRT: ["", "P", ["fixedPackages",["I","I","IR","I"]]],
  _PRW: ["", "P", ["option",["IP","I"],"R"]],
  _PS0: ["", ""],
  _PS1: ["", ""],
  _PS2: ["", ""],
  _PS3: ["", ""],
  _PSC: ["", "I"],
  _PSD: ["", "P", ["counted","I",0]],
  _PSE: ["I", ""],
  _PSL: ["", "P", ["var","R"]],
  _PSR: ["", "I"],
  _PSS: ["", "P", ["packages","I",6,"",0]],
  _PSV: ["", "I"],
  _PSW: ["I", ""],
  _PTC: ["", "P", ["fixed","B",2,"",0]],
  _PTP: ["II", "I"],
  _PTS: ["I", ""],
  _PUR: ["", "P", ["fixed","I",2,"",0]],
  _PXM: ["", "I"],
  _RDI: ["", "P", ["headedPackages","I",1,"R",0]],
  _REG: ["II", ""],
  _REV: ["", "I"],
  _RMV: ["", "I"],
  _ROM: ["II", "B"],
  _RST: ["", ""],
  _RTV: ["", "I"],
  _S0_: ["", "P", ["var","I"]],
  _S1_: ["", "P", ["var","I"]],
  _S2_: ["", "P", ["var","I"]],
  _S3_: ["", "P", ["var","I"]],
  _S4_: ["", "P", ["var","I"]],
  _S5_: ["", "P", ["var","I"]],
  _S1D: ["", "I"],
  _S2D: ["", "I"],
  _S3D: ["", "I"],
  _S4D: ["", "I"],
  _S0W: ["", "I"],
  _S1W: ["", "I"],
  _S2W: ["", "I"],
  _S3W: ["", "I"],
  _S4W: ["", "I"],
  _SBA: ["", "P", ["fixed","I",4,"",0]],
  _SBI: ["", "P", ["fixed","I",1,"B",1]],
  _SBR: ["III", "P", ["fixed","I",2,"IB",1]],
  _SBS: ["", "I"],
  _SBT: ["III*", "P", ["fixed","I",2,"IB",1]],
  _SBW: ["IIII*", "P", ["fixed","IB",1,"",0]],
  _SCP: ["I+", ""],
  _SDD: ["B", ""],
  _SEG: ["", "I"],
  _SHL: ["I", "I"],
  _SLI: ["", "B"],
  _SPD: ["I", "I"],
  _SRS: ["B", ""],
  _SRT: ["B", "I"],
  _SRV: ["", "I"],
  _SST: ["I", ""],
  _STA: ["", "I"],
  _STM: ["BBB", ""],
  _STP: ["II", "I"],
  _STR: ["", "B"],
  _STV: ["II", "I"],
  _SUB: ["", "S"],
  _SUN: ["", "I"],
  _SWS: ["", "I"],
  _TC1: ["", "I"],
  _TC2: ["", "I"],
  _TDL: ["", "I"],
  _TFP: ["", "I"],
  _TIP: ["I", "I"],
  _TIV: ["I", "I"],
  _TMP: ["", "I"],
  _TPC: ["", "I"],
  _TPT: ["I", ""],
  _TRT: ["", "P", ["packages","R",2,"I",6]],
  _TSD: ["", "P", ["counted","I",5]],
  _TSN: ["", "R"],
  _TSP: ["", "I"],
  _TSS: ["", "P", ["packages","I",5,"",0]],
  _TST: ["", "I"],
  _TTS: ["I", ""],
  _TZD: ["", "P", ["var","R"]],
  _TZM: ["", "R"],
  _TZP: ["", "I"],
  _UID: ["", "IS"],
  _UPC: ["", "P", ["fixed","I",4,"",0]],
  _UPD: ["", "I"],
  _UPP: ["", "I"],
  _VPO: ["", "I"],
  _WAK: ["I", "NIP", ["fixed","I",2,"",0]],
  _WDG: ["", "B"],
  _WED: ["I", "ISB"],
  _WPC: ["", "I"],
  _WPP: ["", "I"],
};

/** What can be declared only at the root (iasl's AslGbl_SpecialNamedObjects). */
export const ROOT_ONLY = new Set([
  "_PTS",
  "_WAK",
  "_S0_",
  "_S1_",
  "_S2_",
  "_S3_",
  "_S4_",
  "_S5_",
  "_TTS",
]);

/** A NameSeg's predefined description, if it's one. */
export function predefined(seg: string): Predefined | null {
  return Object.hasOwn(PREDEFINED, seg) ? PREDEFINED[seg] : null;
}

/** Whether a NameSeg is a GPE's or an EC query's method (_Lxx, _Exx, _Wxx, _Qxx). */
export function isEventMethod(seg: string): boolean {
  return /^_[LEWQ][0-9A-Fa-f]{2}$/.test(seg);
}

/**
 * A value as iasl's checks see it: its kind (I, S, B or P, R for a name;
 * otherwise the operator's name, which isn't data), an integer's value,
 * and a package's length and initializers.
 */
export interface Element {
  kind: string;
  at: Pos;
  value?: number;
  length?: number;
  elements?: Element[];
  /** An Integer written as Zero, One or Ones. */
  keyword?: string;
}

const TYPE_NAMES: Record<string, string> = {
  I: "Integer",
  S: "String",
  B: "Buffer",
  P: "Package",
  R: "Reference",
};

function expected(types: Types): string {
  const names = [..."ISBPR"].filter((t) => types.includes(t));
  return names.length === 0
    ? "NONE"
    : names.map((t) => TYPE_NAMES[t]).join("/");
}

/** A Package's initializers in place of none, as iasl's tree has them. */
const DEFAULT_ARG = (at: Pos): Element => ({ kind: "DEFAULT_ARG", at });

/**
 * iasl's check of an object's type (ApCheckObjectType); false if it
 * isn't one of them and isn't failed (only with `force`, which doesn't
 * call this). A name in a package is a reference, resolved when it's
 * evaluated, and passes.
 */
function checkType(
  name: string,
  e: Element | undefined,
  types: Types,
  index: number | null,
): boolean {
  if (e === undefined) return false;
  if (e.kind === "R" && index !== null) return true;
  if (e.kind.length === 1 && types.includes(e.kind)) return true;
  const found = TYPE_NAMES[e.kind] ?? e.kind;
  return fail(
    e.at,
    `Invalid object type for reserved name (${name}: found ${found}${
      index === null ? "" : ` at index ${index}`
    }, ${expected(types)} required)`,
  );
}

function tooSmall(name: string, e: Element, count: number, min: number): never {
  return fail(
    e.at,
    `Invalid package length for reserved name (${name}: length ${count}, required minimum is ${min})`,
  );
}

function zeroLength(name: string, e: Element): never {
  return fail(
    e.at,
    `Invalid package length for reserved name (${name}: length is zero)`,
  );
}

/** A package's elements as iasl walks them: a declared length with no initializers has its placeholder. */
function elementsOf(p: Element): Element[] {
  const xs = p.elements ?? [];
  return xs.length === 0 && (p.length ?? 0) > 0 ? [DEFAULT_ARG(p.at)] : xs;
}

/** Elements of two groups of types (ApCheckPackageElements); null elements end it. */
function checkElements(
  name: string,
  xs: Element[],
  from: number,
  t1: Types,
  n1: number,
  t2: Types,
  n2: number,
): void {
  for (let i = 0; i < n1 + n2 && from + i < xs.length; i++)
    checkType(name, xs[from + i], i < n1 ? t1 : t2, i);
}

/**
 * The checks iasl makes of a value that a predefined name is, or that
 * its method returns: its type, and a package's layout (ApCheckPackage).
 */
/** Where iasl's remark of a reserved name's package longer than it needs goes (ApPackageTooLarge). */
export type TooLarge = (at: Pos, reason: string) => void;

function tooLarge(
  large: TooLarge | undefined,
  name: string,
  e: Element,
  count: number,
  want: number,
): void {
  large?.(
    e.at,
    `Invalid package length for reserved name (${name}: length is ${count}, only ${want} required)`,
  );
}

export function checkPredefined(
  seg: string,
  e: Element,
  large?: TooLarge,
): void {
  const p = predefined(seg);
  if (p === null) return;
  checkType(seg, e, p[1], null);
  const layout = p[2];
  if (e.kind !== "P" || layout === undefined) return;
  const count = e.length ?? 0;
  const xs = elementsOf(e);
  const kind = layout[0];
  if (count === 0) {
    if (
      ["fixed", "option", "countedPackages", "revisionPackages"].includes(kind)
    )
      zeroLength(seg, e);
    return;
  }
  switch (layout[0]) {
    case "bix": {
      // Written as a number, as iasl has it (ApCustomPackage: not Zero,
      // One or Ones, nor a name), before the length.
      const version = xs[0];
      if (version === undefined) return;
      if (version.kind !== "I" || version.keyword !== undefined)
        fail(
          version.at,
          `Invalid object type for reserved name (${seg}: found ${
            version.keyword ?? TYPE_NAMES[version.kind] ?? version.kind
          } at index 0, an Integer constant required)`,
        );
      const want = version.value === 0 ? 20 : 21;
      if (count < want) tooSmall(seg, e, count, want);
      if (count > want) tooLarge(large, seg, e, count, want);
      checkElements(seg, xs, 0, "I", 16, "S", 4);
      if (version.value !== 0) checkElements(seg, xs, 20, "I", 1, "", 0);
      return;
    }
    case "fixed": {
      const [, t1, n1, t2, n2] = layout;
      if (count < n1 + n2) tooSmall(seg, e, count, n1 + n2);
      if (count > n1 + n2) tooLarge(large, seg, e, count, n1 + n2);
      checkElements(seg, xs, 0, t1, n1, t2, n2);
      return;
    }
    case "var":
      for (let i = 0; i < count && i < xs.length; i++)
        checkType(seg, xs[i], layout[1], i);
      return;
    case "option": {
      const [, required, tail] = layout;
      if (count < required.length) tooSmall(seg, e, count, required.length);
      for (let i = 0; i < count && i < xs.length; i++)
        checkType(seg, xs[i], i < required.length ? required[i] : tail, i);
      return;
    }
    case "revisionPackages":
      checkType(seg, xs[0], "I", 0);
      checkPackages(seg, layout, xs.slice(1), 1, count - 1, large);
      return;
    case "countedPackages": {
      let n = count;
      if (checkType(seg, xs[0], "I", 0)) {
        const want = xs[0].value ?? 0;
        if (want >= count) tooSmall(seg, e, count, want);
        n = want;
      }
      checkPackages(seg, layout, xs.slice(1), 1, n, large);
      return;
    }
    case "uuidPairs":
      if (count & 1)
        fail(
          e.at,
          `Invalid package length for reserved name (${seg}: Package length, ${count}, must be even.)`,
        );
      for (let i = 0; i < count && i < xs.length; i++)
        checkType(seg, xs[i], i & 1 ? layout[2] : layout[1], i);
      return;
    case "headedPackages": {
      const [, t1, n1] = layout;
      if (count < n1 + 1) tooSmall(seg, e, count, n1 + 1);
      for (let i = 0; i < n1; i++) checkType(seg, xs[i], t1, i);
      checkPackages(seg, layout, xs.slice(n1), n1, count, large);
      return;
    }
    default:
      checkPackages(seg, layout, xs, 0, count, large);
  }
}

/** A package's subpackages (ApCheckPackageList). */
function checkPackages(
  seg: string,
  layout: Layout,
  xs: Element[],
  start: number,
  count: number,
  large: TooLarge | undefined,
): void {
  for (let i = 0; i < count && i < xs.length; i++) {
    const sub = xs[i];
    if (!checkType(seg, sub, "P", i + start) || sub.kind !== "P") continue;
    const n = sub.length ?? 0;
    const ys = elementsOf(sub);
    if (n === 0 && layout[0] !== "headedPackages") zeroLength(seg, sub);
    switch (layout[0]) {
      case "packages":
      case "countedPackages":
      case "revisionPackages": {
        const [, t1, n1, t2, n2] = layout;
        if (n < n1 + n2) tooSmall(seg, sub, n, n1 + n2);
        if (n > n1 + n2) {
          tooLarge(large, seg, sub, n, n1 + n2);
          break;
        }
        checkElements(seg, ys, 0, t1, n1, t2, n2);
        break;
      }
      case "optionalPackages": {
        const [, t1, n1, t2] = layout;
        if (n < n1) tooSmall(seg, sub, n, n1);
        checkElements(seg, ys, 0, t1, n1, t2, n - n1);
        break;
      }
      case "headedPackages": {
        const [, , , t2, min] = layout;
        // iasl says the minimum is 1, whatever it is.
        if (min !== 0 && n < min) tooSmall(seg, sub, n, 1);
        checkElements(seg, ys, 0, t2, min, "", 0);
        break;
      }
      case "fixedPackages": {
        const types = layout[1];
        if (n < types.length) tooSmall(seg, sub, n, types.length);
        if (n > types.length) {
          tooLarge(large, seg, sub, n, types.length);
          break;
        }
        for (let j = 0; j < types.length; j++)
          checkType(seg, ys[j], types[j], j);
        break;
      }
      case "minPackages": {
        const [, t1, min] = layout;
        if (n < min) tooSmall(seg, sub, n, min);
        checkElements(seg, ys, 0, t1, n, "", 0);
        break;
      }
      case "counted": {
        const [, t1, min] = layout;
        let m = n;
        if (checkType(seg, ys[0], "I", 0)) {
          const want = ys[0].value ?? 0;
          if (n < want) tooSmall(seg, sub, n, want);
          if (n > want) tooLarge(large, seg, sub, n, want);
          if (n < min) tooSmall(seg, sub, n, min);
          m = want;
        }
        checkElements(seg, ys, 1, t1, m - 1, "", 0);
        break;
      }
    }
  }
}

/**
 * iasl's checks of a _HID's or _CID's string (AnCheckId): a _CID's that
 * it isn't empty and doesn't start with an asterisk, a _HID's besides
 * that it's a PNP or ACPI ID.
 */
export function checkId(e: { v: string; at: Pos }, hid: boolean): void {
  const s = e.v;
  const bad = (reason: string, detail: string | null = s): never =>
    fail(e.at, detail === null ? reason : `${reason} (${detail})`);
  if (s.length === 0) bad("Invalid zero-length (null) string", null);
  if (s[0] === "*") bad("Invalid leading asterisk");
  if (!hid) return;
  if (!/^[A-Za-z0-9]*$/.test(s)) bad("String must be entirely alphanumeric");
  if (s.length < 7 || s.length > 8)
    bad("_HID string must be exactly 7 or 8 characters");
  let i = 0;
  if (s.length === 7) {
    for (; i < 3; i++)
      if (!/[A-Z]/.test(s[i]))
        bad("Non-hex letters must be upper case", s.slice(i));
  } else {
    for (; i < 4; i++)
      if (!/[A-Z0-9]/.test(s[i]))
        bad("_HID prefix must be all uppercase or decimal digits", s.slice(i));
  }
  for (; i < s.length; i++)
    if (!/[0-9A-Fa-f]/.test(s[i]))
      bad("_HID suffix must be all hex digits", s.slice(i));
}
