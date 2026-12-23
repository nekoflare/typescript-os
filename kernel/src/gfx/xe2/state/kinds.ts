// What a field of a command takes (packets.ts).
/** A whole number from 0 on, in the field's lowest bits; more than 32 bits of it are a double's, exact below 2^53. */
export const UINT = 0;
export const INT = 1;
export const BOOL = 2;
export const FLOAT = 3;
/** An address, or an offset: the field has its upper bits, those below must be 0. */
export const ADDRESS = 4;
/** With bits after the point. */
export const UFIXED = 5;
export const SFIXED = 6;
export type Kind =
  | typeof UINT
  | typeof INT
  | typeof BOOL
  | typeof FLOAT
  | typeof ADDRESS
  | typeof UFIXED
  | typeof SFIXED;
