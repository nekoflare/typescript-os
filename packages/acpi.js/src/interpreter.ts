// An AML interpreter (ACPI 6.5, chapter 20), after uACPI's semantics: the
// DSDT's and SSDTs' bytecode is run as it is parsed, by recursive descent.
// Loading a table runs its top level, which declares the namespace (method
// bodies are kept, not run); evaluating a method runs its body the same
// way, with its arguments and locals in a frame. Names a method creates are
// temporary: they go when it returns. One thread, so mutexes only count.
//
// Stores follow NT (as uACPI does): a named Integer, String or Buffer keeps
// its type and size, and takes the source's bytes; a local, an argument or a
// package element is overwritten, unless it holds a reference, which is
// followed to the end and stored through (an argument's overwriting what it
// refers to). A name that holds a reference is an alias of what it refers
// to. Fields, buffer fields and buffer indices are always written, never
// replaced. Integers are 32 bits wide if the DSDT is of revision 1, 64
// otherwise.
//
// While a table loads, a statement that fails is skipped, and the rest of
// the table loads, as ACPICA does (uACPI gives up on the table).
//
// What it needs of the machine is the host's (host.ts): the time, a log,
// and what operation regions reach.
import type { Host, Table } from "./host.js";
import {
  ACCESS_BUFFER,
  ATTRIB_BYTES,
  ATTRIB_RAW_BYTES,
  ATTRIB_RAW_PROCESS_BYTES,
  argRef,
  bankField,
  BUFFER,
  Buffer,
  BUFFER_FIELD,
  BufferField,
  byteRef,
  charRef,
  DEBUG,
  DEBUG_OBJECT,
  debugRef,
  DEVICE,
  elementRef,
  EVENT,
  Event,
  FIELD_UNIT,
  indexField,
  INTEGER,
  Integer,
  keyName,
  localRef,
  METHOD,
  Method,
  MUTEX,
  Mutex,
  namedRef,
  Node,
  normalField,
  PACKAGE,
  Package,
  POWER_RESOURCE,
  PROCESSOR,
  REF_ARG,
  REF_BYTE,
  REF_CHAR,
  REF_DEBUG,
  REF_ELEMENT,
  REF_LOCAL,
  REF_NAMED,
  REF_SLOT,
  REFERENCE,
  REGION,
  Region,
  Scoped,
  segKey,
  Slot,
  slotRef,
  SPACE_FFIXEDHW,
  SPACE_GSB,
  SPACE_IO,
  SPACE_IPMI,
  SPACE_MEMORY,
  SPACE_PRM,
  SPACE_SMBUS,
  SPACE_TABLE,
  Str,
  STRING,
  THERMAL_ZONE,
  typeName,
  UNINIT,
  UNINITIALIZED,
  NAME_CHANGES,
  changeSlot,
} from "./objects.js";
import type {
  ArgRef,
  ElementRef,
  FieldLayout,
  FieldUnit,
  LocalRef,
  NamedRef,
  NativeMethod,
  Obj,
  Ref,
  SlotRef,
} from "./objects.js";
import { ExtOp, FieldElement, MatchOp, Op } from "./opcodes.js";
import { resourceEnd } from "./resources.js";
import {
  readBufferField,
  readBufferFieldInt,
  readField,
  readFieldInt,
  spaceSupported,
  writeBufferField,
  writeBufferFieldInt,
  writeField,
  writeFieldInt,
  wholeFieldHandler,
} from "./regions.js";
import * as U from "./u64.js";
import { U64 } from "./u64.js";

const NEXT = 0;
const BREAK = 1;
const CONTINUE = 2;
const RETURN = 3;

/**
 * Changes to the namespace that may change how a name is parsed: a method
 * made, removed, put in a name or taken from one, or a name made or
 * removed where one of its scopes' parents has a method of the same name
 * that takes arguments (which a search for it found: data, and a method
 * of none, are parsed alike). Compiled methods count on what their names
 * were while this doesn't change. One count for every interpreter (set(),
 * where a method can be put in a name, doesn't know whose node it is);
 * each counts once it's compiled a method (one compiled after a change
 * checks its names then). `copied`: a method has been put in a name.
 */
const KINDS = { n: 0, copied: false };

function methodKey(key: number): number {
  return Math.imul(key, 0x9e3779b1) >>> 20;
}

/**
 * A method is compiled once it's run JIT_AT times (each call, and each
 * time round one of its loops) in a window of 2^JIT_WINDOW such of any
 * method's: once it's a good part of what's run. A function the engine
 * has just made runs slower than the interpreter until it's run enough
 * to be optimised: compiling every method a table calls a few dozen
 * times made initializing real machines 14% slower, and compiling each
 * _STA that enumerating calls (once each) made it twice as slow.
 */
const JIT_AT = 1000;
const JIT_WINDOW = 16;
/** What the compiler throws for what it can't compile: the method is interpreted. */
const NOT_COMPILED = { notCompiled: true };

/** A method being compiled: what its function uses, and its source. */
class Gen {
  /** Constants and names: K[i] in the source. */
  readonly k: unknown[] = [];
  readonly lines: string[] = [];
  temps = 0;
  labels = 0;
  /** The enclosing While's labels: its loop's, its body's. */
  loop: number = -1;
  /** The label of the TermList it's in. */
  list: number = -1;
  /** sites' index in K. */
  sitesAt = -1;
  /**
   * What it took its names to be: each name, then its argument count
   * (that of a method it calls; -1: data, or a method of none).
   */
  readonly sites: (Name | number)[] = [];
  /** Names' caches: N{i}, the node, while G{i}, its segments' changes, holds. */
  caches = 0;
  constructor(readonly method: Method) {}
  /** `x`'s index in K: an offset or a count goes into the source as a number. */
  constant(x: unknown): number {
    this.k.push(x);
    return this.k.length - 1;
  }
  temp(): string {
    return `t${this.temps++}`;
  }
}

/** Calls, and tables' loads (Load, LoadTable), nested in one another. */
const MAX_CALL_DEPTH = 256;
/**
 * The most bytes a Buffer, a String or a table Load reads may have, and
 * elements a Package: what AML asks for past it fails, rather than taking
 * the host's memory. Firmware's are a few KiB.
 */
const MAX_SIZE = 1 << 24;
/**
 * The most iterations of a While loop between reads of the clock: past
 * loopTimeoutMs, a loop runs at most this many more.
 */
const MAX_CLOCK_STRIDE = 1024;
/** Arg0-Arg6. */
const MAX_ARGS = 7;
/** A name segment, as a path may write it: up to four characters, padded with `_`. */
const NAME_SEG = /^[A-Z_][A-Z0-9_]{0,3}$/;
/** References followed before a chain of them is taken to be a cycle (stores refuse to make one). */
const MAX_REFERENCE_CHAIN = 65536;

/** A parsed NameString: `\`, some `^`, then name segments, by segKey(). */
type Name = { root: boolean; up: number; keys: number[] };

/** Character codes for latin1(), reused. */
const chars: number[] = [];

/** Bytes from..end of `c` as a string, a character each. */
function latin1(c: Uint8Array, from: number, end: number): string {
  let s = "";
  // V8 makes strings shorter than 13 flat. Longer ones built by += are a
  // chain of a node per character, which stays as long as the string.
  if (end - from < 13) {
    for (let i = from; i < end; i++) s += String.fromCharCode(c[i]);
    return s;
  }
  // fromCharCode takes its arguments on the stack: a chunk at a time.
  for (let i = from; i < end;) {
    const to = Math.min(end, i + 4096);
    chars.length = 0;
    for (; i < to; i++) chars.push(c[i]);
    s += String.fromCharCode.apply(null, chars);
  }
  return s;
}

function nameText(n: Name): string {
  let s = n.root ? "\\" : "";
  for (let i = 0; i < n.up; i++) s += "^";
  return s + n.keys.map(keyName).join(".");
}

/**
 * Most methods use a few of their locals and arguments: the slots are made
 * when first used.
 */
class Frame {
  private readonly locals: (Slot | null)[] = [
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  private readonly args: (Slot | null)[] = [
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  /**
   * The slots local() and arg() gave out in this call (Local0-7 are bits
   * 0-7, Arg0-6 8-14): only those have anything to let go of. Whatever
   * is stored in a slot was stored through one of them.
   */
  private used = 0;
  ret: Obj = UNINITIALIZED;
  /** Names this method invocation created (removed when it returns). */
  created: Node[] | null = null;
  constructor(
    public scope: Node,
    public method: Method | null,
  ) {}

  /**
   * Done with, to be used again for another call: what its slots hold is
   * let go of, and a slot RefOf referred to (which may outlive the call)
   * isn't used again.
   */
  release(): void {
    for (let u = this.used; u !== 0; u &= u - 1) {
      const i = 31 - Math.clz32(u & -u);
      if (i < 8) this.locals[i] = releaseSlot(this.locals[i]);
      else {
        this.args[i - 8] = releaseSlot(this.args[i - 8]);
      }
    }
    this.used = 0;
    this.ret = UNINITIALIZED;
    this.created = null;
  }

  local(i: number): Slot {
    this.used |= 1 << i;
    const s = this.locals[i];
    if (s !== null) return s;
    const n = new Slot();
    this.locals[i] = n;
    return n;
  }
  arg(i: number): Slot {
    this.used |= 1 << (i + 8);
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

function releaseSlot(s: Slot | null): Slot | null {
  if (s === null || s.referred) return null;
  s.obj = UNINITIALIZED;
  return s;
}

export class AmlError extends Error {}
/** A Return in a table's top level: it ends the table. */
const LOAD_RETURN = { loadReturn: true };
/** A name that exists already, or doesn't: while loading, only what it's in is skipped. */
class NameError extends AmlError {}

/**
 * An exception's message, for logs: an Error's, or whatever else was thrown, as text.
 * @internal
 */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The methods each error thrown out of a call passed through, innermost first. */
const trails = new WeakMap<object, Node[]>();

/**
 * The methods an exception thrown while evaluating AML passed through on
 * its way out, the one it was thrown in first (none if it wasn't thrown
 * in a method, or isn't an object).
 */
export function errorMethods(e: unknown): Node[] {
  return (typeof e === "object" && e !== null && trails.get(e)) || [];
}

function fail(msg: string): never {
  throw new AmlError(msg);
}

/** Fails unless `n` (of `what`) is MAX_SIZE or less. */
function checkSize(n: number, what: string): void {
  if (n > MAX_SIZE) fail(`${what} of ${n}, past the most (${MAX_SIZE})`);
}

/** Whether a NameString starts with `b`: a prefix, or a NameSeg's lead character (`_`, A-Z). */
function isNameLead(b: number): boolean {
  return (
    b === Op.RootChar ||
    b === Op.ParentPrefix ||
    b === Op.DualNamePrefix ||
    b === Op.MultiNamePrefix ||
    b === Op.Underscore ||
    (b >= 0x41 && b <= 0x5a) // A-Z
  );
}

function hex2(b: number): string {
  return (b < 16 ? "0" : "") + b.toString(16).toUpperCase();
}

/** What's done with Notify(node, value): the OS's handler for the device. */
export type NotifyHandler = (node: Node, value: number) => void;

export class Interpreter {
  readonly root = new Node("\\", null);
  /** 64-bit integers: loading a DSDT sets it (revision 2 and up). */
  wide = true;
  /** The tables loaded, in order. */
  tables: Table[] = [];
  /** Notify's handler. Without one, the host logs it. */
  notify: NotifyHandler = (node, value) =>
    this.log(`Notify(${node.path()}, ${hex(value)}) with no handler`);
  /** Errors while loading tables (the rest of the table loaded). */
  loadErrors = 0;
  /** What's stored to Debug, a line each. Without a handler, the host logs it. */
  debugLog: (line: string) => void = (line) => this.log(`Debug = ${line}`);
  /** How long a While, or one access to a field, may run before it's taken to be stuck, and fails (ms; uACPI's default). */
  loopTimeoutMs = 30000;
  /** Opcodes run: each term and control statement. */
  ops = 0;
  /**
   * Whether busyMs is kept: it reads the host's clock twice for each call
   * from outside (8% of initializing a table), so only when asked for.
   * Set it before running anything.
   */
  timing = false;
  /** Time spent running AML (ms), Sleep and Stall left out, while timing is set. */
  busyMs = 0;
  private running = 0;
  private runStart = 0;
  /**
   * Whether methods are compiled to JavaScript, which the engine compiles
   * in turn: a method called again is made a function of its own (with
   * new Function), for what's run most. Off by default: it needs an
   * engine that compiles code at run time, and one that lets it. What
   * it's made of is this file's helpers, the method's offsets and indices
   * into an array of what it uses: nothing from a table is ever code.
   */
  jit = false;
  /** JIT_AT, but for tests (0: a method is compiled when it's first called). @internal */
  jitAt = JIT_AT;
  /**
   * The names of its methods with arguments, by a hash of their keys: 1
   * where there may be one. A name made elsewhere is looked for further
   * up only if it may be one (making names is most of loading a table).
   */
  private readonly methodKeys = new Uint8Array(4096);
  /** Whether it's compiled a method: then it counts changes in KINDS. */
  private compiledAny = false;
  /** Runs of methods (see warm()) while jit is on: what the windows count. */
  private jitRuns = 0;
  /** The method being compiled, and what's compiled so far. */
  private gen: Gen | null = null;
  /** Regions whose address and length were put off (Region.deferred). */
  private deferredRegions: Region[] = [];
  /** statementEnd() is skipping: skipTerm() passes Load, LoadTable and Unload too, which the jit leaves to the interpreter. */
  private skippingStatement = false;
  /** Errors that skipped the rest of a scope (see load()). */
  private hardErrors = 0;

  private code: Uint8Array = new Uint8Array(0);
  /** code.length, kept: a typed array's length is slow to read. */
  private codeEnd = 0;
  private pc = 0;
  /**
   * While a table loads: the Names of single segments (see SegNames).
   * Made by the outermost load and dropped when it's done, as what it
   * holds would stay with the namespace for good, a tenth of it.
   */
  private segNames: SegNames | null = null;
  private frame: Frame = new Frame(this.root, null);
  /** Methods' string constants, by where they are, in each table's code (and this.code's). */
  private readonly literalsOf = new WeakMap<Uint8Array, Map<number, Str>>();
  /** literalsOf's for this.code, once a method there has wanted it. */
  private literals: Map<number, Str> | null = null;
  /** call()'s frames, by depth: see call(). */
  private readonly frames: Frame[] = [];
  /** Calls' arguments, as they're evaluated: see enter(). */
  private readonly args: Obj[] = [];
  private argTop = 0;
  private depth = 0;
  /**
   * The mutexes held by Acquire and serialized methods, in the order they
   * were first held; the outermost evaluation's end lets go of them all.
   */
  private readonly held: Mutex[] = [];
  /** The SyncLevel now: the last held mutex's, or a serialized method's. */
  private syncLevel = 0;
  /** _OSI's interfaces: whether each is supported, and for Windows's, how new it is (1: 2000). */
  private readonly osi = new Map<string, { yes: boolean; weight: number }>();
  /** \_GL: holding it holds the firmware's global lock (the host's acquireGlobalLock). */
  private readonly globalLock = new Mutex(0);
  /** The newest Windows _OSI has been asked about (its weight). */
  private osiNewest = 0;
  /**
   * The tables are loaded and initialize() has begun: regions made from now
   * on are connected (_REG) as they're made. initialize() sets it.
   * @internal
   */
  ready = false;

  constructor(readonly host: Host) {
    for (const s of ["_GPE", "_PR_", "_SB_", "_SI_", "_TZ_"]) {
      this.root.add(s).obj = new Scoped(DEVICE);
    }
    this.root.add("_GL_").obj = this.globalLock;
    this.root.add("_OS_").obj = new Str("Microsoft Windows NT");
    this.root.add("_REV").obj = U.u64(2);
    const windows = [
      "2000",
      "2001",
      "2001 SP1",
      "2001.1",
      "2001 SP2",
      "2001.1 SP1",
      "2006",
      "2006.1",
      "2006 SP1",
      "2006 SP2",
      "2009",
      "2012",
      "2013",
      "2015",
      "2016",
      "2017",
      "2017.2",
      "2018",
      "2018.2",
      "2019",
      "2020",
      "2021",
      "2022",
    ];
    for (let i = 0; i < windows.length; i++) {
      this.osi.set("Windows " + windows[i], { yes: true, weight: i + 1 });
    }
    // What the OS supports of these is the host's to say (installInterface).
    for (const f of [
      "Module Device",
      "Processor Device",
      "3.0 Thermal Model",
      "3.0 _SCP Extensions",
      "Processor Aggregator Device",
    ]) {
      this.osi.set(f, { yes: false, weight: 0 });
    }
    this.osi.set("Extended Address Space Descriptor", { yes: true, weight: 0 });
    this.native(this.root, "_OSI", 1, (args) => {
      const s = args.length ? args[0] : UNINITIALIZED;
      const i = s.type === STRING ? this.osi.get(s.s) : undefined;
      if (i !== undefined && i.weight > this.osiNewest) {
        this.osiNewest = i.weight;
      }
      return this.integer(i !== undefined && i.yes ? this.ones() : U.ZERO);
    });
  }

  /**
   * Makes _OSI answer yes to `name`: one of its features ("Module Device",
   * "Processor Device", "3.0 Thermal Model", "3.0 _SCP Extensions",
   * "Processor Aggregator Device", which it says no to until then), or a
   * string of the host's own.
   */
  installInterface(name: string): void {
    const i = this.osi.get(name);
    if (i !== undefined) i.yes = true;
    else {
      this.osi.set(name, { yes: true, weight: 0 });
    }
  }

  /** Makes _OSI answer no to `name` (a Windows version too); false if it didn't know it. */
  uninstallInterface(name: string): boolean {
    return this.osi.delete(name);
  }

  /**
   * Whether AML has asked _OSI about Windows XP or anything newer (some I/O ports are kept from it then).
   * @internal
   */
  osiXp(): boolean {
    return this.osiNewest >= 2;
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
    if (argCount > 0) this.methodKeys[methodKey(n.key)] = 1;
    KINDS.n++;
  }

  // Integers.

  private ones(): U64 {
    return this.wide ? U.ONES : TRUE_32;
  }
  private trunc(v: U64): U64 {
    return this.wide || v.hi === 0 ? v : new U64(0, v.lo);
  }
  private integer(v: U64): Integer {
    return this.trunc(v);
  }
  private bool(b: boolean): Integer {
    return b ? (this.wide ? U.ONES : TRUE_32) : U.ZERO;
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

  /** A NameSeg, as segKey() has it. */
  private nameSeg(): number {
    return this.dword() | 0;
  }

  /** Past a NameString, without making anything of it. */
  private skipName(): void {
    const c = this.code;
    if (c[this.pc] === Op.RootChar) this.pc++;
    else {
      while (c[this.pc] === Op.ParentPrefix) this.pc++;
    }
    const b = this.byte();
    if (b === Op.NullName) return;
    let count = 1;
    if (b === Op.DualNamePrefix) count = 2;
    else if (b === Op.MultiNamePrefix) count = this.byte();
    else this.pc--;
    this.pc += 4 * count;
    if (this.pc > this.codeEnd) fail("ran off the end of the table");
  }

  private name(): Name {
    const c = this.code;
    let root = false;
    let up = 0;
    if (c[this.pc] === Op.RootChar) {
      root = true;
      this.pc++;
    } else {
      while (c[this.pc] === Op.ParentPrefix) {
        up++;
        this.pc++;
      }
    }
    const b = this.byte();
    let count = 1;
    if (b === Op.NullName) count = 0;
    else if (b === Op.DualNamePrefix) count = 2;
    else if (b === Op.MultiNamePrefix) count = this.byte();
    else {
      this.pc--;
      if (!root && up === 0) {
        // One plain segment: its Name, made once (or again, when another
        // segment of the same hash took its place).
        const key = this.nameSeg();
        const c = this.segNames;
        if (c === null) return { root: false, up: 0, keys: [key] };
        const h = Math.imul(key, 0x9e3779b1) >>> c.shift;
        const known = c.names[h];
        if (c.keys[h] === key && known !== null) return known;
        c.keys[h] = key;
        return (c.names[h] = { root: false, up: 0, keys: [key] });
      }
    }
    const keys: number[] = [];
    for (let i = 0; i < count; i++) keys.push(this.nameSeg());
    return { root, up, keys };
  }

  // The namespace.

  /** Finds a name from `scope`: a single plain segment searches up toward the root. */
  private lookup(scope: Node, n: Name): Node | null {
    let at: Node | null = n.root ? this.root : scope;
    for (let i = 0; i < n.up && at !== null; i++) at = at.parent;
    if (at === null) return null;
    const keys = n.keys;
    if (keys.length === 0) return at;
    if (!n.root && n.up === 0 && keys.length === 1) {
      for (let s: Node | null = at; s !== null; s = s.parent) {
        const c = s.childByKey(keys[0]);
        if (c !== undefined) return c;
      }
      return null;
    }
    for (let i = 0; i < keys.length; i++) {
      const c: Node | undefined = at.childByKey(keys[i]);
      if (c === undefined) return null;
      at = c;
    }
    return at;
  }

  /**
   * A path ("\\_SB.PCI0", "_S5", "^FOO") from `scope`; null if it isn't
   * there. Names are as AML has them (upper case); a path that can't be one
   * throws.
   */
  find(path: string, scope: Node = this.root): Node | null {
    const n: Name = { root: false, up: 0, keys: [] };
    let i = 0;
    if (path[0] === "\\") {
      n.root = true;
      i = 1;
    } else {
      while (path[i] === "^") {
        n.up++;
        i++;
      }
    }
    const rest = path.slice(i);
    if (rest.length) {
      for (let seg of rest.split(".")) {
        if (!NAME_SEG.test(seg)) {
          fail(`"${path}" isn't a path: "${seg}" isn't a name`);
        }
        while (seg.length < 4) seg += "_";
        n.keys.push(segKey(seg));
      }
    }
    return this.lookup(scope, n);
  }

  private create(n: Name, obj: Obj): Node {
    let parent: Node | null = n.root ? this.root : this.frame.scope;
    for (let i = 0; i < n.up && parent !== null; i++) parent = parent.parent;
    const last = n.keys.length - 1;
    for (let i = 0; parent !== null && i < last; i++) {
      parent = parent.childByKey(n.keys[i]) ?? null;
    }
    if (parent === null || last < 0) {
      throw new NameError(
        `can't create ${nameText(n)}: its scope doesn't exist`,
      );
    }
    const there = parent.childByKey(n.keys[last]);
    if (there !== undefined) {
      throw new NameError(`${there.path()} already exists`);
    }
    const node = parent.addByKey(n.keys[last]);
    node.obj = obj;
    if (obj.type === METHOD && obj.argCount > 0) {
      this.methodKeys[methodKey(node.key)] = 1;
    }
    if (this.compiledAny && this.changesKinds(parent, node.key, obj)) {
      KINDS.n++;
    }
    if (obj.type === METHOD) obj.node = node;
    const f = this.frame;
    if (f.method !== null) {
      node.temporary = true;
      if (f.created === null) f.created = [node];
      else {
        f.created.push(node);
      }
    }
    return node;
  }

  /**
   * Parses a name and finds it from the frame's scope, as lookup() would
   * find name()'s, or null; without making a Name of it, which every name
   * that was used did.
   */
  private findName(): Node | null {
    const c = this.code;
    let at: Node | null = this.frame.scope;
    let prefixed = false;
    if (c[this.pc] === Op.RootChar) {
      at = this.root;
      prefixed = true;
      this.pc++;
    } else {
      while (c[this.pc] === Op.ParentPrefix) {
        at = at === null ? null : at.parent;
        prefixed = true;
        this.pc++;
      }
    }
    const b = this.byte();
    let count = 1;
    if (b === Op.NullName) return at;
    if (b === Op.DualNamePrefix) count = 2;
    else if (b === Op.MultiNamePrefix) count = this.byte();
    else this.pc--;
    // Segments by their keys: no strings made of them.
    if (!prefixed && count === 1) {
      // One plain segment: searched for up toward the root.
      const key = this.nameSeg();
      for (let s = at; s !== null; s = s.parent) {
        const n = s.childByKey(key);
        if (n !== undefined) return n;
      }
      return null;
    }
    for (let i = 0; i < count; i++) {
      const key = this.nameSeg();
      if (at !== null) at = at.childByKey(key) ?? null;
    }
    return at;
  }

  /** findName(), or fails. */
  private findNameOrFail(): Node {
    const start = this.pc;
    const node = this.findName();
    if (node !== null) return node;
    // Again, for what to say of it.
    this.pc = start;
    return this.lookupOrFail(this.name());
  }

  private lookupOrFail(n: Name): Node {
    const node = this.lookup(this.frame.scope, n);
    if (node === null) {
      throw new NameError(
        `${nameText(n)} doesn't exist (from ${this.frame.scope.path()})`,
      );
    }
    return node;
  }

  private loading(): boolean {
    return this.frame.method === null;
  }

  /** An error while loading that skips only what it was in. */
  private loadWarning(msg: string): void {
    this.loadErrors++;
    this.log(`load error in ${this.frame.scope.path()}: ${msg}, skipped`);
  }

  /** create(), but while loading, a name that's there already (or whose scope isn't) is skipped: null. */
  private declare(n: Name, obj: Obj): Node | null {
    try {
      return this.create(n, obj);
    } catch (e) {
      if (!(e instanceof NameError) || !this.loading()) throw e;
      this.loadWarning(e.message);
      return null;
    }
  }

  /** lookupOrFail(), but while loading, a name that isn't there is skipped: null. */
  private lookupOrSkip(n: Name): Node | null {
    const node = this.lookup(this.frame.scope, n);
    if (node !== null) return node;
    if (!this.loading()) {
      throw new NameError(
        `${nameText(n)} doesn't exist (from ${this.frame.scope.path()})`,
      );
    }
    this.loadWarning(`${nameText(n)} doesn't exist`);
    return null;
  }

  // Loading.

  /**
   * Runs a definition block's top level (DSDT, SSDT): what it declares joins
   * the namespace (at `scope`, the root unless LoadTable says otherwise). The
   * DSDT goes first: its revision decides how wide integers are. A name
   * that's there already or missing skips what it's in; any other error the
   * statement it's in (each logged, and counted in loadErrors), as ACPICA's
   * do. If where that statement ends can't be found, the rest of the scope
   * it's in is skipped, and load() returns false. A Return ends
   * the table. load() throws only if the table can't be read.
   */
  load(t: Table, scope: Node = this.root): boolean {
    if (t.bytes.length < 36) {
      fail(`${t.signature}: ${t.bytes.length} bytes is too short for a table`);
    }
    const length =
      t.bytes[4] | (t.bytes[5] << 8) | (t.bytes[6] << 16) | (t.bytes[7] << 24);
    if (length < 36 || length > t.bytes.length) {
      fail(
        `${t.signature}: its length (${length}) isn't that of its ${t.bytes.length} bytes`,
      );
    }
    if (
      t.signature === "DSDT" &&
      !this.tables.some((x) => x.signature === "DSDT")
    ) {
      this.wide = t.bytes[8] >= 2;
    }
    // A table that loads itself, or another that loads it, as a method
    // that calls itself: nested no deeper than calls are.
    if (this.depth >= MAX_CALL_DEPTH) {
      fail(`${t.signature}: tables loaded nested too deep`);
    }
    this.tables.push(t);
    const code = this.code;
    const pc = this.pc;
    const frame = this.frame;
    const failed = this.hardErrors;
    this.setCode(
      length === t.bytes.length ? t.bytes : t.bytes.subarray(0, length),
    );
    this.pc = 36;
    this.frame = new Frame(scope, null);
    // The outermost load or call times itself.
    if (this.running++ === 0 && this.timing) this.runStart = this.host.now();
    this.depth++;
    const outermost = this.segNames === null;
    if (outermost) this.segNames = new SegNames(this.codeEnd);
    try {
      this.body(scope, this.codeEnd);
    } catch (e) {
      if (e !== LOAD_RETURN) throw e;
    } finally {
      if (outermost) this.segNames = null;
      if (--this.depth === 0) this.endHolds();
      if (--this.running === 0 && this.timing) {
        this.busyMs += this.host.now() - this.runStart;
      }
      this.setCode(code);
      this.pc = pc;
      this.frame = frame;
    }
    // A table loaded from this one (LoadTable, Load) has its own errors.
    const ok = this.hardErrors === failed;
    this.hardErrors = failed;
    return ok;
  }

  private setCode(code: Uint8Array): void {
    this.code = code;
    this.codeEnd = code.length;
    // Found when it's first wanted: a call from outside a table sets its
    // code, and its caller's again after, and most methods have no
    // string constants.
    this.literals = null;
  }

  private literalsHere(): Map<number, Str> {
    let l = this.literalsOf.get(this.code);
    if (l === undefined) {
      l = new Map<number, Str>();
      this.literalsOf.set(this.code, l);
    }
    return (this.literals = l);
  }

  /** A table loaded already, or else the host's, by signature, OEM ID and OEM table ID ("" matches any). */
  private findTable(sig: string, oem: string, oemTable: string): Table | null {
    const id = (s: string) => s.replace(/\0+$/, "");
    for (const t of this.tables) {
      if (
        t.signature === sig &&
        (oem === "" || id(t.oemId) === id(oem)) &&
        (oemTable === "" || id(t.oemTableId) === id(oemTable))
      ) {
        return t;
      }
    }
    return this.host.findTable !== undefined
      ? this.host.findTable(sig, oem, oemTable)
      : null;
  }

  /**
   * A table as it is in memory now (AML may have changed it, through a
   * DataTableRegion): read again if its length there isn't what it was.
   */
  private inMemory(t: Table): Table {
    const read = this.host.readMemory;
    if (t.address === 0 || read === undefined) return t;
    const length = read(t.address + 4, 32) >>> 0;
    if (length === t.bytes.length) return t;
    if (length < 36) fail(`${t.signature}: its length is ${length}`);
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = read(t.address + i, 8) & 0xff;
    return {
      signature: t.signature,
      oemId: t.oemId,
      oemTableId: t.oemTableId,
      address: t.address,
      bytes,
    };
  }

  /**
   * Loads Load's table, from a buffer (or a field read as one) or a
   * SystemMemory region; the host may refuse it, or give another in its
   * place. Returns whether it loaded.
   */
  private loadFrom(src: Obj): boolean {
    let bytes: Uint8Array;
    let address = 0;
    if (src.type === REGION) {
      const r = src;
      if (r.space !== SPACE_MEMORY) fail("Load: the region isn't SystemMemory");
      this.settleRegion(r);
      if (r.length < 36) {
        fail(`Load: the region is too small (${r.length} bytes)`);
      }
      const read = this.host.readMemory;
      if (read === undefined) fail("Load: no handler for SystemMemory");
      address = U.num(r.offset);
      if (this.host.mapMemory !== undefined && !r.mapped) {
        this.host.mapMemory(address, r.length, true);
        r.mapped = true;
      }
      const at = (i: number) => read(address + i, 8) & 0xff;
      const length =
        (at(4) | (at(5) << 8) | (at(6) << 16) | (at(7) << 24)) >>> 0;
      if (length < 36 || length > r.length) {
        fail(`Load: a table of ${length} bytes in a region of ${r.length}`);
      }
      checkSize(length, "Load: a table");
      bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = at(i);
    } else if (src.type === BUFFER) {
      const data = src.data;
      if (data.length < 36) {
        fail(`Load: the buffer is too small (${data.length} bytes)`);
      }
      const length =
        (data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24)) >>> 0;
      if (length < 36 || length > data.length) {
        fail(`Load: a table of ${length} bytes in a buffer of ${data.length}`);
      }
      bytes = data.slice(0, length);
    } else {
      fail(`Load of a ${typeName(src.type)}`);
    }
    const text = (from: number, n: number) =>
      String.fromCharCode(...bytes.subarray(from, from + n));
    let t: Table | null = {
      signature: text(0, 4),
      oemId: text(10, 6),
      oemTableId: text(16, 8),
      address,
      bytes,
    };
    if (this.host.installTable !== undefined) t = this.host.installTable(t);
    if (t === null) {
      this.log("Load: the host refused the table");
      return false;
    }
    if (!this.load(t)) {
      this.log(`Load (${t.signature}, ${t.oemTableId}) failed`);
      return false;
    }
    return true;
  }

  /**
   * A statement at `start` failed while loading: it's logged and skipped,
   * and the next one runs, as ACPICA drops what fails at a table's
   * module level. If where it ends can't be found (its bytes are broken),
   * the rest of the list, up to `end`, is skipped, and load() fails.
   */
  private loadError(e: unknown, start: number, end: number, top: number): void {
    // Arguments a call that failed evaluated, and never took.
    this.popArgs(top);
    if (e === LOAD_RETURN) throw e;
    this.loadErrors++;
    this.log(
      `load error in ${this.frame.scope.path()} at ${start}: ${errorText(e)}`,
    );
    const next = this.statementEnd(start, end);
    if (next < 0) {
      this.hardErrors++;
      this.pc = end;
    } else {
      this.pc = next;
    }
  }

  /** Where the statement at `start` ends, as list() parses it, without running it: -1 if that can't be found. */
  private statementEnd(start: number, end: number): number {
    const pc = this.pc;
    this.pc = start;
    try {
      const op = this.code[start];
      if (op === Op.If || op === Op.While || op === Op.Else) {
        this.pc++;
        this.pc = this.pkgEnd();
        if (op === Op.If && this.pc < end && this.code[this.pc] === Op.Else) {
          this.pc++;
          this.pc = this.pkgEnd();
        }
      } else if (
        op === Op.Noop ||
        op === Op.BreakPoint ||
        op === Op.Break ||
        op === Op.Continue
      ) {
        this.pc++;
      } else if (op === Op.Return) {
        this.pc++;
        this.skippingStatement = true;
        this.skipTerm();
      } else {
        this.skippingStatement = true;
        this.skipTerm();
      }
      return this.pc > start && this.pc <= end ? this.pc : -1;
    } catch {
      return -1;
    } finally {
      this.skippingStatement = false;
      this.pc = pc;
    }
  }

  /** Where `n` terms from `at` end, as term() parses them, without running them. */
  private termsEnd(at: number, n: number): number {
    const pc = this.pc;
    this.pc = at;
    this.skippingStatement = true;
    try {
      for (let i = 0; i < n; i++) this.skipTerm();
      return this.pc;
    } finally {
      this.skippingStatement = false;
      this.pc = pc;
    }
  }

  /**
   * A region's address and length, if they were put off while its table
   * loaded: evaluated now, where they were, as that table's top level
   * would have. Throws if they still can't be (the access fails). @internal
   */
  settleRegion(r: Region): void {
    const d = r.deferred;
    if (d === null) return;
    const code = this.code;
    const pc = this.pc;
    const frame = this.frame;
    const top = this.argTop;
    this.setCode(d.code);
    this.pc = d.pc;
    this.frame = new Frame(d.scope, null);
    try {
      const offset = this.int(this.term());
      const length = U.num(this.int(this.term()));
      r.offset = offset;
      r.length = length;
      r.deferred = null;
    } catch (e) {
      this.popArgs(top);
      throw new AmlError(
        `${r.node.path()}: its address and length can't be evaluated: ${errorText(e)}`,
      );
    } finally {
      this.setCode(code);
      this.pc = pc;
      this.frame = frame;
    }
  }

  /** Every region put off, settled (initialize()'s first step): one that can't be is logged, and fails when it's used. @internal */
  settleRegions(): void {
    const regions = this.deferredRegions;
    this.deferredRegions = [];
    for (const r of regions) {
      if (r.node.obj !== r) continue;
      try {
        this.settleRegion(r);
      } catch (e) {
        this.log(errorText(e));
      }
    }
  }

  /** list() while loading: a statement that fails is skipped (loadError()), and the next one runs. */
  private loadList(end: number): number {
    while (this.pc < end) {
      const start = this.pc;
      const top = this.argTop;
      try {
        const s = this.list(end, true);
        if (s !== NEXT) return s;
      } catch (e) {
        this.loadError(e, start, end, top);
      }
    }
    return NEXT;
  }

  /**
   * A scope's body (a table's top level, Scope, Device, ...). While loading,
   * a statement that fails is skipped, not the rest of the table.
   */
  private body(scope: Node, end: number): void {
    const saved = this.frame.scope;
    this.frame.scope = scope;
    try {
      if (this.frame.method !== null) {
        const s = this.list(end);
        if (s !== NEXT) fail("Return, Break or Continue in a scope body");
      } else {
        while (this.pc < end) {
          const start = this.pc;
          const top = this.argTop;
          try {
            const s = this.list(end, true);
            if (s === RETURN) throw LOAD_RETURN;
            if (s !== NEXT) fail("Break or Continue at load time");
          } catch (e) {
            this.loadError(e, start, end, top);
          }
        }
      }
    } finally {
      this.frame.scope = saved;
    }
    this.pc = end;
  }

  // Running.

  /**
   * Calls a method (or reads an object) with `args`, at most seven: what it
   * returns, UNINITIALIZED for nothing.
   */
  call(node: Node, args: Obj[]): Obj {
    return this.enter(node, args, 0, args.length);
  }

  /**
   * call() of the `n` arguments in `from` from `at` on: AML's calls give
   * this.args, the stack they evaluated their arguments onto, which the
   * call takes them off (an array of its own for each was an allocation).
   */
  private enter(node: Node, from: Obj[], at: number, n: number): Obj {
    const o = node.obj;
    if (o.type !== METHOD) return this.value(node);
    const m = o;
    // What's left on the stack after this call, however it ends.
    const top = from === this.args ? at : this.argTop;
    // Past seven there's nowhere to put them: a method has Arg0-Arg6.
    if (n > MAX_ARGS) {
      fail(`${node.path()}: ${n} arguments, past ${MAX_ARGS}`);
    }
    if (m.native !== null) {
      const own = from === this.args ? from.slice(at, at + n) : from;
      this.popArgs(top);
      return m.native(own);
    }
    if (m.code === null) fail(`${node.path()} has no body`);
    if (m.active >= MAX_CALL_DEPTH || this.depth >= MAX_CALL_DEPTH) {
      fail(`${node.path()}: calls nested too deep`);
    }
    // A serialized method takes its mutex: one below what's held already
    // is out of order (uACPI and ACPICA refuse it too).
    if (m.serialized && this.syncLevel > m.syncLevel) {
      fail(
        `${node.path()}: SyncLevel ${m.syncLevel} is below the ${this.syncLevel} of what's held`,
      );
    }
    const syncLevel = this.syncLevel;
    const code = this.code;
    const pc = this.pc;
    const frame = this.frame;
    // Frames are kept, one a depth, and used again: a call made one.
    let f = this.frames[this.depth];
    if (f === undefined) {
      f = new Frame(node, m);
      this.frames[this.depth] = f;
    } else {
      f.scope = node;
      f.method = m;
    }
    for (let i = 0; i < n; i++) f.arg(i).obj = from[at + i];
    this.popArgs(top);
    if (m.code !== code) this.setCode(m.code);
    this.pc = m.start;
    this.frame = f;
    m.active++;
    this.depth++;
    if (this.running++ === 0 && this.timing) this.runStart = this.host.now();
    if (m.serialized) {
      if (m.mutex === null) m.mutex = new Mutex(m.syncLevel);
      if (m.mutex.depth++ === 0) this.held.push(m.mutex);
      this.syncLevel = m.syncLevel;
    }
    try {
      if (this.jit) this.runCompiled(m);
      else {
        this.list(m.end);
      }
      return f.ret;
    } catch (e) {
      // Which methods it left (only when something's thrown: the try is
      // there anyway).
      if (
        typeof e === "object" &&
        e !== null &&
        !(e as { loadReturn?: boolean }).loadReturn
      ) {
        const t = trails.get(e);
        if (t === undefined) trails.set(e, [node]);
        else t.push(node);
      }
      throw e;
    } finally {
      if (m.mutex !== null && m.serialized) {
        if (--m.mutex.depth === 0) this.letGo(m.mutex);
        this.syncLevel = syncLevel;
      }
      m.active--;
      if (--this.depth === 0) this.endHolds();
      if (--this.running === 0 && this.timing) {
        this.busyMs += this.host.now() - this.runStart;
      }
      const created = f.created;
      if (created !== null) {
        for (let i = created.length - 1; i >= 0; i--) {
          const c = created[i];
          const o = c.obj;
          if (o.type === REGION) this.disconnect(o);
          if (this.compiledAny && this.changesKinds(c.parent!, c.key, o)) {
            KINDS.n++;
          }
          c.remove();
        }
      }
      if (this.code !== code) this.setCode(code);
      this.pc = pc;
      this.frame = frame;
      f.release();
      this.popArgs(top);
    }
  }

  /** Takes the argument stack down to `top`, letting go of what was above it. */
  private popArgs(top: number): void {
    const a = this.args;
    for (let i = top; i < this.argTop; i++) a[i] = UNINITIALIZED;
    this.argTop = top;
  }

  /** An If's, Else's or While's body: list(), or loadList() while loading. */
  private inList(end: number): number {
    return this.frame.method === null ? this.loadList(end) : this.list(end);
  }

  /**
   * A TermList up to `end`: NEXT, or how control left it (Break, Continue,
   * Return). `once`: just one term (the load-time loop's step).
   */
  private list(end: number, once = false): number {
    while (this.pc < end) {
      const op = this.code[this.pc];
      // Each case of a control statement counts it: term() counts the rest.
      switch (op) {
        case Op.If: {
          // If (predicate) {...} [Else {...}]
          this.ops++;
          this.pc++;
          const thenEnd = this.pkgEnd();
          const taken = !U.isZero(this.int(this.term()));
          let s = NEXT;
          if (taken) s = this.inList(thenEnd);
          this.pc = thenEnd;
          if (this.pc < end && this.code[this.pc] === Op.Else) {
            this.pc++;
            const elseEnd = this.pkgEnd();
            if (!taken && s === NEXT) s = this.inList(elseEnd);
            this.pc = elseEnd;
          }
          if (s !== NEXT) return s;
          break;
        }
        case Op.Else: {
          // An Else without its If: skipped.
          this.ops++;
          this.pc++;
          this.pc = this.pkgEnd();
          break;
        }
        case Op.While: {
          this.ops++;
          this.pc++;
          const loopEnd = this.pkgEnd();
          const predicate = this.pc;
          const start = this.host.now();
          // The clock is read every `stride` iterations: a read costs as
          // much as a short iteration. The stride doubles while that many
          // take less than a millisecond, and is 1 again once they don't.
          let last = start;
          let stride = 1;
          let left = 1;
          for (;;) {
            this.pc = predicate;
            if (U.isZero(this.int(this.term()))) break;
            const s = this.inList(loopEnd);
            if (s === BREAK) break;
            if (s === RETURN) return s;
            if (this.jit) {
              const m = this.frame.method;
              if (m !== null && typeof m.compiled === "number") {
                this.warm(m, m.compiled);
              }
            }
            if (--left === 0) {
              const now = this.host.now();
              if (now - start > this.loopTimeoutMs) {
                fail(`a While loop ran for ${this.loopTimeoutMs} ms`);
              }
              if (now - last < 1) {
                if (stride < MAX_CLOCK_STRIDE) stride *= 2;
              } else {
                stride = 1;
              }
              left = stride;
              last = now;
            }
          }
          this.pc = loopEnd;
          break;
        }
        case Op.Break:
          this.ops++;
          this.pc++;
          return BREAK;
        case Op.Continue:
          this.ops++;
          this.pc++;
          return CONTINUE;
        case Op.Return: {
          this.ops++;
          this.pc++;
          this.frame.ret = this.storable(this.term());
          return RETURN;
        }
        case Op.Noop:
        case Op.BreakPoint:
          this.pc++;
          break;
        default:
          this.term();
      }
      if (once) break;
    }
    return NEXT;
  }

  // Compiling methods (jit).
  //
  // A method's body is parsed once into JavaScript that does what list()
  // and term() would, in the same order, counting the same ops, through
  // the same helpers. A term it has no code for of its own is run by the
  // interpreter, from its offset: the compiler only finds where it ends,
  // parsing it as term() would (skipTerm()). Names are resolved when
  // they're used, as the interpreter does; but whether one is a method,
  // and how many arguments it takes (which says where what follows it
  // starts), is decided when it's compiled. Should that change, the call
  // fails, and the method is interpreted from then on.

  private runCompiled(m: Method): void {
    const c = m.compiled;
    if (typeof c === "function") {
      c();
      return;
    }
    if (c !== null) {
      if (this.warm(m, c)) {
        const fn = this.compileMethod(m);
        m.compiled = fn;
        if (fn !== null) {
          fn();
          return;
        }
      }
    }
    this.list(m.end);
  }

  /**
   * Counts a run of `m` (whose compiled is `c`, a count): whether it's
   * been run JIT_AT times in this window. The count is the window's
   * number above 10 bits of runs in it.
   */
  private warm(m: Method, c: number): boolean {
    const w = (this.jitRuns++ >>> JIT_WINDOW) & 0xfffff;
    const n = c >>> 10 === w ? (c & 1023) + 1 : 1;
    if (n >= this.jitAt) return true;
    m.compiled = (w << 10) | n;
    return false;
  }

  /** Whether a node of `o` named `key`, made in or removed from `parent`, changes what compiled methods' names are. */
  private changesKinds(parent: Node, key: number, o: Obj): boolean {
    if (o.type === METHOD) return true;
    if (!KINDS.copied && this.methodKeys[methodKey(key)] === 0) return false;
    for (let a = parent.parent; a !== null; a = a.parent) {
      const c = a.childByKey(key);
      if (c !== undefined) {
        return c.obj.type === METHOD && c.obj.argCount > 0;
      }
    }
    return false;
  }

  private compileMethod(m: Method): (() => number) | null {
    const at = this.pc;
    const outer = this.gen;
    const g = new Gen(m);
    this.gen = g;
    let src: string;
    try {
      g.sitesAt = g.constant(g.sites);
      this.cList(m.end);
      const temps = [];
      for (let i = 0; i < g.temps; i++) temps.push(`t${i}`);
      const caches = [];
      for (let i = 0; i < g.caches; i++) {
        caches.push(`let N${i} = null, G${i} = -1;\n`);
      }
      // Run from another scope (a method CopyObject put in another name),
      // its names may be other things: interpreted.
      const scope = g.constant(this.frame.scope);
      src =
        '"use strict";\nlet E = R.E.n;\nconst C = R.C;\n' +
        caches.join("") +
        "return function () {\nconst f = it.frame;\n" +
        `if (f.scope !== K[${scope}]) return it.list(M.end);\nlet ops = 0` +
        temps.map((t) => `, ${t}`).join("") +
        ";\ntry {\n" +
        g.lines.join("\n") +
        "\n} finally {\nit.ops += ops;\n}\nreturn 0;\n};";
    } catch (e) {
      // What can't be compiled, or doesn't parse: the interpreter runs it
      // (and says what's wrong, if anything is).
      if (e === NOT_COMPILED || e instanceof AmlError) return null;
      throw e;
    } finally {
      this.gen = outer;
      this.pc = at;
    }
    try {
      const make = new Function("it", "K", "U", "R", "M", src) as (
        ...a: unknown[]
      ) => () => number;
      const fn = make(this, g.k, U, JIT_RUNTIME, m);
      this.compiledAny = true;
      return fn;
    } catch {
      // No compiling at run time here: the interpreter, from now on.
      this.jit = false;
      return null;
    }
  }

  private emit(line: string): void {
    this.gen!.lines.push(line);
  }

  /** A TermList up to `end`, as list() runs it. */
  private cList(end: number): void {
    const g = this.gen!;
    const x = g.labels++;
    const outer = g.list;
    g.list = x;
    this.emit(`X${x}: {`);
    while (this.pc < end) {
      this.cCheck(this.pc, end);
      this.cStatement(end);
    }
    this.emit("}");
    g.list = outer;
  }

  /**
   * Before a statement at `start`, in a list that ends at `end`: if the
   * namespace changed so that a name the method has isn't what it was,
   * the interpreter runs the rest of the list, and the method from then
   * on. What the list ends with (Break, Continue, Return) is done here.
   */
  private cCheck(start: number, end: number): void {
    const g = this.gen!;
    const loop = g.loop;
    const brk = loop < 0 ? `return ${BREAK};` : `break L${loop};`;
    const cont = loop < 0 ? `return ${CONTINUE};` : `break B${loop};`;
    this.emit(
      `if (R.E.n !== E && (E = it.jRecheck(K[${g.sitesAt}], M)) < 0) {\nconst s = it.jRest(${start}, ${end});\nif (s === ${RETURN}) return s;\nif (s === ${BREAK}) ${brk}\nif (s === ${CONTINUE}) ${cont}\nbreak X${g.list};\n}`,
    );
  }

  private cStatement(end: number): void {
    const g = this.gen!;
    switch (this.code[this.pc]) {
      case Op.If: {
        this.pc++;
        const thenEnd = this.pkgEnd();
        this.emit(`ops++;\nif (${this.cBool()}) {`);
        this.cList(thenEnd);
        this.pc = thenEnd;
        if (this.pc < end && this.code[this.pc] === Op.Else) {
          this.pc++;
          const elseEnd = this.pkgEnd();
          this.emit("} else {");
          this.cList(elseEnd);
          this.pc = elseEnd;
        }
        this.emit("}");
        return;
      }
      case Op.Else:
        this.pc++;
        this.pc = this.pkgEnd();
        this.emit("ops++;");
        return;
      case Op.While: {
        this.pc++;
        const start = this.pc - 1;
        const loopEnd = this.pkgEnd();
        const l = g.labels++;
        // As list()'s While: the clock every `stride` iterations.
        this.emit(
          `ops++;\n{\nconst s${l} = it.host.now();\nlet l${l} = s${l}, d${l} = 1, c${l} = 1;\nL${l}: for (;;) {`,
        );
        // Each iteration as the first: from the While on, if need be.
        this.cCheck(start, end);
        this.emit(`if (!${this.cBool()}) break;\nB${l}: {`);
        const outer = g.loop;
        g.loop = l;
        this.cList(loopEnd);
        g.loop = outer;
        this.pc = loopEnd;
        this.emit(
          `}\nif (--c${l} === 0) {\nconst n = it.host.now();\nif (n - s${l} > it.loopTimeoutMs) it.jTimeout();\nif (n - l${l} < 1) { if (d${l} < ${MAX_CLOCK_STRIDE}) d${l} *= 2; } else d${l} = 1;\nc${l} = d${l};\nl${l} = n;\n}\n}\n}`,
        );
        return;
      }
      case Op.Break:
        this.pc++;
        this.emit(
          g.loop < 0 ? `ops++;\nreturn ${BREAK};` : `ops++;\nbreak L${g.loop};`,
        );
        return;
      case Op.Continue:
        this.pc++;
        this.emit(
          g.loop < 0
            ? `ops++;\nreturn ${CONTINUE};`
            : `ops++;\nbreak B${g.loop};`,
        );
        return;
      case Op.Return: {
        this.pc++;
        const v = this.cTerm();
        this.emit(`ops++;\nf.ret = it.storable(${v});\nreturn ${RETURN};`);
        return;
      }
      case Op.Noop:
      case Op.BreakPoint:
        this.pc++;
        return;
    }
    this.emit(`${this.cTerm()};`);
  }

  /** A term, as an expression that evaluates it as term() would. */
  private cTerm(): string {
    const g = this.gen!;
    const start = this.pc;
    const op = this.byte();
    if (isNameLead(op)) {
      this.pc--;
      return this.cNameTerm();
    }
    if (op >= Op.Local0 && op <= Op.Arg6) {
      return `(ops++, f.value(${op - Op.Local0}))`;
    }
    switch (op) {
      case Op.Zero:
        return "(ops++, U.ZERO)";
      case Op.One:
        return "(ops++, U.ONE)";
      case Op.Ones:
        return "(ops++, it.ones())";
      // Of 32 bits at most: integer() gives them as they are.
      case Op.BytePrefix:
        return `(ops++, K[${g.constant(U.u64(this.byte()))}])`;
      case Op.WordPrefix:
        return `(ops++, K[${g.constant(U.u64(this.word()))}])`;
      case Op.DWordPrefix:
        return `(ops++, K[${g.constant(U.u64(this.dword()))}])`;
      case Op.QWordPrefix: {
        const lo = this.dword();
        const v = new U64(this.dword(), lo);
        return `(ops++, it.integer(K[${g.constant(v)}]))`;
      }
      case Op.StringPrefix: {
        // The interpreter's constant for its place in the code.
        this.pc = start;
        const s = this.term();
        this.ops--;
        return `(ops++, K[${g.constant(s)}])`;
      }
      case Op.Store: {
        const v = this.cTerm();
        const t = g.temp();
        return `(ops++, ${t} = ${v}, it.reply = null, ${this.cStoreTo(t)}, it.takeReply(${t}))`;
      }
      case Op.Add:
        return this.cBinary("U.add(#, $)");
      case Op.Subtract:
        return this.cBinary("U.sub(#, $)");
      case Op.Multiply:
        return this.cBinary("U.mul(#, $)");
      case Op.ShiftLeft:
        return this.cBinary("U.shl(#, it.jShift($))");
      case Op.ShiftRight:
        return this.cBinary("U.shr(#, it.jShift($))");
      case Op.And:
        return this.cBinary("U.and(#, $)");
      case Op.NAnd:
        return this.cBinary("U.not(U.and(#, $))");
      case Op.Or:
        return this.cBinary("U.or(#, $)");
      case Op.NOr:
        return this.cBinary("U.not(U.or(#, $))");
      case Op.XOr:
        return this.cBinary("U.xor(#, $)");
      case Op.Mod:
        return this.cBinary("it.jMod(#, $)");
      case Op.Increment:
      case Op.Decrement: {
        const up = op === Op.Increment;
        const b = this.code[this.pc];
        if (b >= Op.Local0 && b <= Op.Arg6) {
          this.pc++;
          return `(ops++, it.jStep(f, ${b - Op.Local0}, ${up}))`;
        }
        return `(ops++, it.jStepRef(${this.cSuperName()}, ${up}))`;
      }
      case Op.Divide: {
        const a = this.cInt();
        const b = this.cInt();
        const rem = this.cSuperName(true);
        const quo = this.cSuperName(true);
        const [x, y] = [g.temp(), g.temp()];
        return `(ops++, ${x} = ${a}, ${y} = ${b}, it.jDivide(${x}, ${y}, ${rem}, ${quo}))`;
      }
      case Op.Not: {
        const a = this.cInt();
        const t = g.temp();
        return `(ops++, ${t} = it.integer(U.not(${a})), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.LAnd:
      case Op.LOr:
      case Op.LNot:
      case Op.LEqual:
      case Op.LGreater:
      case Op.LLess:
        this.pc = start;
        return `it.bool(${this.cBool()})`;
      case Op.DerefOf: {
        if (this.code[this.pc] !== Op.Index) {
          return `(ops++, it.jDerefOf(${this.cTerm()}))`;
        }
        // DerefOf (Index (...)) without a target: an element, read.
        this.pc++;
        const a = this.cTerm();
        const b = this.cTerm();
        if (this.code[this.pc] !== Op.NullName) break;
        this.pc++;
        return `(ops++, it.jDerefIndex(${a}, ${b}))`;
      }
      case Op.SizeOf:
        return `(ops++, it.jSizeOf(${this.cSuperName()}))`;
      case Op.ObjectType:
        return `(ops++, it.objectType(${this.cSuperName()}))`;
      case Op.ToBuffer: {
        const a = this.cTerm();
        const t = g.temp();
        return `(ops++, ${t} = it.toBufferOf(${a}), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.ToDecimalString:
      case Op.ToHexString: {
        const a = this.cTerm();
        const t = g.temp();
        return `(ops++, ${t} = it.toStringIn(${a}, ${op === Op.ToHexString}), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.Package:
      case Op.VarPackage: {
        // pkg()'s: the count, then the elements, names found as they run.
        const end = this.pkgEnd();
        const count =
          op === Op.VarPackage
            ? `U.num(it.int(${this.cTerm()}))`
            : String(this.byte());
        const items: string[] = [];
        while (this.pc < end) {
          if (isNameLead(this.code[this.pc])) {
            items.push(`it.jPkgName(${this.pc})`);
            this.skipName();
          } else {
            items.push(`R.own(${this.cTerm()})`);
          }
        }
        this.pc = end;
        const c = g.temp();
        return `(ops++, ${c} = it.jPkgCount(${count}), it.jPackage(${c}, [${items.join(", ")}]))`;
      }
      case Op.Concatenate: {
        const a = this.cTerm();
        const b = this.cTerm();
        const [x, t] = [g.temp(), g.temp()];
        return `(ops++, ${x} = it.derefIfRef(${a}), ${t} = it.concatOf(${x}, it.derefIfRef(${b})), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.Mid: {
        const a = this.cTerm();
        const b = this.cTerm();
        const c = this.cTerm();
        const [x, y, t] = [g.temp(), g.temp(), g.temp()];
        return `(ops++, ${x} = ${a}, ${y} = U.num(it.int(${b})), ${t} = it.midOf(${x}, ${y}, U.num(it.int(${c}))), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.ToString: {
        const a = this.cTerm();
        const b = this.cTerm();
        const [x, t] = [g.temp(), g.temp()];
        return `(ops++, ${x} = it.toBuffer(${a}), ${t} = it.toStringOf(${x}, it.int(${b})), ${this.cStoreTo(t)}, ${t})`;
      }
      case Op.Match: {
        const p = this.cTerm();
        const op1 = this.byte();
        const v1 = this.cTerm();
        const op2 = this.byte();
        const v2 = this.cTerm();
        const s = this.cTerm();
        const [x, y, z] = [g.temp(), g.temp(), g.temp()];
        return `(ops++, ${x} = ${p}, ${y} = ${v1}, ${z} = ${v2}, it.matchOf(${x}, ${op1}, ${y}, ${op2}, ${z}, U.num(it.int(${s}))))`;
      }
      case Op.ExtOpPrefix:
        if (this.code[this.pc] === ExtOp.CondRefOf) {
          this.pc++;
          const x = g.temp();
          let ref: string;
          if (isNameLead(this.code[this.pc])) {
            ref = `it.jCondRefName(${this.pc})`;
            this.skipName();
          } else {
            ref = `it.condRef(${this.cSuperName()})`;
          }
          return `(ops++, ${x} = ${ref}, it.condRefOf(${x}, ${this.cSuperName(true)}))`;
        }
        break;
      case Op.ToInteger: {
        const a = this.cTerm();
        const t = g.temp();
        return `(ops++, ${t} = it.integer(it.jToInteger(${a})), ${this.cStoreTo(t)}, ${t})`;
      }
    }
    // The interpreter's, from here.
    this.pc = start;
    this.skipTerm();
    return `it.jTerm(${start}, ${this.pc}, M)`;
  }

  /** An operator of two Integers and a target, as binary() does it: `#` and `$` in `f` are the operands. */
  private cBinary(f: string): string {
    const g = this.gen!;
    const a = this.cInt();
    const b = this.cInt();
    const [x, y, r] = [g.temp(), g.temp(), g.temp()];
    const op = f.replace("#", x).replace("$", y);
    return `(ops++, ${x} = ${a}, ${y} = ${b}, ${r} = it.integer(${op}), ${this.cStoreTo(r)}, ${r})`;
  }

  /**
   * A term's value as an Integer, as int(term()) gives it: a constant's
   * is itself (all of 32 bits or fewer, which integer() leaves as they are).
   */
  private cInt(): string {
    const g = this.gen!;
    switch (this.code[this.pc]) {
      case Op.Zero:
        this.pc++;
        return "(ops++, U.ZERO)";
      case Op.One:
        this.pc++;
        return "(ops++, U.ONE)";
      case Op.BytePrefix:
        this.pc++;
        return `(ops++, K[${g.constant(U.u64(this.byte()))}])`;
      case Op.WordPrefix:
        this.pc++;
        return `(ops++, K[${g.constant(U.u64(this.word()))}])`;
      case Op.DWordPrefix:
        this.pc++;
        return `(ops++, K[${g.constant(U.u64(this.dword()))}])`;
    }
    return `it.int(${this.cTerm()})`;
  }

  /**
   * A term's truth, as !isZero(int(term())) has it, as a boolean: a
   * logical operator's without the Integer it would make. Both of LAnd's
   * and LOr's operands are run, as the interpreter runs them.
   */
  private cBool(): string {
    const g = this.gen!;
    const op = this.code[this.pc];
    switch (op) {
      case Op.LEqual:
      case Op.LGreater:
      case Op.LLess:
        this.pc++;
        return `(ops++, ${this.cCompare(op)})`;
      case Op.LNot: {
        this.pc++;
        const next = this.code[this.pc];
        if (next === Op.LEqual || next === Op.LGreater || next === Op.LLess) {
          this.pc++;
          return `(ops++, !${this.cCompare(next)})`;
        }
        return `(ops++, U.isZero(${this.cInt()}))`;
      }
      case Op.LAnd:
      case Op.LOr: {
        this.pc++;
        const a = this.cBool();
        const b = this.cBool();
        const [x, y] = [g.temp(), g.temp()];
        const how = op === Op.LAnd ? "&&" : "||";
        return `(ops++, ${x} = ${a}, ${y} = ${b}, ${x} ${how} ${y})`;
      }
    }
    return `!U.isZero(${this.cInt()})`;
  }

  /** compare()'s operands, as a boolean expression. */
  private cCompare(op: number): string {
    const a = this.cTerm();
    const b = this.cTerm();
    return `it.jCompare(${op}, it.derefIfRef(${a}), it.derefIfRef(${b}))`;
  }

  /** A name as a term: a method's call, or a named object's value. */
  private cNameTerm(): string {
    const g = this.gen!;
    const name = this.name();
    const node = this.lookup(this.frame.scope, name);
    const n = g.constant(name);
    g.sites.push(
      name,
      node !== null && node.obj.type === METHOD && node.obj.argCount > 0
        ? node.obj.argCount
        : -1,
    );
    // One that isn't there yet (a name the method itself makes) is taken
    // to be data, as the interpreter would read it once it's there.
    if (node !== null && node.obj.type === METHOD && node.obj.argCount > 0) {
      const argc = node.obj.argCount;
      const [c, top] = [g.temp(), g.temp()];
      let src = `(ops++, ${c} = it.jCallee(${this.cLookup(name, n)}, M, ${argc}), ${top} = it.argTop`;
      for (let i = 0; i < argc; i++) {
        src += `, it.args[it.argTop++] = R.own(${this.cTerm()})`;
      }
      return src + `, it.jInvoke(${c}, ${top}, ${argc}))`;
    }
    return `(ops++, it.jName(${this.cLookup(name, n)}, M))`;
  }

  /**
   * lookupOrFail(K[n]) (`name`), from a cache of its own that holds while
   * nothing of its segments' keys is made or removed (the scope it's
   * looked for from is the method's, always).
   */
  private cLookup(name: Name, n: number): string {
    const g = this.gen!;
    const i = g.caches++;
    const sum =
      name.keys.length === 0
        ? "0"
        : name.keys.map((k) => `C[${changeSlot(k)}]`).join(" + ");
    return `(${sum} === G${i} ? N${i} : (N${i} = it.lookupOrFail(K[${n}]), G${i} = ${sum}, N${i}))`;
  }

  /** storeTo() of the temporary `v`, as an expression. */
  private cStoreTo(v: string): string {
    const b = this.code[this.pc];
    if (b >= Op.Local0 && b <= Op.Arg6) {
      this.pc++;
      return `it.jSetLocal(f, ${b - Op.Local0}, ${v})`;
    }
    if (b === Op.NullName) {
      this.pc++;
      return "0";
    }
    if (b === Op.Index) {
      const start = this.pc;
      // Index (a, b) without a target of its own: storeIndex().
      this.pc++;
      const a = this.cTerm();
      const i = this.cTerm();
      if (this.code[this.pc] === Op.NullName) {
        this.pc++;
        return `it.jStoreIndex(${a}, ${i}, ${v})`;
      }
      this.pc = start;
      this.skipTarget();
      return `it.jStoreTo(${start}, ${this.pc}, ${v}, M)`;
    }
    return `it.store(${this.cSuperName(true)}, ${v})`;
  }

  /**
   * A target's reference (null for none, if `target`), or a SuperName's,
   * as an expression: as target() and superName() make them.
   */
  private cSuperName(target = false): string {
    const g = this.gen!;
    const b = this.code[this.pc];
    if (b >= Op.Local0 && b <= Op.Arg6) {
      this.pc++;
      const i = b - Op.Local0;
      return i < 8
        ? `R.localRef(f.local(${i}), ${i})`
        : `R.argRef(f.arg(${i - 8}), ${i - 8})`;
    }
    if (b === Op.ExtOpPrefix && this.code[this.pc + 1] === ExtOp.Debug) {
      this.pc += 2;
      return "R.debugRef()";
    }
    if (b === Op.NullName) {
      this.pc++;
      return "null";
    }
    if (isNameLead(b)) {
      const name = this.name();
      return `R.namedRef(${this.cLookup(name, g.constant(name))})`;
    }
    const start = this.pc;
    if (target) this.skipTarget();
    else {
      this.skipSuperName();
    }
    return `it.jSuperName(${start}, ${this.pc}, M)`;
  }

  // Where a term ends, without running it: as term() parses it.

  private skipTerm(): void {
    const op = this.byte();
    if (isNameLead(op)) {
      this.pc--;
      const name = this.name();
      const node = this.lookup(this.frame.scope, name);
      const argc =
        node !== null && node.obj.type === METHOD && node.obj.argCount > 0
          ? node.obj.argCount
          : -1;
      // Only when compiling (statementEnd() skips without).
      this.gen?.sites.push(name, argc);
      for (let i = 0; i < argc; i++) this.skipTerm();
      return;
    }
    if (op >= Op.Local0 && op <= Op.Arg6) return;
    switch (op) {
      case Op.Zero:
      case Op.One:
      case Op.Ones:
        return;
      case Op.BytePrefix:
        this.pc += 1;
        return;
      case Op.WordPrefix:
        this.pc += 2;
        return;
      case Op.DWordPrefix:
        this.pc += 4;
        return;
      case Op.QWordPrefix:
        this.pc += 8;
        return;
      case Op.StringPrefix:
        while (this.byte() !== 0);
        return;
      case Op.Alias:
        this.skipName();
        this.skipName();
        return;
      case Op.Name:
        this.skipName();
        this.skipTerm();
        return;
      case Op.Scope:
      case Op.Buffer:
      case Op.Package:
      case Op.VarPackage:
      case Op.Method:
        this.pc = this.pkgEnd();
        return;
      case Op.External:
        this.skipName();
        this.pc += 2;
        return;
      case Op.ExtOpPrefix:
        this.skipExtended();
        return;
      case Op.Store:
      case Op.Not:
      case Op.FindSetLeftBit:
      case Op.FindSetRightBit:
      case Op.ToBuffer:
      case Op.ToDecimalString:
      case Op.ToHexString:
      case Op.ToInteger:
      case Op.CopyObject:
        this.skipTerm();
        this.skipTarget();
        return;
      case Op.RefOf:
      case Op.Increment:
      case Op.Decrement:
      case Op.SizeOf:
      case Op.ObjectType:
        this.skipSuperName();
        return;
      case Op.Add:
      case Op.Subtract:
      case Op.Multiply:
      case Op.ShiftLeft:
      case Op.ShiftRight:
      case Op.And:
      case Op.NAnd:
      case Op.Or:
      case Op.NOr:
      case Op.XOr:
      case Op.Mod:
      case Op.Concatenate:
      case Op.ConcatenateResTemplate:
      case Op.Index:
      case Op.ToString:
        this.skipTerm();
        this.skipTerm();
        this.skipTarget();
        return;
      case Op.Divide:
        this.skipTerm();
        this.skipTerm();
        this.skipTarget();
        this.skipTarget();
        return;
      case Op.Mid:
        this.skipTerm();
        this.skipTerm();
        this.skipTerm();
        this.skipTarget();
        return;
      case Op.DerefOf:
        this.skipTerm();
        return;
      case Op.Notify:
        this.skipSuperName();
        this.skipTerm();
        return;
      case Op.Match:
        this.skipTerm();
        this.pc++;
        this.skipTerm();
        this.pc++;
        this.skipTerm();
        this.skipTerm();
        return;
      case Op.CreateDWordField:
      case Op.CreateWordField:
      case Op.CreateByteField:
      case Op.CreateBitField:
      case Op.CreateQWordField:
        this.skipTerm();
        this.skipTerm();
        this.skipName();
        return;
      case Op.LAnd:
      case Op.LOr:
      case Op.LEqual:
      case Op.LGreater:
      case Op.LLess:
        this.skipTerm();
        this.skipTerm();
        return;
      case Op.LNot: {
        const next = this.code[this.pc];
        if (next === Op.LEqual || next === Op.LGreater || next === Op.LLess) {
          this.pc++;
          this.skipTerm();
        }
        this.skipTerm();
        return;
      }
    }
    throw NOT_COMPILED;
  }

  private skipExtended(): void {
    switch (this.byte()) {
      case ExtOp.Mutex:
        this.skipName();
        this.pc++;
        return;
      case ExtOp.Event:
        this.skipName();
        return;
      case ExtOp.CondRefOf:
        if (isNameLead(this.code[this.pc])) this.skipName();
        else {
          this.skipSuperName();
        }
        this.skipTarget();
        return;
      case ExtOp.CreateField:
        this.skipTerm();
        this.skipTerm();
        this.skipTerm();
        this.skipName();
        return;
      case ExtOp.Stall:
      case ExtOp.Sleep:
        this.skipTerm();
        return;
      case ExtOp.Acquire:
        this.skipSuperName();
        this.pc += 2;
        return;
      case ExtOp.Release:
      case ExtOp.Signal:
      case ExtOp.Reset:
        this.skipSuperName();
        return;
      case ExtOp.Wait:
        this.skipSuperName();
        this.skipTerm();
        return;
      case ExtOp.FromBCD:
      case ExtOp.ToBCD:
        this.skipTerm();
        this.skipTarget();
        return;
      case ExtOp.Revision:
      case ExtOp.Debug:
      case ExtOp.Timer:
        return;
      case ExtOp.Fatal:
        this.pc += 5;
        this.skipTerm();
        return;
      case ExtOp.OperationRegion:
        this.skipName();
        this.pc++;
        this.skipTerm();
        this.skipTerm();
        return;
      case ExtOp.DataTableRegion:
        this.skipName();
        this.skipTerm();
        this.skipTerm();
        this.skipTerm();
        return;
      case ExtOp.Field:
      case ExtOp.IndexField:
      case ExtOp.BankField:
      case ExtOp.Device:
      case ExtOp.ThermalZone:
      case ExtOp.Processor:
      case ExtOp.PowerResource:
        this.pc = this.pkgEnd();
        return;
    }
    if (this.skippingStatement) {
      this.pc--;
      switch (this.byte()) {
        case ExtOp.Load:
          this.skipTerm();
          this.skipTarget();
          return;
        case ExtOp.LoadTable:
          for (let i = 0; i < 6; i++) this.skipTerm();
          return;
        case ExtOp.Unload:
          this.skipSuperName();
          return;
      }
    }
    // Load, LoadTable, Unload and the like: the method is interpreted.
    throw NOT_COMPILED;
  }

  /** Past a target, as target() parses it. */
  private skipTarget(): void {
    if (this.code[this.pc] === Op.NullName) this.pc++;
    else {
      this.skipSuperName();
    }
  }

  /** Past a SuperName, as superName() parses it. */
  private skipSuperName(): void {
    const b = this.code[this.pc];
    if (b >= Op.Local0 && b <= Op.Arg6) this.pc++;
    else if (b === Op.ExtOpPrefix && this.code[this.pc + 1] === ExtOp.Debug) {
      this.pc += 2;
    } else if (b === Op.NullName) this.pc++;
    else if (isNameLead(b)) this.skipName();
    else if (b === Op.DerefOf) {
      this.pc++;
      this.skipTerm();
    } else {
      this.skipTerm();
    }
  }

  // What compiled methods call: each is what the interpreter does there.

  /** The term at `start`, interpreted: it ends at `end`, or the method's compiled code is wrong. @internal */
  jTerm(start: number, end: number, m: Method): Obj {
    this.pc = start;
    const v = this.term();
    if (this.pc !== end) throw this.jitChanged(m, null);
    return v;
  }
  /** The rest of a TermList, interpreted, from `start`. @internal */
  jRest(start: number, end: number): number {
    this.pc = start;
    return this.list(end);
  }
  /**
   * Whether the names a compiled method has are still what it took them
   * to be: the count it's good for, or -1 (and it's interpreted from now
   * on). @internal
   */
  jRecheck(sites: (Name | number)[], m: Method): number {
    for (let i = 0; i < sites.length; i += 2) {
      const node = this.lookup(this.frame.scope, sites[i] as Name);
      if (node === null) continue;
      const o = node.obj;
      const argc = o.type === METHOD && o.argCount > 0 ? o.argCount : -1;
      if (argc !== sites[i + 1]) {
        m.compiled = null;
        return -1;
      }
    }
    return KINDS.n;
  }
  /**
   * The reply of a message a Store sent (a field a handler takes whole:
   * SMBus, IPMI, PRM, ...), as uACPI gives it back; otherwise `v`, what
   * was stored. @internal
   */
  reply: Buffer | null = null;

  /** What a Store gives back: `v`, or the reply to the message it sent. @internal */
  takeReply(v: Obj): Obj {
    const r = this.reply;
    if (r === null) return v;
    this.reply = null;
    return r;
  }

  /** storeTo() of `v`, at `start`. @internal */
  jStoreTo(start: number, end: number, v: Obj, m: Method): void {
    this.pc = start;
    this.storeTo(v);
    if (this.pc !== end) throw this.jitChanged(m, null);
  }
  /**
   * superName() at `start` (what's compiled as target() there isn't
   * NullName: there the two are the same). @internal
   */
  jSuperName(start: number, end: number, m: Method): Ref | null {
    this.pc = start;
    const t = this.superName();
    if (this.pc !== end) throw this.jitChanged(m, null);
    return t;
  }
  /**
   * A name with nothing after it that's its: data, or a method of no
   * arguments (whose call is written the same), as nameTerm() reads it.
   * @internal
   */
  jName(at: Node, m: Method): Obj {
    const o = at.obj;
    if (o.type !== METHOD) return this.value(at);
    if (o.argCount !== 0) throw this.jitChanged(m, at);
    return this.jInvoke(at, this.argTop, 0);
  }
  /** A name that's a method of `argc` arguments. @internal */
  jCallee(at: Node, m: Method, argc: number): Node {
    const o = at.obj;
    if (o.type !== METHOD || o.argCount !== argc) throw this.jitChanged(m, at);
    return at;
  }
  /** nameTerm()'s call, its arguments on the stack from `top`. @internal */
  jInvoke(at: Node, top: number, argc: number): Obj {
    const r = this.enter(at, this.args, top, argc);
    return r.type === UNINIT ? this.integer(U.ZERO) : r;
  }
  /** A reference to what `t` is, if it's there (CondRefOf's): null if not. @internal */
  condRef(t: Ref | null): Ref | null {
    if (t === null || (t.slot !== null && t.slot.obj.type === UNINIT)) {
      return null;
    }
    return refOf(t);
  }
  /** CondRefOf's result, `ref` stored to `target` if it's there. @internal */
  condRefOf(ref: Ref | null, target: Ref | null): Obj {
    if (ref === null) return this.bool(false);
    this.store(target, ref);
    return this.bool(true);
  }
  /** A reference to the object the name at `at` names, as CondRefOf finds it (null if there's none). @internal */
  jCondRefName(at: number): Ref | null {
    this.pc = at;
    const node = this.findName();
    return node === null ? null : namedRef(node);
  }
  /** DerefOf (v). @internal */
  jDerefOf(v: Obj): Obj {
    return this.derefOf(v);
  }
  /** DerefOf (Index (src, i)), as derefIndex() reads it. @internal */
  jDerefIndex(src: Obj, iv: Obj): Obj {
    src = own(src);
    if (src.type === REFERENCE) src = this.deref(src);
    const i = U.num(this.int(iv));
    if (src.type === BUFFER && i < src.data.length) {
      return this.integer(U.u64(src.data[i]));
    }
    if (src.type === PACKAGE && i < src.items.length) {
      const v = src.items[i];
      if (v.type !== REFERENCE) return v;
    }
    return this.deref(this.indexRef(src, i));
  }
  /** Store (v, Index (src, i)), as storeIndex() does it. @internal */
  jStoreIndex(src: Obj, iv: Obj, v: Obj): void {
    src = own(src);
    if (src.type === REFERENCE) src = this.deref(src);
    const i = U.num(this.int(iv));
    if (v.type === INTEGER && src.type === BUFFER && i < src.data.length) {
      src.data[i] = v.lo & 0xff;
      return;
    }
    this.store(this.indexRef(src, i), v);
  }
  /** SizeOf (t). @internal */
  jSizeOf(t: Ref | null): Obj {
    const o = this.read(t);
    let n = 0;
    if (o.type === STRING) n = o.s.length;
    else if (o.type === BUFFER) n = o.data.length;
    else if (o.type === PACKAGE) n = o.items.length;
    else fail(`SizeOf a ${typeName(o.type)}`);
    return this.integer(U.u64(n));
  }
  /** ToInteger (v)'s value. @internal */
  jToInteger(v: Obj): U64 {
    return this.toInteger(v, true);
  }
  /** storeTo() into a local or argument (Local0-7 are 0-7, Arg0-6 8-14). @internal */
  jSetLocal(f: Frame, i: number, v: Obj): void {
    const slot = i < 8 ? f.local(i) : f.arg(i - 8);
    if (v.type === INTEGER) {
      const cur = slot.obj.type;
      if (cur !== REFERENCE && cur !== REGION) {
        slot.obj = v;
        return;
      }
    }
    this.store(i < 8 ? localRef(slot, i) : argRef(slot, i - 8), v);
  }
  /** Increment (`up`) or Decrement of a local or argument. @internal */
  jStep(f: Frame, i: number, up: boolean): Obj {
    const slot = i < 8 ? f.local(i) : f.arg(i - 8);
    const v = slot.obj;
    if (v.type === INTEGER) {
      const r = this.integer(up ? U.add(v, U.ONE) : U.sub(v, U.ONE));
      slot.obj = r;
      return r;
    }
    return this.jStepRef(i < 8 ? localRef(slot, i) : argRef(slot, i - 8), up);
  }
  /** Increment (`up`) or Decrement of what `t` refers to. @internal */
  jStepRef(t: Ref | null, up: boolean): Obj {
    const v = this.int(this.read(t));
    const r = this.integer(up ? U.add(v, U.ONE) : U.sub(v, U.ONE));
    this.store(t, r);
    return r;
  }
  /** @internal */
  jDivide(a: U64, b: U64, rem: Ref | null, quo: Ref | null): Obj {
    if (U.isZero(b)) fail("Divide by zero");
    const [q, r] = U.divmod(a, b);
    const v = this.integer(q);
    this.store(rem, this.integer(r));
    this.store(quo, v);
    return v;
  }
  /** @internal */
  jMod(a: U64, b: U64): U64 {
    if (U.isZero(b)) fail("Mod by zero");
    return U.mod(a, b);
  }
  /** A shift's count. @internal */
  jShift(b: U64): number {
    const n = U.num(b);
    return n > 64 ? 64 : n;
  }
  /** compare(), of its operands. @internal */
  jCompare(op: number, a: Obj, b: Obj): boolean {
    const c = this.cmpObjects(a, b);
    return op === Op.LEqual ? c === 0 : op === Op.LGreater ? c > 0 : c < 0;
  }
  /** @internal */
  jTimeout(): never {
    fail(`a While loop ran for ${this.loopTimeoutMs} ms`);
  }

  /** What a compiled method took a name to be, it isn't (or a term didn't end where it did): it's interpreted from now on. */
  private jitChanged(m: Method, at: Node | null): AmlError {
    m.compiled = null;
    const what = at === null ? "the code" : at.path();
    return new AmlError(
      `${what} isn't what it was when ${m.node?.path() ?? "a method"} was compiled`,
    );
  }

  private int(o: Obj): U64 {
    // An Integer is its own value: the common case, without the call.
    return o.type === INTEGER ? o : this.toInteger(o, false);
  }

  /** One term: a declaration (returns UNINITIALIZED) or an expression. */
  private term(): Obj {
    const start = this.pc;
    const op = this.byte();
    this.ops++;
    if (isNameLead(op)) {
      this.pc--;
      return this.nameTerm();
    }
    if (op >= Op.Local0 && op <= Op.Arg6) {
      return this.frame.value(op - Op.Local0);
    }
    switch (op) {
      case Op.Zero:
        return this.integer(U.ZERO);
      case Op.One:
        return this.integer(U.ONE);
      case Op.Ones:
        return this.integer(this.ones());
      case Op.BytePrefix:
        return this.integer(U.u64(this.byte()));
      case Op.WordPrefix:
        return this.integer(U.u64(this.word()));
      case Op.DWordPrefix:
        return this.integer(U.u64(this.dword()));
      case Op.QWordPrefix: {
        const lo = this.dword();
        return this.integer(new U64(this.dword(), lo));
      }
      case Op.StringPrefix: {
        // In a method, made once for its place in the code (a table's
        // top level runs once: there it's made as it's run).
        const at = this.pc;
        const inMethod = this.frame.method !== null;
        if (inMethod) {
          const known = (this.literals ?? this.literalsHere()).get(at);
          if (known !== undefined) {
            this.pc = at + known.s.length + 1;
            return known;
          }
        }
        // Its end found first, so it's made flat (see latin1). By a loop:
        // Uint8Array's indexOf made loading real machines 4% slower.
        const c = this.code;
        let end = at;
        while (c[end] !== 0) {
          if (end >= c.length) fail("ran off the end of the table");
          end++;
        }
        this.pc = end + 1;
        const str = new Str(latin1(c, at, end));
        if (inMethod) {
          str.literal = true;
          this.literals!.set(at, str);
        }
        return str;
      }
      case Op.Alias: {
        // Alias (source, alias)
        const src = this.name();
        const dst = this.name();
        const node = this.lookupOrSkip(src);
        if (node !== null) {
          const alias = this.declare(dst, node.obj);
          // Found as what it's an alias of (node is never an alias: lookups resolve them).
          if (alias !== null) alias.aliasOf = node;
        }
        return UNINITIALIZED;
      }
      case Op.Name: {
        const n = this.name();
        const v = own(this.term());
        this.declare(n, v);
        return UNINITIALIZED;
      }
      case Op.Scope: {
        const end = this.pkgEnd();
        const at = this.pc;
        const node = this.findName();
        if (node === null) {
          // Parsed again, as a Name, for what to say of it.
          this.pc = at;
          const n = this.name();
          this.pc = end;
          if (!this.loading()) {
            throw new NameError(`Scope (${nameText(n)}): no such scope`);
          }
          this.loadWarning(`Scope (${nameText(n)}): no such scope`);
          return UNINITIALIZED;
        }
        this.body(node, end);
        return UNINITIALIZED;
      }
      case Op.Buffer:
        return this.buffer();
      case Op.Package:
      case Op.VarPackage:
        return this.pkg(op === Op.VarPackage);
      case Op.Method: {
        const end = this.pkgEnd();
        const n = this.name();
        const flags = this.byte();
        const m = new Method(flags & 7, (flags & 8) !== 0, flags >>> 4);
        m.code = this.code;
        m.start = this.pc;
        m.end = end;
        this.pc = end;
        this.declare(n, m);
        return UNINITIALIZED;
      }
      case Op.External: {
        // External (name, type, argument count): a declaration only.
        this.skipName();
        this.pc += 2;
        return UNINITIALIZED;
      }
      case Op.ExtOpPrefix:
        return this.extended(start);
      case Op.Store: {
        const v = this.term();
        this.reply = null;
        this.storeTo(v);
        return this.takeReply(v);
      }
      case Op.RefOf:
        return refOf(this.superName());
      case Op.Add:
      case Op.Subtract:
      case Op.Multiply:
      case Op.ShiftLeft:
      case Op.ShiftRight:
      case Op.And:
      case Op.NAnd:
      case Op.Or:
      case Op.NOr:
      case Op.XOr:
      case Op.Mod:
        return this.binary(op);
      case Op.Concatenate:
        return this.concat();
      case Op.Increment:
      case Op.Decrement: {
        const b = this.code[this.pc];
        if (b >= Op.Local0 && b <= Op.Arg6) {
          // A local or argument that holds an Integer: replaced, as store
          // would, without a reference to it.
          const i = b - Op.Local0;
          const slot = i < 8 ? this.frame.local(i) : this.frame.arg(i - 8);
          const v = slot.obj;
          if (v.type === INTEGER) {
            this.pc++;
            const r = this.integer(
              op === Op.Increment ? U.add(v, U.ONE) : U.sub(v, U.ONE),
            );
            slot.obj = r;
            return r;
          }
        }
        const t = this.superName();
        const v = this.int(this.read(t));
        const r = this.integer(
          op === Op.Increment ? U.add(v, U.ONE) : U.sub(v, U.ONE),
        );
        this.store(t, r);
        return r;
      }
      case Op.Divide: {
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
      case Op.Not: {
        const r = this.integer(U.not(this.int(this.term())));
        this.storeTo(r);
        return r;
      }
      case Op.FindSetLeftBit:
      case Op.FindSetRightBit: {
        const v = this.int(this.term());
        let r = 0;
        if (op === Op.FindSetLeftBit) {
          for (let i = 63; i >= 0 && r === 0; i--) {
            if (U.testBit(v, i)) r = i + 1;
          }
        } else {
          for (let i = 0; i < 64 && r === 0; i++) {
            if (U.testBit(v, i)) r = i + 1;
          }
        }
        const res = this.integer(U.u64(r));
        this.storeTo(res);
        return res;
      }
      case Op.DerefOf:
        if (this.code[this.pc] === Op.Index) return this.derefIndex();
        return this.derefOf(this.term());
      case Op.ConcatenateResTemplate: {
        const a = this.toBuffer(this.term());
        const b = this.toBuffer(this.term());
        // Each template up to its end tag; the result gets one of its own.
        const la = resourceEnd(a);
        const lb = resourceEnd(b);
        checkSize(la + lb + 2, "a resource template");
        const out = new Uint8Array(la + lb + 2);
        out.set(a.subarray(0, la), 0);
        out.set(b.subarray(0, lb), la);
        out[la + lb] = 0x79;
        const r = new Buffer(out);
        r.fresh = true;
        this.storeTo(r);
        return r;
      }
      case Op.Notify: {
        const t = this.superName();
        const v = this.int(this.term());
        const node = t !== null && isPlace(t) ? unwind(t).node : null;
        if (node === null) {
          fail("Notify of something that isn't a named object");
        }
        this.notify(node, U.num(v));
        return UNINITIALIZED;
      }
      case Op.SizeOf:
        return this.jSizeOf(this.superName());
      case Op.Index:
        return this.index();
      case Op.Match:
        return this.match();
      case Op.CreateDWordField:
      case Op.CreateWordField:
      case Op.CreateByteField:
      case Op.CreateBitField:
      case Op.CreateQWordField: {
        const buf = this.term();
        const at = U.num(this.int(this.term()));
        const n = this.name();
        if (buf.type !== BUFFER) {
          fail(`Create*Field on a ${typeName(buf.type)}`);
        }
        const bits =
          op === Op.CreateDWordField
            ? 32
            : op === Op.CreateWordField
              ? 16
              : op === Op.CreateByteField
                ? 8
                : op === Op.CreateBitField
                  ? 1
                  : 64;
        const bit = op === Op.CreateBitField ? at : at * 8;
        if (bit + bits > buf.data.length * 8) {
          fail(
            `Create*Field (${bit}, ${bits}) past the end of a buffer of ${buf.data.length}`,
          );
        }
        this.declare(n, new BufferField(buf, bit, bits));
        return UNINITIALIZED;
      }
      case Op.ObjectType: {
        // ObjectType: of what's at the end of the references, fields not read.
        // A reference left there is Index's into a buffer or string, whose
        // byte counts as a BufferField.
        return this.objectType(this.superName());
      }
      case Op.LAnd:
      case Op.LOr: {
        const a = !U.isZero(this.int(this.term()));
        const b = !U.isZero(this.int(this.term()));
        return this.bool(op === Op.LAnd ? a && b : a || b);
      }
      case Op.LNot: {
        // LNotEqual, LLessEqual, LGreaterEqual are LNot before LEqual, LGreater, LLess.
        const next = this.code[this.pc];
        if (next === Op.LEqual || next === Op.LGreater || next === Op.LLess) {
          this.pc++;
          return this.bool(!this.compare(next));
        }
        return this.bool(U.isZero(this.int(this.term())));
      }
      case Op.LEqual:
      case Op.LGreater:
      case Op.LLess:
        return this.bool(this.compare(op));
      case Op.ToBuffer: {
        const r = this.toBufferOf(this.term());
        this.storeTo(r);
        return r;
      }
      case Op.ToDecimalString:
      case Op.ToHexString: {
        const r = this.toStringIn(this.term(), op === Op.ToHexString);
        this.storeTo(r);
        return r;
      }
      case Op.ToInteger: {
        const r = this.integer(this.toInteger(this.term(), true));
        this.storeTo(r);
        return r;
      }
      case Op.ToString: {
        const src = this.toBuffer(this.term());
        const r = this.toStringOf(src, this.int(this.term()));
        this.storeTo(r);
        return r;
      }
      case Op.CopyObject: {
        // CopyObject: replaces the target, no conversion.
        const v = this.term();
        this.copyObject(this.target(), v);
        return v;
      }
      case Op.Mid:
        return this.mid();
    }
    this.pc = start;
    fail(`unknown opcode ${hex2(op)} at ${start}`);
  }

  private extended(start: number): Obj {
    const op = this.byte();
    switch (op) {
      case ExtOp.Mutex: {
        const n = this.name();
        this.declare(n, new Mutex(this.byte() & 0x0f));
        return UNINITIALIZED;
      }
      case ExtOp.Event:
        this.declare(this.name(), new Event());
        return UNINITIALIZED;
      case ExtOp.CondRefOf: {
        // CondRefOf (name, target): the reference if the name exists.
        let ref: Ref | null;
        if (isNameLead(this.code[this.pc])) {
          const node = this.findName();
          ref = node === null ? null : namedRef(node);
        } else {
          ref = this.condRef(this.superName());
        }
        return this.condRefOf(ref, this.target());
      }
      case ExtOp.CreateField: {
        const buf = this.term();
        const bit = U.num(this.int(this.term()));
        const bits = U.num(this.int(this.term()));
        const n = this.name();
        if (buf.type !== BUFFER) fail(`CreateField on a ${typeName(buf.type)}`);
        if (bit + bits > buf.data.length * 8) {
          fail(
            `CreateField (${bit}, ${bits}) past the end of a buffer of ${buf.data.length}`,
          );
        }
        this.declare(n, new BufferField(buf, bit, bits, true));
        return UNINITIALIZED;
      }
      case ExtOp.LoadTable: {
        // LoadTable (signature, OEM ID, OEM table ID, root path, parameter
        // path, parameter): a table the firmware has, loaded at the root path
        // (from here), then the parameter stored at its path (from there).
        const sig = this.stringOf(this.term());
        const oem = this.stringOf(this.term());
        const oemTable = this.stringOf(this.term());
        const rootPath = this.stringOf(this.term());
        const paramPath = this.stringOf(this.term());
        const param = this.term();
        const scope =
          rootPath === "" ? this.root : this.find(rootPath, this.frame.scope);
        if (scope === null) fail(`LoadTable: no root path ${rootPath}`);
        let target: Ref | null = null;
        if (paramPath !== "") {
          const node = this.find(paramPath, scope);
          if (node === null) fail(`LoadTable: no parameter path ${paramPath}`);
          target = namedRef(node);
        }
        const found = this.findTable(sig, oem, oemTable);
        if (found === null) {
          fail(`LoadTable: no ${sig} table (${oem}, ${oemTable})`);
        }
        const t = this.inMemory(found);
        if (!this.load(t, scope)) {
          this.log(`LoadTable (${sig}, ${oem}, ${oemTable}) failed`);
          return this.integer(U.ZERO);
        }
        this.store(target, param);
        return this.integer(this.ones());
      }
      case ExtOp.Load: {
        // Load (a buffer, a field or a SystemMemory region holding a table, target)
        const src = this.term();
        const t = this.target();
        const ok = this.loadFrom(src);
        const r = this.integer(ok ? this.ones() : U.ZERO);
        this.store(t, r);
        return r;
      }
      case ExtOp.Unload:
        // Unload (as uACPI, and NT: refused).
        this.superName();
        this.log("Unload of a table refused");
        return UNINITIALIZED;
      case ExtOp.Stall: {
        // A ByteData, as the spec has it: past it, 255, as uACPI clamps it.
        const us = Math.min(U.num(this.int(this.term())), 255);
        if (this.host.stall !== undefined) this.host.stall(us);
        else {
          this.spin(us / 1000);
        }
        if (this.timing) this.busyMs -= us / 1000;
        return UNINITIALIZED;
      }
      case ExtOp.Sleep: {
        // Two seconds at most, as uACPI (after ACPICA) clamps it.
        const ms = Math.min(U.num(this.int(this.term())), 2000);
        if (this.host.sleep !== undefined) this.host.sleep(ms);
        else {
          this.spin(ms);
        }
        if (this.timing) this.busyMs -= ms;
        return UNINITIALIZED;
      }
      case ExtOp.Acquire: {
        // With one thread nobody else holds it, so it's acquired at once
        // (false, not timed out) unless it's out of order (acquireOp());
        // the timeout (a word, 0xFFFF for ever) is only for \_GL's first
        // hold, which waits for the firmware.
        const t = this.superName();
        const timeout = this.word();
        const m = this.read(t);
        if (m.type !== MUTEX) fail(`Acquire of a ${typeName(m.type)}`);
        return this.bool(
          !this.acquireOp(m, timeout === 0xffff ? Infinity : timeout),
        );
      }
      case ExtOp.Release: {
        const m = this.read(this.superName());
        if (m.type !== MUTEX) fail(`Release of a ${typeName(m.type)}`);
        this.releaseOp(m);
        return UNINITIALIZED;
      }
      case ExtOp.Signal:
      case ExtOp.Reset: {
        const e = this.read(this.superName());
        if (e.type !== EVENT) fail(`Signal/Reset of a ${typeName(e.type)}`);
        e.count = op === ExtOp.Signal ? e.count + 1 : 0;
        return UNINITIALIZED;
      }
      case ExtOp.Wait: {
        const e = this.read(this.superName());
        const timeout = this.int(this.term());
        if (e.type !== EVENT) fail(`Wait on a ${typeName(e.type)}`);
        const ev = e;
        if (ev.count > 0) {
          ev.count--;
          return this.bool(false);
        }
        // Nothing else can signal it, so it times out, but only once its
        // time has passed, as it would where something could (firmware
        // waits on events as a delay). For ever (0xFFFF or more) would
        // never end: it times out at once.
        const ms = U.num(timeout);
        if (ms < 0xffff) {
          if (this.host.sleep !== undefined) this.host.sleep(ms);
          else this.spin(ms);
          if (this.timing) this.busyMs -= ms;
        } else {
          this.log("Wait for ever on an event nothing can signal: timed out");
        }
        return this.bool(true);
      }
      case ExtOp.FromBCD:
      case ExtOp.ToBCD: {
        const v = this.int(this.term());
        let r = U.ZERO;
        if (op === ExtOp.FromBCD) {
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
        this.storeTo(res);
        return res;
      }
      case ExtOp.Revision:
        // The interpreter's own revision, which AML can only compare with others of ours.
        return this.integer(U.ONE);
      case ExtOp.Debug:
        return DEBUG_OBJECT;
      case ExtOp.Fatal: {
        const type = this.byte();
        const code = this.dword();
        const arg = this.int(this.term());
        // The OS is told (uACPI's firmware request); the method carries on.
        if (this.host.fatal !== undefined) this.host.fatal(type, code, arg);
        else {
          this.log(`Fatal (${hex(type)}, ${hex(code)}, 0x${U.hexDigits(arg)})`);
        }
        return UNINITIALIZED;
      }
      case ExtOp.Timer:
        // In 100 ns units; now() is in ms.
        return this.integer(U.u64(Math.floor(this.host.now() * 10000)));
      case ExtOp.OperationRegion: {
        const n = this.name();
        const space = this.byte();
        const at = this.pc;
        const top = this.argTop;
        let offset = U.ZERO;
        let length = 0;
        let deferred = false;
        try {
          offset = this.int(this.term());
          length = U.num(this.int(this.term()));
        } catch (e) {
          // While loading, an address or length that names what isn't
          // there yet (a later table's) is put off until the namespace
          // is initialized, as ACPICA puts every region's off.
          if (!(e instanceof NameError) || !this.loading()) throw e;
          this.popArgs(top);
          try {
            this.pc = this.termsEnd(at, 2);
          } catch {
            throw e;
          }
          deferred = true;
        }
        const node = this.declare(n, UNINITIALIZED);
        if (node !== null) {
          const r = new Region(space, offset, length, node);
          if (deferred) {
            r.deferred = { code: this.code, pc: at, scope: this.frame.scope };
            // initialize() settles those it finds; later ones settle when used.
            if (!this.ready) this.deferredRegions.push(r);
          }
          node.obj = r;
          if (this.ready) this.connect(r);
        }
        return UNINITIALIZED;
      }
      case ExtOp.DataTableRegion: {
        // DataTableRegion (signature, OEM ID, OEM table ID): a table, where it is in memory.
        const n = this.name();
        const sig = this.stringOf(this.term());
        const oem = this.stringOf(this.term());
        const oemTable = this.stringOf(this.term());
        const found = this.findTable(sig, oem, oemTable);
        if (found === null) fail(`DataTableRegion: no ${sig} table`);
        const node = this.declare(n, UNINITIALIZED);
        if (node !== null) {
          node.obj = new Region(
            SPACE_TABLE,
            U.u64(found.address),
            found.bytes.length,
            node,
          );
        }
        return UNINITIALIZED;
      }
      case ExtOp.Field:
      case ExtOp.IndexField:
      case ExtOp.BankField:
        this.fields(op);
        return UNINITIALIZED;
      case ExtOp.Device:
      case ExtOp.ThermalZone: {
        const end = this.pkgEnd();
        const node = this.declare(
          this.name(),
          new Scoped(op === ExtOp.Device ? DEVICE : THERMAL_ZONE),
        );
        if (node !== null) this.body(node, end);
        this.pc = end;
        return UNINITIALIZED;
      }
      case ExtOp.Processor: {
        const end = this.pkgEnd();
        const n = this.name();
        const id = this.byte();
        const pblkAddress = this.dword();
        const pblkLength = this.byte();
        const s = new Scoped(PROCESSOR, { id, pblkAddress, pblkLength });
        const node = this.declare(n, s);
        if (node !== null) this.body(node, end);
        this.pc = end;
        return UNINITIALIZED;
      }
      case ExtOp.PowerResource: {
        const end = this.pkgEnd();
        const n = this.name();
        const systemLevel = this.byte();
        const resourceOrder = this.word();
        const s = new Scoped(POWER_RESOURCE, null, {
          systemLevel,
          resourceOrder,
        });
        const node = this.declare(n, s);
        if (node !== null) this.body(node, end);
        this.pc = end;
        return UNINITIALIZED;
      }
    }
    this.pc = start;
    fail(`unknown opcode 5B ${hex2(op)} at ${start}`);
  }

  /** A name as a term: a method call (with its arguments), or the object's value. */
  private nameTerm(): Obj {
    const node = this.findNameOrFail();
    if (node.obj.type === METHOD) {
      const m = node.obj;
      const at = this.argTop;
      for (let i = 0; i < m.argCount; i++) {
        const v = own(this.term());
        this.args[this.argTop++] = v;
      }
      let r: Obj;
      if (this.loading()) {
        // A method that fails while loading fails only its call. (Only then
        // is there a try: under jsosc, each is a setjmp.)
        try {
          r = this.enter(node, this.args, at, m.argCount);
        } catch (e) {
          if (!(e instanceof Error)) throw e;
          this.loadWarning(`${node.path()} failed: ${e.message}`);
          r = UNINITIALIZED;
        }
      } else {
        r = this.enter(node, this.args, at, m.argCount);
      }
      return r.type === UNINIT ? this.integer(U.ZERO) : r;
    }
    return this.value(node);
  }

  /** A named object's value: fields are read, a reference (an alias) is followed, the rest is the object itself. */
  value(node: Node): Obj {
    const o = node.obj;
    return o.type === REFERENCE ? this.deref(o) : this.storable(o);
  }

  /**
   * A field's value: an Integer if it fits (and isn't CreateField's, or in an
   * address space that's read as buffers), a Buffer if not.
   */
  private readFieldObj(o: FieldUnit | BufferField): Obj {
    let bytes: Uint8Array;
    let buffer: boolean;
    if (o.type === FIELD_UNIT) {
      const f = o;
      buffer =
        f.bitLength > this.intBytes() * 8 ||
        (f.region !== null && bufferSpace(f.region.space));
      if (f.lock) this.lockGlobal();
      try {
        if (!buffer) return this.integer(readFieldInt(f, this));
        // A field's bits can be 2^28 and more: read, they're a Buffer.
        checkSize((f.bitLength + 7) >>> 3, "a Buffer of a field");
        bytes = readField(f, this);
      } finally {
        if (f.lock) this.release(this.globalLock);
      }
    } else {
      const f = o;
      if (f.bitLength <= this.intBytes() * 8 && !f.forceBuffer) {
        return this.integer(readBufferFieldInt(f));
      }
      bytes = readBufferField(f);
      buffer = true;
    }
    if (!buffer) return this.integer(U.fromBytes(bytes, 0, bytes.length));
    const r = new Buffer(bytes);
    r.fresh = true;
    return r;
  }

  private buffer(): Buffer {
    const end = this.pkgEnd();
    const size = U.num(this.int(this.term()));
    checkSize(size, "a Buffer");
    const init = end - this.pc;
    if (size <= init) {
      // All of it is in the table: copied when it's first wanted.
      const b = Buffer.of(this.code, this.pc, init);
      b.fresh = true;
      this.pc = end;
      return b;
    }
    const data = new Uint8Array(size);
    for (let i = 0; i < init; i++) data[i] = this.code[this.pc + i];
    this.pc = end;
    const b = new Buffer(data);
    b.fresh = true;
    return b;
  }

  private pkg(variable: boolean): Package {
    const end = this.pkgEnd();
    const count = variable ? U.num(this.int(this.term())) : this.byte();
    checkSize(count, "a Package");
    // A Package's count is a byte: its array is made that long, and kept
    // as it is unless there are more elements than it says. A VarPackage's
    // can be as long as a Package can (MAX_SIZE): its elements are pushed,
    // and copied into an array of their length (a pushed one has room for
    // 17 at least, which a package kept in the namespace would keep).
    const items: Obj[] = variable ? [] : new Array<Obj>(count);
    let n = 0;
    while (this.pc < end) {
      let v: Obj;
      if (isNameLead(this.code[this.pc])) v = this.jPkgName(this.pc);
      else {
        v = own(this.term());
      }
      if (n < items.length) items[n] = v;
      else {
        items.push(v);
      }
      n++;
    }
    for (; n < count; n++) items[n] = UNINITIALIZED;
    this.pc = end;
    const p = new Package(!variable && n === count ? items : items.slice());
    p.fresh = true;
    return p;
  }

  /** Field, IndexField, BankField: a list of field units in a region. */
  private fields(op: ExtOp): void {
    const end = this.pkgEnd();
    // While loading, a field list whose region or registers aren't there is skipped.
    const find = (): Obj | null => {
      const at = this.pc;
      let node = this.findName();
      if (node === null) {
        // Parsed again, as a Name, for what to say of it.
        this.pc = at;
        node = this.lookupOrSkip(this.name());
      }
      if (node === null) this.pc = end;
      return node === null ? null : node.obj;
    };
    // How each unit is made, once what the list names is found.
    let make: (layout: FieldLayout) => FieldUnit;
    if (op === ExtOp.IndexField) {
      const index = find();
      if (index === null) return;
      const data = find();
      if (data === null) return;
      if (index.type !== FIELD_UNIT || data.type !== FIELD_UNIT) {
        fail("IndexField registers must be fields");
      }
      make = (layout) => indexField(layout, index, data);
    } else {
      const region = find();
      if (region === null) return;
      if (region.type !== REGION) fail(`a Field in a ${typeName(region.type)}`);
      if (op === ExtOp.BankField) {
        const bank = find();
        if (bank === null) return;
        if (bank.type !== FIELD_UNIT) {
          fail("BankField's bank register must be a field");
        }
        const value = this.storage(this.term());
        make = (layout) => bankField(layout, region, bank, value);
      } else {
        make = (layout) => normalField(layout, region);
      }
    }
    let flags = this.byte();
    let bit = 0;
    // Each element's name, in turn.
    const unit: Name = { root: false, up: 0, keys: [0] };
    // One layout for all the elements: a field unit copies what it's given.
    const layout: { -readonly [K in keyof FieldLayout]: FieldLayout[K] } = {
      bitOffset: 0,
      bitLength: 0,
      access: 0,
      lock: false,
      update: 0,
      attributes: null,
    };
    // AccessAs's attribute and length, the Connection and the bits since it,
    // as uACPI keeps them (handle_create_field).
    let attribute = 0;
    let accessLength = 0;
    let connection: Obj | null = null;
    let pin = 0;
    while (this.pc < end) {
      const b = this.code[this.pc];
      if (b === FieldElement.Reserved) {
        this.pc++;
        const bits = this.pkgLength();
        bit += bits;
        pin += bits;
      } else if (
        b === FieldElement.Access ||
        b === FieldElement.ExtendedAccess
      ) {
        this.pc++;
        const type = this.byte();
        const attrib = this.byte();
        flags = (flags & 0xf0) | (type & 0x0f);
        // Bits 6-7 of the type: AttribBytes, AttribRawBytes or
        // AttribRawProcessBytes, whose length the attribute byte is.
        const kind = (type >>> 6) & 3;
        if (kind !== 0) {
          attribute = [
            0,
            ATTRIB_BYTES,
            ATTRIB_RAW_BYTES,
            ATTRIB_RAW_PROCESS_BYTES,
          ][kind];
          accessLength = attrib;
        } else attribute = attrib;
        if (b === FieldElement.ExtendedAccess) accessLength = this.byte();
      } else if (b === FieldElement.Connect) {
        this.pc++;
        if (this.code[this.pc] === Op.Buffer) {
          this.pc++;
          connection = this.buffer();
        } else {
          connection = this.findNameOrFail().obj;
        }
        pin = 0;
      } else {
        const key = this.nameSeg();
        const bits = this.pkgLength();
        // 6 to 15 are reserved (uACPI refuses them too).
        if ((flags & 0x0f) > ACCESS_BUFFER) {
          fail(`${keyName(key)}'s access type ${flags & 0x0f}`);
        }
        layout.bitOffset = bit;
        layout.bitLength = bits;
        layout.access = flags & 0x0f;
        layout.lock = (flags & 0x10) !== 0;
        layout.update = (flags >>> 5) & 3;
        layout.attributes =
          attribute !== 0 || accessLength !== 0 || connection !== null
            ? { attribute, accessLength, connection, pinOffset: pin }
            : null;
        const f = make(layout);
        // One Name for all the elements: declare() keeps none.
        unit.keys[0] = key;
        this.declare(unit, f);
        bit += bits;
        pin += bits;
      }
    }
    this.pc = end;
  }

  /** Targets: where a result goes. null is no target. */
  private target(): Ref | null {
    const b = this.code[this.pc];
    if (b === Op.NullName) {
      this.pc++;
      return null;
    }
    return this.superName();
  }

  /**
   * A SuperName: a name (a method's isn't called), a local or argument,
   * Debug, or something that gives a reference (RefOf, Index, DerefOf, a
   * method call).
   */
  private superName(): Ref | null {
    const b = this.code[this.pc];
    if (b >= Op.Local0 && b <= Op.Arg6) {
      this.pc++;
      if (b <= Op.Local7) {
        return localRef(this.frame.local(b - Op.Local0), b - Op.Local0);
      }
      return argRef(this.frame.arg(b - Op.Arg0), b - Op.Arg0);
    }
    if (b === Op.ExtOpPrefix && this.code[this.pc + 1] === ExtOp.Debug) {
      this.pc += 2;
      return debugRef();
    }
    if (b === Op.NullName) {
      this.pc++;
      return null;
    }
    if (isNameLead(b)) return namedRef(this.findNameOrFail());
    if (b === Op.DerefOf) {
      // DerefOf (reference) as a target: what it refers to.
      this.pc++;
      const o = this.term();
      if (o.type === STRING) {
        const node = this.find(o.s, this.frame.scope);
        if (node === null) fail(`DerefOf("${o.s}"): no such object`);
        return namedRef(node);
      }
      if (o.type !== REFERENCE) fail(`DerefOf a ${typeName(o.type)}`);
      if (!isPlace(o)) return o;
      const at = unwind(o);
      const v = get(at);
      return v.type === REFERENCE ? v : at;
    }
    const v = this.term();
    if (v.type === DEBUG) return debugRef();
    if (v.type !== REFERENCE) fail(`a target that is a ${typeName(v.type)}`);
    return v;
  }

  /**
   * What a reference refers to, as DerefOf reads it (as NT does): the object
   * at the end of a chain of references, fields read; a byte of a buffer or
   * string as an Integer.
   */
  private deref(o: Obj): Obj {
    if (o.type !== REFERENCE) return o;
    let r = o;
    if (isPlace(r)) {
      const v = get(unwind(r));
      if (v.type !== REFERENCE) return this.storable(v);
      r = v;
    }
    if (r.kind === REF_BYTE) return this.integer(U.u64(r.buf.data[r.index]));
    if (r.kind === REF_CHAR) {
      return this.integer(U.u64(r.str.s.charCodeAt(r.index) & 0xff));
    }
    return DEBUG_OBJECT;
  }

  private derefIfRef(o: Obj): Obj {
    return o.type === REFERENCE ? this.deref(o) : o;
  }

  /** DerefOf: a reference's object, or a string naming one. */
  private derefOf(o: Obj): Obj {
    if (o.type === REFERENCE) return this.deref(o);
    if (o.type === STRING) {
      const node = this.find(o.s, this.frame.scope);
      if (node === null) fail(`DerefOf("${o.s}"): no such object`);
      return this.value(node);
    }
    fail(`DerefOf a ${typeName(o.type)}`);
  }

  /** A target's current value (Increment, SizeOf, Acquire, ...): references followed to the end, fields read. */
  private read(t: Ref | null): Obj {
    if (t === null) fail("no object");
    if (t.kind === REF_DEBUG) return DEBUG_OBJECT;
    return this.deref(t);
  }

  private index(): Obj {
    let src = own(this.term());
    if (src.type === REFERENCE) src = this.deref(src);
    const i = U.num(this.int(this.term()));
    const t = this.target();
    const r = this.indexRef(src, i);
    this.store(t, r);
    return r;
  }

  /**
   * DerefOf (Index (...)), at Index's opcode: an element without a
   * reference to it, when Index has no target (what Index makes would be
   * used once, and dropped).
   */
  private derefIndex(): Obj {
    this.pc++;
    let src = own(this.term());
    if (src.type === REFERENCE) src = this.deref(src);
    const i = U.num(this.int(this.term()));
    const t = this.target();
    if (t === null) {
      if (src.type === BUFFER && i < src.data.length) {
        return this.integer(U.u64(src.data[i]));
      }
      if (src.type === PACKAGE && i < src.items.length) {
        const v = src.items[i];
        // Data (a store reads a field before it's kept anywhere).
        if (v.type !== REFERENCE) return v;
      }
    }
    const r = this.indexRef(src, i);
    this.store(t, r);
    return this.deref(r);
  }

  /** Stores `v` to the target that comes next in the code: store(target(), v). */
  private storeTo(v: Obj): void {
    const b = this.code[this.pc];
    if (b >= Op.Local0 && b <= Op.Arg6 && v.type === INTEGER) {
      // An Integer into a local or argument that holds no reference (nor
      // a Region, which would be disconnected): what store does, without
      // a reference to the slot. Integers are shared, never copied.
      const i = b - Op.Local0;
      const slot = i < 8 ? this.frame.local(i) : this.frame.arg(i - 8);
      const cur = slot.obj.type;
      if (cur !== REFERENCE && cur !== REGION) {
        this.pc++;
        slot.obj = v;
        return;
      }
    }
    if (b === Op.Index) this.storeIndex(v);
    else this.store(this.target(), v);
  }

  /**
   * Store (v, Index (...)), or an operator's result to Index (...), at
   * Index's opcode: an Integer stored into a
   * buffer's byte without a reference to it, when Index has no target.
   */
  private storeIndex(v: Obj): void {
    this.pc++;
    let src = own(this.term());
    if (src.type === REFERENCE) src = this.deref(src);
    const i = U.num(this.int(this.term()));
    const t = this.target();
    if (
      t === null &&
      v.type === INTEGER &&
      src.type === BUFFER &&
      i < src.data.length
    ) {
      src.data[i] = v.lo & 0xff;
      return;
    }
    const r = this.indexRef(src, i);
    this.store(t, r);
    this.store(r, v);
  }

  /** What Index gives: a reference to `src`'s element `i`. */
  private indexRef(src: Obj, i: number): Ref {
    let r: Ref;
    if (src.type === PACKAGE) {
      if (i >= src.items.length) {
        fail(`Index ${i} past the end of a package of ${src.items.length}`);
      }
      r = elementRef(src, i);
    } else if (src.type === BUFFER) {
      if (i >= src.data.length) {
        fail(`Index ${i} past the end of a buffer of ${src.data.length}`);
      }
      r = byteRef(src, i);
    } else if (src.type === STRING) {
      if (i >= src.s.length) {
        fail(`Index ${i} past the end of a string of ${src.s.length}`);
      }
      r = charRef(src, i);
    } else {
      fail(`Index into a ${typeName(src.type)}`);
    }
    return r;
  }

  private match(): Obj {
    const p = this.term();
    const op1 = this.byte();
    const v1 = this.term();
    const op2 = this.byte();
    const v2 = this.term();
    return this.matchOf(p, op1, v1, op2, v2, U.num(this.int(this.term())));
  }

  /** Match's result. @internal */
  matchOf(
    p: Obj,
    op1: number,
    v1: Obj,
    op2: number,
    v2: Obj,
    start: number,
  ): Obj {
    if (p.type !== PACKAGE) fail(`Match on a ${typeName(p.type)}`);
    const items = p.items;
    for (let i = start; i < items.length; i++) {
      const item = this.derefIfRef(items[i]);
      if (this.matches(op1, item, v1) && this.matches(op2, item, v2)) {
        return this.integer(U.u64(i));
      }
    }
    return this.integer(this.ones());
  }

  /** Whether a package's element `item` is a match for Match's `op` and `v`. */
  private matches(op: number, item: Obj, v: Obj): boolean {
    if (op === MatchOp.True) return true;
    if (item.type !== INTEGER && item.type !== STRING && item.type !== BUFFER) {
      return false;
    }
    // The element is converted to the match object's type, as ACPICA
    // converts it (Case (Package () {"1A"}) of an integer Switch matches
    // 0x1A), which is the order of LEqual (v, item): the comparison is
    // that, turned round.
    const c = -this.cmpObjects(v, item);
    switch (op) {
      case MatchOp.Equal:
        return c === 0;
      case MatchOp.LessEqual:
        return c <= 0;
      case MatchOp.Less:
        return c < 0;
      case MatchOp.GreaterEqual:
        return c >= 0;
      case MatchOp.Greater:
        return c > 0;
    }
    return false;
  }

  private mid(): Obj {
    const src = this.term();
    const at = U.num(this.int(this.term()));
    const r = this.midOf(src, at, U.num(this.int(this.term())));
    this.storeTo(r);
    return r;
  }

  /** Mid's result. @internal */
  midOf(src: Obj, at: number, len: number): Obj {
    let r: Obj;
    if (src.type === STRING) {
      const s = src.s;
      r = new Str(at >= s.length ? "" : s.slice(at, at + len));
    } else {
      const b = this.toBuffer(src);
      r = new Buffer(
        at >= b.length
          ? new Uint8Array(0)
          : b.slice(at, Math.min(b.length, at + len)),
      );
    }
    r.fresh = true;
    return r;
  }

  private binary(op: number): Obj {
    const a = this.int(this.term());
    const b = this.int(this.term());
    let r: U64;
    switch (op) {
      case Op.Add:
        r = U.add(a, b);
        break;
      case Op.Subtract:
        r = U.sub(a, b);
        break;
      case Op.Multiply:
        r = U.mul(a, b);
        break;
      case Op.ShiftLeft:
        r = U.shl(a, U.num(b) > 64 ? 64 : U.num(b));
        break;
      case Op.ShiftRight:
        r = U.shr(a, U.num(b) > 64 ? 64 : U.num(b));
        break;
      case Op.And:
        r = U.and(a, b);
        break;
      case Op.NAnd:
        r = U.not(U.and(a, b));
        break;
      case Op.Or:
        r = U.or(a, b);
        break;
      case Op.NOr:
        r = U.not(U.or(a, b));
        break;
      case Op.XOr:
        r = U.xor(a, b);
        break;
      default:
        if (U.isZero(b)) fail("Mod by zero");
        r = U.mod(a, b);
    }
    const res = this.integer(r);
    this.storeTo(res);
    return res;
  }

  /** Compares by the first operand's type: -1, 0, 1. */
  private cmpObjects(a: Obj, b: Obj): number {
    if (a.type === INTEGER) return U.cmp(a.v, this.int(b));
    if (a.type === STRING) {
      const x = a.s;
      const y = this.stringOf(b);
      return x === y ? 0 : x < y ? -1 : 1;
    }
    if (a.type === BUFFER) {
      if (b.type === BUFFER) return Buffer.compare(a, b);
      const x = a.data;
      const y = this.toBuffer(b);
      for (let i = 0; i < x.length && i < y.length; i++) {
        if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      }
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
    }
    fail(`comparing a ${typeName(a.type)}`);
  }

  private compare(op: number): boolean {
    const a = this.derefIfRef(this.term());
    const b = this.derefIfRef(this.term());
    const c = this.cmpObjects(a, b);
    return op === Op.LEqual ? c === 0 : op === Op.LGreater ? c > 0 : c < 0;
  }

  private concat(): Obj {
    const a = this.derefIfRef(this.term());
    const r = this.concatOf(a, this.derefIfRef(this.term()));
    this.storeTo(r);
    return r;
  }

  /** ObjectType (t): of what's at the end of the references, fields not read. @internal */
  objectType(t: Ref | null): Obj {
    // A reference left there is Index's into a buffer or string, whose
    // byte counts as a BufferField.
    let type = DEBUG;
    if (t !== null && t.kind !== REF_DEBUG) {
      const o = isPlace(t) ? get(unwind(t)) : t;
      type = o.type === REFERENCE ? BUFFER_FIELD : o.type;
    }
    return this.integer(U.u64(type));
  }

  /** ToBuffer (o)'s result. @internal */
  toBufferOf(o: Obj): Obj {
    const bytes = this.toBuffer(o);
    // A Buffer's own bytes are copied; a String's or Integer's are new.
    const r = new Buffer(
      o.type === BUFFER || o.type === REFERENCE ? bytes.slice() : bytes,
    );
    r.fresh = true;
    return r;
  }

  /** ToHexString (o) or ToDecimalString (o)'s result. @internal */
  toStringIn(o: Obj, hex: boolean): Obj {
    const r = new Str(this.explicitString(o, hex));
    r.fresh = true;
    return r;
  }

  /**
   * A package's element that's a name, at `at`: a reference to it, or the
   * name itself if it isn't there yet (parsed again as a Name). @internal
   */
  jPkgName(at: number): Obj {
    this.pc = at;
    const node = this.findName();
    if (node !== null) return namedRef(node);
    this.pc = at;
    const s = new Str(nameText(this.name()));
    s.scope = this.frame.scope;
    return s;
  }

  /** A Package's (or VarPackage's) count, checked. @internal */
  jPkgCount(n: number): number {
    checkSize(n, "a Package");
    return n;
  }

  /** A Package of `items`, made as long as `count` says if they're fewer. @internal */
  jPackage(count: number, items: Obj[]): Package {
    for (let n = items.length; n < count; n++) items.push(UNINITIALIZED);
    const p = new Package(items);
    p.fresh = true;
    return p;
  }

  /** ToString's result: `src`'s bytes up to `lim` or a zero. @internal */
  toStringOf(src: Uint8Array, lim: U64): Obj {
    let n = src.length;
    if (!U.eq(lim, this.ones()) && U.num(lim) < n) n = U.num(lim);
    let s = "";
    for (let i = 0; i < n && src[i] !== 0; i++) {
      s += String.fromCharCode(src[i]);
    }
    const r = new Str(s);
    r.fresh = true;
    return r;
  }

  /** Concatenate's result, of its operands read. @internal */
  concatOf(a: Obj, b: Obj): Obj {
    // As uACPI (and NT) does: an Integer and what follows it as a Buffer of
    // both; a String and an Integer in hex (lower case, no zeros in front),
    // or a Buffer as ToHexString writes it.
    let r: Obj;
    if (a.type === INTEGER) {
      const w = this.intBytes();
      const out = new Uint8Array(2 * w);
      out.set(U.toBytes(a.v, w), 0);
      const bv =
        b.type === STRING
          ? parseInteger(b.s)
          : b.type === BUFFER
            ? U.fromBytes(b.data, 0, Math.min(w, b.data.length))
            : this.int(b);
      out.set(U.toBytes(bv, w), w);
      r = new Buffer(out);
    } else if (a.type === BUFFER) {
      const x = a.data;
      const y = this.toBuffer(b);
      checkSize(x.length + y.length, "a Buffer");
      const out = new Uint8Array(x.length + y.length);
      out.set(x, 0);
      out.set(y, x.length);
      r = new Buffer(out);
    } else {
      const text = (o: Obj) => {
        if (o.type === STRING) return o.s;
        if (o.type === INTEGER) return U.hexDigits(o.v).toLowerCase();
        if (o.type === BUFFER) return this.explicitString(o, true);
        return `[${typeName(o.type)} Object]`;
      };
      const ta = text(a);
      const tb = text(b);
      checkSize(ta.length + tb.length, "a String");
      r = new Str(ta + tb);
    }
    r.fresh = true;
    return r;
  }

  // Conversions.

  /** An operand as an integer: strings are hex (ToInteger: also decimal and 0x), buffers little-endian. */
  private toInteger(o: Obj, explicit: boolean): U64 {
    switch (o.type) {
      case INTEGER:
        return o.v;
      case BUFFER: {
        const d = o.data;
        return this.trunc(
          U.fromBytes(d, 0, Math.min(d.length, this.intBytes())),
        );
      }
      case STRING: {
        if (explicit) return this.trunc(parseInteger(o.s));
        let s = o.s.trim();
        if (s.startsWith("0x") || s.startsWith("0X")) s = s.slice(2);
        let v = U.ZERO;
        for (let i = 0; i < s.length; i++) {
          const d = hexDigit(s.charCodeAt(i));
          if (d < 0) break;
          v = U.or(U.shl(v, 4), U.u64(d));
        }
        return this.trunc(v);
      }
      case FIELD_UNIT:
      case BUFFER_FIELD:
        return this.toInteger(this.readFieldObj(o), explicit);
      case REFERENCE:
        return this.toInteger(this.deref(o), explicit);
    }
    fail(`a ${typeName(o.type)} where an integer was wanted`);
  }

  private toBuffer(o: Obj): Uint8Array {
    switch (o.type) {
      case BUFFER:
        return o.data;
      case INTEGER:
        return U.toBytes(o.v, this.intBytes());
      case STRING: {
        const s = o.s;
        const b = new Uint8Array(s.length + 1);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
        return b;
      }
      case REFERENCE:
        return this.toBuffer(this.deref(o));
    }
    fail(`a ${typeName(o.type)} where a buffer was wanted`);
  }

  /** Implicit conversion to a string: integers in hex, buffers as hex bytes. */
  private stringOf(o: Obj): string {
    switch (o.type) {
      case STRING:
        return o.s;
      case INTEGER: {
        let s = U.hexDigits(o.v);
        while (s.length < this.intBytes() * 2) s = "0" + s;
        return s;
      }
      case BUFFER: {
        const parts: string[] = [];
        for (const b of o.data) parts.push(hex2(b));
        return parts.join(" ");
      }
      case REFERENCE:
        return this.stringOf(this.deref(o));
    }
    fail(`a ${typeName(o.type)} where a string was wanted`);
  }

  /** ToHexString / ToDecimalString, as uACPI writes them. */
  private explicitString(o: Obj, isHex: boolean): string {
    o = this.derefIfRef(o);
    if (o.type === STRING) return o.s;
    if (o.type === INTEGER) {
      return isHex ? "0x" + U.hexDigits(o.v) : U.decimal(o.v);
    }
    if (o.type === BUFFER) {
      const parts: string[] = [];
      for (const b of o.data) parts.push(isHex ? "0x" + hex2(b) : b.toString());
      return parts.join(",");
    }
    fail(`To${isHex ? "Hex" : "Decimal"}String of a ${typeName(o.type)}`);
  }

  /** The bytes an implicit conversion copies: an integer's (its width), a string's characters, a buffer's. */
  private storage(o: Obj): Uint8Array {
    switch (o.type) {
      case INTEGER:
        return U.toBytes(o.v, this.intBytes());
      case STRING: {
        const s = o.s;
        const b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
        return b;
      }
      case BUFFER:
        return o.data;
    }
    fail(`a ${typeName(o.type)} can't be stored into something with a type`);
  }

  // Stores.

  /** Fields read as values; others stay as they are. */
  private storable(v: Obj): Obj {
    return v.type === FIELD_UNIT || v.type === BUFFER_FIELD
      ? this.readFieldObj(v)
      : v;
  }

  /** Store (and the targets of operators): see the top of this file. */
  private store(t: Ref | null, v: Obj): void {
    if (t === null) return;
    v = this.storable(v);
    if (t.kind === REF_DEBUG) {
      this.debugLog(describe(v));
      return;
    }
    if (!isPlace(t)) {
      this.convertInto(t, v);
      return;
    }
    let at: Ref;
    let overwrite: boolean;
    if (t.kind === REF_NAMED) {
      at = unwind(t);
      overwrite = false;
    } else {
      const cur = get(t);
      if (isPlaceRef(cur)) {
        // A local or element holding a reference stores through it; an
        // argument, overwrites what it refers to (but not a Device, ...).
        overwrite = t.kind === REF_ARG;
        at = unwind(cur);
        const d = get(at);
        if (overwrite && namespaceOnly(d.type)) {
          fail(`can't overwrite a ${typeName(d.type)} through an argument`);
        }
      } else {
        overwrite = true;
        at = t;
      }
    }
    const dst = get(at);
    if (dst.type === UNINIT) overwrite = true;
    if (writtenInPlace(dst)) overwrite = false;
    if (overwrite) this.replace(at, v);
    else if (dst.type === INTEGER) {
      // Integers never change (so that they can be shared): a new one.
      set(at, this.integer(this.integerOf(v)));
    } else {
      this.convertInto(dst, v);
    }
  }

  /** What a named Integer becomes when `v` is stored into it: its first bytes. */
  private integerOf(v: Obj): U64 {
    if (v.type === INTEGER) return v.v;
    const src = this.storage(v);
    return U.fromBytes(src, 0, Math.min(src.length, this.intBytes()));
  }

  /** CopyObject: replaces what's there, unconverted. */
  private copyObject(t: Ref | null, v: Obj): void {
    if (t === null) return;
    v = this.storable(v);
    if (t.kind === REF_DEBUG) {
      this.debugLog(describe(v));
      return;
    }
    if (!isPlace(t)) {
      this.convertInto(t, v);
      return;
    }
    let at = t;
    if (t.kind === REF_ARG) {
      // An argument holding a reference: what it refers to.
      const cur = get(t);
      if (isPlaceRef(cur)) at = unwind(cur);
    } else if (t.kind === REF_NAMED) {
      // A name holding a reference is an alias, unless it's of a package element.
      const cur = get(t);
      if (!(cur.type === REFERENCE && cur.kind === REF_ELEMENT)) at = unwind(t);
    }
    const dst = get(at);
    if (writtenInPlace(dst)) this.convertInto(dst, v);
    else {
      this.replace(at, v);
    }
  }

  /**
   * Puts a copy of `v` at `at` (an Index into a package is shared: it
   * refers to the slot, not what's in it), unless that makes a cycle.
   */
  private replace(at: PlaceRef, v: Obj): void {
    let n: Obj;
    if (v.type === REFERENCE && v.kind === REF_ELEMENT) n = v;
    else if (
      (v.type === STRING || v.type === BUFFER || v.type === PACKAGE) &&
      v.fresh
    ) {
      // Held by nothing else: taken as it is.
      v.fresh = false;
      n = v;
    } else {
      n = copy(v);
    }
    const old = get(at);
    // A region that's replaced is disconnected first (its _REG may do anything, this too).
    if (old.type === REGION) this.disconnect(old);
    // Only a reference can make a cycle: a package that's a copy, or fresh,
    // is in nothing yet (nor is anything in it).
    if (n.type === REFERENCE || (n.type === PACKAGE && hasReference(n))) {
      const seen = new Set<Obj>();
      const todo: Obj[] = [n];
      for (let o = todo.pop(); o !== undefined; o = todo.pop()) {
        if (seen.has(o)) continue;
        seen.add(o);
        if (o.type === REFERENCE && isPlace(o)) {
          if (samePlace(o, at)) fail("the store would make a reference cycle");
          todo.push(get(o));
        } else if (o.type === PACKAGE) {
          // The package that holds the element stored to.
          if (at.kind === REF_ELEMENT && at.pkg === o) {
            fail("the store would make a reference cycle");
          }
          for (const x of o.items) todo.push(x);
        }
      }
    }
    set(at, n);
  }

  /**
   * A store into an object that keeps its type (and size): it takes the
   * source's bytes. A String or Buffer stored to a field is written a
   * field-sized chunk at a time, as NT does (a register sees each chunk; in
   * memory the last one is what stays); an Integer is written at once.
   * Buffer fields and buffer indices take only the last chunk.
   */
  private convertInto(dst: Obj, v: Obj): void {
    if (dst.type === FIELD_UNIT && wholeFieldHandler(dst, this.host) !== null) {
      // A field a handler takes whole: all of the source at once, and a
      // message's reply is what the Store gives back.
      const src = this.storage(v);
      if (dst.lock) this.lockGlobal();
      try {
        const reply = writeField(dst, src, this);
        if (reply !== null) {
          const b = new Buffer(reply);
          b.fresh = true;
          this.reply = b;
        }
      } finally {
        if (dst.lock) this.release(this.globalLock);
      }
      return;
    }
    // An Integer into what takes it whole, or its low byte: without its bytes.
    if (v.type === INTEGER) {
      if (dst.type === BUFFER_FIELD) {
        writeBufferFieldInt(dst, v.v);
        return;
      }
      if (dst.type === FIELD_UNIT) {
        if (dst.bitLength === 0) return;
        if (dst.lock) this.lockGlobal();
        try {
          writeFieldInt(dst, this.trunc(v.v), this);
        } finally {
          if (dst.lock) this.release(this.globalLock);
        }
        return;
      }
      if (dst.type === REFERENCE && dst.kind === REF_BYTE) {
        dst.buf.data[dst.index] = v.v.lo & 0xff;
        return;
      }
    }
    const src = this.storage(v);
    switch (dst.type) {
      case STRING: {
        const d = dst;
        let s = "";
        for (let i = 0; i < d.s.length; i++) {
          s += String.fromCharCode(i < src.length ? src[i] : 0);
        }
        d.s = s;
        return;
      }
      case BUFFER: {
        const data = dst.data;
        for (let i = 0; i < data.length; i++) {
          data[i] = i < src.length ? src[i] : 0;
        }
        return;
      }
      case BUFFER_FIELD: {
        const f = dst;
        const chunk = (f.bitLength + 7) >>> 3;
        if (chunk === 0 || src.length === 0) return;
        const from =
          v.type === INTEGER ? 0 : Math.floor((src.length - 1) / chunk) * chunk;
        writeBufferField(f, src, from);
        return;
      }
      case FIELD_UNIT: {
        const f = dst;
        if (f.bitLength === 0) return;
        if (f.lock) this.lockGlobal();
        try {
          const chunk = (f.bitLength + 7) >>> 3;
          for (let at = 0; at < src.length; at += chunk) {
            writeField(f, src.subarray(at, at + chunk), this);
          }
        } finally {
          if (f.lock) this.release(this.globalLock);
        }
        return;
      }
      case REFERENCE: {
        const r = dst;
        if (src.length === 0) return;
        const b = v.type === INTEGER ? src[0] : src[src.length - 1];
        if (r.kind === REF_BYTE) {
          r.buf.data[r.index] = b;
          return;
        }
        if (r.kind === REF_CHAR) {
          const str = r.str;
          str.s =
            str.s.slice(0, r.index) +
            String.fromCharCode(b) +
            str.s.slice(r.index + 1);
          return;
        }
      }
    }
    fail(`can't store a ${typeName(v.type)} into a ${typeName(dst.type)}`);
  }

  // Mutexes. One thread: holding one only counts, but \_GL's first hold
  // takes the firmware's global lock, and its last gives it back.

  /** Holds `m`; false if it's \_GL's first hold and the host didn't get the firmware's lock in `timeoutMs`. */
  private acquire(m: Mutex, timeoutMs = Infinity): boolean {
    if (
      m === this.globalLock &&
      m.depth === 0 &&
      this.host.acquireGlobalLock !== undefined &&
      this.host.acquireGlobalLock(timeoutMs) === false
    ) {
      return false;
    }
    m.depth++;
    return true;
  }

  /**
   * Acquire: false if it timed out. One whose SyncLevel is below the
   * current one is out of order, and is refused (as a timeout), as uACPI
   * refuses it.
   */
  private acquireOp(m: Mutex, timeoutMs: number): boolean {
    if (this.syncLevel > m.syncLevel) {
      this.log(
        `Acquire of a mutex of SyncLevel ${m.syncLevel} refused: ${this.syncLevel} is held`,
      );
      return false;
    }
    if (m.depth > 0) {
      m.depth++;
      return true;
    }
    if (!this.acquire(m, timeoutMs)) return false;
    this.held.push(m);
    this.syncLevel = m.syncLevel;
    return true;
  }

  /**
   * Release: of what isn't held, or out of order (another SyncLevel than
   * the last held's), it's ignored, as uACPI ignores it.
   */
  private releaseOp(m: Mutex): void {
    const last = this.held.at(-1);
    if (m.depth === 0 || last === undefined) {
      this.log("Release of a mutex that isn't held ignored");
      return;
    }
    if (last.syncLevel !== m.syncLevel) {
      this.log(
        `Release of a mutex of SyncLevel ${m.syncLevel} ignored: the last held is ${last.syncLevel}`,
      );
      return;
    }
    if (m.depth > 1) {
      m.depth--;
      return;
    }
    this.release(m);
    this.letGo(m);
  }

  /** Takes `m`, no longer held, from the held; the SyncLevel is the last held's again. */
  private letGo(m: Mutex): void {
    const i = this.held.lastIndexOf(m);
    if (i >= 0) this.held.splice(i, 1);
    this.syncLevel = this.held.at(-1)?.syncLevel ?? 0;
  }

  /**
   * The outermost evaluation (a call, or a table's load) has ended: what it
   * left held, after an error or not, is let go of, \_GL's firmware lock
   * included.
   */
  private endHolds(): void {
    this.syncLevel = 0;
    if (this.held.length === 0) return;
    this.log(`${this.held.length} mutex(es) left held, released`);
    while (this.held.length > 0) {
      const m = this.held.pop()!;
      if (m.depth > 0) {
        m.depth = 1;
        this.release(m);
      }
    }
  }

  /**
   * Takes the firmware's global lock as AML's \_GL takes it, for what
   * the host does outside AML that the lock guards (an EC's transactions,
   * where it has _GLK): while AML (or this) holds it already, it's held
   * again without asking the firmware, which would wait for ever on
   * ourselves. False if the firmware didn't let go of it in `timeoutMs`.
   * Each true is undone by a releaseGlobalLock().
   */
  acquireGlobalLock(timeoutMs = Infinity): boolean {
    return this.acquire(this.globalLock, timeoutMs);
  }

  /** Undoes an acquireGlobalLock(): the last gives the firmware's lock back. */
  releaseGlobalLock(): void {
    this.release(this.globalLock);
  }

  /** \_GL around a field's access that says Lock: an error if it can't be had. */
  private lockGlobal(): void {
    if (!this.acquire(this.globalLock)) {
      fail("the firmware didn't let go of the global lock");
    }
  }

  private release(m: Mutex): void {
    if (m.depth === 0) return;
    m.depth--;
    if (
      m === this.globalLock &&
      m.depth === 0 &&
      this.host.releaseGlobalLock !== undefined
    ) {
      this.host.releaseGlobalLock();
    }
  }

  // _REG.

  /**
   * Whether a region in `space` is connected with _REG: one the host has a handler for, but memory, I/O and tables.
   * @internal
   */
  needsReg(space: number): boolean {
    return (
      space !== SPACE_MEMORY &&
      space !== SPACE_IO &&
      space !== SPACE_TABLE &&
      spaceSupported(this.host, space)
    );
  }

  /**
   * _REG (space, 1) of the region's scope, if it has one; true if it did.
   * @internal
   */
  connect(r: Region): boolean {
    if (
      r.regExecuted ||
      r.detached ||
      r.disconnecting ||
      !this.needsReg(r.space)
    ) {
      return false;
    }
    const reg = regMethod(r);
    if (reg === null) return false;
    this.runReg(reg, r.space, 1);
    r.regExecuted = true;
    return true;
  }

  /**
   * Runs _REG (space, connect), logging an error rather than throwing it.
   * @internal
   */
  runReg(reg: Node, space: number, connect: number): void {
    try {
      this.call(reg, [
        this.integer(U.u64(space)),
        this.integer(U.u64(connect)),
      ]);
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      this.log(`${reg.path()} (${space}, ${connect}) failed: ${e.message}`);
    }
  }

  /** A region that's going: _REG (space, 0) while it can still be used, then it can't. */
  private disconnect(r: Region): void {
    if (r.detached || r.disconnecting) return;
    if (r.regExecuted) {
      r.regExecuted = false;
      r.disconnecting = true;
      const reg = regMethod(r);
      if (reg !== null) this.runReg(reg, r.space, 0);
      r.disconnecting = false;
    }
    r.detached = true;
  }

  // What regions.ts asks of the interpreter (its RegionHost).

  /**
   * `name` under `node`, evaluated, as a number; null if it isn't there or isn't an Integer.
   * @internal
   */
  evalInt(node: Node, name: string): number | null {
    const n = node.child(name);
    if (n === undefined) return null;
    const v = this.derefIfRef(this.call(n, []));
    if (v.type !== INTEGER) return null;
    return U.num(v.v);
  }

  /**
   * Whether `node`'s _HID or one of its _CIDs is one of `ids`; one that fails to evaluate isn't.
   * @internal
   */
  isDevice(node: Node, ids: string[]): boolean {
    for (const name of ["_HID", "_CID"]) {
      const n = node.child(name);
      if (n === undefined) continue;
      let v: Obj;
      try {
        v = this.call(n, []);
      } catch (e) {
        // A _HID or _CID that fails isn't a match; what isn't an Error
        // (a load's Return, ...) isn't for us to swallow.
        if (!(e instanceof Error)) throw e;
        continue;
      }
      const list = v.type === PACKAGE ? v.items : [v];
      for (const x of list) if (ids.indexOf(hardwareId(x)) >= 0) return true;
    }
    return false;
  }
}

/** The _REG method of the scope a region is in, if it has one. */
function regMethod(r: Region): Node | null {
  const reg = r.node.parent?.child("_REG");
  return reg !== undefined && reg.obj.type === METHOD ? reg : null;
}

function hex(v: number): string {
  return "0x" + v.toString(16).toUpperCase();
}

/**
 * A _HID/_CID value as text: strings up to a NUL, if there's one, EISA IDs
 * ("PNP0A03") decoded. A String keeps its length when a shorter one is
 * stored into it (a Huawei's Store ("SIL6150", _HID) into "GDIX51C0"),
 * padded with NULs, which end it as they end NT's and uACPI's C strings.
 */
export function hardwareId(o: Obj): string {
  if (o.type === STRING) {
    const nul = o.s.indexOf("\0");
    return nul === -1 ? o.s : o.s.slice(0, nul);
  }
  if (o.type !== INTEGER) return "";
  // The ID's bytes are stored big-endian in the low 32 bits: 3 letters of 5 bits, 4 hex digits.
  const v = o.v.lo;
  const b =
    ((v & 0xff) << 24) |
    (((v >>> 8) & 0xff) << 16) |
    (((v >>> 16) & 0xff) << 8) |
    ((v >>> 24) & 0xff);
  // One string, of character codes: toString(16) is a call into V8's runtime.
  return String.fromCharCode(
    0x40 + ((b >>> 26) & 0x1f),
    0x40 + ((b >>> 21) & 0x1f),
    0x40 + ((b >>> 16) & 0x1f),
    U.hexChar((b >>> 12) & 15),
    U.hexChar((b >>> 8) & 15),
    U.hexChar((b >>> 4) & 15),
    U.hexChar(b & 15),
  );
}

function refOf(t: Ref | null): Ref {
  if (t === null || t.kind === REF_DEBUG) fail("RefOf needs an object");
  if (t.kind === REF_LOCAL || t.kind === REF_ARG) {
    // It may outlive the call: its frame won't use the slot again.
    t.slot.referred = true;
    return slotRef(t.slot);
  }
  if (t.kind === REF_BYTE || t.kind === REF_CHAR) {
    // A reference to the byte: a place of its own, holding it.
    const slot = new Slot();
    slot.obj = t;
    return slotRef(slot);
  }
  return t;
}

// Places: what holds an object (a name, a local or argument, a package
// element), and references to them.

/** A reference to a place. */
type PlaceRef = NamedRef | SlotRef | LocalRef | ArgRef | ElementRef;

function isPlace(r: Ref): r is PlaceRef {
  const k = r.kind;
  return (
    k === REF_NAMED ||
    k === REF_SLOT ||
    k === REF_LOCAL ||
    k === REF_ARG ||
    k === REF_ELEMENT
  );
}

function isPlaceRef(o: Obj): o is PlaceRef {
  return o.type === REFERENCE && isPlace(o);
}

function get(r: PlaceRef): Obj {
  if (r.kind === REF_NAMED) return r.node.obj;
  if (r.kind === REF_ELEMENT) return r.pkg.items[r.index];
  return r.slot.obj;
}

function set(r: PlaceRef, v: Obj): void {
  if (r.kind === REF_NAMED) {
    if (r.node.obj.type === METHOD || v.type === METHOD) {
      if (v.type === METHOD) KINDS.copied = true;
      KINDS.n++;
    }
    r.node.obj = v;
  } else if (r.kind === REF_ELEMENT) r.pkg.items[r.index] = v;
  else {
    r.slot.obj = v;
  }
}

function samePlace(a: PlaceRef, b: PlaceRef): boolean {
  if (a.kind === REF_NAMED || b.kind === REF_NAMED) {
    return a.kind === b.kind && a.node === b.node;
  }
  if (a.kind === REF_ELEMENT || b.kind === REF_ELEMENT) {
    return a.kind === b.kind && a.pkg === b.pkg && a.index === b.index;
  }
  return a.slot === b.slot;
}

/** The last place in a chain of references to places: the one that holds something else. */
function unwind(r: PlaceRef): PlaceRef {
  for (let i = 0; i < MAX_REFERENCE_CHAIN; i++) {
    const v = get(r);
    if (!isPlaceRef(v)) return r;
    r = v;
  }
  fail("a reference that refers to itself");
}

/**
 * `v`, to be kept somewhere other than by a store (an argument, a Name's
 * value, a package's element, what Index refers into): a string constant
 * is copied, as it may be changed in place there, and what was fresh
 * isn't any more (a store would take it, shared).
 */
function own(v: Obj): Obj {
  if (v.type === STRING) {
    if (v.literal) return new Str(v.s);
    v.fresh = false;
  } else if (v.type === BUFFER || v.type === PACKAGE) {
    v.fresh = false;
  }
  return v;
}

/** Whether there's a reference in `p`, or in a package in it. */
function hasReference(p: Package): boolean {
  const items = p.items;
  for (let i = 0; i < items.length; i++) {
    const x = items[i];
    if (x.type === REFERENCE) return true;
    if (x.type === PACKAGE && hasReference(x)) return true;
  }
  return false;
}

/** Objects only a declaration makes: a store through an argument doesn't overwrite them. */
function namespaceOnly(type: number): boolean {
  return (
    type === DEVICE ||
    type === EVENT ||
    type === METHOD ||
    type === MUTEX ||
    type === REGION ||
    type === POWER_RESOURCE ||
    type === PROCESSOR ||
    type === THERMAL_ZONE
  );
}

/** Fields and buffer indices: always written to, never replaced. */
function writtenInPlace(o: Obj): boolean {
  return (
    o.type === FIELD_UNIT ||
    o.type === BUFFER_FIELD ||
    (o.type === REFERENCE && (o.kind === REF_BYTE || o.kind === REF_CHAR))
  );
}

/** The most slots SegNames has, as log2: for a table of 128 KiB or more. */
const SEG_CACHE_BITS = 12;
/** The fewest, as log2. */
const SEG_CACHE_MIN_BITS = 6;

/**
 * The Names of single segments, by a hash of the segment: most names
 * declared are one, and Names are never changed. (A Map of them was keyed
 * by numbers too big for V8's small integers, which it boxes: an
 * allocation a name.)
 */
class SegNames {
  readonly names: (Name | null)[];
  /** The segment of each of names: compared with one load, not three. */
  readonly keys: Int32Array;
  /** 32 less log2 of the slots: a hash's top bits are its slot. */
  readonly shift: number;
  /**
   * Slots for a table of `bytes`: one each 32 bytes of it, a power of two
   * from 64 to 4096. Most tables are SSDTs of a few KiB: 4096 slots for
   * each made loading real machines' tables 10% slower.
   */
  constructor(bytes: number) {
    let bits = 32 - Math.clz32(bytes >>> 5);
    if (bits < SEG_CACHE_MIN_BITS) bits = SEG_CACHE_MIN_BITS;
    if (bits > SEG_CACHE_BITS) bits = SEG_CACHE_BITS;
    this.names = new Array<Name | null>(1 << bits).fill(null);
    this.keys = new Int32Array(1 << bits);
    this.shift = 32 - bits;
  }
}

/** What compiled methods use besides the interpreter and U64's functions (R in their source). */
const JIT_RUNTIME = {
  own,
  localRef,
  argRef,
  namedRef,
  debugRef,
  E: KINDS,
  C: NAME_CHANGES,
};

/** True in a table of 32-bit Integers. */
const TRUE_32 = new U64(0, 0xffffffff);

/** Address spaces whose fields are read as Buffers. */
function bufferSpace(space: number): boolean {
  return (
    space === SPACE_SMBUS ||
    space === SPACE_IPMI ||
    space === SPACE_GSB ||
    space === SPACE_PRM ||
    space === SPACE_FFIXEDHW
  );
}

/** A character code's value as a hex digit (either case), or -1. */
function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30; // 0-9
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10; // A-F
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10; // a-f
  return -1;
}

/**
 * ToInteger's reading of a string (uACPI's, after NT): spaces, a sign, then
 * decimal, octal after a 0, hex after 0x, up to the first character that
 * isn't a digit; too big is all ones.
 */
function parseInteger(s: string): U64 {
  let i = 0;
  while (
    i < s.length &&
    (s[i] === " " || (s.charCodeAt(i) >= 9 && s.charCodeAt(i) <= 13))
  ) {
    i++;
  }
  let negative = false;
  if (s[i] === "-") {
    negative = true;
    i++;
  } else if (s[i] === "+") i++;
  let base = 10;
  if (s[i] === "0") {
    base = 8;
    i++;
    if (s[i] === "x" || s[i] === "X") {
      base = 16;
      i++;
    }
  }
  let v = U.ZERO;
  const b = U.u64(base);
  for (; i < s.length; i++) {
    const d = hexDigit(s.charCodeAt(i));
    if (d < 0 || d >= base) break;
    const next = U.add(U.mul(v, b), U.u64(d));
    if (!U.eq(U.div(next, b), v)) {
      v = U.ONES;
      break;
    }
    v = next;
  }
  return negative ? U.sub(U.ZERO, v) : v;
}

/** A copy that shares nothing mutable with `o` (packages deeply). */
export function copy(o: Obj): Obj {
  switch (o.type) {
    case STRING: {
      const s = new Str(o.s);
      s.scope = o.scope;
      return s;
    }
    case BUFFER:
      return o.copy();
    case PACKAGE:
      return new Package(o.items.map((x) => copy(x)));
  }
  return o;
}

/** An object, for logs: `0x1F`, `"text"`, `Buffer {01 02}`, `Package [...]`. */
export function describe(o: Obj, depth = 0): string {
  switch (o.type) {
    case UNINIT:
      return "Uninitialized";
    case INTEGER:
      return "0x" + U.hexDigits(o.v);
    case STRING:
      return o.scope !== null ? o.s : JSON.stringify(o.s);
    case BUFFER: {
      const d = o.data;
      const parts: string[] = [];
      for (let i = 0; i < d.length && i < 32; i++) parts.push(hex2(d[i]));
      return `Buffer {${parts.join(" ")}${d.length > 32 ? ` ... (${d.length} bytes)` : ""}}`;
    }
    case PACKAGE: {
      const items = o.items;
      if (depth > 2) return `Package (${items.length})`;
      const shown = items.slice(0, 16).map((x) => describe(x, depth + 1));
      return `Package [${shown.join(", ")}${items.length > 16 ? `, ... (${items.length})` : ""}]`;
    }
    case REFERENCE: {
      const r = o;
      if (r.kind === REF_NAMED) return r.node.path();
      return `Reference (${r.kind === REF_ELEMENT ? "element " : r.kind === REF_BYTE ? "byte " : ""}${r.index})`;
    }
    case METHOD:
      return `Method (${o.argCount} arguments)`;
    case REGION: {
      const r = o;
      if (r.deferred !== null) {
        return `OperationRegion (space ${r.space}, its address and length not evaluated yet)`;
      }
      return `OperationRegion (space ${r.space}, 0x${U.hexDigits(r.offset)}, ${r.length})`;
    }
    case FIELD_UNIT:
      return `FieldUnit (bit ${o.bitOffset}, ${o.bitLength} bits)`;
  }
  return typeName(o.type);
}
