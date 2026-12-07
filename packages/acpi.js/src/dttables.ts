// The data table compiler's tables: how each is made of subtables
// (ACPICA's compiler/dttable*.c, 20251212), and the compilation of a
// whole one (dtcompile.c).

import { AslError } from "./aslparse.js";
import type { AslWarning } from "./compile.js";
import {
  type Cursor,
  DtCompiler,
  DtFlag,
  type Field,
  Msg,
  Status,
  type Subtable,
  scanFields,
} from "./dtcompile.js";
import { INFO, type Info } from "./dtinfo.js";

/** A failure that ends the compilation: ACPICA's ACPI_FAILURE status, passed up. */
class Failed extends Error {
  constructor(readonly status: Status) {
    super("failed");
  }
}

/** Compiles a table's subtables, from the fields after its header. */
type Handler = (c: Tables, cursor: Cursor) => void;

/** What iasl knows of each table: its fields, where one list of them is all it is, or its handler's name. */
// prettier-ignore
const TABLES: Record<string, [string | null, string | null]> = {
  "AEST": [null, "Aest"],
  "AGDI": ["Agdi", null],
  "APMT": [null, "Apmt"],
  "ASF!": [null, "Asf"],
  "ASPT": [null, "Aspt"],
  "BDAT": ["Bdat", null],
  "BERT": ["Bert", null],
  "BGRT": ["Bgrt", null],
  "BOOT": ["Boot", null],
  "CCEL": ["Ccel", null],
  "CDAT": [null, null],
  "CEDT": [null, "Cedt"],
  "CPEP": [null, "Cpep"],
  "CSRT": [null, "Csrt"],
  "DBG2": ["Dbg2", "Dbg2"],
  "DBGP": ["Dbgp", null],
  "DMAR": [null, "Dmar"],
  "DRTM": [null, "Drtm"],
  "ECDT": ["Ecdt", null],
  "EINJ": [null, "Einj"],
  "ERDT": [null, "Erdt"],
  "ERST": [null, "Erst"],
  "FACP": [null, "Fadt"],
  "FPDT": [null, "Fpdt"],
  "GTDT": [null, "Gtdt"],
  "HEST": [null, "Hest"],
  "HMAT": [null, "Hmat"],
  "HPET": ["Hpet", null],
  "IORT": [null, "Iort"],
  "IOVT": ["Iovt", "Iovt"],
  "IVRS": [null, "Ivrs"],
  "KEYP": [null, "Keyp"],
  "LPIT": [null, "Lpit"],
  "APIC": [null, "Madt"],
  "MCFG": [null, "Mcfg"],
  "MCHI": ["Mchi", null],
  "MPAM": [null, "Mpam"],
  "MPST": ["Mpst", "Mpst"],
  "MRRM": [null, "Mrrm"],
  "MSCT": [null, "Msct"],
  "MSDM": [null, "Slic"],
  "NFIT": ["Nfit", "Nfit"],
  "NHLT": [null, null],
  "PCCT": ["Pcct", "Pcct"],
  "PDTT": ["Pdtt", "Pdtt"],
  "PHAT": [null, "Phat"],
  "PMTT": [null, "Pmtt"],
  "PPTT": [null, "Pptt"],
  "PRMT": [null, "Prmt"],
  "RASF": ["Rasf", null],
  "RAS2": ["Ras2", "Ras2"],
  "RGRT": [null, "Rgrt"],
  "RHCT": [null, "Rhct"],
  "RIMT": [null, "Rimt"],
  "RSDT": [null, "Rsdt"],
  "S3PT": [null, null],
  "SBST": ["Sbst", null],
  "SDEI": ["Sdei", null],
  "SDEV": ["Sdev", "Sdev"],
  "SLIC": [null, "Slic"],
  "SLIT": [null, "Slit"],
  "SPCR": ["Spcr", null],
  "SPMI": ["Spmi", null],
  "SRAT": [null, "Srat"],
  "STAO": [null, "Stao"],
  "SVKL": ["Svkl", "Svkl"],
  "SWFT": ["Swft", "Swft"],
  "TCPA": [null, "Tcpa"],
  "TDEL": ["Tdel", null],
  "TPM2": ["Tpm2", "Tpm2"],
  "UEFI": ["Uefi", "Uefi"],
  "VIOT": ["Viot", "Viot"],
  "WAET": ["Waet", null],
  "WDAT": [null, "Wdat"],
  "WDDT": ["Wddt", null],
  "WDRT": ["Wdrt", null],
  "WPBT": [null, "Wpbt"],
  "WSMT": ["Wsmt", null],
  "XENV": ["Xenv", null],
  "XSDT": [null, "Xsdt"],
};

/** The data table compiler, with the subtable patterns its handlers share. */
class Tables extends DtCompiler {
  /** A subtable of `info`'s fields (null where it's optional and isn't there), or the compilation fails. */
  need(cursor: Cursor, info: readonly Info[]): Subtable | null {
    const r = this.table(cursor, info);
    if (r.status !== Status.OK) throw new Failed(r.status);
    return r.sub;
  }

  /** `need`, added to the subtable on top of the stack. */
  add(cursor: Cursor, info: readonly Info[]): Subtable | null {
    const sub = this.need(cursor, info);
    if (sub !== null) this.insert(this.peek(), sub);
    return sub;
  }

  /** An error that ends the compilation (DtFatal, then a failure). */
  fatal(id: Msg, field: Field | null, extra: string | null): never {
    this.error(id, field, extra);
    throw new Failed(Status.ERROR);
  }

  /** One subtable of `first`'s fields, then as many of `rest`'s as there are (DtCompileTwoSubtables). */
  two(cursor: Cursor, first: readonly Info[], rest: readonly Info[]): void {
    this.add(cursor, first);
    const parent = this.peek();
    while (cursor.f !== null) {
      const sub = this.need(cursor, rest);
      if (sub !== null) this.insert(parent, sub);
    }
  }

  /**
   * Subtables each of a header and what its type says follows it, for as
   * long as there are fields: `body` gives a header's type's fields
   * (undefined: the type's unknown, an error) and adds what else follows.
   */
  typed(
    cursor: Cursor,
    header: readonly Info[],
    name: string,
    body: (header: Subtable) => readonly Info[] | undefined,
    after?: (header: Subtable, body: Subtable | null) => void,
  ): void {
    while (cursor.f !== null) {
      const start = cursor.f;
      const h = this.add(cursor, header);
      if (h === null) throw new Failed(Status.ERROR);
      this.push(h);
      const info = body(h);
      if (info === undefined) this.fatal(Msg.UNKNOWN_SUBTABLE, start, name);
      const b = this.add(cursor, info);
      after?.(h, b);
      this.pop();
    }
  }
}

const HANDLERS: Record<string, Handler> = {
  Cpep: (c, l) => c.two(l, INFO.Cpep, INFO.Cpep0),
  Einj: (c, l) => c.two(l, INFO.Einj, INFO.Einj0),
  Erst: (c, l) => c.two(l, INFO.Erst, INFO.Einj0),
  Mcfg: (c, l) => c.two(l, INFO.Mcfg, INFO.Mcfg0),
  Msct: (c, l) => c.two(l, INFO.Msct, INFO.Msct0),
  Wdat: (c, l) => c.two(l, INFO.Wdat, INFO.Wdat0),

  Fadt(c, l) {
    const root = c.peek();
    const dsdtField = l.f?.next ?? null;
    c.add(l, INFO.Fadt1);
    const revision = root.buf[8];
    const dsdt = c.read(root, 40, 4);
    if (revision === 1 && dsdt === 0) c.error(Msg.ZERO_VALUE, dsdtField, null);
    if (revision === 2) c.add(l, INFO.Fadt2);
    else if (revision > 2) {
      // The X_DSDT field, to say where it is if it's zero.
      let x = l.f;
      for (let i = 0; i < 11; i++) {
        x = x?.next ?? null;
        if (x === null) throw new Failed(Status.ERROR);
      }
      c.add(l, INFO.Fadt3);
      const xDsdt = c.read(root, 140, 4) + c.read(root, 144, 4);
      if (xDsdt === 0 && dsdt === 0) c.error(Msg.TWO_ZERO_VALUES, x, null);
      if (revision >= 5) c.add(l, INFO.Fadt5);
      if (revision >= 6) c.add(l, INFO.Fadt6);
    }
  },

  Rsdt(c, l) {
    const parent = c.peek();
    for (let f = l.f; f !== null; f = f.next) {
      const b = new Uint8Array(4);
      c.integer(b, 0, f, 4, DtFlag.NON_ZERO);
      c.insert(parent, c.create(b));
    }
  },

  Xsdt(c, l) {
    const parent = c.peek();
    for (let f = l.f; f !== null; f = f.next) {
      const b = new Uint8Array(8);
      c.integer(b, 0, f, 8, DtFlag.NON_ZERO);
      c.insert(parent, c.create(b));
    }
  },

  Uefi(c, l) {
    const sub = c.need(l, INFO.Uefi);
    if (sub === null) return;
    // The data's offset: just after the table's fixed part.
    c.write(sub, 16, 2, UEFI_SIZE);
    c.insert(c.peek(), sub);
    c.generic(l);
  },

  Slic(c, l) {
    while (l.f !== null) c.add(l, INFO.Slic);
  },

  Rgrt(c, l) {
    c.add(l, INFO.Rgrt);
    c.add(l, INFO.Rgrt0);
  },

  Mrrm: (c, l) => c.two(l, INFO.Mrrm, INFO.Mrrm0),
  Stao: (c, l) => c.two(l, INFO.Stao, INFO.StaoStr),
  Svkl: (c, l) => c.two(l, INFO.Svkl, INFO.Svkl0),

  Tpm2(c, l) {
    const root = c.peek();
    if (root.buf[8] === 3) {
      c.add(l, INFO.Tpm23);
      if (c.read(root, 48, 4) === TPM23_ACPI_START_METHOD)
        c.add(l, INFO.Tpm23a);
      return;
    }
    c.add(l, INFO.Tpm2);
    c.add(l, INFO.Tpm2a);
    const startMethod = c.read(root, 48, 4);
    if (startMethod === TPM2_COMMAND_BUFFER_WITH_ARM_SMC) c.add(l, INFO.Tpm211);
    else if (!TPM2_START_METHODS.includes(startMethod))
      throw new Failed(Status.ERROR);
  },

  Wpbt(c, l) {
    const root = c.peek();
    c.add(l, INFO.Wpbt);
    if (l.f === null) {
      c.write(root, 50, 2, 0);
      return;
    }
    const args = c.need(l, INFO.Wpbt0);
    if (args === null) return;
    c.write(root, 50, 2, args.totalLength);
    c.insert(root, args);
  },

  Ras2(c, l) {
    const root = c.peek();
    c.add(l, INFO.Ras2);
    let n = 0;
    for (; l.f !== null; n++) c.add(l, INFO.Ras2PccDesc);
    c.write(root, 38, 1, n);
  },

  Pdtt(c, l) {
    const root = c.peek();
    c.add(l, INFO.Pdtt);
    c.write(root, 40, 4, PDTT_SIZE);
    let n = 0;
    for (; l.f !== null; n++) c.add(l, INFO.Pdtt0);
    c.write(root, 36, 1, n);
  },

  Swft(c, l) {
    c.add(l, INFO.Swft);
    while (l.f !== null) {
      c.add(l, INFO.SwftFileHdr);
      c.add(l, INFO.SwftFileData);
    }
  },

  Tcpa(c, l) {
    const root = c.peek();
    c.add(l, INFO.TcpaHdr);
    const platformClass = c.read(root, 36, 2);
    if (platformClass === TCPA_CLIENT_TABLE) c.add(l, INFO.TcpaClient);
    else if (platformClass === TCPA_SERVER_TABLE) c.add(l, INFO.TcpaServer);
    else throw new Failed(Status.ERROR);
  },

  Lpit(c, l) {
    c.typed(l, INFO.LpitHdr, "LPIT", (h) =>
      c.read(h, 0, 4) === LPIT_TYPE_NATIVE_CSTATE ? INFO.Lpit0 : undefined,
    );
  },

  Fpdt(c, l) {
    c.typed(
      l,
      INFO.FpdtHdr,
      "FPDT",
      (h) => [INFO.Fpdt0, INFO.Fpdt1][c.read(h, 0, 2)],
    );
  },

  Slit(c, l) {
    const sub = c.add(l, INFO.Slit);
    if (sub === null) return;
    const parent = c.peek();
    const localities = c.read(sub, 0, 4);
    let count = 0;
    let last: Field | null = null;
    for (let f = l.f; f !== null; f = f.next) {
      const b = new Uint8Array(localities);
      c.buffer(b, 0, f.value, f, localities);
      count++;
      c.insert(parent, c.create(b));
      last = f;
    }
    if (count !== localities) {
      c.error(
        Msg.ENTRY_LIST,
        last,
        `Found ${count} entries, must match LocalityCount: ${localities}`,
      );
      throw new Failed(Status.ERROR);
    }
  },
};

// ACPICA's numbers (actbl*.h).
const UEFI_SIZE = 54;
const PDTT_SIZE = 44;
const FACS_RESERVED = 24;
const TPM23_ACPI_START_METHOD = 2;
const TPM2_COMMAND_BUFFER_WITH_ARM_SMC = 11;
/** The start methods a TPM2 table's compiled with nothing more: START_METHOD, MEMORY_MAPPED, COMMAND_BUFFER and COMMAND_BUFFER_WITH_START_METHOD. */
const TPM2_START_METHODS = [2, 6, 7, 8];
const TCPA_CLIENT_TABLE = 0;
const TCPA_SERVER_TABLE = 1;
const LPIT_TYPE_NATIVE_CSTATE = 0;
const RSDP_CHECKSUM = 8;
const RSDP_REVISION = 15;
const RSDP_EXTENDED_CHECKSUM = 12;

/** The tables compiled as a header and what follows it. */
function headed(c: Tables, l: Cursor, signature: string): void {
  const entry = TABLES[signature];
  if (entry === undefined) {
    c.generic(l);
    return;
  }
  const [info, handler] = entry;
  if (handler !== null) {
    const h = HANDLERS[handler];
    if (h === undefined) {
      throw new AslError(
        `Compiling a ${signature} table isn't supported yet`,
        l.f?.line ?? 0,
        0,
      );
    }
    h(c, l);
  } else if (info !== null) {
    if (l.f !== null) {
      c.add(l, INFO[info]);
      c.pop();
    }
  } else {
    // NHLT and CDAT: iasl's disassembler has them, its compiler doesn't.
    c.fatal(Msg.COMPILER_INTERNAL, l.f, "Missing table dispatch info");
  }
}

/** What compileDataTable needs of compile()'s options. */
export type DataTableOptions = {
  force?: boolean;
  creatorId?: string;
  creatorRevision?: number;
};

/**
 * Compiles a data table's source (iasl's, as its disassembler writes it)
 * to the table: its fields' values, its lengths and its checksum. Throws
 * an AslError for what iasl refuses. Its warnings go to `warnings`.
 */
export function compileDataTable(
  source: string,
  options: DataTableOptions,
  warnings: AslWarning[],
): Uint8Array {
  const fields = scanFields(source);
  for (let i = 0; i + 1 < fields.length; i++) fields[i].next = fields[i + 1];
  const c = new Tables(options.force === true);
  try {
    compileFields(c, fields[0] ?? null, options);
  } catch (e) {
    if (!(e instanceof Failed)) throw e;
    // What failed has said why, unless it's force that went past it.
    c.error(Msg.SYNTAX, null, "Could not compile input file");
    throw new AslError("Could not compile input file", 0, 0);
  } finally {
    warnings.push(...c.warnings);
  }
  return c.bytes();
}

function compileFields(
  c: Tables,
  first: Field | null,
  options: DataTableOptions,
): void {
  if (first === null) {
    c.error(
      Msg.SYNTAX,
      null,
      "Input file does not appear to be an ASL or data table source file",
    );
    throw new Failed(Status.ERROR);
  }
  const l: Cursor = { f: first };
  const signature = first.value;
  const sig4 = signature.slice(0, 4).padEnd(4, "\0");
  if (sig4 === "FACS") {
    const root = c.need(l, INFO.Facs);
    if (root === null) throw new Failed(Status.ERROR);
    c.root = root;
    c.insert(root, c.alloc(FACS_RESERVED));
    c.setTableLength();
    return;
  }
  if (signature.slice(0, 8) === "RSD PTR ") {
    const root = c.need(l, INFO.Rsdp1);
    if (root === null) throw new Failed(Status.ERROR);
    c.root = root;
    c.setChecksum(root, RSDP_CHECKSUM);
    if (root.buf[RSDP_REVISION] > 0) {
      const ext = c.need(l, INFO.Rsdp2);
      if (ext === null) throw new Failed(Status.ERROR);
      c.insert(root, ext);
      c.write(ext, 0, 4, root.length + ext.length);
      c.setChecksum(ext, RSDP_EXTENDED_CHECKSUM);
    }
    return;
  }
  if (sig4 === "S3PT") {
    const root = c.need(l, INFO.S3pt);
    if (root === null) throw new Failed(Status.ERROR);
    c.root = root;
    c.push(root);
    c.typed(
      l,
      INFO.S3ptHdr,
      "S3PT",
      (h) => [INFO.S3pt0, INFO.S3pt1][c.read(h, 0, 2)],
    );
    c.setTableLength();
    return;
  }
  if (first.name === "CDAT Table Length") {
    throw new AslError(
      "Compiling a CDAT table isn't supported yet",
      first.line,
      0,
    );
  }
  // The compiler's ID and revision are this compiler's, as iasl makes them its own.
  let f: Field | null = first;
  for (let i = 0; i < 7 && f !== null; i++) f = f.next;
  if (f !== null && f.next !== null) {
    f.value = (options.creatorId ?? "ACJS").slice(0, 4);
    f.next.value = (options.creatorRevision ?? 1).toString(16).toUpperCase();
  }
  const root = c.need(l, INFO.Header);
  if (root === null) throw new Failed(Status.ERROR);
  c.root = root;
  c.push(root);
  headed(c, l, sig4);
  c.setTableLength();
  c.setChecksum(root, 9);
}
