// An AML interpreter (ACPI 6.5, chapter 20), after uACPI's semantics: the
// DSDT's and SSDTs' bytecode is run as it is parsed, by recursive descent.
// Loading a table runs its top level, which declares the namespace (method
// bodies are kept, not run); evaluating a method runs its body the same
// way, with its arguments and locals in a frame. Names a method creates are
// temporary: they go when it returns. One thread, so mutexes only count.
//
// Stores follow NT (as uACPI does): a named Integer, String or Buffer keeps
// its type and takes the source's bytes; a local, an argument or a package
// element is overwritten, unless it holds a reference, which is stored
// through. Integers are 32 bits wide if the DSDT is of revision 1, 64
// otherwise.
//
// What it needs of the machine is the host's (host.ts): the time, a log,
// and what operation regions reach.
import type { Host, Table } from "./host.js";
import {
  BUFFER,
  BUFFER_FIELD,
  BufferField,
  Buffer,
  DEBUG,
  DEBUG_OBJECT,
  DEVICE,
  EVENT,
  Event,
  FIELD_BANK,
  FIELD_INDEX,
  FIELD_NORMAL,
  FIELD_UNIT,
  FieldUnit,
  INTEGER,
  Integer,
  METHOD,
  MUTEX,
  Method,
  Mutex,
  Node,
  PACKAGE,
  POWER_RESOURCE,
  PROCESSOR,
  Package,
  REFERENCE,
  REF_ARG,
  REF_BYTE,
  REF_CHAR,
  REF_DEBUG,
  REF_ELEMENT,
  REF_LOCAL,
  REF_NAMED,
  REF_SLOT,
  REGION,
  Ref,
  Region,
  SPACE_TABLE,
  STRING,
  Scoped,
  Slot,
  Str,
  THERMAL_ZONE,
  UNINIT,
  UNINITIALIZED,
  typeName,
} from "./objects.js";
import type { NativeMethod, Obj } from "./objects.js";
import { readBufferField, readField, writeBufferField, writeField } from "./regions.js";
import type { RegionHost } from "./regions.js";
import * as U from "./u64.js";
import { U64 } from "./u64.js";

const NEXT = 0;
const BREAK = 1;
const CONTINUE = 2;
const RETURN = 3;

/** How long a While may spin before it's taken to be stuck (uACPI's default). */
const LOOP_TIMEOUT_MS = 30000;
const MAX_CALL_DEPTH = 256;

/** A parsed NameString: `\`, some `^`, then name segments. */
type Name = { root: boolean; up: number; segs: string[] };

function nameText(n: Name): string {
  let s = n.root ? "\\" : "";
  for (let i = 0; i < n.up; i++) s += "^";
  return s + n.segs.join(".");
}

// Most methods use a few of their locals and arguments: the slots are made
// when first used.
class Frame {
  private readonly locals: (Slot | null)[] = [null, null, null, null, null, null, null, null];
  private readonly args: (Slot | null)[] = [null, null, null, null, null, null, null];
  ret: Obj = UNINITIALIZED;
  /** Names this method invocation created (removed when it returns). */
  created: Node[] | null = null;
  constructor(
    public scope: Node,
    readonly method: Method | null,
  ) {}

  local(i: number): Slot {
    const s = this.locals[i];
    if (s !== null) return s;
    const n = new Slot();
    this.locals[i] = n;
    return n;
  }
  arg(i: number): Slot {
    const s = this.args[i];
    if (s !== null) return s;
    const n = new Slot();
    this.args[i] = n;
    return n;
  }
  /** A local's or argument's value (Local0-7 are 0-7, Arg0-6 8-14), without making its slot. */
  value(i: number): Obj {
    const s = i < 8 ? this.locals[i] : this.args[i - 8];
    return s === null ? UNINITIALIZED : s.obj;
  }
}

export class AmlError extends Error {}

function fail(msg: string): never {
  throw new AmlError(msg);
}

function isNameLead(b: number): boolean {
  return b === 0x5c || b === 0x5e || b === 0x2e || b === 0x2f || b === 0x5f || (b >= 0x41 && b <= 0x5a);
}

function hex2(b: number): string {
  return (b < 16 ? "0" : "") + b.toString(16).toUpperCase();
}

/** What's done with Notify(node, value): the OS's handler for the device. */
export type NotifyHandler = (node: Node, value: number) => void;

export class Interpreter implements RegionHost {
  readonly root = new Node("\\", null);
  /** 64-bit integers: loading a DSDT sets it (revision 2 and up). */
  wide = true;
  /** The tables loaded, in order. */
  tables: Table[] = [];
  /** Notify's handler. Without one, the host logs it. */
  notify: NotifyHandler = (node, value) => this.log(`Notify(${node.path()}, ${hex(value)}) with no handler`);
  /** Errors while loading tables (the rest of the table loaded). */
  loadErrors = 0;
  /** What's stored to Debug, a line each. Without a handler, the host logs it. */
  debugLog: (line: string) => void = (line) => this.log(`Debug = ${line}`);
  /** Opcodes run (each term and control statement), and the time spent running them (ms, Sleep and Stall left out). */
  ops = 0;
  busyMs = 0;
  private running = 0;
  private runStart = 0;

  private code: Uint8Array = new Uint8Array(0);
  /** code.length, kept: a typed array's length is slow to read. */
  private codeEnd = 0;
  private pc = 0;
  private readonly segs = new Map<number, string>();
  private frame: Frame = new Frame(this.root, null);
  private depth = 0;
  private readonly osi: string[] = [];

  constructor(readonly host: Host) {
    for (const s of ["_GPE", "_PR_", "_SB_", "_SI_", "_TZ_"]) this.root.add(s).obj = new Scoped(DEVICE);
    this.root.add("_GL_").obj = new Mutex(0);
    this.root.add("_OS_").obj = new Str("Microsoft Windows NT");
    this.root.add("_REV").obj = new Integer(U.u64(2));
    for (const y of ["2000", "2001", "2001 SP1", "2001.1", "2001 SP2", "2001.1 SP1", "2006", "2006.1", "2006 SP1", "2006 SP2", "2009", "2012", "2013", "2015", "2016", "2017", "2017.2", "2018", "2018.2", "2019", "2020", "2021", "2022"])
      this.osi.push("Windows " + y);
    this.osi.push("Module Device", "Processor Device", "3.0 Thermal Model", "Processor Aggregator Device", "Extended Address Space Descriptor");
    this.native(this.root, "_OSI", 1, (args) => {
      const s = args.length ? args[0] : UNINITIALIZED;
      const yes = s.type === STRING && this.osi.indexOf((s as Str).s) >= 0;
      return this.integer(yes ? this.ones() : U.ZERO);
    });
  }

  private spin(ms: number): void {
    const until = this.host.now() + ms;
    while (this.host.now() < until) {}
  }

  /** Logs through the host, if it has a log. */
  log(message: string): void {
    if (this.host.log !== undefined) this.host.log(message);
  }

  /** Puts a method written in JavaScript at `scope.name` (replacing what's there). */
  native(scope: Node, name: string, argCount: number, fn: NativeMethod): void {
    const m = new Method(argCount, false, 0);
    m.native = fn;
    const n = scope.child(name) ?? scope.add(name);
    m.node = n;
    n.obj = m;
  }

  // Integers.

  private ones(): U64 {
    return this.wide ? U.ONES : new U64(0, 0xffffffff);
  }
  private trunc(v: U64): U64 {
    return this.wide || v.hi === 0 ? v : new U64(0, v.lo);
  }
  integer(v: U64): Integer {
    return new Integer(this.trunc(v));
  }
  private bool(b: boolean): Integer {
    return new Integer(b ? this.ones() : U.ZERO);
  }
  private intBytes(): number {
    return this.wide ? 8 : 4;
  }

  // Bytecode.

  // (No `code.length` here: a typed array's length is a getter, slow to
  // reach; reading past the end gives undefined.)
  private byte(): number {
    const b = this.code[this.pc++];
    if (b === undefined) fail("ran off the end of the table");
    return b;
  }
  private word(): number {
    const c = this.code;
    const at = this.pc;
    const hi = c[at + 1];
    if (hi === undefined) fail("ran off the end of the table");
    this.pc = at + 2;
    return c[at] | (hi << 8);
  }
  private dword(): number {
    const c = this.code;
    const at = this.pc;
    const top = c[at + 3];
    if (top === undefined) fail("ran off the end of the table");
    this.pc = at + 4;
    return (c[at] | (c[at + 1] << 8) | (c[at + 2] << 16) | (top << 24)) >>> 0;
  }

  /** A PkgLength's value. */
  private pkgLength(): number {
    const lead = this.byte();
    const n = lead >>> 6;
    if (n === 0) return lead & 0x3f;
    let len = lead & 0x0f;
    for (let i = 0; i < n; i++) len |= this.byte() << (4 + 8 * i);
    return len >>> 0;
  }
  /** Where the package that a PkgLength here starts ends. */
  private pkgEnd(): number {
    const start = this.pc;
    const end = start + this.pkgLength();
    if (end > this.codeEnd) fail(`a package at ${start} ends past the table`);
    return end;
  }

  // The same few hundred segments come up again and again: each is made
  // into a string once, found by its four bytes.
  private nameSeg(): string {
    const v = this.dword();
    const known = this.segs.get(v);
    if (known !== undefined) return known;
    const s = String.fromCharCode(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24);
    this.segs.set(v, s);
    return s;
  }

  private name(): Name {
    const c = this.code;
    let root = false;
    let up = 0;
    if (c[this.pc] === 0x5c) {
      root = true;
      this.pc++;
    } else
      while (c[this.pc] === 0x5e) {
        up++;
        this.pc++;
      }
    const b = this.byte();
    let segs: string[];
    if (b === 0x00) segs = [];
    else if (b === 0x2e) {
      const first = this.nameSeg();
      segs = [first, this.nameSeg()];
    } else if (b === 0x2f) {
      const count = this.byte();
      segs = [];
      for (let i = 0; i < count; i++) segs.push(this.nameSeg());
    } else {
      this.pc--;
      segs = [this.nameSeg()];
    }
    return { root, up, segs };
  }

  // The namespace.

  /** Finds a name from `scope`: a single plain segment searches up toward the root. */
  lookup(scope: Node, n: Name): Node | null {
    let at: Node | null = n.root ? this.root : scope;
    for (let i = 0; i < n.up && at !== null; i++) at = at.parent;
    if (at === null) return null;
    if (n.segs.length === 0) return at;
    if (!n.root && n.up === 0 && n.segs.length === 1) {
      for (let s: Node | null = at; s !== null; s = s.parent) {
        const c = s.child(n.segs[0]);
        if (c !== undefined) return c;
      }
      return null;
    }
    for (const seg of n.segs) {
      const c: Node | undefined = at.child(seg);
      if (c === undefined) return null;
      at = c;
    }
    return at;
  }

  /** A path ("\\_SB.PCI0", "_S5", "^FOO") from `scope`. */
  find(path: string, scope: Node = this.root): Node | null {
    const n: Name = { root: false, up: 0, segs: [] };
    let i = 0;
    if (path[0] === "\\") {
      n.root = true;
      i = 1;
    } else
      while (path[i] === "^") {
        n.up++;
        i++;
      }
    const rest = path.slice(i);
    if (rest.length) {
      for (let seg of rest.split(".")) {
        while (seg.length < 4) seg += "_";
        n.segs.push(seg);
      }
    }
    return this.lookup(scope, n);
  }

  private create(n: Name, obj: Obj): Node {
    let parent: Node | null = n.root ? this.root : this.frame.scope;
    for (let i = 0; i < n.up && parent !== null; i++) parent = parent.parent;
    for (let i = 0; parent !== null && i < n.segs.length - 1; i++) parent = parent.child(n.segs[i]) ?? null;
    if (parent === null || n.segs.length === 0) fail(`can't create ${nameText(n)}: its scope doesn't exist`);
    const seg = n.segs[n.segs.length - 1];
    if (parent.child(seg) !== undefined) fail(`${parent.child(seg)!.path()} already exists`);
    const node = parent.add(seg);
    node.obj = obj;
    if (obj.type === METHOD) (obj as Method).node = node;
    const f = this.frame;
    if (f.method !== null) {
      node.temporary = true;
      if (f.created === null) f.created = [node];
      else f.created.push(node);
    }
    return node;
  }

  private lookupOrFail(n: Name): Node {
    const node = this.lookup(this.frame.scope, n);
    if (node === null) fail(`${nameText(n)} doesn't exist (from ${this.frame.scope.path()})`);
    return node;
  }

  // Loading.

  /**
   * Runs a definition block's top level (DSDT, SSDT): what it declares joins
   * the namespace. The DSDT goes first: its revision decides how wide
   * integers are. An error skips the rest of the scope it's in (logged, and
   * counted in loadErrors); load() throws only if the table can't be read.
   */
  load(t: Table): void {
    if (t.bytes.length < 36) fail(`${t.signature}: ${t.bytes.length} bytes is too short for a table`);
    if (t.signature === "DSDT") this.wide = t.bytes[8] >= 2;
    this.tables.push(t);
    const code = this.code;
    const pc = this.pc;
    const frame = this.frame;
    this.setCode(t.bytes);
    this.pc = 36;
    this.frame = new Frame(this.root, null);
    // The outermost load or call times itself.
    if (this.running++ === 0) this.runStart = this.host.now();
    try {
      this.body(this.root, this.codeEnd);
    } finally {
      if (--this.running === 0) this.busyMs += this.host.now() - this.runStart;
      this.setCode(code);
      this.pc = pc;
      this.frame = frame;
    }
  }

  private setCode(code: Uint8Array): void {
    this.code = code;
    this.codeEnd = code.length;
  }

  // A scope's body (a table's top level, Scope, Device, ...). While loading,
  // an error skips the rest of the body it's in, not the whole table.
  private body(scope: Node, end: number): void {
    const saved = this.frame.scope;
    this.frame.scope = scope;
    try {
      if (this.frame.method !== null) {
        const s = this.list(end);
        if (s !== NEXT) fail("Return, Break or Continue in a scope body");
      } else
        while (this.pc < end) {
          const start = this.pc;
          try {
            if (this.list(end, true) !== NEXT) fail("Return, Break or Continue at load time");
          } catch (e) {
            this.loadErrors++;
            this.log(`load error in ${scope.path()} at ${start}: ${e instanceof Error ? e.message : e}`);
            this.pc = end;
          }
        }
    } finally {
      this.frame.scope = saved;
    }
    this.pc = end;
  }

  // Running.

  /** Calls a method (or reads an object) with `args`: what it returns, UNINITIALIZED for nothing. */
  call(node: Node, args: Obj[]): Obj {
    const o = node.obj;
    if (o.type !== METHOD) return this.value(node);
    const m = o as Method;
    if (m.native !== null) return m.native(args);
    if (m.code === null) fail(`${node.path()} has no body`);
    if (m.active >= MAX_CALL_DEPTH || this.depth >= MAX_CALL_DEPTH) fail(`${node.path()}: calls nested too deep`);
    const code = this.code;
    const pc = this.pc;
    const frame = this.frame;
    const f = new Frame(node, m);
    for (let i = 0; i < args.length && i < 7; i++) f.arg(i).obj = args[i];
    if (m.code !== code) this.setCode(m.code);
    this.pc = m.start;
    this.frame = f;
    m.active++;
    this.depth++;
    if (this.running++ === 0) this.runStart = this.host.now();
    if (m.serialized) {
      if (m.mutex === null) m.mutex = new Mutex(m.syncLevel);
      m.mutex.depth++;
    }
    try {
      this.list(m.end);
      return f.ret;
    } finally {
      if (m.mutex !== null && m.serialized) m.mutex.depth--;
      m.active--;
      this.depth--;
      if (--this.running === 0) this.busyMs += this.host.now() - this.runStart;
      const created = f.created;
      if (created !== null) for (let i = created.length - 1; i >= 0; i--) created[i].remove();
      if (this.code !== code) this.setCode(code);
      this.pc = pc;
      this.frame = frame;
    }
  }

  // A TermList up to `end`: NEXT, or how control left it (Break, Continue,
  // Return). `once`: just one term (the load-time loop's step).
  private list(end: number, once = false): number {
    while (this.pc < end) {
      const op = this.code[this.pc];
      if (op === 0xa0 || op === 0xa1 || op === 0xa2 || op === 0xa5 || op === 0x9f || op === 0xa4) this.ops++;
      switch (op) {
        case 0xa0: {
          // If (predicate) {...} [Else {...}]
          this.pc++;
          const thenEnd = this.pkgEnd();
          const taken = !U.isZero(this.int(this.term()));
          let s = NEXT;
          if (taken) s = this.list(thenEnd);
          this.pc = thenEnd;
          if (this.pc < end && this.code[this.pc] === 0xa1) {
            this.pc++;
            const elseEnd = this.pkgEnd();
            if (!taken && s === NEXT) s = this.list(elseEnd);
            this.pc = elseEnd;
          }
          if (s !== NEXT) return s;
          break;
        }
        case 0xa1: {
          // An Else without its If: skipped.
          this.pc++;
          this.pc = this.pkgEnd();
          break;
        }
        case 0xa2: {
          this.pc++;
          const loopEnd = this.pkgEnd();
          const predicate = this.pc;
          const start = this.host.now();
          for (;;) {
            this.pc = predicate;
            if (U.isZero(this.int(this.term()))) break;
            const s = this.list(loopEnd);
            if (s === BREAK) break;
            if (s === RETURN) return s;
            if (this.host.now() - start > LOOP_TIMEOUT_MS) fail("a While loop ran for 30 seconds");
          }
          this.pc = loopEnd;
          break;
        }
        case 0xa5:
          this.pc++;
          return BREAK;
        case 0x9f:
          this.pc++;
          return CONTINUE;
        case 0xa4: {
          this.pc++;
          this.frame.ret = this.storable(this.term());
          return RETURN;
        }
        case 0xa3:
        case 0xcc:
          this.pc++;
          break;
        default:
          this.term();
      }
      if (once) break;
    }
    return NEXT;
  }

  private int(o: Obj): U64 {
    return this.toInteger(o, false);
  }

  // One term: a declaration (returns UNINITIALIZED) or an expression.
  private term(): Obj {
    const start = this.pc;
    const op = this.byte();
    this.ops++;
    if (isNameLead(op)) {
      this.pc--;
      return this.nameTerm();
    }
    if (op >= 0x60 && op <= 0x6e) return this.frame.value(op - 0x60);
    switch (op) {
      case 0x00:
        return this.integer(U.ZERO);
      case 0x01:
        return this.integer(U.ONE);
      case 0xff:
        return this.integer(this.ones());
      case 0x0a:
        return this.integer(U.u64(this.byte()));
      case 0x0b:
        return this.integer(U.u64(this.word()));
      case 0x0c:
        return this.integer(U.u64(this.dword()));
      case 0x0e: {
        const lo = this.dword();
        return this.integer(new U64(this.dword(), lo));
      }
      case 0x0d: {
        let s = "";
        for (let b = this.byte(); b !== 0; b = this.byte()) s += String.fromCharCode(b);
        return new Str(s);
      }
      case 0x06: {
        // Alias (source, alias)
        const src = this.name();
        const dst = this.name();
        const node = this.lookupOrFail(src);
        this.create(dst, node.obj);
        return UNINITIALIZED;
      }
      case 0x08: {
        const n = this.name();
        const v = this.term();
        this.create(n, v);
        return UNINITIALIZED;
      }
      case 0x10: {
        const end = this.pkgEnd();
        const n = this.name();
        const node = this.lookup(this.frame.scope, n);
        if (node === null) {
          this.pc = end;
          fail(`Scope (${nameText(n)}): no such scope`);
        }
        this.body(node, end);
        return UNINITIALIZED;
      }
      case 0x11:
        return this.buffer();
      case 0x12:
      case 0x13:
        return this.pkg(op === 0x13);
      case 0x14: {
        const end = this.pkgEnd();
        const n = this.name();
        const flags = this.byte();
        const m = new Method(flags & 7, (flags & 8) !== 0, flags >>> 4);
        m.code = this.code;
        m.start = this.pc;
        m.end = end;
        this.create(n, m);
        this.pc = end;
        return UNINITIALIZED;
      }
      case 0x15: {
        // External (name, type, argument count): a declaration only.
        this.name();
        this.pc += 2;
        return UNINITIALIZED;
      }
      case 0x5b:
        return this.extended(start);
      case 0x70: {
        const v = this.term();
        this.store(this.target(), v);
        return v;
      }
      case 0x71:
        return refOf(this.superName());
      case 0x72:
      case 0x74:
      case 0x77:
      case 0x79:
      case 0x7a:
      case 0x7b:
      case 0x7c:
      case 0x7d:
      case 0x7e:
      case 0x7f:
      case 0x85:
        return this.binary(op);
      case 0x73:
        return this.concat();
      case 0x75:
      case 0x76: {
        const t = this.superName();
        const v = this.int(this.read(t));
        const r = this.integer(op === 0x75 ? U.add(v, U.ONE) : U.sub(v, U.ONE));
        this.store(t, r);
        return r;
      }
      case 0x78: {
        const a = this.int(this.term());
        const b = this.int(this.term());
        const remT = this.target();
        const quoT = this.target();
        if (U.isZero(b)) fail("Divide by zero");
        const [q, r] = U.divmod(a, b);
        const quo = this.integer(q);
        this.store(remT, this.integer(r));
        this.store(quoT, quo);
        return quo;
      }
      case 0x80: {
        const r = this.integer(U.not(this.int(this.term())));
        this.store(this.target(), r);
        return r;
      }
      case 0x81:
      case 0x82: {
        const v = this.int(this.term());
        let r = 0;
        if (op === 0x81) {
          for (let i = 63; i >= 0 && r === 0; i--) if (U.testBit(v, i)) r = i + 1;
        } else for (let i = 0; i < 64 && r === 0; i++) if (U.testBit(v, i)) r = i + 1;
        const res = this.integer(U.u64(r));
        this.store(this.target(), res);
        return res;
      }
      case 0x83:
        return this.derefOf(this.term());
      case 0x84: {
        const a = this.toBuffer(this.term());
        const b = this.toBuffer(this.term());
        const strip = (x: Uint8Array) => (x.length >= 2 && x[x.length - 2] === 0x79 ? x.length - 2 : x.length);
        const la = strip(a);
        const lb = strip(b);
        const out = new Uint8Array(la + lb + 2);
        out.set(a.subarray(0, la), 0);
        out.set(b.subarray(0, lb), la);
        out[la + lb] = 0x79;
        const r = new Buffer(out);
        this.store(this.target(), r);
        return r;
      }
      case 0x86: {
        const t = this.superName();
        const v = this.int(this.term());
        if (t === null || t.kind !== REF_NAMED) fail("Notify of something that isn't a named object");
        this.notify(t.node as Node, U.num(v));
        return UNINITIALIZED;
      }
      case 0x87: {
        const o = this.derefIfRef(this.read(this.superName()));
        let n = 0;
        if (o.type === STRING) n = (o as Str).s.length;
        else if (o.type === BUFFER) n = (o as Buffer).data.length;
        else if (o.type === PACKAGE) n = (o as Package).items.length;
        else fail(`SizeOf a ${typeName(o.type)}`);
        return this.integer(U.u64(n));
      }
      case 0x88:
        return this.index();
      case 0x89:
        return this.match();
      case 0x8a:
      case 0x8b:
      case 0x8c:
      case 0x8d:
      case 0x8f: {
        const buf = this.term();
        const at = U.num(this.int(this.term()));
        const n = this.name();
        if (buf.type !== BUFFER) fail(`Create*Field on a ${typeName(buf.type)}`);
        const bits = op === 0x8a ? 32 : op === 0x8b ? 16 : op === 0x8c ? 8 : op === 0x8d ? 1 : 64;
        this.create(n, new BufferField(buf as Buffer, op === 0x8d ? at : at * 8, bits));
        return UNINITIALIZED;
      }
      case 0x8e: {
        const t = this.superName();
        let o: Obj;
        if (t !== null && t.kind === REF_NAMED) o = (t.node as Node).obj;
        else o = this.read(t);
        return this.integer(U.u64(o.type === REFERENCE ? 0 : o.type));
      }
      case 0x90:
      case 0x91: {
        const a = !U.isZero(this.int(this.term()));
        const b = !U.isZero(this.int(this.term()));
        return this.bool(op === 0x90 ? a && b : a || b);
      }
      case 0x92: {
        const next = this.code[this.pc];
        if (next === 0x93 || next === 0x94 || next === 0x95) {
          this.pc++;
          return this.bool(!this.compare(next));
        }
        return this.bool(U.isZero(this.int(this.term())));
      }
      case 0x93:
      case 0x94:
      case 0x95:
        return this.bool(this.compare(op));
      case 0x96: {
        const r = new Buffer(this.toBuffer(this.term()).slice());
        this.store(this.target(), r);
        return r;
      }
      case 0x97:
      case 0x98: {
        const r = new Str(this.explicitString(this.term(), op === 0x98));
        this.store(this.target(), r);
        return r;
      }
      case 0x99: {
        const r = this.integer(this.toInteger(this.term(), true));
        this.store(this.target(), r);
        return r;
      }
      case 0x9c: {
        const src = this.toBuffer(this.term());
        const lim = this.int(this.term());
        let n = src.length;
        if (!U.eq(lim, this.ones()) && U.num(lim) < n) n = U.num(lim);
        let s = "";
        for (let i = 0; i < n && src[i] !== 0; i++) s += String.fromCharCode(src[i]);
        const r = new Str(s);
        this.store(this.target(), r);
        return r;
      }
      case 0x9d: {
        // CopyObject: replaces the target, no conversion.
        const v = this.term();
        const t = this.target();
        if (t !== null) {
          const w = this.storable(v);
          if (t.kind === REF_DEBUG) this.debugLog(describe(w));
          else this.overwrite(t, w);
        }
        return v;
      }
      case 0x9e:
        return this.mid();
    }
    this.pc = start;
    fail(`unknown opcode ${hex2(op)} at ${start}`);
  }

  private extended(start: number): Obj {
    const op = this.byte();
    switch (op) {
      case 0x01: {
        const n = this.name();
        this.create(n, new Mutex(this.byte() & 0x0f));
        return UNINITIALIZED;
      }
      case 0x02:
        this.create(this.name(), new Event());
        return UNINITIALIZED;
      case 0x12: {
        // CondRefOf (name, target): the reference if the name exists.
        let ref: Ref | null = null;
        const b = this.code[this.pc];
        if (isNameLead(b)) {
          const node = this.lookup(this.frame.scope, this.name());
          if (node !== null) {
            ref = new Ref(REF_NAMED);
            ref.node = node;
          }
        } else {
          const t = this.superName();
          if (t !== null && !(t.slot !== null && t.slot.obj.type === UNINIT)) ref = refOf(t);
        }
        const target = this.target();
        if (ref === null) return this.bool(false);
        this.store(target, ref);
        return this.bool(true);
      }
      case 0x13: {
        const buf = this.term();
        const bit = U.num(this.int(this.term()));
        const bits = U.num(this.int(this.term()));
        const n = this.name();
        if (buf.type !== BUFFER) fail(`CreateField on a ${typeName(buf.type)}`);
        this.create(n, new BufferField(buf as Buffer, bit, bits));
        return UNINITIALIZED;
      }
      case 0x1f: {
        // LoadTable (signature, OEM ID, OEM table ID, root path, parameter path, parameter)
        const sig = this.stringOf(this.term());
        const oem = this.stringOf(this.term());
        const oemTable = this.stringOf(this.term());
        this.term();
        this.term();
        this.term();
        const t = this.host.findTable !== undefined ? this.host.findTable(sig, oem, oemTable) : null;
        if (t === null) return this.integer(U.ZERO);
        const saved = this.frame;
        this.frame = new Frame(this.root, null);
        try {
          this.load(t);
        } finally {
          this.frame = saved;
        }
        return this.integer(this.ones());
      }
      case 0x20:
      case 0x2a:
        fail(op === 0x20 ? "Load from a region isn't supported" : "Unload isn't supported");
      case 0x21: {
        const us = U.num(this.int(this.term()));
        if (this.host.stall !== undefined) this.host.stall(us);
        else this.spin(us / 1000);
        this.busyMs -= us / 1000;
        return UNINITIALIZED;
      }
      case 0x22: {
        const ms = U.num(this.int(this.term()));
        if (this.host.sleep !== undefined) this.host.sleep(ms);
        else this.spin(ms);
        this.busyMs -= ms;
        return UNINITIALIZED;
      }
      case 0x23: {
        const t = this.superName();
        this.word();
        const m = this.read(t);
        if (m.type !== MUTEX) fail(`Acquire of a ${typeName(m.type)}`);
        (m as Mutex).depth++;
        return this.bool(false);
      }
      case 0x27: {
        const m = this.read(this.superName());
        if (m.type !== MUTEX) fail(`Release of a ${typeName(m.type)}`);
        if ((m as Mutex).depth > 0) (m as Mutex).depth--;
        return UNINITIALIZED;
      }
      case 0x24:
      case 0x26: {
        const e = this.read(this.superName());
        if (e.type !== EVENT) fail(`Signal/Reset of a ${typeName(e.type)}`);
        (e as Event).count = op === 0x24 ? (e as Event).count + 1 : 0;
        return UNINITIALIZED;
      }
      case 0x25: {
        const e = this.read(this.superName());
        this.term();
        if (e.type !== EVENT) fail(`Wait on a ${typeName(e.type)}`);
        const ev = e as Event;
        if (ev.count > 0) {
          ev.count--;
          return this.bool(false);
        }
        return this.bool(true); // timed out: nothing else can signal it
      }
      case 0x28:
      case 0x29: {
        const v = this.int(this.term());
        let r = U.ZERO;
        if (op === 0x28) {
          let mul = U.ONE;
          for (let i = 0; i < 16; i++) {
            const d = U.num(U.and(U.shr(v, 4 * i), U.u64(15)));
            r = U.add(r, U.mul(U.u64(d), mul));
            mul = U.mul(mul, U.u64(10));
          }
        } else {
          let x = v;
          for (let i = 0; i < 16 && !U.isZero(x); i++) {
            const [q, d] = U.divmod(x, U.u64(10));
            r = U.or(r, U.shl(d, 4 * i));
            x = q;
          }
        }
        const res = this.integer(r);
        this.store(this.target(), res);
        return res;
      }
      case 0x30:
        return this.integer(U.u64(1));
      case 0x31:
        return DEBUG_OBJECT;
      case 0x32: {
        const type = this.byte();
        const code = this.dword();
        const arg = this.int(this.term());
        fail(`Fatal (${hex(type)}, ${hex(code)}, 0x${U.hexDigits(arg)})`);
      }
      case 0x33:
        return this.integer(U.u64(Math.floor(this.host.now() * 10000)));
      case 0x80: {
        const n = this.name();
        const space = this.byte();
        const offset = this.int(this.term());
        const length = U.num(this.int(this.term()));
        const node = this.create(n, UNINITIALIZED);
        node.obj = new Region(space, offset, length, node);
        return UNINITIALIZED;
      }
      case 0x88: {
        // DataRegion (signature, OEM ID, OEM table ID): a table, read-only.
        const n = this.name();
        const sig = this.stringOf(this.term());
        const oem = this.stringOf(this.term());
        const oemTable = this.stringOf(this.term());
        const t = this.tables.find((x) => x.signature === sig && (oem === "" || x.oemId === oem) && (oemTable === "" || x.oemTableId === oemTable));
        const found = t ?? (this.host.findTable !== undefined ? this.host.findTable(sig, oem, oemTable) : null);
        if (found === null || found === undefined) fail(`DataTableRegion: no ${sig} table`);
        const node = this.create(n, UNINITIALIZED);
        node.obj = new Region(SPACE_TABLE, U.u64(found.address), found.bytes.length, node);
        return UNINITIALIZED;
      }
      case 0x81:
      case 0x86:
      case 0x87:
        this.fields(op);
        return UNINITIALIZED;
      case 0x82:
      case 0x85: {
        const end = this.pkgEnd();
        const node = this.create(this.name(), new Scoped(op === 0x82 ? DEVICE : THERMAL_ZONE));
        this.body(node, end);
        return UNINITIALIZED;
      }
      case 0x83: {
        const end = this.pkgEnd();
        const n = this.name();
        const s = new Scoped(PROCESSOR);
        s.info = [this.byte(), this.dword(), this.byte()];
        this.body(this.create(n, s), end);
        return UNINITIALIZED;
      }
      case 0x84: {
        const end = this.pkgEnd();
        const n = this.name();
        const s = new Scoped(POWER_RESOURCE);
        s.info = [this.byte(), this.word()];
        this.body(this.create(n, s), end);
        return UNINITIALIZED;
      }
    }
    this.pc = start;
    fail(`unknown opcode 5B ${hex2(op)} at ${start}`);
  }

  // A name as a term: a method call (with its arguments), or the object's value.
  private nameTerm(): Obj {
    const n = this.name();
    const node = this.lookup(this.frame.scope, n);
    if (node === null) fail(`${nameText(n)} doesn't exist (from ${this.frame.scope.path()})`);
    if (node.obj.type === METHOD) {
      const m = node.obj as Method;
      const args: Obj[] = [];
      for (let i = 0; i < m.argCount; i++) args.push(this.term());
      const r = this.call(node, args);
      return r.type === UNINIT ? this.integer(U.ZERO) : r;
    }
    return this.value(node);
  }

  /** A named object's value: fields are read, the rest is the object itself. */
  value(node: Node): Obj {
    const o = node.obj;
    if (o.type === FIELD_UNIT) return this.fromBits(readField(o as FieldUnit, this), (o as FieldUnit).bitLength);
    if (o.type === BUFFER_FIELD) return this.fromBits(readBufferField(o as BufferField), (o as BufferField).bitLength);
    return o;
  }

  // Bits read from a field: an Integer if they fit, a Buffer if not.
  private fromBits(b: Uint8Array, bits: number): Obj {
    if (bits <= this.intBytes() * 8) return this.integer(U.fromBytes(b, 0, b.length));
    return new Buffer(b);
  }

  private buffer(): Buffer {
    const end = this.pkgEnd();
    const size = U.num(this.int(this.term()));
    const init = end - this.pc;
    const data = new Uint8Array(size > init ? size : init);
    for (let i = 0; i < init; i++) data[i] = this.code[this.pc + i];
    this.pc = end;
    return new Buffer(data);
  }

  private pkg(variable: boolean): Package {
    const end = this.pkgEnd();
    const count = variable ? U.num(this.int(this.term())) : this.byte();
    const items: Obj[] = [];
    while (this.pc < end) {
      if (isNameLead(this.code[this.pc])) {
        // A name: a reference to it (or the name itself, if it isn't there yet).
        const n = this.name();
        const node = this.lookup(this.frame.scope, n);
        if (node !== null) {
          const r = new Ref(REF_NAMED);
          r.node = node;
          items.push(r);
        } else {
          const s = new Str(nameText(n));
          s.scope = this.frame.scope;
          items.push(s);
        }
      } else items.push(this.term());
    }
    while (items.length < count) items.push(UNINITIALIZED);
    this.pc = end;
    return new Package(items);
  }

  // Field, IndexField, BankField: a list of field units in a region.
  private fields(op: number): void {
    const end = this.pkgEnd();
    let region: Region | null = null;
    let index: FieldUnit | null = null;
    let data: FieldUnit | null = null;
    let bank: FieldUnit | null = null;
    let bankValue: Obj | null = null;
    let kind = FIELD_NORMAL;
    if (op === 0x81 || op === 0x87) {
      const r = this.lookupOrFail(this.name()).obj;
      if (r.type !== REGION) fail(`a Field in a ${typeName(r.type)}`);
      region = r as Region;
    }
    if (op === 0x86) {
      kind = FIELD_INDEX;
      const i = this.lookupOrFail(this.name()).obj;
      const d = this.lookupOrFail(this.name()).obj;
      if (i.type !== FIELD_UNIT || d.type !== FIELD_UNIT) fail("IndexField registers must be fields");
      index = i as FieldUnit;
      data = d as FieldUnit;
    }
    if (op === 0x87) {
      kind = FIELD_BANK;
      const b = this.lookupOrFail(this.name()).obj;
      if (b.type !== FIELD_UNIT) fail("BankField's bank register must be a field");
      bank = b as FieldUnit;
      bankValue = this.term();
    }
    let flags = this.byte();
    let bit = 0;
    while (this.pc < end) {
      const b = this.code[this.pc];
      if (b === 0x00) {
        this.pc++;
        bit += this.pkgLength();
      } else if (b === 0x01) {
        this.pc++;
        const type = this.byte();
        this.byte();
        flags = (flags & 0xf0) | (type & 0x0f);
      } else if (b === 0x03) {
        this.pc++;
        const type = this.byte();
        this.byte();
        this.byte();
        flags = (flags & 0xf0) | (type & 0x0f);
      } else if (b === 0x02) {
        // Connection (resource or name): GPIO/serial bus connections, which nothing here handles.
        this.pc++;
        if (this.code[this.pc] === 0x11) this.buffer();
        else this.name();
      } else {
        const seg = this.nameSeg();
        const bits = this.pkgLength();
        const f = new FieldUnit(kind, bit, bits, flags & 0x0f, (flags & 0x10) !== 0, (flags >>> 5) & 3);
        f.region = region;
        f.index = index;
        f.data = data;
        f.bank = bank;
        f.bankValue = bankValue;
        if (bankValue !== null) f.bankValueBytes = this.storage(bankValue);
        this.create({ root: false, up: 0, segs: [seg] }, f);
        bit += bits;
      }
    }
    this.pc = end;
  }

  // Targets: where a result goes. null is no target.
  private target(): Ref | null {
    const b = this.code[this.pc];
    if (b === 0x00) {
      this.pc++;
      return null;
    }
    return this.superName();
  }

  private superName(): Ref | null {
    const b = this.code[this.pc];
    if (b >= 0x60 && b <= 0x6e) {
      this.pc++;
      const r = new Ref(b <= 0x67 ? REF_LOCAL : REF_ARG);
      r.slot = b <= 0x67 ? this.frame.local(b - 0x60) : this.frame.arg(b - 0x68);
      r.index = b <= 0x67 ? b - 0x60 : b - 0x68;
      return r;
    }
    if (b === 0x5b && this.code[this.pc + 1] === 0x31) {
      this.pc += 2;
      return new Ref(REF_DEBUG);
    }
    if (b === 0x00) {
      this.pc++;
      return null;
    }
    if (isNameLead(b)) {
      const n = this.name();
      const node = this.lookupOrFail(n);
      if (node.obj.type === METHOD) {
        // A method returning a reference.
        const m = node.obj as Method;
        const args: Obj[] = [];
        for (let i = 0; i < m.argCount; i++) args.push(this.term());
        const v = this.call(node, args);
        if (v.type !== REFERENCE) fail(`${node.path()} as a target returned a ${typeName(v.type)}`);
        return v as Ref;
      }
      const r = new Ref(REF_NAMED);
      r.node = node;
      return r;
    }
    // RefOf, DerefOf, Index, or a method call: something that gives a reference.
    const v = this.term();
    if (v.type === DEBUG) return new Ref(REF_DEBUG);
    if (v.type !== REFERENCE) fail(`a target that is a ${typeName(v.type)}`);
    return v as Ref;
  }

  /** What a reference refers to (fields read). */
  private derefRef(r: Ref): Obj {
    switch (r.kind) {
      case REF_NAMED:
        return this.value(r.node as Node);
      case REF_SLOT:
      case REF_LOCAL:
      case REF_ARG:
        return (r.slot as Slot).obj;
      case REF_ELEMENT: {
        const o = (r.pkg as Package).items[r.index];
        if (o.type === STRING && (o as Str).scope !== null) {
          const node = this.find((o as Str).s, (o as Str).scope as Node);
          if (node !== null) return this.value(node);
        }
        return o;
      }
      case REF_BYTE:
        return this.integer(U.u64((r.buf as Buffer).data[r.index]));
      case REF_CHAR:
        return this.integer(U.u64((r.str as Str).s.charCodeAt(r.index)));
    }
    return DEBUG_OBJECT;
  }

  private derefIfRef(o: Obj): Obj {
    return o.type === REFERENCE ? this.derefRef(o as Ref) : o;
  }

  // DerefOf: a reference's object, or a string naming one.
  private derefOf(o: Obj): Obj {
    if (o.type === REFERENCE) {
      const v = this.derefRef(o as Ref);
      // A package element that is a reference to a named object.
      return v;
    }
    if (o.type === STRING) {
      const node = this.find((o as Str).s, this.frame.scope);
      if (node === null) fail(`DerefOf("${(o as Str).s}"): no such object`);
      return this.value(node);
    }
    fail(`DerefOf a ${typeName(o.type)}`);
  }

  /** A target's current value (Increment, SizeOf, Acquire, ...). */
  private read(t: Ref | null): Obj {
    if (t === null) fail("no object");
    if (t.kind === REF_NAMED) {
      const node = t.node as Node;
      return node.obj.type === METHOD ? this.call(node, []) : this.value(node);
    }
    if (t.kind === REF_DEBUG) return DEBUG_OBJECT;
    if (t.kind === REF_LOCAL || t.kind === REF_ARG) {
      const o = (t.slot as Slot).obj;
      // An argument holding a reference reads (and writes) through it.
      return t.kind === REF_ARG && o.type === REFERENCE ? this.derefRef(o as Ref) : o;
    }
    return this.derefRef(t);
  }

  private index(): Obj {
    const src = this.term();
    const i = U.num(this.int(this.term()));
    const t = this.target();
    let r: Ref;
    if (src.type === PACKAGE) {
      if (i >= (src as Package).items.length) fail(`Index ${i} past the end of a package of ${(src as Package).items.length}`);
      r = new Ref(REF_ELEMENT);
      r.pkg = src as Package;
    } else if (src.type === BUFFER) {
      if (i >= (src as Buffer).data.length) fail(`Index ${i} past the end of a buffer of ${(src as Buffer).data.length}`);
      r = new Ref(REF_BYTE);
      r.buf = src as Buffer;
    } else if (src.type === STRING) {
      if (i >= (src as Str).s.length) fail(`Index ${i} past the end of a string of ${(src as Str).s.length}`);
      r = new Ref(REF_CHAR);
      r.str = src as Str;
    } else fail(`Index into a ${typeName(src.type)}`);
    r.index = i;
    this.store(t, r);
    return r;
  }

  private match(): Obj {
    const p = this.term();
    const op1 = this.byte();
    const v1 = this.term();
    const op2 = this.byte();
    const v2 = this.term();
    const start = U.num(this.int(this.term()));
    if (p.type !== PACKAGE) fail(`Match on a ${typeName(p.type)}`);
    const test = (op: number, item: Obj, v: Obj): boolean => {
      if (op === 0) return true;
      if (item.type !== INTEGER && item.type !== STRING && item.type !== BUFFER) return false;
      const c = this.cmpObjects(item, v);
      switch (op) {
        case 1:
          return c === 0;
        case 2:
          return c <= 0;
        case 3:
          return c < 0;
        case 4:
          return c >= 0;
        case 5:
          return c > 0;
      }
      return false;
    };
    const items = (p as Package).items;
    for (let i = start; i < items.length; i++) {
      const item = this.derefIfRef(items[i]);
      if (test(op1, item, v1) && test(op2, item, v2)) return this.integer(U.u64(i));
    }
    return this.integer(this.ones());
  }

  private mid(): Obj {
    const src = this.term();
    const at = U.num(this.int(this.term()));
    const len = U.num(this.int(this.term()));
    let r: Obj;
    if (src.type === STRING) {
      const s = (src as Str).s;
      r = new Str(at >= s.length ? "" : s.slice(at, at + len));
    } else {
      const b = this.toBuffer(src);
      r = new Buffer(at >= b.length ? new Uint8Array(0) : b.slice(at, Math.min(b.length, at + len)));
    }
    this.store(this.target(), r);
    return r;
  }

  private binary(op: number): Obj {
    const a = this.int(this.term());
    const b = this.int(this.term());
    let r: U64;
    switch (op) {
      case 0x72:
        r = U.add(a, b);
        break;
      case 0x74:
        r = U.sub(a, b);
        break;
      case 0x77:
        r = U.mul(a, b);
        break;
      case 0x79:
        r = U.shl(a, U.num(b) > 64 ? 64 : U.num(b));
        break;
      case 0x7a:
        r = U.shr(a, U.num(b) > 64 ? 64 : U.num(b));
        break;
      case 0x7b:
        r = U.and(a, b);
        break;
      case 0x7c:
        r = U.not(U.and(a, b));
        break;
      case 0x7d:
        r = U.or(a, b);
        break;
      case 0x7e:
        r = U.not(U.or(a, b));
        break;
      case 0x7f:
        r = U.xor(a, b);
        break;
      default:
        if (U.isZero(b)) fail("Mod by zero");
        r = U.divmod(a, b)[1];
    }
    const res = this.integer(r);
    this.store(this.target(), res);
    return res;
  }

  // Compares by the first operand's type: -1, 0, 1.
  private cmpObjects(a: Obj, b: Obj): number {
    if (a.type === INTEGER) return U.cmp((a as Integer).v, this.int(b));
    if (a.type === STRING) {
      const x = (a as Str).s;
      const y = this.stringOf(b);
      return x === y ? 0 : x < y ? -1 : 1;
    }
    if (a.type === BUFFER) {
      const x = (a as Buffer).data;
      const y = this.toBuffer(b);
      for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
    }
    fail(`comparing a ${typeName(a.type)}`);
  }

  private compare(op: number): boolean {
    const a = this.derefIfRef(this.term());
    const b = this.derefIfRef(this.term());
    const c = this.cmpObjects(a, b);
    return op === 0x93 ? c === 0 : op === 0x94 ? c > 0 : c < 0;
  }

  private concat(): Obj {
    const a = this.derefIfRef(this.term());
    const b = this.derefIfRef(this.term());
    let r: Obj;
    if (a.type === INTEGER) {
      const w = this.intBytes();
      const out = new Uint8Array(2 * w);
      out.set(U.toBytes((a as Integer).v, w), 0);
      out.set(U.toBytes(this.int(b), w), w);
      r = new Buffer(out);
    } else if (a.type === BUFFER) {
      const x = (a as Buffer).data;
      const y = this.toBuffer(b);
      const out = new Uint8Array(x.length + y.length);
      out.set(x, 0);
      out.set(y, x.length);
      r = new Buffer(out);
    } else {
      const text = (o: Obj) => (o.type === STRING || o.type === INTEGER || o.type === BUFFER ? this.stringOf(o) : `[${typeName(o.type)} Object]`);
      r = new Str(text(a) + text(b));
    }
    this.store(this.target(), r);
    return r;
  }

  // Conversions.

  /** An operand as an integer: strings are hex (ToInteger: also decimal and 0x), buffers little-endian. */
  toInteger(o: Obj, explicit: boolean): U64 {
    switch (o.type) {
      case INTEGER:
        return (o as Integer).v;
      case BUFFER: {
        const d = (o as Buffer).data;
        return this.trunc(U.fromBytes(d, 0, Math.min(d.length, this.intBytes())));
      }
      case STRING: {
        let s = (o as Str).s.trim();
        let base = 16;
        if (s.startsWith("0x") || s.startsWith("0X")) s = s.slice(2);
        else if (explicit) base = 10;
        let v = U.ZERO;
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i);
          let d = -1;
          if (c >= 48 && c <= 57) d = c - 48;
          else if (base === 16 && c >= 65 && c <= 70) d = c - 55;
          else if (base === 16 && c >= 97 && c <= 102) d = c - 87;
          if (d < 0) break;
          v = U.add(U.mul(v, U.u64(base)), U.u64(d));
        }
        return this.trunc(v);
      }
      case FIELD_UNIT:
      case BUFFER_FIELD:
        return this.int(this.fromBits(o.type === FIELD_UNIT ? readField(o as FieldUnit, this) : readBufferField(o as BufferField), 64));
      case REFERENCE:
        return this.toInteger(this.derefRef(o as Ref), explicit);
    }
    fail(`a ${typeName(o.type)} where an integer was wanted`);
  }

  private toBuffer(o: Obj): Uint8Array {
    switch (o.type) {
      case BUFFER:
        return (o as Buffer).data;
      case INTEGER:
        return U.toBytes((o as Integer).v, this.intBytes());
      case STRING: {
        const s = (o as Str).s;
        const b = new Uint8Array(s.length + 1);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
        return b;
      }
      case REFERENCE:
        return this.toBuffer(this.derefRef(o as Ref));
    }
    fail(`a ${typeName(o.type)} where a buffer was wanted`);
  }

  /** Implicit conversion to a string: integers in hex, buffers as hex bytes. */
  stringOf(o: Obj): string {
    switch (o.type) {
      case STRING:
        return (o as Str).s;
      case INTEGER: {
        let s = U.hexDigits((o as Integer).v);
        while (s.length < this.intBytes() * 2) s = "0" + s;
        return s;
      }
      case BUFFER: {
        const parts: string[] = [];
        for (const b of (o as Buffer).data) parts.push(hex2(b));
        return parts.join(" ");
      }
      case REFERENCE:
        return this.stringOf(this.derefRef(o as Ref));
    }
    fail(`a ${typeName(o.type)} where a string was wanted`);
  }

  // ToHexString / ToDecimalString, as uACPI writes them.
  private explicitString(o: Obj, isHex: boolean): string {
    o = this.derefIfRef(o);
    if (o.type === STRING) return (o as Str).s;
    if (o.type === INTEGER) return isHex ? "0x" + U.hexDigits((o as Integer).v) : U.decimal((o as Integer).v);
    if (o.type === BUFFER) {
      const parts: string[] = [];
      for (const b of (o as Buffer).data) parts.push(isHex ? "0x" + hex2(b) : b.toString());
      return parts.join(",");
    }
    fail(`To${isHex ? "Hex" : "Decimal"}String of a ${typeName(o.type)}`);
  }

  // The bytes a store copies: an integer's (its width), a string's characters, a buffer's.
  private storage(o: Obj): Uint8Array {
    switch (o.type) {
      case INTEGER:
        return U.toBytes((o as Integer).v, this.intBytes());
      case STRING: {
        const s = (o as Str).s;
        const b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
        return b;
      }
      case BUFFER:
        return (o as Buffer).data;
      case FIELD_UNIT:
      case BUFFER_FIELD:
        return this.storage(this.fromBits(o.type === FIELD_UNIT ? readField(o as FieldUnit, this) : readBufferField(o as BufferField), 1e9));
    }
    fail(`storing a ${typeName(o.type)} into something with a type`);
  }

  // Stores.

  private store(t: Ref | null, v: Obj): void {
    if (t === null) return;
    v = this.storable(v);
    switch (t.kind) {
      case REF_DEBUG:
        this.debugLog(describe(v));
        return;
      case REF_LOCAL: {
        const s = t.slot as Slot;
        if (s.obj.type === REFERENCE) this.storeThrough(s.obj as Ref, v);
        else s.obj = copy(v);
        return;
      }
      case REF_ARG: {
        const s = t.slot as Slot;
        if (s.obj.type === REFERENCE) this.overwrite(s.obj as Ref, v);
        else s.obj = copy(v);
        return;
      }
      default:
        this.storeThrough(t, v);
    }
  }

  // Fields read as values; others stay as they are.
  private storable(v: Obj): Obj {
    if (v.type === FIELD_UNIT) return this.fromBits(readField(v as FieldUnit, this), (v as FieldUnit).bitLength);
    if (v.type === BUFFER_FIELD) return this.fromBits(readBufferField(v as BufferField), (v as BufferField).bitLength);
    return v;
  }

  // Store into what a reference refers to, converting to its type.
  private storeThrough(r: Ref, v: Obj): void {
    switch (r.kind) {
      case REF_NAMED:
        this.storeNamed(r.node as Node, v);
        return;
      case REF_SLOT:
      case REF_LOCAL:
      case REF_ARG: {
        const s = r.slot as Slot;
        if (s.obj.type === REFERENCE) this.storeThrough(s.obj as Ref, v);
        else s.obj = copy(v);
        return;
      }
      case REF_ELEMENT: {
        const p = r.pkg as Package;
        const cur = p.items[r.index];
        if (cur.type === REFERENCE) this.storeThrough(cur as Ref, v);
        else p.items[r.index] = copy(v);
        return;
      }
      case REF_BYTE: {
        const b = this.storage(v);
        (r.buf as Buffer).data[r.index] = b.length ? b[0] : 0;
        return;
      }
      case REF_CHAR:
        fail("strings can't be written through Index");
    }
  }

  // CopyObject, and stores to an argument holding a reference: replace, no conversion.
  private overwrite(r: Ref, v: Obj): void {
    switch (r.kind) {
      case REF_NAMED: {
        const node = r.node as Node;
        node.obj = copy(v);
        if (v.type === METHOD) (v as Method).node = node;
        return;
      }
      case REF_SLOT:
      case REF_LOCAL:
      case REF_ARG:
        (r.slot as Slot).obj = copy(v);
        return;
      case REF_ELEMENT:
        (r.pkg as Package).items[r.index] = copy(v);
        return;
      default:
        this.storeThrough(r, v);
    }
  }

  private storeNamed(node: Node, v: Obj): void {
    const d = node.obj;
    switch (d.type) {
      case FIELD_UNIT:
        writeField(d as FieldUnit, this.storage(v), this);
        return;
      case BUFFER_FIELD:
        writeBufferField(d as BufferField, this.storage(v));
        return;
      case INTEGER: {
        const b = this.storage(v);
        (d as Integer).v = this.trunc(U.fromBytes(b, 0, Math.min(b.length, 8)));
        return;
      }
      case STRING:
        (d as Str).s = v.type === BUFFER ? bufferText((v as Buffer).data) : this.stringOf(v);
        return;
      case BUFFER: {
        const b = this.storage(v);
        const data = (d as Buffer).data;
        for (let i = 0; i < data.length; i++) data[i] = i < b.length ? b[i] : 0;
        return;
      }
      case METHOD:
      case DEVICE:
      case PROCESSOR:
      case THERMAL_ZONE:
      case POWER_RESOURCE:
      case REGION:
      case MUTEX:
      case EVENT:
        fail(`can't store to ${node.path()}, a ${typeName(d.type)}`);
    }
    node.obj = copy(v);
  }

  // RegionHost.

  evalInt(node: Node, name: string): number | null {
    const n = node.child(name);
    if (n === undefined) return null;
    const v = this.derefIfRef(this.call(n, []));
    if (v.type !== INTEGER) return null;
    return U.num((v as Integer).v);
  }

  isDevice(node: Node, ids: string[]): boolean {
    for (const name of ["_HID", "_CID"]) {
      const n = node.child(name);
      if (n === undefined) continue;
      let v: Obj;
      try {
        v = this.call(n, []);
      } catch (_e) {
        continue;
      }
      const list = v.type === PACKAGE ? (v as Package).items : [v];
      for (const x of list) if (ids.indexOf(hardwareId(x)) >= 0) return true;
    }
    return false;
  }
}

function hex(v: number): string {
  return "0x" + v.toString(16).toUpperCase();
}

/** A _HID/_CID value as text: strings as they are, EISA IDs ("PNP0A03") decoded. */
export function hardwareId(o: Obj): string {
  if (o.type === STRING) return (o as Str).s;
  if (o.type !== INTEGER) return "";
  // The ID's bytes are stored big-endian in the low 32 bits: 3 letters of 5 bits, 4 hex digits.
  const v = (o as Integer).v.lo;
  const b = ((v & 0xff) << 24) | (((v >>> 8) & 0xff) << 16) | (((v >>> 16) & 0xff) << 8) | ((v >>> 24) & 0xff);
  const letter = (x: number) => String.fromCharCode(0x40 + (x & 0x1f));
  let digits = ((b >>> 0) & 0xffff).toString(16).toUpperCase();
  while (digits.length < 4) digits = "0" + digits;
  return letter(b >>> 26) + letter(b >>> 21) + letter(b >>> 16) + digits;
}

function refOf(t: Ref | null): Ref {
  if (t === null || t.kind === REF_DEBUG) fail("RefOf needs an object");
  if (t.kind === REF_LOCAL || t.kind === REF_ARG) {
    // RefOf(Arg0) where Arg0 holds a reference is that reference.
    if (t.slot !== null && t.slot.obj.type === REFERENCE) return t.slot.obj as Ref;
    const r = new Ref(REF_SLOT);
    r.slot = t.slot;
    return r;
  }
  return t;
}

/** A copy that shares nothing mutable with `o` (packages deeply). */
export function copy(o: Obj): Obj {
  switch (o.type) {
    case INTEGER:
      return new Integer((o as Integer).v);
    case STRING: {
      const s = new Str((o as Str).s);
      s.scope = (o as Str).scope;
      return s;
    }
    case BUFFER:
      return new Buffer((o as Buffer).data.slice());
    case PACKAGE:
      return new Package((o as Package).items.map((x) => copy(x)));
  }
  return o;
}

function bufferText(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length && b[i] !== 0; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** An object, for logs: `0x1F`, `"text"`, `Buffer {01 02}`, `Package [...]`. */
export function describe(o: Obj, depth = 0): string {
  switch (o.type) {
    case UNINIT:
      return "Uninitialized";
    case INTEGER:
      return "0x" + U.hexDigits((o as Integer).v);
    case STRING:
      return (o as Str).scope !== null ? (o as Str).s : JSON.stringify((o as Str).s);
    case BUFFER: {
      const d = (o as Buffer).data;
      const parts: string[] = [];
      for (let i = 0; i < d.length && i < 32; i++) parts.push(hex2(d[i]));
      return `Buffer {${parts.join(" ")}${d.length > 32 ? ` ... (${d.length} bytes)` : ""}}`;
    }
    case PACKAGE: {
      const items = (o as Package).items;
      if (depth > 2) return `Package (${items.length})`;
      const shown = items.slice(0, 16).map((x) => describe(x, depth + 1));
      return `Package [${shown.join(", ")}${items.length > 16 ? `, ... (${items.length})` : ""}]`;
    }
    case REFERENCE: {
      const r = o as Ref;
      if (r.kind === REF_NAMED) return (r.node as Node).path();
      return `Reference (${r.kind === REF_ELEMENT ? "element " : r.kind === REF_BYTE ? "byte " : ""}${r.index})`;
    }
    case METHOD:
      return `Method (${(o as Method).argCount} arguments)`;
    case REGION: {
      const r = o as Region;
      return `OperationRegion (space ${r.space}, 0x${U.hexDigits(r.offset)}, ${r.length})`;
    }
    case FIELD_UNIT:
      return `FieldUnit (bit ${(o as FieldUnit).bitOffset}, ${(o as FieldUnit).bitLength} bits)`;
  }
  return typeName(o.type);
}
