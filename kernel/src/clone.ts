// The structured clone, as bytes: what postMessage copies between agents
// (globals.ts Worker), which share no JS values. serialize() writes a value
// and everything it reaches; deserialize() makes a copy in the receiving
// agent's heap. Like the HTML spec's: primitives, strings, arrays (holes
// kept), plain objects (own enumerable string keys; class instances become
// plain objects), Map, Set, ArrayBuffer, the typed arrays and DataView
// (views of one buffer still share it), Error objects (name and message)
// RegExps, Dates and BigInts; an object reached twice is one object in the
// copy, cycles included. Functions and symbols throw a DataCloneError. No
// transfer (everything is copied). A SharedArrayBuffer isn't
// copied: its memory is passed (a handle the receiver adopts), so both
// agents see the same bytes, as the spec has it.
import { sharedAdopt, sharedHandle } from "jsos:intrinsics";

const UNDEFINED = 0;
const NULL = 1;
const FALSE = 2;
const TRUE = 3;
const NUMBER = 4;
const STRING = 5;
const REF = 6;
const ARRAY = 7;
const OBJECT = 8;
const MAP = 9;
const SET = 10;
const BUFFER = 11;
const VIEW = 12;
const ERROR = 13;
const REGEXP = 14;
const HOLE = 15;
const SHARED = 16;
const DATE = 17;
const BIGINT = 18;

type ViewCtor = {
  new (
    buffer: ArrayBuffer | SharedArrayBuffer,
    byteOffset: number,
    length: number,
  ): ArrayBufferView;
};
const VIEWS: ViewCtor[] = [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  DataView,
] as unknown as ViewCtor[];
const ERRORS: Record<string, ErrorConstructor> = {
  Error,
  TypeError,
  RangeError,
  ReferenceError,
  SyntaxError,
  EvalError,
  URIError,
};

function cloneError(what: string): Error {
  const e = new Error(`${what} could not be cloned.`);
  e.name = "DataCloneError";
  return e;
}

/** A buffer is used again unless it has grown past this. */
const KEEP = 1 << 16;

class Writer {
  buf = new Uint8Array(1024);
  view = new DataView(this.buf.buffer);
  len = 0;
  seen = new Map<object, number>();

  room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const bigger = new Uint8Array(size);
    bigger.set(this.buf.subarray(0, this.len));
    this.buf = bigger;
    this.view = new DataView(bigger.buffer);
  }
  u8(v: number): void {
    this.room(1);
    this.buf[this.len++] = v;
  }
  u32(v: number): void {
    this.room(4);
    this.view.setUint32(this.len, v, true);
    this.len += 4;
  }
  f64(v: number): void {
    this.room(8);
    this.view.setFloat64(this.len, v, true);
    this.len += 8;
  }
  /** Length, then one byte a unit if all fit in Latin-1, else two. */
  str(s: string): void {
    const n = s.length;
    let wide = false;
    for (let i = 0; i < n; i++)
      if (s.charCodeAt(i) > 0xff) {
        wide = true;
        break;
      }
    this.u32(n);
    this.u8(wide ? 1 : 0);
    this.room(wide ? 2 * n : n);
    if (wide)
      for (let i = 0; i < n; i++) {
        this.view.setUint16(this.len, s.charCodeAt(i), true);
        this.len += 2;
      }
    else for (let i = 0; i < n; i++) this.buf[this.len++] = s.charCodeAt(i);
  }
  /** An object written before: a reference to it. Else it's numbered, in the order deserialize() makes them. */
  ref(o: object): boolean {
    const i = this.seen.get(o);
    if (i !== undefined) {
      this.u8(REF);
      this.u32(i);
      return true;
    }
    this.seen.set(o, this.seen.size);
    return false;
  }

  value(v: unknown): void {
    switch (typeof v) {
      case "undefined":
        return this.u8(UNDEFINED);
      case "boolean":
        return this.u8(v ? TRUE : FALSE);
      case "number":
        this.u8(NUMBER);
        return this.f64(v);
      case "string":
        this.u8(STRING);
        return this.str(v);
      case "bigint":
        this.u8(BIGINT);
        return this.str(v.toString(16));
      case "function":
        throw cloneError(`${String(v).slice(0, 60)}`);
      case "symbol":
        throw cloneError(String(v));
      case "object":
        break;
      default:
        throw cloneError(typeof v);
    }
    if (v === null) return this.u8(NULL);
    const o = v as object;
    if (this.ref(o)) return;
    if (Array.isArray(o)) {
      this.u8(ARRAY);
      this.u32(o.length);
      for (let i = 0; i < o.length; i++) {
        if (!(i in o)) this.u8(HOLE);
        else this.value(o[i]);
      }
    } else if (o instanceof Map) {
      this.u8(MAP);
      this.u32(o.size);
      for (const [k, x] of o) {
        this.value(k);
        this.value(x);
      }
    } else if (o instanceof Set) {
      this.u8(SET);
      this.u32(o.size);
      for (const x of o) this.value(x);
    } else if (o instanceof SharedArrayBuffer) {
      this.u8(SHARED);
      this.f64(sharedHandle(o));
    } else if (o instanceof ArrayBuffer) {
      this.u8(BUFFER);
      const bytes = new Uint8Array(o);
      this.u32(bytes.length);
      this.room(bytes.length);
      this.buf.set(bytes, this.len);
      this.len += bytes.length;
    } else if (ArrayBuffer.isView(o)) {
      const kind = VIEWS.findIndex((C) => o instanceof C);
      if (kind < 0) throw cloneError("view");
      this.u8(VIEW);
      this.u8(kind);
      this.value(o.buffer);
      this.u32(o.byteOffset);
      this.u32(
        o instanceof DataView
          ? o.byteLength
          : (o as unknown as { length: number }).length,
      );
    } else if (o instanceof Error) {
      this.u8(ERROR);
      this.str(o.name in ERRORS ? o.name : "Error");
      this.str(String(o.message));
    } else if (o instanceof Date) {
      this.u8(DATE);
      this.f64(o.getTime());
    } else if (o instanceof RegExp) {
      this.u8(REGEXP);
      this.str(o.source);
      this.str(o.flags);
    } else {
      const keys = Object.keys(o);
      this.u8(OBJECT);
      this.u32(keys.length);
      for (const k of keys) {
        this.str(k);
        this.value((o as Record<string, unknown>)[k]);
      }
    }
  }
}

let spare: Writer | null = null;

/** Gives `f` `value` and all it reaches as bytes, which are its until it returns; throws a DataCloneError for what can't be cloned. */
export function withSerialized<R>(
  value: unknown,
  f: (bytes: Uint8Array) => R,
): R {
  const w = spare ?? new Writer();
  spare = null;
  w.len = 0;
  w.seen.clear();
  w.value(value);
  const r = f(w.buf.subarray(0, w.len));
  if (w.buf.length <= KEEP) spare = w;
  return r;
}
/** The same, as bytes to keep. */
export function serialize(value: unknown): Uint8Array {
  return withSerialized(value, (b) => b.slice());
}

class Reader {
  view: DataView;
  pos = 0;
  objects: object[] = [];
  constructor(readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  u8(): number {
    return this.buf[this.pos++];
  }
  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  f64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
  str(): string {
    const n = this.u32();
    const wide = this.u8() === 1;
    let s = "";
    const CHUNK = 4096;
    for (let i = 0; i < n; i += CHUNK) {
      const units: number[] = [];
      const end = Math.min(n, i + CHUNK);
      for (let j = i; j < end; j++) {
        if (wide) {
          units.push(this.view.getUint16(this.pos, true));
          this.pos += 2;
        } else units.push(this.buf[this.pos++]);
      }
      s += String.fromCharCode(...units);
    }
    return s;
  }

  value(): unknown {
    const tag = this.u8();
    switch (tag) {
      case UNDEFINED:
        return undefined;
      case NULL:
        return null;
      case FALSE:
        return false;
      case TRUE:
        return true;
      case NUMBER:
        return this.f64();
      case STRING:
        return this.str();
      case BIGINT: {
        const hex = this.str();
        return hex[0] === "-"
          ? -BigInt("0x" + hex.slice(1))
          : BigInt("0x" + hex);
      }
      case REF:
        return this.objects[this.u32()];
      case ARRAY: {
        const n = this.u32();
        const a: unknown[] = new Array(n);
        this.objects.push(a);
        for (let i = 0; i < n; i++) {
          if (this.buf[this.pos] === HOLE) this.pos++;
          else a[i] = this.value();
        }
        return a;
      }
      case MAP: {
        const m = new Map<unknown, unknown>();
        this.objects.push(m);
        for (let n = this.u32(); n > 0; n--) {
          const k = this.value();
          m.set(k, this.value());
        }
        return m;
      }
      case SET: {
        const s = new Set<unknown>();
        this.objects.push(s);
        for (let n = this.u32(); n > 0; n--) s.add(this.value());
        return s;
      }
      case BUFFER: {
        const n = this.u32();
        const b = new ArrayBuffer(n);
        new Uint8Array(b).set(this.buf.subarray(this.pos, this.pos + n));
        this.pos += n;
        this.objects.push(b);
        return b;
      }
      case VIEW: {
        const index = this.objects.length;
        this.objects.push({}); // its number, until it exists (its buffer comes first)
        const C = VIEWS[this.u8()];
        const buffer = this.value() as ArrayBuffer | SharedArrayBuffer;
        const offset = this.u32();
        const v = new C(buffer, offset, this.u32());
        this.objects[index] = v;
        return v;
      }
      case SHARED: {
        const b = sharedAdopt(this.f64());
        this.objects.push(b);
        return b;
      }
      case ERROR: {
        const name = this.str();
        const e = new (ERRORS[name] ?? Error)(this.str());
        this.objects.push(e);
        return e;
      }
      case DATE: {
        const d = new Date(this.f64());
        this.objects.push(d);
        return d;
      }
      case REGEXP: {
        const source = this.str();
        const r = new RegExp(source, this.str());
        this.objects.push(r);
        return r;
      }
      case OBJECT: {
        const o: Record<string, unknown> = {};
        this.objects.push(o);
        for (let n = this.u32(); n > 0; n--) {
          const k = this.str();
          o[k] = this.value();
        }
        return o;
      }
      default:
        throw new Error(`deserialize: bad tag ${tag}`);
    }
  }
}

/** A copy, in this agent's heap, of what serialize() wrote. */
export function deserialize(bytes: Uint8Array): unknown {
  return new Reader(bytes).value();
}
