// What the Doom engine (./README.md) needs from its host that TypeScriptOS's runtime
// doesn't have yet.

/**
 * Object.freeze, which TypeScriptOS lacks (TODO.md: no extensibility flag): the
 * engine freezes its tables and results only to catch its own bugs, so here
 * it hands the object back as it is. Typed as the real one.
 */
export const freeze: ObjectConstructor["freeze"] = ((o: unknown) =>
  o) as ObjectConstructor["freeze"];

// Node's Buffer (which the engine read the WAD with) and DataView aren't in
// TypeScriptOS: the WAD is a Uint8Array, read little-endian with these.

export function readU8(b: Uint8Array, at: number): number {
  return b[at];
}
export function readI8(b: Uint8Array, at: number): number {
  return (b[at] << 24) >> 24;
}
export function readU16(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8);
}
export function readI16(b: Uint8Array, at: number): number {
  return ((b[at] | (b[at + 1] << 8)) << 16) >> 16;
}
export function readI32(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24);
}
export function readU32(b: Uint8Array, at: number): number {
  return readI32(b, at) >>> 0;
}
/** Bytes [start, end) as Buffer's 'ascii' decodes them (7 bits a byte). */
export function ascii(b: Uint8Array, start: number, end: number): string {
  let s = "";
  for (let i = start; i < end; i++) s += String.fromCharCode(b[i] & 0x7f);
  return s;
}
