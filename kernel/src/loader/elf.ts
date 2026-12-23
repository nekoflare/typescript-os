// Linking a library (runtime/src/library.h) into the running kernel: a
// relocatable ELF object (ET_REL, x86-64) is read and checked, its sections
// are laid out, its symbols found (its own, then the kernel's), and its
// relocations applied. This is code alone, without the machine: it's told
// where the library will be and what the kernel has (`Kernel`), and gives
// back what's to be there, so that a test on the host can run it
// (tests/loadertest.mjs). loader.ts is what puts it there.
//
// Nothing in the file is taken for granted: sizes, offsets, indices,
// alignments, whether a value fits where it goes. What's wrong with it is a
// LibraryError, and nothing has happened then.
//
// Addresses are the kernel's, in the top 2 GiB of the address space: as
// signed numbers, -2^31 to -1, which doubles have exactly, and which is what
// a sign-extended 32-bit field holds. Offsets from the thread pointer are
// signed as well.

/** What's wrong with a library, for people. */
export class LibraryError extends Error {}

/** The kernel, as a library sees it. */
export interface Kernel {
  /** Its compiled code's version (`jsos_abi`), which the library's has to be. */
  abi: string;
  /** Where the library will be, and how many bytes there are from there: whole pages. */
  at: number;
  room: number;
  /** The room for thread-local variables that's left: it ends at `tlsEnd` (an offset from the thread pointer), and has so many bytes. */
  tlsEnd: number;
  tlsRoom: number;
  /** The alignment every agent's thread pointer has. */
  tlsAlign: number;
  /** A symbol it has for libraries: its address, or its offset from the thread pointer; null if there's none. */
  find(name: string): { value: number; tls: boolean } | null;
  /** The cell that's there for a string literal already, in every agent, or null. (Long ones' texts aren't said, `null`: nothing is looked up by them.) */
  literal(symbol: string, text: string | null): number | null;
}

export type SegmentKind = "text" | "rodata" | "data";
/** Pages with the same permissions: text is executable, data writable, and rodata neither. */
export type Segment = {
  kind: SegmentKind;
  address: number;
  /** Whole pages. */
  bytes: Uint8Array;
};

export type Linked = {
  segments: Segment[];
  /** What it takes of the room, whole pages. */
  size: number;
  /** Its sections `jsos_modules` and `jsos_namespaces` (0 and 0 without one): from, to. */
  modules: [number, number];
  namespaces: [number, number];
  /** Its modules' IDs, and those of them that import() can give (they have a namespace). */
  ids: string[];
  dynamic: string[];
  /** Its thread-local variables: where their image is, its size, and that with the zeros after it; where they are from the thread pointer; and how many bytes of them, the first, are inline caches. */
  tls: {
    data: number;
    dataSize: number;
    size: number;
    offset: number;
    caches: number;
  };
  /** The string literals only it has: symbol, address. */
  literals: Map<string, number>;
};

/**
 * What a driver that's made with the driver SDK is linked for: any kernel that
 * has its interface (runtime/src/sdk.h). `find` has that interface's symbols.
 */
export type DriverKernel = Omit<Kernel, "abi" | "literal"> & {
  /** What tsos:driver exports, by the number of the interface (from 1). */
  names: readonly (readonly string[])[];
};
export type LinkedDriver = Pick<Linked, "segments" | "size" | "tls"> & {
  /** Where its section .tsos_driver is: struct tsos_driver_file. */
  record: number;
  /** The interface it's made for. */
  interface: number;
};

const PAGE = 4096;
/** No library is bigger, in the file or in memory. */
const MAX_FILE = 64 << 20;
const MAX_SECTIONS = 4096;

const EHDR = 64;
const SHDR = 64;
const SYM = 24;
const RELA = 24;

const SHT_NULL = 0;
const SHT_PROGBITS = 1;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_RELA = 4;
const SHT_NOTE = 7;
const SHT_NOBITS = 8;
const SHT_REL = 9;

const SHF_WRITE = 1;
const SHF_ALLOC = 2;
const SHF_EXEC = 4;
const SHF_GROUP = 0x200;
const SHF_TLS = 0x400;
const SHF_COMPRESSED = 0x800;

const SHN_UNDEF = 0;
const SHN_LORESERVE = 0xff00;
const SHN_ABS = 0xfff1;

const STB_WEAK = 2;
const STT_OBJECT = 1;
const STT_GNU_IFUNC = 10;

/** The section by which a driver made with the SDK is known, and its fields' offsets (struct tsos_driver_file). */
const DRIVER = ".tsos_driver";
const DRIVER_SIZE = 40;
const DRIVER_MAGIC = "TSOSDRV";
const DRIVER_ARCH = 1; // x86-64
const MAX_IMPORTS = 1024;
/** The relocations such a one has: 64, PC32, PLT32, TPOFF32. */
const DRIVER_RELOCATIONS = [1, 2, 4, 23];

/** The relocations there are: how many bytes, and the value's kind. */
const RELOCATIONS: Record<
  number,
  { size: 4 | 8; from: "S" | "S-P" | "TP"; signed: boolean } | undefined
> = {
  1: { size: 8, from: "S", signed: true }, // R_X86_64_64
  2: { size: 4, from: "S-P", signed: true }, // PC32
  4: { size: 4, from: "S-P", signed: true }, // PLT32: there's no PLT
  10: { size: 4, from: "S", signed: false }, // 32
  11: { size: 4, from: "S", signed: true }, // 32S
  18: { size: 8, from: "TP", signed: true }, // TPOFF64
  23: { size: 4, from: "TP", signed: true }, // TPOFF32
  24: { size: 8, from: "S-P", signed: true }, // PC64
};

// Static string cells, as jsosc writes them (compiler/src/cbuild.ts,
// runtime/src/gc.h): kind, flags, count, then the code units.
const CELL_HEADER = 8;
const CELL_STR8 = 3;
const CELL_STR16 = 4;
const CELL_STATIC = 1;
/** Literals longer than this (functions' source texts, mostly) aren't property names. */
const LONG = 64;

type Section = {
  index: number;
  name: string;
  type: number;
  flags: number;
  offset: number;
  size: number;
  link: number;
  info: number;
  align: number;
  /** Where it goes, once it's laid out: its segment and the offset there; of what's thread-local, the offset among those too. */
  segment: Building | null;
  at: number;
  tlsAt: number;
};
type Building = {
  kind: SegmentKind;
  size: number;
  address: number;
  bytes: Uint8Array;
  view: DataView;
};
type Symbol = { value: number; tls: boolean };

/** (Of bytes that are ASCII: names of symbols, and most string literals.) */
const ASCII = new TextDecoder();

const up = (x: number, align: number): number => Math.ceil(x / align) * align;
const hex = (x: number): string =>
  x < 0 ? `-0x${(-x).toString(16)}` : `0x${x.toString(16)}`;

/** Links `file` for `k`. Throws a LibraryError if it can't be. */
export function link(file: Uint8Array, k: Kernel): Linked {
  return new Linker(file, k).run();
}

/** Links a driver that's made with the driver SDK. Throws a LibraryError if it can't be. */
export function linkDriver(file: Uint8Array, k: DriverKernel): LinkedDriver {
  return new Linker(file, { ...k, abi: "", literal: () => null }).runDriver(
    k.names,
  );
}

class Linker {
  /** It's made with the driver SDK: less is allowed in it. */
  private driver = false;
  private readonly view: DataView;
  private readonly sections: Section[] = [];
  private readonly text: Building = this.building("text");
  private readonly rodata: Building = this.building("rodata");
  private readonly data: Building = this.building("data");
  private symbols!: Section;
  private names!: Section;
  private readonly tls = {
    data: 0,
    dataSize: 0,
    size: 0,
    offset: 0,
    caches: 0,
  };
  /** What each symbol is, once it's been found: its value (NaN before), and whether it's thread-local. */
  private values = new Float64Array(0);
  private locals = new Uint8Array(0);
  private readonly literals = new Map<string, number>();
  /** The cells of literals the kernel has, which this one's tables name too. */
  private readonly shared = new Set<number>();

  constructor(
    private readonly file: Uint8Array,
    private readonly k: Kernel,
  ) {
    this.view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  }

  private building(kind: SegmentKind): Building {
    const bytes = new Uint8Array(0);
    return {
      kind,
      size: 0,
      address: 0,
      bytes,
      view: new DataView(bytes.buffer),
    };
  }

  // ------------------------------------------------------------ reading

  /** A 64-bit field that's a size or an offset in the file or in memory. */
  private size(at: number, what: string): number {
    const lo = this.view.getUint32(at, true);
    if (this.view.getUint32(at + 4, true) !== 0 || lo > MAX_FILE)
      throw new LibraryError(`damaged: ${what} is too big`);
    return lo;
  }
  /** Whether [offset, offset + size) is in something of `length` bytes. */
  private within(
    offset: number,
    size: number,
    length: number,
    what: string,
  ): void {
    if (offset > length || size > length - offset)
      throw new LibraryError(`damaged: ${what} would be outside the file`);
  }
  /** The NUL-terminated string at `at` in a string table. */
  private string(table: Section, at: number, what: string): string {
    if (at >= table.size)
      throw new LibraryError(`damaged: ${what}'s name is outside its table`);
    return this.stringIn(
      this.file,
      table.offset + at,
      table.offset + table.size,
      what,
    );
  }
  private stringIn(
    bytes: Uint8Array,
    from: number,
    end: number,
    what: string,
  ): string {
    const to = bytes.indexOf(0, from);
    if (to < 0 || to >= end)
      throw new LibraryError(`damaged: ${what}'s name doesn't end`);
    if (to - from > 1024)
      throw new LibraryError(`damaged: ${what}'s name is too long`);
    return ASCII.decode(bytes.subarray(from, to));
  }

  private header(): void {
    const { file, view } = this;
    if (file.length > MAX_FILE) throw new LibraryError("too big");
    if (
      file.length < EHDR ||
      view.getUint32(0, false) !== 0x7f454c46 ||
      file[4] !== 2 || // 64 bits
      file[5] !== 1 || // little-endian
      file[6] !== 1
    )
      throw new LibraryError("not an ELF file");
    if (view.getUint16(16, true) !== 1)
      throw new LibraryError("not a relocatable object");
    if (view.getUint16(18, true) !== 62)
      throw new LibraryError("not for x86-64");
    const offset = this.size(40, "the section headers' offset");
    const count = view.getUint16(60, true);
    const names = view.getUint16(62, true);
    if (view.getUint16(58, true) !== SHDR || count === 0)
      throw new LibraryError("damaged: no section headers");
    if (count > MAX_SECTIONS)
      throw new LibraryError("damaged: too many sections");
    this.within(offset, count * SHDR, file.length, "the section headers");
    for (let i = 0; i < count; i++) this.section(i, offset + i * SHDR);
    const table = this.sections[names];
    if (table === undefined || table.type !== SHT_STRTAB)
      throw new LibraryError("damaged: no section names");
    for (const s of this.sections)
      if (s.type !== SHT_NULL)
        s.name = this.string(
          table,
          view.getUint32(offset + s.index * SHDR, true),
          `section ${s.index}`,
        );
  }

  private section(index: number, at: number): void {
    const { view } = this;
    const what = `section ${index}`;
    const type = view.getUint32(at + 4, true);
    const s: Section = {
      index,
      name: "",
      type,
      flags: view.getUint32(at + 8, true),
      offset: 0,
      size: 0,
      link: 0,
      info: 0,
      align: 1,
      segment: null,
      at: 0,
      tlsAt: 0,
    };
    this.sections.push(s);
    // (What isn't used isn't looked at any further.)
    if (type === SHT_NULL) return;
    s.offset = this.size(at + 24, `${what}'s offset`);
    s.size = this.size(at + 32, `${what}'s size`);
    s.link = view.getUint32(at + 40, true);
    s.info = view.getUint32(at + 44, true);
    s.align = Math.max(1, this.size(at + 48, `${what}'s alignment`));
    if (type !== SHT_NOBITS)
      this.within(s.offset, s.size, this.file.length, what);
    if (type === SHT_SYMTAB || type === SHT_RELA) {
      const each = type === SHT_SYMTAB ? SYM : RELA;
      if (this.size(at + 56, `${what}'s entries`) !== each || s.size % each)
        throw new LibraryError(`damaged: ${what}'s entries have another size`);
    }
  }

  private checkAbi(): void {
    if (this.sections.some((x) => x.name === DRIVER))
      throw new LibraryError(
        "made with the driver SDK, which its .inf doesn't say (Interface)",
      );
    const s = this.sections.find((x) => x.name === ".jsos_abi");
    if (s === undefined || s.type !== SHT_PROGBITS)
      throw new LibraryError("doesn't say which kernel it's for");
    const abi = this.stringIn(
      this.file,
      s.offset,
      s.offset + s.size,
      "the kernel it's for",
    );
    if (abi !== this.k.abi)
      throw new LibraryError(
        `made for another kernel (${abi}; this one is ${this.k.abi})`,
      );
  }

  // ------------------------------------------------------------ laying it out

  private layOut(): void {
    const loaded = this.sections.filter(
      (s) =>
        s.type !== SHT_NULL &&
        s.type !== SHT_NOTE &&
        s.flags & SHF_ALLOC &&
        s.size,
    );
    for (const s of loaded) {
      const what = `section ${s.name}`;
      if (s.type !== SHT_PROGBITS && s.type !== SHT_NOBITS)
        throw new LibraryError(`${what} has a type that isn't supported`);
      if (s.flags & (SHF_COMPRESSED | SHF_GROUP))
        throw new LibraryError(`${what} is compressed, or one of a group`);
      if (s.flags & SHF_WRITE && s.flags & SHF_EXEC)
        throw new LibraryError(`${what} is writable and executable`);
      if (s.flags & SHF_TLS && s.flags & SHF_EXEC)
        throw new LibraryError(`${what} is thread-local and executable`);
      if ((s.align & (s.align - 1)) !== 0 || s.align > PAGE)
        throw new LibraryError(`damaged: ${what}'s alignment`);
    }
    // What two sections have in the file isn't the same bytes.
    const inFile = this.sections
      .filter((s) => s.type !== SHT_NULL && s.type !== SHT_NOBITS && s.size)
      .sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < inFile.length; i++)
      if (inFile[i].offset < inFile[i - 1].offset + inFile[i - 1].size)
        throw new LibraryError(
          `damaged: sections ${inFile[i - 1].name} and ${inFile[i].name} overlap`,
        );

    // Thread-local variables: the initialised ones, then the zeros; the
    // image, which agents' are copies of, is read-only data.
    const local = loaded.filter((s) => s.flags & SHF_TLS);
    let align = 8;
    let size = 0;
    for (const s of [
      ...local.filter((x) => x.type === SHT_PROGBITS),
      ...local.filter((x) => x.type === SHT_NOBITS),
    ]) {
      align = Math.max(align, s.align);
      s.tlsAt = up(size, s.align);
      size = s.tlsAt + s.size;
      if (s.type === SHT_PROGBITS) this.tls.dataSize = size;
      if (s.name === ".jsos_ics" && s.tlsAt === 0) this.tls.caches = s.size;
    }
    if (align > this.k.tlsAlign)
      throw new LibraryError(
        "its thread-local variables' alignment is too big",
      );
    this.tls.size = up(size, 8);
    this.tls.offset =
      Math.floor((this.k.tlsEnd - this.tls.size) / align) * align;
    if (this.k.tlsEnd - this.tls.offset > this.k.tlsRoom)
      throw new LibraryError(
        `its thread-local variables (${size} bytes) don't fit: ${this.k.tlsRoom} are left`,
      );
    const image = up(this.rodata.size, align);
    if (this.tls.dataSize > 0) this.rodata.size = image + this.tls.dataSize;

    const place = (s: Section, b: Building): void => {
      s.segment = b;
      s.at = up(b.size, s.align);
      b.size = s.at + s.size;
      if (b.size > MAX_FILE) throw new LibraryError("too big");
    };
    for (const s of local)
      if (s.type === SHT_PROGBITS) {
        s.segment = this.rodata;
        s.at = image + s.tlsAt;
      }
    for (const zeros of [false, true])
      for (const s of loaded)
        if (!(s.flags & SHF_TLS) && (s.type === SHT_NOBITS) === zeros)
          place(
            s,
            s.flags & SHF_EXEC
              ? this.text
              : s.flags & SHF_WRITE
                ? this.data
                : this.rodata,
          );

    let at = this.k.at;
    for (const b of [this.text, this.rodata, this.data]) {
      b.address = at;
      at += up(b.size, PAGE);
    }
    if (at - this.k.at > this.k.room)
      throw new LibraryError(
        `there's no room for its ${at - this.k.at} bytes: ${this.k.room} are left`,
      );
    this.tls.data = this.tls.dataSize > 0 ? this.rodata.address + image : 0;
    for (const b of [this.text, this.rodata, this.data]) {
      b.bytes = new Uint8Array(up(b.size, PAGE));
      b.view = new DataView(b.bytes.buffer);
    }
    for (const s of loaded)
      if (s.type === SHT_PROGBITS)
        s.segment!.bytes.set(
          this.file.subarray(s.offset, s.offset + s.size),
          s.at,
        );
  }

  // ------------------------------------------------------------ symbols

  private findTables(): void {
    const tables = this.sections.filter((s) => s.type === SHT_SYMTAB);
    if (tables.length !== 1)
      throw new LibraryError("damaged: it hasn't one symbol table");
    this.symbols = tables[0];
    const names = this.sections[this.symbols.link];
    if (names === undefined || names.type !== SHT_STRTAB)
      throw new LibraryError("damaged: its symbols have no names");
    this.names = names;
    const count = this.symbols.size / SYM;
    this.values = new Float64Array(count).fill(NaN);
    this.locals = new Uint8Array(count);
  }

  /** What symbol `i` is, found once. */
  private symbol(i: number): Symbol {
    if (i < this.values.length && !Number.isNaN(this.values[i]))
      return { value: this.values[i], tls: this.locals[i] === 1 };
    const s = this.resolve(i);
    this.values[i] = s.value;
    this.locals[i] = s.tls ? 1 : 0;
    return s;
  }

  /** A symbol that's the library's own, as most are, with nothing to look up its name for; null: it isn't, or something's wrong with it. */
  private plain(at: number): Symbol | null {
    const { view } = this;
    const s = this.sections[view.getUint16(at + 6, true)];
    if (
      s === undefined ||
      s.segment === null ||
      this.file[at + 4] >> 4 === STB_WEAK ||
      (this.file[at + 4] & 15) === STT_GNU_IFUNC ||
      view.getUint32(at + 12, true) !== 0 ||
      view.getUint32(at + 20, true) !== 0 ||
      view.getUint32(at, true) >= this.names.size
    )
      return null;
    const value = view.getUint32(at + 8, true);
    if (value > s.size || view.getUint32(at + 16, true) > s.size - value)
      return null;
    return s.flags & SHF_TLS
      ? { value: this.tls.offset + s.tlsAt + value, tls: true }
      : { value: s.segment.address + s.at + value, tls: false };
  }

  private resolve(i: number): Symbol {
    const { view } = this;
    if (i === 0 || i >= this.symbols.size / SYM)
      throw new LibraryError(`damaged: there's no symbol ${i}`);
    const at = this.symbols.offset + i * SYM;
    const place = this.plain(at);
    if (place !== null) return place;
    const name = this.string(
      this.names,
      view.getUint32(at, true),
      `symbol ${i}`,
    );
    const what = name === "" ? `symbol ${i}` : name;
    const info = this.file[at + 4];
    const where = view.getUint16(at + 6, true);
    if (where === SHN_UNDEF) {
      const s = this.k.find(name);
      if (s === null)
        throw new LibraryError(`needs ${what}, which this kernel hasn't`);
      return s;
    }
    if (
      this.driver &&
      (info >> 4 === STB_WEAK || (info & 15) === STT_GNU_IFUNC)
    )
      throw new LibraryError(`${what} is a symbol of a kind no driver has`);
    if (where === SHN_ABS)
      return { value: this.signed(this.view, at + 8, what), tls: false };
    if (where >= SHN_LORESERVE)
      throw new LibraryError(`${what} is in a section that isn't supported`);
    const s = this.sections[where];
    if (s === undefined || s.type === SHT_NULL)
      throw new LibraryError(`damaged: ${what} is in no section`);
    const value = this.size(at + 8, `${what}'s value`);
    const size = this.size(at + 16, `${what}'s size`);
    if (value > s.size || size > s.size - value)
      throw new LibraryError(`damaged: ${what} is outside its section`);
    const tls = (s.flags & SHF_TLS) !== 0;
    if (tls) return { value: this.tls.offset + s.tlsAt + value, tls };
    // (One that's empty has a place too: nowhere's as good as any.)
    if (s.segment === null) {
      if (s.size === 0 && s.flags & SHF_ALLOC)
        return { value: this.data.address, tls };
      throw new LibraryError(`${what} is in ${s.name}, which isn't loaded`);
    }
    const own = s.segment.address + s.at + value;
    // A weak one gives way to the kernel's: a string literal, to the cell
    // that's there with the same contents, if there is one.
    if (info >> 4 === STB_WEAK) {
      if (name.startsWith("jsstr_")) {
        if ((info & 15) !== STT_OBJECT || s.segment !== this.data)
          throw new LibraryError(`damaged: ${what} isn't data`);
        const had = this.k.literal(name, this.literal(s, value, size, what));
        if (had !== null) {
          this.shared.add(had);
          return { value: had, tls: false };
        }
        this.literals.set(name, own);
      } else {
        const theirs = this.k.find(name);
        if (theirs !== null) return theirs;
      }
    }
    return { value: own, tls: false };
  }

  /** The text of a string literal, a static cell; null if it's long. */
  private literal(
    s: Section,
    at: number,
    size: number,
    what: string,
  ): string | null {
    const { view } = s.segment!;
    const from = s.at + at;
    const bad = (): never => {
      throw new LibraryError(`damaged: ${what} isn't a string`);
    };
    if (size < CELL_HEADER || from % 16 !== 0) bad();
    const kind = view.getUint16(from, true);
    const count = view.getUint32(from + 4, true);
    const unit = kind === CELL_STR16 ? 2 : 1;
    if (
      (kind !== CELL_STR8 && kind !== CELL_STR16) ||
      view.getUint16(from + 2, true) !== CELL_STATIC ||
      count > (size - CELL_HEADER) / unit
    )
      bad();
    if (count > LONG) return null;
    const units = new Array<number>(count);
    let ascii = unit === 1;
    for (let i = 0; i < count; i++) {
      const p = from + CELL_HEADER + i * unit;
      units[i] = unit === 2 ? view.getUint16(p, true) : view.getUint8(p);
      if (units[i] > 0x7f) ascii = false;
    }
    if (!ascii) return String.fromCharCode(...units);
    const at8 = from + CELL_HEADER;
    return ASCII.decode(s.segment!.bytes.subarray(at8, at8 + count));
  }

  // ------------------------------------------------------------ relocating

  /** A signed 64-bit field, which has to be one a double has exactly. */
  private signed(view: DataView, at: number, what: string): number {
    const hi = view.getInt32(at + 4, true);
    if (hi >= 1 << 20 || hi < -(1 << 20))
      throw new LibraryError(`damaged: ${what} has a value that's too big`);
    return hi * 4294967296 + view.getUint32(at, true);
  }

  private relocate(): void {
    for (const r of this.sections) {
      if (r.type !== SHT_RELA && r.type !== SHT_REL) continue;
      const target = this.sections[r.info];
      if (target === undefined || target.type === SHT_NULL)
        throw new LibraryError(`damaged: ${r.name} is for no section`);
      // (What isn't loaded, as debug information, isn't relocated.)
      if (target.segment === null && !(target.flags & SHF_ALLOC)) continue;
      if (r.size === 0) continue;
      if (r.type === SHT_REL)
        throw new LibraryError(`${r.name} has a type that isn't supported`);
      if (target.type === SHT_NOTE) continue;
      if (target.segment === null || target.type !== SHT_PROGBITS)
        throw new LibraryError(`damaged: ${r.name} is for what has no bytes`);
      if (this.sections[r.link] !== this.symbols)
        throw new LibraryError(`damaged: ${r.name} has other symbols`);
      this.applyAll(r, target, target.segment);
    }
  }

  /**
   * All of a section's relocations. A big library has hundreds of thousands,
   * so those of the usual kinds with nothing unusual about them are done
   * here, in one loop on typed arrays; the rest, and all that's wrong, by
   * `apply`.
   */
  private applyAll(r: Section, target: Section, segment: Building): void {
    const { file, values, locals } = this;
    const start = file.byteOffset + r.offset;
    const words =
      start % 4 === 0
        ? new Int32Array(file.buffer, start, r.size / 4)
        : new Int32Array(file.slice(r.offset, r.offset + r.size).buffer);
    const out = segment.bytes;
    const base = target.at;
    const limit = target.size;
    const from = segment.address + base;
    for (let i = 0; i < words.length; i += 6) {
      const offset = words[i];
      const type = words[i + 2];
      const symbol = words[i + 3];
      const tls = type === 23 ? 1 : 0;
      const hi = words[i + 5];
      if (
        (type === 2 ||
          type === 4 ||
          (type === 11 && !this.driver) ||
          type === 23 ||
          type === 1) &&
        words[i + 1] === 0 &&
        offset >= 0 &&
        offset <= limit - (type === 1 ? 8 : 4) &&
        symbol > 0 &&
        symbol < values.length &&
        (hi === 0 || hi === -1)
      ) {
        let value = values[symbol];
        if (value !== value) value = this.symbol(symbol).value;
        value += hi * 4294967296 + (words[i + 4] >>> 0);
        if (type === 2 || type === 4) value -= from + offset;
        if (
          locals[symbol] === tls &&
          value >= -2147483648 &&
          value <= 2147483647
        ) {
          const v = value | 0;
          const at = base + offset;
          out[at] = v;
          out[at + 1] = v >> 8;
          out[at + 2] = v >> 16;
          out[at + 3] = v >> 24;
          if (type === 1) {
            const sign = v < 0 ? 255 : 0;
            out[at + 4] = sign;
            out[at + 5] = sign;
            out[at + 6] = sign;
            out[at + 7] = sign;
          }
          continue;
        }
      }
      this.apply(target, r.offset + i * 4);
    }
  }

  private apply(target: Section, at: number): void {
    const { view } = this;
    const type = view.getUint32(at + 8, true);
    if (type === 0) return;
    const how = RELOCATIONS[type];
    if (
      how === undefined ||
      (this.driver && !DRIVER_RELOCATIONS.includes(type))
    )
      throw new LibraryError(
        `a relocation (type ${type}, in ${target.name}) isn't supported`,
      );
    const offset = this.size(at, "a relocation's place");
    if (offset > target.size || how.size > target.size - offset)
      throw new LibraryError(`damaged: a relocation is outside ${target.name}`);
    const s = this.symbol(view.getUint32(at + 12, true));
    if (s.tls !== (how.from === "TP"))
      throw new LibraryError(
        `damaged: a relocation in ${target.name} at ${hex(offset)} takes ${s.tls ? "a thread-local variable for an address" : "an address for a thread-local variable"}`,
      );
    const segment = target.segment!;
    const place = target.at + offset;
    let value = s.value + this.signed(view, at + 16, "a relocation");
    if (how.from === "S-P") value -= segment.address + place;
    if (how.size === 8) {
      // (Both parts are exact: |value| < 2^54.)
      const hi = Math.floor(value / 4294967296);
      segment.view.setUint32(place, value - hi * 4294967296, true);
      segment.view.setInt32(place + 4, hi, true);
      return;
    }
    const [min, max] = how.signed ? [-2147483648, 2147483647] : [0, 4294967295];
    if (value < min || value > max)
      throw new LibraryError(
        `a relocation in ${target.name} at ${hex(offset)} doesn't reach (${hex(value)})`,
      );
    segment.view.setUint32(place, value < 0 ? value + 4294967296 : value, true);
  }

  // ------------------------------------------------------------ what the runtime reads

  /** Where a pointer that's in the library leads: the segment and the offset there. */
  private follow(p: number, size: number, what: string): [Building, number] {
    for (const b of [this.text, this.rodata, this.data])
      if (p >= b.address && p + size <= b.address + b.size)
        return [b, p - b.address];
    throw new LibraryError(`damaged: ${what} is outside it`);
  }
  private code(p: number, what: string): void {
    if (this.follow(p, 1, what)[0] !== this.text)
      throw new LibraryError(`damaged: ${what} isn't code`);
  }
  /** A table of string literals: how many, then where their cells are. */
  private strings(p: number, what: string): void {
    const [b, at] = this.follow(p, 8, what);
    const count = this.signed(b.view, at, what);
    if (p % 8 !== 0 || count < 0 || count > MAX_FILE / 8)
      throw new LibraryError(`damaged: ${what}`);
    this.follow(p, 8 + 8 * count, what);
    for (let i = 1; i <= count; i++) {
      const cell = this.signed(b.view, at + 8 * i, what);
      if (this.shared.has(cell)) continue;
      const [c, from] = this.follow(cell, CELL_HEADER, what);
      const kind = c.view.getUint16(from, true);
      const units = c.view.getUint32(from + 4, true);
      if (
        c !== this.data ||
        cell % 16 !== 0 ||
        (kind !== CELL_STR8 && kind !== CELL_STR16) ||
        c.view.getUint16(from + 2, true) !== CELL_STATIC
      )
        throw new LibraryError(`damaged: ${what} has what isn't a string`);
      this.follow(
        cell,
        CELL_HEADER + units * (kind === CELL_STR16 ? 2 : 1),
        what,
      );
    }
  }
  /** A section of records, each so big: from, to. */
  private records(
    name: string,
    size: number,
    each: (view: DataView, at: number) => void,
  ): [number, number] {
    const all = this.sections.filter((s) => s.name === name && s.segment);
    if (all.length === 0) return [0, 0];
    const [s] = all;
    const b = s.segment!;
    const from = b.address + s.at;
    if (all.length > 1 || s.size % size !== 0 || from % 8 !== 0)
      throw new LibraryError(`damaged: ${name}`);
    for (let at = s.at; at < s.at + s.size; at += size) each(b.view, at);
    return [from, from + s.size];
  }

  /** What's in the segments there are, for whoever puts them in their place. */
  private placed(): Pick<Linked, "segments" | "size" | "tls"> {
    const segments = [this.text, this.rodata, this.data]
      .filter((b) => b.bytes.length > 0)
      .map(({ kind, address, bytes }) => ({ kind, address, bytes }));
    return {
      segments,
      size: segments.reduce((n, b) => n + b.bytes.length, 0),
      tls: this.tls,
    };
  }

  /** struct tsos_driver_file, before anything else of the file is looked at: its section, and the interface it says. */
  private driverRecord(newest: number): [Section, number] {
    const all = this.sections.filter((s) => s.name === DRIVER);
    if (all.length === 0)
      throw new LibraryError("not a driver made with the driver SDK");
    const [s] = all;
    if (all.length > 1 || s.type !== SHT_PROGBITS || s.size < DRIVER_SIZE)
      throw new LibraryError(`damaged: ${DRIVER}`);
    const at = s.offset;
    const field = (offset: number): number =>
      this.view.getUint32(at + offset, true);
    const magic = this.stringIn(this.file, at, at + 8, DRIVER);
    if (magic !== DRIVER_MAGIC || field(8) < DRIVER_SIZE || field(8) > s.size)
      throw new LibraryError(`damaged: ${DRIVER}`);
    if (field(12) !== DRIVER_ARCH) throw new LibraryError("not for x86-64");
    const n = field(16);
    if (n < 1) throw new LibraryError(`damaged: ${DRIVER}`);
    if (n > newest)
      throw new LibraryError(
        `needs driver interface ${n}; this kernel has ${newest}`,
      );
    if (this.sections.some((x) => x.name === ".jsos_abi"))
      throw new LibraryError(
        "damaged: it's for one kernel and for any (.jsos_abi)",
      );
    for (const x of this.sections)
      if (x.name === "jsos_modules" || x.name === "jsos_namespaces")
        throw new LibraryError(`damaged: a driver has no ${x.name}`);
    return [s, n];
  }

  runDriver(names: readonly (readonly string[])[]): LinkedDriver {
    this.driver = true;
    this.header();
    const [s, version] = this.driverRecord(names.length - 1);
    this.layOut();
    this.findTables();
    this.relocate();
    if (s.segment === null || (s.segment.address + s.at) % 8 !== 0)
      throw new LibraryError(`damaged: ${DRIVER} isn't loaded`);
    const { view } = s.segment;
    const count = view.getUint32(s.at + 20, true);
    if (count > MAX_IMPORTS) throw new LibraryError(`damaged: ${DRIVER}`);
    if (count > 0) {
      const at = this.signed(view, s.at + 24, "what it imports");
      const [b, from] = this.follow(at, 8 * count, "what it imports");
      if (at % 8 !== 0) throw new LibraryError("damaged: what it imports");
      for (let i = 0; i < count; i++) {
        const p = this.signed(b.view, from + 8 * i, "what it imports");
        const [t, name] = this.follow(p, 1, "a name it imports");
        const text = this.stringIn(t.bytes, name, t.size, "an import");
        if (!names[version].includes(text))
          throw new LibraryError(
            `imports ${text}, which driver interface ${version} hasn't`,
          );
      }
    }
    this.code(this.signed(view, s.at + 32, DRIVER), "what runs it");
    return {
      ...this.placed(),
      record: s.segment.address + s.at,
      interface: version,
    };
  }

  run(): Linked {
    this.header();
    this.checkAbi();
    this.layOut();
    this.findTables();
    this.relocate();
    const ids: string[] = [];
    // struct jsos_module: literals, instantiate, init, id.
    const inits = new Map<number, string>();
    const dynamic: string[] = [];
    const modules = this.records("jsos_modules", 32, (view, at) => {
      const field = (i: number): number =>
        this.signed(view, at + 8 * i, "a module's record");
      const [b, name] = this.follow(field(3), 1, "a module's name");
      const id = this.stringIn(b.bytes, name, b.size, "a module");
      this.strings(field(0), `module ${id}'s literals`);
      this.code(field(1), `module ${id}`);
      this.code(field(2), `module ${id}`);
      inits.set(field(2), id);
      ids.push(id);
    });
    if (ids.length === 0) throw new LibraryError("it has no modules");
    // struct jsos_namespace: init, names, binding.
    const namespaces = this.records("jsos_namespaces", 24, (view, at) => {
      const field = (i: number): number =>
        this.signed(view, at + 8 * i, "a namespace's record");
      const id = inits.get(field(0));
      if (id === undefined)
        throw new LibraryError("damaged: a namespace is no module's");
      dynamic.push(id);
      this.strings(field(1), "a namespace's names");
      this.code(field(2), "a namespace");
    });
    return {
      ...this.placed(),
      modules,
      namespaces,
      ids,
      dynamic,
      literals: this.literals,
    };
  }
}
