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
  Failed,
  type Subtable,
  scanFields,
} from "./dtcompile.js";
import { Dmt, INFO, type Info } from "./dtinfo.js";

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
    // One row's buffer for every row, as iasl's, so a row in error keeps
    // the row before's bytes (what force puts out). It's filled only by a
    // row of as many items as there are localities, and an item takes
    // 2 characters at least: a count no row could reach has no buffer.
    let longest = 0;
    for (let f = l.f; f !== null; f = f.next) {
      longest = Math.max(longest, f.value.length);
    }
    c.reserve(localities);
    const row = new Uint8Array(localities <= longest ? localities : 0);
    let count = 0;
    let last: Field | null = null;
    for (let f = l.f; f !== null; f = f.next) {
      c.buffer(row, 0, f.value, f, localities);
      count++;
      // The rows are what the table is only when there are as many of them
      // as localities; else it fails, below.
      if (row.length === localities) c.insert(parent, c.create(row));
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

Object.assign(HANDLERS, {
  Madt(c, l) {
    const root = c.peek();
    c.add(l, INFO.Madt);
    const revision = root.buf[8];
    c.typed(l, INFO.MadtHdr, "MADT", (h) => {
      const type = h.buf[0];
      if (type === MADT_GENERIC_INTERRUPT) {
        return revision > 6
          ? INFO.Madt11b
          : revision === 6
            ? INFO.Madt11a
            : INFO.Madt11;
      }
      if (type === MADT_GENERIC_REDISTRIBUTOR)
        return revision > 6 ? INFO.Madt14a : INFO.Madt14;
      if (type === MADT_GENERIC_TRANSLATOR)
        return revision > 6 ? INFO.Madt15a : INFO.Madt15;
      if (type <= MADT_PLIC) return INFO[`Madt${type}`];
      return type >= MADT_OEM_RESERVED ? INFO.Madt128 : undefined;
    });
  },

  Dmar(c, l) {
    const dmar = c.add(l, INFO.Dmar);
    if (dmar === null) return;
    c.push(dmar);
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.DmarHdr);
      if (header === null) return;
      c.push(header);
      const type = c.read(header, 0, 2);
      if (type > DMAR_SIDP) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "DMAR");
      const body = c.add(l, INFO[`Dmar${type}`]);
      if (body === null) return;
      if (type === DMAR_HARDWARE_AFFINITY || type === DMAR_NAMESPACE) {
        c.pop();
        continue;
      }
      c.push(body);
      // What the header's length leaves for device scopes, as a UINT32.
      // Where the fields run out first, iasl can go on forever; this fails.
      let scopes = (c.read(header, 2, 2) - body.length - header.length) >>> 0;
      while (scopes !== 0) {
        const scope = c.add(l, INFO.DmarScope);
        if (scope === null) return;
        c.push(scope);
        let path = (scope.buf[1] - scope.length) >>> 0;
        while (path !== 0) {
          const p = c.add(l, PCI_PATH);
          if (p === null) return;
          path = (path - p.length) >>> 0;
        }
        c.pop();
        scopes = (scopes - scope.buf[1]) >>> 0;
      }
      c.pop();
      c.pop();
    }
  },

  Dbg2(c, l) {
    const header = c.add(l, INFO.Dbg2);
    if (header === null) return;
    // The devices' offset: after the table's header and this one.
    c.write(header, 0, 4, ACPI_HEADER + DBG2_HEADER);
    let count = c.read(header, 4, 4);
    c.push(header);
    for (; l.f !== null && count !== 0; count--) {
      const device = c.add(l, INFO.Dbg2Device);
      if (device === null) return;
      c.push(device);
      let offset = DBG2_DEVICE;
      const registers = device.buf[3];
      c.write(device, 18, 2, offset);
      for (let i = 0; l.f !== null && i < registers; i++) {
        c.add(l, INFO.Dbg2Addr);
        offset += GAS;
      }
      c.write(device, 20, 2, offset);
      for (let i = 0; l.f !== null && i < registers; i++) {
        c.add(l, INFO.Dbg2Size);
        offset += 4;
      }
      c.write(device, 6, 2, offset);
      const name = c.add(l, INFO.Dbg2Name);
      const nameLength = name?.length ?? 0;
      c.write(device, 4, 2, nameLength);
      offset += nameLength;
      const r = c.table(l, INFO.Dbg2OemData);
      if (r.status !== Status.END_OF_TABLE) {
        if (r.status !== Status.OK) throw new Failed(r.status);
        c.write(device, 10, 2, 0);
        c.write(device, 8, 2, 0);
        if (r.sub !== null && r.sub.length !== 0) {
          c.write(device, 10, 2, offset);
          c.write(device, 8, 2, r.sub.length);
          c.insert(device, r.sub);
        }
      }
      c.pop();
    }
    c.pop();
  },

  Asf(c, l) {
    c.typed(
      l,
      INFO.AsfHdr,
      "ASF!",
      (h) =>
        [INFO.Asf0, INFO.Asf1, INFO.Asf2, INFO.Asf3, INFO.Asf4][
          h.buf[0] & 0x7f
        ],
      (h, body) => {
        if (body === null) return;
        const type = h.buf[0] & 0x7f;
        // The count's where it is in iasl's struct, which has the header before it.
        if (type === ASF_ADDRESS) {
          let left = c.read(body, ASF_DEVICES - ASF_HEADER, 1);
          while (left > 0) {
            const a = c.add(l, ASF_ADDRESSES);
            if (a === null) return;
            left = (left - a.length) >>> 0;
          }
        } else if (type === ASF_ALERT || type === ASF_CONTROL) {
          const n = c.read(
            body,
            (type === ASF_ALERT ? ASF_ALERTS : ASF_CONTROLS) - ASF_HEADER,
            1,
          );
          const info = type === ASF_ALERT ? INFO.Asf1a : INFO.Asf2a;
          for (let i = 0; i < n; i++) c.add(l, info);
        }
      },
    );
  },

  Aspt(c, l) {
    c.add(l, INFO.Aspt);
    c.typed(
      l,
      INFO.AsptHdr,
      "ASPT",
      (h) => [INFO.Aspt0, INFO.Aspt1, INFO.Aspt2][c.read(h, 0, 2)],
    );
  },

  Ivrs(c, l) {
    const main = c.add(l, INFO.Ivrs);
    if (main === null) return;
    c.push(main);
    while (l.f !== null) {
      const start = l.f;
      const t = new Uint8Array(1);
      c.integer(t, 0, l.f, 1, 0);
      const type = t[0];
      const info = IVRS_ENTRIES[type];
      if (info === undefined)
        c.fatal(Msg.UNKNOWN_SUBTABLE, start, "IVRS Device Entry");
      const sub = c.need(l, info);
      const parent = c.peek();
      if (sub === null) return;
      if (IVRS_BLOCKS.includes(type)) {
        c.insert(main, sub);
        c.push(sub);
        continue;
      }
      c.insert(parent, sub);
      if (type !== IVRS_TYPE_HID) continue;
      // _HID, then _CID: integers (EISA IDs) unless their first three are letters.
      for (const [integer, string] of [
        [INFO.IvrsHidInteger, INFO.IvrsHidString],
        [INFO.IvrsCidInteger, INFO.IvrsCidString],
      ]) {
        const isInteger = c.ivrsIdIsInteger(l.f);
        c.add(l, isInteger ? integer : string);
      }
      if (l.f === null) return;
      const u = new Uint8Array(1);
      c.integer(u, 0, l.f, 1, 0);
      if (u[0] === IVRS_UID_IS_INTEGER) c.add(l, INFO.IvrsUidInteger);
      else if (u[0] === IVRS_UID_IS_STRING) c.add(l, INFO.IvrsUidString);
      else if (u[0] !== IVRS_UID_NOT_PRESENT)
        c.fatal(Msg.UNKNOWN_FORMAT, start, "IVRS Device Entry");
    }
  },

  Csrt(c, l) {
    let parent = c.peek();
    while (l.f !== null) {
      const group = c.need(l, INFO.Csrt0);
      if (group === null) return;
      const length =
        (c.read(group, 0, 4) - c.read(group, 20, 4) - CSRT_GROUP) >>> 0;
      let descriptors = Math.floor(length / CSRT_DESCRIPTOR);
      c.insert(parent, group);
      c.push(group);
      parent = c.peek();
      c.add(l, INFO.Csrt1);
      for (; l.f !== null && descriptors !== 0; descriptors--) {
        const d = c.add(l, INFO.Csrt2);
        if (d === null) return;
        c.push(d);
        if (l.f !== null) c.add(l, INFO.Csrt2a);
        c.pop();
      }
      c.pop();
      parent = c.peek();
    }
  },

  Cedt(c, l) {
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.CedtHdr);
      if (header === null) return;
      c.push(header);
      const type = header.buf[0];
      let sub: Subtable | null = null;
      let added = false;
      if (type === CEDT_CHBS) sub = c.need(l, INFO.Cedt0);
      else if (type === CEDT_CFMWS || type === CEDT_CXIMS) {
        const cfmws = type === CEDT_CFMWS;
        sub = c.need(l, cfmws ? INFO.Cedt1 : INFO.Cedt2);
        if (sub === null) return;
        // The count's offset in iasl's struct, which has the 4-byte header before it.
        const n = c.read(
          sub,
          (cfmws ? CEDT_INTERLEAVE_WAYS : CEDT_NR_XORMAPS) - 4,
          1,
        );
        // 1 << n, as x86 shifts: by n's low 5 bits.
        let max = cfmws ? 2 ** (n & 31) : n;
        if (cfmws && max > 8) max = 1;
        if (!cfmws || max !== 1) {
          // Its targets, after it. iasl adds it again where none follows
          // it, which no table can have; it's added once here.
          c.insert(c.peek(), sub);
          added = true;
          c.push(sub);
          for (let i = 1; i < max; i++) {
            if (l.f !== null) c.add(l, cfmws ? INFO.Cedt1_te : INFO.Cedt2_te);
          }
          c.pop();
        }
      } else c.fatal(Msg.UNKNOWN_SUBTABLE, start, "CEDT");
      if (!added && sub !== null) c.insert(c.peek(), sub);
      c.pop();
    }
  },

  Apmt(c, l) {
    const root = c.peek();
    let length = ACPI_HEADER;
    while (l.f !== null) {
      const start = l.f;
      const node = c.need(l, INFO.ApmtNode);
      if (node === null) return;
      if (c.read(node, 0, 2) !== APMT_NODE)
        c.fatal(Msg.INVALID_LENGTH, start, "APMT");
      if (node.buf[3] >= APMT_NODE_TYPE_COUNT) {
        c.fatal(
          Msg.INVALID_TYPE,
          start,
          `Node Type : 0x${node.buf[3].toString(16).toUpperCase()}`,
        );
      }
      const id = c.read(node, 4, 4);
      for (let p = root.child; p !== null; p = p.peer) {
        if (c.read(p, 4, 4) === id) {
          c.fatal(
            Msg.DUPLICATE_ITEM,
            start,
            `Node Id : 0x${id.toString(16).toUpperCase()} existed`,
          );
        }
      }
      length += c.read(node, 0, 2);
      c.insert(root, node);
    }
    const declared = c.read(root, 4, 4);
    if (declared !== length) {
      c.fatal(
        Msg.INVALID_LENGTH,
        null,
        ` - APMT Length : ${declared} (expected: ${length})`,
      );
    }
  },

  Pcct(c, l) {
    c.add(l, INFO.Pcct);
    c.typed(l, INFO.PcctHdr, "PCCT", (h) =>
      h.buf[0] <= PCCT_HW_REG_COMM_SUBSPACE
        ? INFO[`Pcct${h.buf[0]}`]
        : undefined,
    );
  },

  Srat(c, l) {
    c.add(l, INFO.Srat);
    c.typed(l, INFO.SratHdr, "SRAT", (h) =>
      h.buf[0] <= SRAT_RINTC_AFFINITY ? INFO[`Srat${h.buf[0]}`] : undefined,
    );
  },

  Prmt(c, l) {
    const parent = c.peek();
    const header = c.add(l, INFO.PrmtHdr);
    if (header === null) return;
    const modules = c.read(header, PRMT_MODULE_INFO_COUNT, 4);
    for (let i = 0; i < modules; i++) {
      const module = c.need(l, INFO.PrmtModule);
      if (module === null) return;
      c.insert(parent, module);
      const handlers = c.read(module, PRMT_HANDLER_INFO_COUNT, 2);
      for (let j = 0; j < handlers; j++) {
        const h = c.need(l, INFO.PrmtHandler);
        if (h !== null) c.insert(parent, h);
      }
    }
  },

  Phat(c, l) {
    let offset = 0;
    while (l.f !== null) {
      const header = c.add(l, INFO.PhatHdr);
      if (header === null) return;
      offset += header.length;
      c.push(header);
      const type = c.read(header, 0, 2);
      let dataOffset: Field | null = null;
      let info: readonly Info[];
      if (type === PHAT_FW_VERSION_DATA) {
        info = INFO.Phat0;
        c.write(header, 2, 2, PHAT_VERSION_DATA);
      } else if (type === PHAT_FW_HEALTH_DATA) {
        // The device-specific data's offset, made what the device path
        // makes it: iasl rewrites the field's text before compiling it.
        dataOffset = l.f;
        for (let i = 0; i < 3; i++) dataOffset = dataOffset?.next ?? null;
        if (dataOffset === null || dataOffset.next === null)
          throw new Failed(Status.ERROR);
        const devicePath = dataOffset.next;
        offset = PHAT_HEALTH_DATA + devicePath.value.length * 2 + 2;
        if (scanHex(dataOffset.value) !== 0) {
          dataOffset.value = offset
            .toString(16)
            .toUpperCase()
            .slice(0, header.length - 1);
        }
        info = INFO.Phat1;
        c.write(header, 2, 2, PHAT_HEALTH_DATA);
      } else return c.fatal(Msg.UNKNOWN_SUBTABLE, l.f, "PHAT");
      const body = c.add(l, info);
      if (body === null) return;
      if (type === PHAT_FW_VERSION_DATA) {
        // The count's offset in iasl's struct, which has the header before it.
        let records = c.read(body, PHAT_ELEMENT_COUNT - PHAT_HEADER, 4);
        for (; records !== 0; records--) {
          const e = c.add(l, INFO.Phat0a);
          if (e === null) return;
          offset += e.length;
          c.write(header, 2, 2, c.read(header, 2, 2) + PHAT_VERSION_ELEMENT);
        }
      } else if (dataOffset !== null) {
        offset += body.length;
        const path = c.add(l, INFO.Phat1a);
        if (l.f === null) return;
        c.write(header, 2, 2, c.read(header, 2, 2) + (path?.length ?? 0));
        if (scanHex(dataOffset.value) !== 0) {
          const data = c.add(l, INFO.Phat1b);
          if (data !== null) {
            c.write(header, 2, 2, c.read(header, 2, 2) + data.length);
          }
        }
      }
      c.pop();
    }
  },

  Sdev(c, l) {
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.SdevHdr);
      if (header === null) return;
      c.push(header);
      c.write(header, 2, 2, SDEV_HEADER);
      const type = header.buf[0];
      if (type > SDEV_PCIE_ENDPOINT_DEVICE)
        c.fatal(Msg.UNKNOWN_SUBTABLE, start, "SDEV");
      c.add(l, type === SDEV_NAMESPACE_DEVICE ? INFO.Sdev0 : INFO.Sdev1);
      // The header's fields and the body's, as iasl's struct has them, from the header.
      const get = (at: number) => c.read(header, at, 2);
      const set = (at: number, v: number) => c.write(header, at, 2, v);
      if (type === SDEV_NAMESPACE_DEVICE) {
        set(SDEV_NS_DEVICE_ID_OFFSET, 0);
        let componentLength = 0;
        if (header.buf[1] & SDEV_SECURE_COMPONENTS_PRESENT) {
          c.add(l, INFO.Sdev0b);
          set(
            SDEV_NS_DEVICE_ID_OFFSET,
            get(SDEV_NS_DEVICE_ID_OFFSET) + SDEV_SECURE_COMPONENT,
          );
          const component = c.add(l, INFO.SdevSecCompHdr);
          if (component === null) return;
          const id = component.buf[0] === SDEV_ID_COMPONENT;
          if (!id && component.buf[0] !== SDEV_MEM_COMPONENT)
            throw new Failed(Status.ERROR);
          componentLength = id
            ? SDEV_ID_COMPONENT_SIZE
            : SDEV_MEM_COMPONENT_SIZE;
          set(
            SDEV_NS_DEVICE_ID_OFFSET,
            get(SDEV_NS_DEVICE_ID_OFFSET) + componentLength,
          );
          c.add(l, id ? INFO.SdevSecCompId : INFO.SdevSecCompMem);
          // The secure component's, after the namespace device's struct.
          set(SDEV_NAMESPACE, SDEV_NAMESPACE + SDEV_SECURE_COMPONENT);
          set(SDEV_NAMESPACE + 2, componentLength);
          componentLength += SDEV_SECURE_COMPONENT;
        }
        const name = c.add(l, INFO.Sdev0a);
        if (name !== null) {
          set(
            SDEV_NS_DEVICE_ID_OFFSET,
            get(SDEV_NS_DEVICE_ID_OFFSET) + SDEV_NAMESPACE,
          );
          set(SDEV_NS_DEVICE_ID_LENGTH, name.length);
          set(SDEV_NS_VENDOR_DATA_LENGTH, 0);
          set(SDEV_NS_VENDOR_DATA_OFFSET, 0);
          if (l.f !== null) {
            const vendor = c.add(l, INFO.Sdev1b);
            if (vendor !== null) {
              set(
                SDEV_NS_VENDOR_DATA_OFFSET,
                get(SDEV_NS_DEVICE_ID_OFFSET) + get(SDEV_NS_DEVICE_ID_LENGTH),
              );
              set(SDEV_NS_VENDOR_DATA_LENGTH, vendor.length);
              set(
                2,
                SDEV_NAMESPACE +
                  vendor.length +
                  get(SDEV_NS_DEVICE_ID_LENGTH) +
                  componentLength,
              );
            }
          }
        }
      } else {
        let entries = 0;
        for (; l.f !== null && l.f.name === "Device"; entries++)
          c.add(l, INFO.Sdev1a);
        set(SDEV_PCIE_PATH_OFFSET, SDEV_PCIE);
        set(SDEV_PCIE_PATH_LENGTH, entries * SDEV_PCIE_PATH);
        set(SDEV_PCIE_VENDOR_DATA_LENGTH, 0);
        set(SDEV_PCIE_VENDOR_DATA_OFFSET, 0);
        if (l.f !== null) {
          const vendor = c.add(l, INFO.Sdev1b);
          if (vendor !== null) {
            set(
              SDEV_PCIE_VENDOR_DATA_OFFSET,
              get(SDEV_PCIE_PATH_OFFSET) + get(SDEV_PCIE_PATH_LENGTH),
            );
            set(SDEV_PCIE_VENDOR_DATA_LENGTH, vendor.length);
          }
        }
        set(
          2,
          SDEV_PCIE +
            get(SDEV_PCIE_PATH_LENGTH) +
            get(SDEV_PCIE_VENDOR_DATA_LENGTH),
        );
      }
      c.pop();
    }
  },

  Hest(c, l) {
    const parent = c.peek();
    c.add(l, INFO.Hest);
    while (l.f !== null) {
      const start = l.f;
      const t = new Uint8Array(2);
      c.integer(t, 0, l.f, 2, 0);
      const type = t[0] | (t[1] << 8);
      const info = HEST_SOURCES[type];
      if (info === undefined) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "HEST");
      const source = c.need(l, info);
      if (source === null) return;
      c.insert(parent, source);
      const banksAt = HEST_BANK_COUNTS[type];
      let banks = banksAt === undefined ? 0 : source.buf[banksAt];
      for (; banks !== 0; banks--) {
        const b = c.need(l, INFO.HestBank);
        if (b !== null) c.insert(parent, b);
      }
    }
  },

  Hmat(c, l) {
    const parent = c.peek();
    c.add(l, INFO.Hmat);
    while (l.f !== null) {
      const start = l.f;
      const header = c.need(l, INFO.HmatHdr);
      if (header === null) return;
      c.insert(parent, header);
      // The structure's length: what it's compiled to, as iasl counts it.
      c.write(header, HMAT_LENGTH, 4, header.length);
      const grow = (n: number) =>
        c.write(header, HMAT_LENGTH, 4, c.read(header, HMAT_LENGTH, 4) + n);
      const type = c.read(header, 0, 2);
      if (type > HMAT_CACHE) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "HMAT");
      const body = c.need(l, INFO[`Hmat${type}`]);
      if (body === null) return;
      c.insert(parent, body);
      grow(body.length);
      // As many of `info`'s as there are, up to one that isn't.
      const list = (info: readonly Info[]) => {
        let n = 0;
        while (l.f !== null) {
          const s = c.need(l, info);
          if (s === null) break;
          c.insert(parent, s);
          grow(s.length);
          n++;
        }
        return n;
      };
      // Counts' offsets in iasl's structs, which have the header before them.
      if (type === HMAT_LOCALITY) {
        const initiators = list(INFO.Hmat1a);
        c.write(body, HMAT_INITIATOR_PDS - HMAT_STRUCTURE, 4, initiators);
        const targets = list(INFO.Hmat1b);
        c.write(body, HMAT_TARGET_PDS - HMAT_STRUCTURE, 4, targets);
        const entryStart = l.f;
        if (list(INFO.Hmat1c) !== initiators * targets)
          c.fatal(Msg.INVALID_EXPRESSION, entryStart, "HMAT");
      } else if (type === HMAT_CACHE) {
        c.write(
          body,
          HMAT_SMBIOS_HANDLES - HMAT_STRUCTURE,
          2,
          list(INFO.Hmat2a),
        );
      }
    }
  },

  Gtdt(c, l) {
    const root = c.peek();
    let body = c.need(l, INFO.Gtdt);
    if (root.buf[8] > 2) {
      if (body !== null) c.insert(c.peek(), body);
      body = c.need(l, INFO.GtdtEl2);
    }
    if (body !== null) c.insert(c.peek(), body);
    c.typed(
      l,
      INFO.GtdtHdr,
      "GTDT",
      (h) => (h.buf[0] <= GTDT_WATCHDOG ? INFO[`Gtdt${h.buf[0]}`] : undefined),
      (h, block) => {
        if (h.buf[0] !== GTDT_TIMER_BLOCK || block === null) return;
        // The timer count, in iasl's struct, which has the header before it.
        c.push(block);
        for (let n = c.read(h, GTDT_TIMER_COUNT, 4); n !== 0; n--) {
          const timer = c.need(l, INFO.Gtdt0a);
          if (timer === null) break;
          c.insert(block, timer);
        }
        c.pop();
      },
    );
  },

  Iovt(c, l) {
    const body = c.add(l, INFO.Iovt);
    if (body === null) return;
    c.push(body);
    // The count is the table's first field after its header.
    for (let i = 0; i < c.read(body, 0, 2); i++) {
      const iommu = c.add(l, INFO.Iovt0);
      if (iommu === null) break;
      c.push(iommu);
      for (let j = 0; j < c.read(iommu, IOVT_DEVICE_ENTRIES, 4); j++) {
        if (c.add(l, INFO.Iovtdev) === null) break;
      }
      c.pop();
    }
  },

  Viot(c, l) {
    const body = c.add(l, INFO.Viot);
    if (body === null) return;
    // NodeCount and NodeOffset, the first fields after the header.
    c.write(body, 2, 2, VIOT_TABLE);
    let nodes = 0;
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.ViotHeader);
      if (header === null) return;
      c.push(header);
      const type = header.buf[0];
      if (type < VIOT_PCI_RANGE || type > VIOT_VIRTIO_IOMMU_MMIO)
        c.fatal(Msg.UNKNOWN_SUBTABLE, start, "VIOT");
      c.add(l, INFO[`Viot${type}`]);
      c.pop();
      nodes++;
    }
    c.write(body, 0, 2, nodes);
  },

  Mpst(c, l) {
    const channel = c.add(l, INFO.Mpst);
    if (channel === null) return;
    c.push(channel);
    for (
      let n = c.read(channel, MPST_POWER_NODES, 2);
      l.f !== null && n !== 0;
      n--
    ) {
      const node = c.add(l, INFO.Mpst0);
      if (node === null) break;
      c.push(node);
      let states = c.read(node, MPST_POWER_STATES, 4);
      let components = c.read(node, MPST_COMPONENTS, 4);
      for (; l.f !== null && states !== 0; states--) c.add(l, INFO.Mpst0A);
      for (; l.f !== null && components !== 0; components--)
        c.add(l, INFO.Mpst0B);
      c.pop();
    }
    c.pop();
    const data = c.add(l, INFO.Mpst1);
    if (data === null) return;
    c.push(data);
    for (let n = c.read(data, 0, 2); l.f !== null && n !== 0; n--) {
      c.add(l, INFO.Mpst2);
    }
    c.pop();
  },

  Pmtt(c, l) {
    const parent = c.peek();
    const body = c.add(l, INFO.Pmtt);
    if (body === null) return;
    c.push(body);
    // What each is, read from its first field before it's compiled, as iasl does.
    while (l.f !== null) {
      const start = l.f;
      const t = new Uint8Array(2);
      c.integer(t, 0, l.f, 2, 0);
      const info = PMTT_TYPES[t[0] | (t[1] << 8)];
      if (info === undefined) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "PMTT");
      const sub = c.need(l, info);
      if (sub !== null) c.insert(parent, sub);
    }
  },

  Pptt(c, l) {
    const parent = c.peek();
    const revision = parent.buf[8];
    while (l.f !== null) {
      const start = l.f;
      const header = c.need(l, INFO.PpttHdr);
      if (header === null) return;
      c.insert(parent, header);
      // Its length, a byte: what's compiled of it, as iasl counts it.
      const grow = (n: number) => (header.buf[1] = (header.buf[1] + n) & 0xff);
      header.buf[1] = header.length & 0xff;
      const type = header.buf[0];
      let info: readonly Info[];
      if (type === PPTT_PROCESSOR) info = INFO.Pptt0;
      else if (type === PPTT_CACHE)
        info = revision < 3 ? INFO.Pptt1 : INFO.Pptt1a;
      else if (type === PPTT_ID) info = INFO.Pptt2;
      else return c.fatal(Msg.UNKNOWN_SUBTABLE, start, "PPTT");
      const body = c.need(l, info);
      if (body === null) continue;
      c.insert(parent, body);
      grow(body.length);
      if (type !== PPTT_PROCESSOR) continue;
      // NumberOfPrivResources, in iasl's struct, which has the header before it.
      const at = PPTT_PRIVATE_RESOURCES - SUBTABLE_HEADER;
      c.write(body, at, 4, 0);
      for (let n = 1; l.f !== null; n++) {
        const resource = c.need(l, INFO.Pptt0a);
        if (resource === null) break;
        c.insert(parent, resource);
        grow(resource.length);
        c.write(body, at, 4, n);
      }
    }
  },

  Nfit(c, l) {
    const body = c.add(l, INFO.Nfit);
    if (body === null) return;
    c.push(body);
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.NfitHdr);
      if (header === null) return;
      c.push(header);
      const type = c.read(header, 0, 2);
      if (type > NFIT_CAPABILITIES)
        c.fatal(Msg.UNKNOWN_SUBTABLE, start, "NFIT");
      const sub = c.add(l, INFO[`Nfit${type}`]);
      c.pop();
      if (sub === null) continue;
      // Lines and hints, counted into the structure's field (from its header).
      const list = (info: readonly Info[], size: number) => {
        let n = 0;
        c.push(sub);
        while (l.f !== null) {
          const x = c.need(l, info);
          if (x === null) {
            c.pop();
            break;
          }
          c.insert(c.peek(), x);
          n++;
        }
        c.write(header, NFIT_COUNT, size, n);
      };
      if (type === NFIT_INTERLEAVE) list(INFO.Nfit2a, 4);
      else if (type === NFIT_FLUSH_ADDRESS) list(INFO.Nfit6a, 2);
      else if (type === NFIT_SMBIOS && l.f !== null) {
        const data = c.need(l, INFO.Nfit3a);
        if (data !== null) c.insert(header, data);
      }
    }
  },

  Drtm(c, l) {
    c.add(l, INFO.Drtm);
    // Each list's count is its first field.
    const list = (head: readonly Info[], item: readonly Info[]) => {
      const sub = c.add(l, head);
      if (sub === null) return;
      c.push(sub);
      let n = 0;
      while (l.f !== null) {
        const x = c.need(l, item);
        if (x === null) break;
        c.insert(sub, x);
        n++;
      }
      c.write(sub, 0, 4, n);
      c.pop();
    };
    list(INFO.Drtm0, INFO.Drtm0a);
    list(INFO.Drtm1, INFO.Drtm1a);
    c.add(l, INFO.Drtm2);
  },

  Erdt(c, l) {
    c.add(l, INFO.Erdt);
    // Subtables other than RMDDs are an RMDD's, until the next.
    let rmdd: Subtable | null = null;
    let underRmdd = false;
    while (l.f !== null) {
      const start = l.f;
      const header = c.need(l, INFO.ErdtHdr);
      if (header === null) return;
      const type = c.read(header, 0, 2);
      if (type === ERDT_RMDD) {
        if (rmdd !== null && underRmdd) c.pop();
        underRmdd = false;
        rmdd = header;
      } else if (!underRmdd && rmdd !== null) {
        // iasl pushes its RMDD here even when there's been none, and crashes.
        c.push(rmdd);
        underRmdd = true;
      }
      c.insert(c.peek(), header);
      c.push(header);
      const info = ERDT_TYPES[type];
      if (info === undefined) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "ERDT");
      const body = c.add(l, info);
      // As many of `item`'s as there are, up to one that isn't.
      const list = (item: readonly Info[]) => {
        let n = 0;
        while (l.f !== null) {
          const x = c.need(l, item);
          if (x === null) break;
          c.insert(c.peek(), x);
          n++;
        }
        return n;
      };
      if (type === ERDT_CACD) list(INFO.ErdtCacdX2apic);
      else if (type === ERDT_DACD) {
        while (l.f !== null) {
          const scope = c.need(l, INFO.ErdtDacdScope);
          if (scope === null) break;
          c.push(scope);
          list(INFO.ErdtDacdPath);
          c.pop();
          c.insert(c.peek(), scope);
        }
      } else if (body !== null && (type === ERDT_MMRC || type === ERDT_IBRD)) {
        // The list's length, in iasl's struct, which has the header before it.
        const at =
          (type === ERDT_MMRC ? ERDT_MMRC_FACTORS : ERDT_IBRD_FACTORS) -
          ERDT_HEADER;
        const n = list(
          type === ERDT_MMRC
            ? INFO.ErdtMmrcCorrFactor
            : INFO.ErdtIbrdCorrFactor,
        );
        c.write(body, at, 4, n);
      }
      c.pop();
    }
    if (underRmdd) c.pop();
  },

  Rhct(c, l) {
    const root = c.peek();
    c.add(l, INFO.Rhct);
    // NodeCount and NodeOffset, through the table's header as iasl has them.
    c.write(root, RHCT_NODE_COUNT, 4, 0);
    c.write(root, RHCT_NODE_OFFSET, 4, RHCT_TABLE);
    let first = true;
    while (l.f !== null) {
      const start = l.f;
      const header = c.add(l, INFO.RhctNodeHdr);
      if (header === null) return;
      c.push(header);
      c.write(root, RHCT_NODE_COUNT, 4, c.read(root, RHCT_NODE_COUNT, 4) + 1);
      const type = c.read(header, 0, 2);
      const info = RHCT_TYPES[type];
      if (info === undefined) c.fatal(Msg.UNKNOWN_SUBTABLE, start, "RHCT");
      const body = c.add(l, info);
      if (first) {
        c.write(root, RHCT_NODE_OFFSET, 4, c.distance(root, header));
        first = false;
      }
      if (type === RHCT_ISA_STRING) c.add(l, INFO.RhctIsaPad);
      else if (type === RHCT_HART_INFO && body !== null) {
        c.write(body, 0, 2, 0);
        while (l.f !== null) {
          if (c.add(l, INFO.RhctHartInfo2) === null) break;
          c.write(body, 0, 2, c.read(body, 0, 2) + 1);
        }
      }
      c.pop();
    }
  },

  Mpam(c, l) {
    while (l.f !== null) {
      const start = l.f;
      const msc = c.add(l, INFO.Mpam0);
      if (msc === null) return;
      c.push(msc);
      // iasl doesn't go back to the MSC after a resource node: each next
      // one is put under the one before (the bytes come out the same).
      let parent = msc;
      let risLength = 0;
      for (let ris = 0; ris < c.read(msc, MPAM_RESOURCE_NODES, 4); ris++) {
        const node = c.need(l, INFO.Mpam1);
        if (node === null) break;
        c.insert(parent, node);
        c.push(node);
        parent = node;
        const info = MPAM_LOCATORS[node.buf[MPAM_LOCATOR_TYPE]];
        if (info === undefined)
          c.fatal(Msg.UNKNOWN_SUBTABLE, start, "Resource Locator Type");
        const locator = c.need(l, info);
        if (locator !== null) c.insert(parent, locator);
        const deps = c.need(l, INFO.Mpam1Deps);
        if (deps === null) break;
        c.insert(parent, deps);
        const count = c.read(deps, 0, 4);
        risLength += MPAM_RESOURCE_NODE + count * MPAM_FUNC_DEPS;
        for (let i = 0; i < count; i++) {
          const dep = c.need(l, INFO.Mpam2);
          if (dep !== null) c.insert(parent, dep);
        }
        c.pop();
      }
      // The MSC's length is what its nodes come to, as iasl counts them.
      c.write(msc, 0, 2, (MPAM_MSC_NODE + risLength) & 0xffff);
      c.pop();
    }
  },

  Iort(c, l) {
    const root = c.peek();
    const body = c.add(l, INFO.Iort);
    const revision = root.buf[8];
    if (revision === 1 || revision === 2 || revision === 4) {
      c.error(Msg.UNSUPPORTED, null, "IORT table revision");
      throw new Failed(Status.ERROR);
    }
    if (body === null) return;
    // NodeCount and NodeOffset, the table's first fields after its header.
    const count = IORT_NODE_COUNT - ACPI_HEADER;
    const offset = IORT_NODE_OFFSET - ACPI_HEADER;
    c.write(body, offset, 4, IORT_TABLE);
    // The padding before the nodes: its own fields, or generic ones up to the first node's.
    const pad = c.need(l, INFO.IortPad);
    let padding: number;
    if (pad !== null) {
      c.insert(root, pad);
      padding = pad.length;
    } else padding = c.generic(l, INFO.IortHdr[0][2]);
    c.write(body, offset, 4, c.read(body, offset, 4) + padding);
    let nodes = 0;
    while (l.f !== null) {
      const start = l.f;
      const node = c.need(l, revision === 0 ? INFO.IortHdr : INFO.IortHdr3);
      if (node === null) return;
      c.insert(root, node);
      let length = IORT_NODE_DATA;
      c.push(node);
      // What's compiled into the node, counted into its length.
      const add = (info: readonly Info[]) => {
        const sub = c.need(l, info);
        if (sub !== null) {
          c.insert(node, sub);
          length += sub.length;
        }
        return sub;
      };
      // As many of `info`'s as there are, up to one that isn't.
      const list = (info: readonly Info[], size?: number) => {
        let n = 0;
        while (l.f !== null) {
          const sub = c.need(l, info);
          if (sub === null) break;
          c.insert(node, sub);
          length += size ?? sub.length;
          n++;
        }
        return n;
      };
      switch (node.buf[0]) {
        case IORT_ITS_GROUP: {
          const group = add(INFO.Iort0);
          const n = list(INFO.Iort0a);
          if (group !== null) c.write(group, 0, 4, n);
          break;
        }
        case IORT_NAMED_COMPONENT: {
          add(INFO.Iort1);
          // Padding up to the ID mappings: its own fields, or zeros up to where they're said to be.
          if (add(INFO.Iort1a) === null) {
            const mappings = c.read(node, IORT_MAPPING_OFFSET, 4);
            if (length > mappings) throw new Failed(Status.ERROR);
            if (length < mappings) {
              c.insert(node, c.alloc(mappings - length));
              length = mappings;
            }
          }
          break;
        }
        case IORT_PCI_ROOT_COMPLEX:
          add(INFO.Iort2);
          break;
        case IORT_SMMU: {
          const smmu = add(INFO.Iort3);
          const set = (at: number, v: number) => {
            if (smmu !== null) c.write(smmu, at, 4, v);
          };
          set(IORT_SMMU_GLOBAL_OFFSET, length);
          add(INFO.Iort3a);
          set(IORT_SMMU_CONTEXT_OFFSET, length);
          set(IORT_SMMU_CONTEXT_COUNT, list(INFO.Iort3b));
          set(IORT_SMMU_PMU_OFFSET, length);
          set(IORT_SMMU_PMU_COUNT, list(INFO.Iort3c));
          break;
        }
        case IORT_SMMU_V3:
          add(INFO.Iort4);
          break;
        case IORT_PMCG:
          add(INFO.Iort5);
          break;
        case IORT_RMR: {
          const rmr = add(INFO.Iort6);
          if (rmr !== null) c.write(rmr, IORT_RMR_OFFSET, 4, length);
          const n = list(INFO.Iort6a, IORT_RMR_DESC);
          if (rmr !== null) c.write(rmr, IORT_RMR_COUNT, 4, n);
          break;
        }
        default:
          c.fatal(Msg.UNKNOWN_SUBTABLE, start, "IORT");
      }
      c.write(node, IORT_MAPPING_OFFSET, 4, length);
      const mappings = list(INFO.IortMap, IORT_ID_MAPPING);
      c.write(node, IORT_MAPPING_COUNT, 4, mappings);
      if (mappings === 0) c.write(node, IORT_MAPPING_OFFSET, 4, 0);
      c.pop();
      nodes++;
    }
    c.write(body, count, 4, nodes);
  },

  Rimt(c, l) {
    const root = c.peek();
    const body = c.add(l, INFO.Rimt);
    let nodes = 0;
    while (l.f !== null) {
      const start = l.f;
      const node = c.need(l, INFO.RimtNodeHdr);
      if (node === null) return;
      c.insert(root, node);
      let length = RIMT_NODE_DATA;
      c.push(node);
      const add = (info: readonly Info[]) => {
        const sub = c.need(l, info);
        if (sub !== null) {
          c.insert(node, sub);
          length += sub.length;
        }
        return sub;
      };
      // As many of `info`'s as there are, up to one that isn't.
      const list = (info: readonly Info[], size?: number) => {
        let n = 0;
        while (l.f !== null) {
          const sub = c.need(l, info);
          if (sub === null) break;
          c.insert(node, sub);
          length += size ?? sub.length;
          n++;
        }
        return n;
      };
      // The ID mappings, their offset and count where `at` says, in `sub`.
      const mappings = (sub: Subtable, at: number) => {
        c.write(sub, at, 2, length & 0xffff);
        const n = list(INFO.RimtIdMapping, RIMT_ID_MAPPING);
        c.write(sub, at + 2, 2, n & 0xffff);
        if (n === 0) c.write(sub, at, 2, 0);
      };
      switch (node.buf[0]) {
        case RIMT_IOMMU: {
          const iommu = add(INFO.RimtIommu);
          // iasl tries for the wires once for each one there's said to be,
          // but the first try takes all there are: one that takes none
          // changes nothing, nor do those after it.
          const wires =
            iommu === null ? 0 : c.read(iommu, RIMT_INTERRUPT_WIRES, 2);
          for (let i = 0; i < wires; i++) {
            if (list(INFO.RimtIommuWire) === 0) break;
          }
          break;
        }
        case RIMT_PCIE_ROOT_COMPLEX: {
          const rc = add(INFO.RimtPcieRc);
          if (rc !== null) mappings(rc, RIMT_RC_MAPPING_OFFSET);
          break;
        }
        case RIMT_PLATFORM_DEVICE: {
          const device = add(INFO.RimtPlatDev);
          if (device === null) break;
          // Padding up to the ID mappings: its own fields, or zeros up to where they're said to be.
          if (add(INFO.RimtPlatDevPad) === null) {
            const offset = c.read(device, 0, 2);
            if (length > offset) throw new Failed(Status.ERROR);
            if (length < offset) {
              c.insert(node, c.alloc((offset - length) & 0xffff));
              length = offset;
            }
          }
          mappings(device, 0);
          break;
        }
        default:
          c.fatal(Msg.UNKNOWN_SUBTABLE, start, "RIMT");
      }
      c.pop();
      nodes++;
    }
    // NumNodes, the table's first field after its header.
    if (body !== null) c.write(body, 0, 4, nodes);
  },

  Aest(c, l) {
    const revision = c.peek().buf[8];
    // What's compiled next: iasl keeps the last one it chose where a
    // revision it doesn't know chooses none.
    let info: readonly Info[] = INFO.AestHdr;
    // iasl's errors here are printed, not reported: the compilation just fails.
    const fail = (): never => {
      throw new Failed(Status.ERROR);
    };
    while (l.f !== null) {
      const header = c.add(l, INFO.AestHdr);
      if (header === null) return;
      c.push(header);
      let offset = AEST_HEADER;
      const set = (at: number, v: number) => c.write(header, at, 4, v);
      set(AEST_SPECIFIC_OFFSET, offset);
      const type = header.buf[0];
      if (type === AEST_VENDOR_ERROR_NODE) {
        if (revision === 1) info = INFO.AestVendorError;
        else if (revision === 2) info = INFO.AestVendorV2Error;
        else fail();
      } else info = AEST_NODES[type] ?? fail();
      const body = c.add(l, info);
      if (body !== null) offset += body.length;
      set(AEST_INTERFACE_OFFSET, offset);
      if (type === AEST_PROCESSOR_ERROR_NODE && body !== null) {
        const resource = body.buf[AEST_RESOURCE_TYPE];
        if (resource === AEST_CACHE_RESOURCE) info = INFO.AestCacheRsrc;
        else if (resource === AEST_TLB_RESOURCE) info = INFO.AestTlbRsrc;
        else fail();
        const r = c.add(l, info);
        if (r !== null) offset += r.length;
        set(AEST_INTERFACE_OFFSET, offset);
      }
      if (revision === 1) info = INFO.AestXface;
      else if (revision === 2) {
        const xface = c.add(l, INFO.AestXfaceHeader);
        if (xface !== null) offset += xface.length;
        const format = xface?.buf[AEST_GROUP_FORMAT];
        if (format === undefined || format > AEST_GROUP_FORMAT_64K) {
          throw new Failed(Status.ERROR);
        }
        info = [INFO.AestXface4k, INFO.AestXface16k, INFO.AestXface64k][format];
      }
      const xface = c.add(l, info);
      set(AEST_INTERRUPT_OFFSET, 0);
      const interrupts = c.read(header, AEST_INTERRUPT_COUNT, 4);
      if (interrupts !== 0) {
        if (xface !== null) offset += xface.length;
        set(AEST_INTERRUPT_OFFSET, offset);
      }
      for (let i = 0; i < interrupts; i++) {
        if (revision === 1) info = INFO.AestXrupt;
        else if (revision === 2) info = INFO.AestXruptV2;
        else fail();
        c.add(l, info);
      }
      c.pop();
    }
  },
} satisfies Record<string, Handler>);

/** A CDAT's structures (DtCompileCdat). */
function compileCdat(c: Tables, l: Cursor): void {
  // What's compiled after a header: iasl keeps the last it chose where
  // it doesn't know the type, and fails where it hasn't chosen one yet.
  let info: readonly Info[] | null = null;
  while (l.f !== null) {
    const start = l.f;
    const header = c.add(l, INFO.CdatHeader);
    if (header === null) return;
    c.push(header);
    const type = header.buf[0];
    if (type <= CDAT_SSLBIS) info = INFO[`Cdat${type}`];
    else c.error(Msg.UNKNOWN_SUBTABLE, start, "CDAT");
    if (info === null) throw new Failed(Status.ERROR);
    c.add(l, info);
    if (type === CDAT_SSLBIS) {
      while (l.f !== null && l.f.name.toLowerCase() === "port x id") {
        c.add(l, INFO.CdatEntries);
      }
    }
    c.pop();
  }
}

/** A number as sscanf's %X reads it: hex digits after blanks and an optional 0x; 0 if there are none. */
function scanHex(s: string): number {
  const m = /^\s*(?:0[xX])?([0-9A-Fa-f]+)/.exec(s);
  return m === null ? 0 : parseInt(m[1].slice(-8), 16);
}

// ACPICA's numbers (actbl*.h).
const ACPI_HEADER = 36;
const GAS = 12;
const MADT_GENERIC_INTERRUPT = 11;
const MADT_GENERIC_REDISTRIBUTOR = 14;
const MADT_GENERIC_TRANSLATOR = 15;
const MADT_PLIC = 27;
const MADT_OEM_RESERVED = 128;
const DMAR_HARDWARE_AFFINITY = 3;
const DMAR_NAMESPACE = 4;
const DMAR_SIDP = 6;
/** A device scope's PCI path entries (dttable1.c's own description of them). */
const PCI_PATH: readonly Info[] = [[Dmt.PCI_PATH, 0, "PCI Path", 0]];
const DBG2_HEADER = 8;
const DBG2_DEVICE = 22;
const ASF_HEADER = 4;
const ASF_ALERT = 1;
const ASF_CONTROL = 2;
const ASF_ADDRESS = 4;
/** Where ACPI_ASF_ALERT's Alerts, ACPI_ASF_REMOTE's Controls and ACPI_ASF_ADDRESS's Devices are. */
const ASF_ALERTS = 6;
const ASF_CONTROLS = 4;
const ASF_DEVICES = 5;
/** An ASF address record's addresses (dttable1.c's own description of them). */
const ASF_ADDRESSES: readonly Info[] = [[Dmt.BUFFER, 0, "Addresses", 0]];
const IVRS_TYPE_HID = 240;
const IVRS_UID_NOT_PRESENT = 0;
const IVRS_UID_IS_INTEGER = 1;
const IVRS_UID_IS_STRING = 2;
/** IVRS's hardware definition blocks and memory definitions: HARDWARE1, 2 and 3, MEMORY1, 2 and 3. */
const IVRS_BLOCKS = [16, 17, 64, 32, 33, 34];
/** Each IVRS entry type's fields. */
const IVRS_ENTRIES: Record<number, readonly Info[]> = {
  16: INFO.IvrsHware1,
  17: INFO.IvrsHware23,
  64: INFO.IvrsHware23,
  32: INFO.IvrsMemory,
  33: INFO.IvrsMemory,
  34: INFO.IvrsMemory,
  0: INFO.Ivrs4,
  1: INFO.Ivrs4,
  2: INFO.Ivrs4,
  3: INFO.Ivrs4,
  4: INFO.Ivrs4,
  66: INFO.Ivrs8a,
  67: INFO.Ivrs8a,
  70: INFO.Ivrs8b,
  71: INFO.Ivrs8b,
  72: INFO.Ivrs8c,
  240: INFO.IvrsHid,
};
const CSRT_GROUP = 24;
const CSRT_DESCRIPTOR = 12;
const CEDT_CHBS = 0;
const CEDT_CFMWS = 1;
const CEDT_CXIMS = 2;
/** Where ACPI_CEDT_CFMWS's InterleaveWays and ACPI_CEDT_CXIMS's NrXormaps are. */
const CEDT_INTERLEAVE_WAYS = 24;
const CEDT_NR_XORMAPS = 7;
const APMT_NODE = 56;
/** ACPI_TABLE_IORT's NodeCount and NodeOffset, and its size. */
const IORT_NODE_COUNT = 36;
const IORT_NODE_OFFSET = 40;
const IORT_TABLE = 48;
/** Where ACPI_IORT_NODE's MappingCount, MappingOffset and NodeData are. */
const IORT_MAPPING_COUNT = 8;
const IORT_MAPPING_OFFSET = 12;
const IORT_NODE_DATA = 16;
const IORT_ITS_GROUP = 0;
const IORT_NAMED_COMPONENT = 1;
const IORT_PCI_ROOT_COMPLEX = 2;
const IORT_SMMU = 3;
const IORT_SMMU_V3 = 4;
const IORT_PMCG = 5;
const IORT_RMR = 6;
/** ACPI_IORT_SMMU's interrupts' offsets and counts. */
const IORT_SMMU_GLOBAL_OFFSET = 24;
const IORT_SMMU_CONTEXT_COUNT = 28;
const IORT_SMMU_CONTEXT_OFFSET = 32;
const IORT_SMMU_PMU_COUNT = 36;
const IORT_SMMU_PMU_OFFSET = 40;
/** ACPI_IORT_RMR's RmrCount and RmrOffset. */
const IORT_RMR_COUNT = 4;
const IORT_RMR_OFFSET = 8;
const IORT_RMR_DESC = 20;
const IORT_ID_MAPPING = 20;
const RIMT_IOMMU = 0;
const RIMT_PCIE_ROOT_COMPLEX = 1;
const RIMT_PLATFORM_DEVICE = 2;
/** Where ACPI_RIMT_NODE's NodeData, ACPI_RIMT_IOMMU's NumInterruptWires and ACPI_RIMT_PCIE_RC's IdMappingOffset are. */
const RIMT_NODE_DATA = 8;
const RIMT_INTERRUPT_WIRES = 28;
const RIMT_RC_MAPPING_OFFSET = 8;
const RIMT_ID_MAPPING = 20;
const AEST_HEADER = 44;
/** Where ACPI_AEST_HEADER's offsets and its interrupt count are. */
const AEST_SPECIFIC_OFFSET = 4;
const AEST_INTERFACE_OFFSET = 8;
const AEST_INTERRUPT_OFFSET = 12;
const AEST_INTERRUPT_COUNT = 16;
const AEST_PROCESSOR_ERROR_NODE = 0;
const AEST_VENDOR_ERROR_NODE = 3;
/** Each AEST error node type's fields, but the vendor's, which its revision chooses. */
const AEST_NODES: Record<number, readonly Info[]> = {
  0: INFO.AestProcError,
  1: INFO.AestMemError,
  2: INFO.AestSmmuError,
  4: INFO.AestGicError,
  5: INFO.AestPCIeError,
  6: INFO.AestProxyError,
};
/** Where ACPI_AEST_PROCESSOR's ResourceType and ACPI_AEST_NODE_INTERFACE_HEADER's GroupFormat are. */
const AEST_RESOURCE_TYPE = 4;
const AEST_CACHE_RESOURCE = 0;
const AEST_TLB_RESOURCE = 1;
const AEST_GROUP_FORMAT = 1;
const AEST_GROUP_FORMAT_64K = 2;
/** Where ACPI_TABLE_CDAT's Checksum is. */
const CDAT_CHECKSUM = 5;
const CDAT_SSLBIS = 5;
const ERDT_RMDD = 0;
const ERDT_CACD = 1;
const ERDT_DACD = 2;
const ERDT_MMRC = 4;
const ERDT_IBRD = 8;
const ERDT_HEADER = 4;
/** Where ACPI_ERDT_MMRC's and ACPI_ERDT_IBRD's CorrFactorListLen are. */
const ERDT_MMRC_FACTORS = 52;
const ERDT_IBRD_FACTORS = 60;
/** Each ERDT subtable type's fields. */
const ERDT_TYPES: Record<number, readonly Info[]> = {
  0: INFO.ErdtRmdd,
  1: INFO.ErdtCacd,
  2: INFO.ErdtDacd,
  3: INFO.ErdtCmrc,
  4: INFO.ErdtMmrc,
  5: INFO.ErdtMarc,
  6: INFO.ErdtCarc,
  7: INFO.ErdtCmrd,
  8: INFO.ErdtIbrd,
  9: INFO.ErdtIbad,
  10: INFO.ErdtCard,
};
const RHCT_ISA_STRING = 0;
const RHCT_HART_INFO = 0xffff;
/** Each RHCT node type's fields. */
const RHCT_TYPES: Record<number, readonly Info[]> = {
  0: INFO.RhctIsa1,
  1: INFO.RhctCmo1,
  2: INFO.RhctMmu1,
  0xffff: INFO.RhctHartInfo1,
};
/** Where ACPI_TABLE_RHCT's NodeCount and NodeOffset are, and its size. */
const RHCT_NODE_COUNT = 48;
const RHCT_NODE_OFFSET = 52;
const RHCT_TABLE = 56;
/** Where ACPI_MPAM_MSC_NODE's NumResourceNodes and ACPI_MPAM_RESOURCE_NODE's LocatorType are. */
const MPAM_RESOURCE_NODES = 68;
const MPAM_LOCATOR_TYPE = 7;
const MPAM_MSC_NODE = 72;
const MPAM_RESOURCE_NODE = 24;
const MPAM_FUNC_DEPS = 8;
/**
 * Each MPAM resource locator type's fields. The unknown type (0xFF,
 * Mpam1G's) isn't one: iasl's case for it has no break, and falls into
 * the error for a type it doesn't know.
 */
const MPAM_LOCATORS: Record<number, readonly Info[]> = {
  0: INFO.Mpam1A,
  1: INFO.Mpam1B,
  2: INFO.Mpam1C,
  3: INFO.Mpam1D,
  4: INFO.Mpam1E,
  5: INFO.Mpam1F,
};
const GTDT_TIMER_BLOCK = 0;
const GTDT_WATCHDOG = 1;
/** Where ACPI_GTDT_TIMER_BLOCK's TimerCount is. */
const GTDT_TIMER_COUNT = 12;
/** Where ACPI_IOVT_IOMMU's DeviceEntryNum is. */
const IOVT_DEVICE_ENTRIES = 56;
const VIOT_PCI_RANGE = 1;
const VIOT_VIRTIO_IOMMU_MMIO = 4;
const VIOT_TABLE = 48;
/** Where ACPI_MPST_CHANNEL's PowerNodeCount and ACPI_MPST_POWER_NODE's counts are. */
const MPST_POWER_NODES = 4;
const MPST_POWER_STATES = 24;
const MPST_COMPONENTS = 28;
/** Each PMTT memory device type's fields. */
const PMTT_TYPES: Record<number, readonly Info[]> = {
  0: INFO.Pmtt0,
  1: INFO.Pmtt1,
  2: INFO.Pmtt2,
  0xff: INFO.PmttVendor,
};
const PPTT_PROCESSOR = 0;
const PPTT_CACHE = 1;
const PPTT_ID = 2;
/** Where ACPI_PPTT_PROCESSOR's NumberOfPrivResources is. */
const PPTT_PRIVATE_RESOURCES = 16;
const SUBTABLE_HEADER = 2;
const NFIT_INTERLEAVE = 2;
const NFIT_SMBIOS = 3;
const NFIT_FLUSH_ADDRESS = 6;
const NFIT_CAPABILITIES = 7;
/** Where ACPI_NFIT_INTERLEAVE's LineCount and ACPI_NFIT_FLUSH_ADDRESS's HintCount are. */
const NFIT_COUNT = 8;
const PCCT_HW_REG_COMM_SUBSPACE = 5;
const SRAT_RINTC_AFFINITY = 7;
/** Where ACPI_TABLE_PRMT_HEADER's ModuleInfoCount and ACPI_PRMT_MODULE_INFO's HandlerInfoCount are. */
const PRMT_MODULE_INFO_COUNT = 20;
const PRMT_HANDLER_INFO_COUNT = 24;
const PHAT_FW_VERSION_DATA = 0;
const PHAT_FW_HEALTH_DATA = 1;
const PHAT_HEADER = 5;
const PHAT_VERSION_DATA = 12;
const PHAT_HEALTH_DATA = 28;
const PHAT_VERSION_ELEMENT = 28;
/** Where ACPI_PHAT_VERSION_DATA's ElementCount is. */
const PHAT_ELEMENT_COUNT = 8;
const SDEV_NAMESPACE_DEVICE = 0;
const SDEV_PCIE_ENDPOINT_DEVICE = 1;
const SDEV_SECURE_COMPONENTS_PRESENT = 2;
const SDEV_ID_COMPONENT = 0;
const SDEV_MEM_COMPONENT = 1;
const SDEV_HEADER = 4;
const SDEV_NAMESPACE = 12;
const SDEV_SECURE_COMPONENT = 4;
const SDEV_ID_COMPONENT_SIZE = 19;
const SDEV_MEM_COMPONENT_SIZE = 24;
const SDEV_PCIE = 16;
const SDEV_PCIE_PATH = 2;
// Fields of ACPI_SDEV_NAMESPACE and ACPI_SDEV_PCIE, which start with the header.
const SDEV_NS_DEVICE_ID_OFFSET = 4;
const SDEV_NS_DEVICE_ID_LENGTH = 6;
const SDEV_NS_VENDOR_DATA_OFFSET = 8;
const SDEV_NS_VENDOR_DATA_LENGTH = 10;
const SDEV_PCIE_PATH_OFFSET = 8;
const SDEV_PCIE_PATH_LENGTH = 10;
const SDEV_PCIE_VENDOR_DATA_OFFSET = 12;
const SDEV_PCIE_VENDOR_DATA_LENGTH = 14;
/** Each HEST error source type's fields. */
const HEST_SOURCES: Record<number, readonly Info[]> = {
  0: INFO.Hest0,
  1: INFO.Hest1,
  2: INFO.Hest2,
  6: INFO.Hest6,
  7: INFO.Hest7,
  8: INFO.Hest8,
  9: INFO.Hest9,
  10: INFO.Hest10,
  11: INFO.Hest11,
};
/** Where the machine check sources (IA32_CHECK, CORRECTED_CHECK, DEFERRED_CHECK) count their banks. */
const HEST_BANK_COUNTS: Record<number, number> = { 0: 32, 1: 44, 11: 44 };
const HMAT_LOCALITY = 1;
const HMAT_CACHE = 2;
const HMAT_STRUCTURE = 8;
/** Where ACPI_HMAT_STRUCTURE's Length, ACPI_HMAT_LOCALITY's PD counts and ACPI_HMAT_CACHE's handle count are. */
const HMAT_LENGTH = 4;
const HMAT_INITIATOR_PDS = 12;
const HMAT_TARGET_PDS = 16;
const HMAT_SMBIOS_HANDLES = 30;
const APMT_NODE_TYPE_COUNT = 5;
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
    // NHLT, and a CDAT under ACPI's header: iasl's compiler has no handler for them.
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
  const c = new Tables();
  c.lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
  try {
    compileFields(c, fields[0] ?? null, options);
  } catch (e) {
    if (!(e instanceof Failed)) throw e;
    // There's no table, even with force.
    throw c.firstError() ?? new AslError("Could not compile input file", 0, 0);
  } finally {
    warnings.push(...c.warnings);
  }
  // force compiles what has errors, as iasl -f does.
  const error = c.firstError();
  if (error !== null && options.force !== true) throw error;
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
  // A CDAT has a header of its own, not ACPI's, which its first field's name says.
  if (first.name === "CDAT Table Length") {
    const root = c.need(l, INFO.CdatTableHdr);
    if (root === null) throw new Failed(Status.ERROR);
    c.root = root;
    c.push(root);
    compileCdat(c, l);
    c.setTableLength();
    c.setChecksum(root, CDAT_CHECKSUM);
    return;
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
