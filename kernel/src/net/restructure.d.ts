// The part of restructure 3 (npm, no types of its own) the network stack uses.
declare module "restructure" {
  export class DecodeStream {
    constructor(buffer: Uint8Array);
    buffer: Uint8Array;
    pos: number;
    length: number;
    readUInt8(): number;
    readUInt16BE(): number;
    readUInt32BE(): number;
    readUInt16LE(): number;
    readUInt32LE(): number;
    readBuffer(length: number): Uint8Array;
  }
  export class EncodeStream {
    constructor(buffer: Uint8Array);
    pos: number;
    writeUInt8(v: number): void;
    writeUInt16BE(v: number): void;
    writeUInt32BE(v: number): void;
    writeUInt16LE(v: number): void;
    writeUInt32LE(v: number): void;
    writeBuffer(b: Uint8Array): void;
  }
  /** A codec: decodes a value from a stream, encodes it back, says how big it is. */
  export interface Type<T> {
    decode(stream: DecodeStream, parent?: unknown, length?: number): T;
    encode(stream: EncodeStream, value: T, parent?: unknown): void;
    size(value?: T, parent?: unknown): number;
  }
  export class Base<T> implements Type<T> {
    decode(stream: DecodeStream, parent?: unknown, length?: number): T;
    encode(stream: EncodeStream, value: T, parent?: unknown): void;
    size(value?: T, parent?: unknown): number;
    fromBuffer(buffer: Uint8Array): T;
    toBuffer(value: T): Uint8Array;
  }
  type Fields = Record<
    string,
    Type<any> | ((this: any, parent: any) => unknown)
  >;
  type Decoded<F extends Fields> = {
    [K in keyof F]: F[K] extends Type<infer T>
      ? T
      : F[K] extends (...a: any[]) => infer R
        ? R
        : never;
  };
  export class Struct<F extends Fields> extends Base<Decoded<F>> {
    constructor(fields: F);
    fields: F;
  }
  type Length =
    number | string | ((this: any, parent: any) => number) | NumberT;
  class BufferT extends Base<Uint8Array> {
    constructor(length?: Length);
  }
  export { BufferT as Buffer };
  class ArrayT<T> extends Base<T[]> {
    constructor(type: Type<T>, length?: Length, lengthType?: "count" | "bytes");
  }
  export { ArrayT as Array };
  class StringT extends Base<string> {
    constructor(length?: Length, encoding?: string);
  }
  export { StringT as String };
  class NumberT extends Base<number> {
    constructor(type: string, endian?: "BE" | "LE");
  }
  export { NumberT as Number };
  export const uint8: NumberT;
  export const uint16: NumberT;
  export const uint16be: NumberT;
  export const uint32: NumberT;
  export const uint32be: NumberT;
  export const uint16le: NumberT;
  export const uint32le: NumberT;
  export const int16le: NumberT;
}
