// The codes of 9.1.2 and 9.2, as the specification's tables have them, and
// how they become tables to look them up in.
//
// All of them have few bits after their first 1: at most three in Table
// 9-5, two in Tables 9-7 to 9-9. So a code is looked up by how many zeros
// it starts with and the few bits that follow the 1. (Codes of zeros only
// are found under each number of zeros that's enough for them.)

/** Where things are in the tables `fillTokens`, `fillZeros` and `fillRuns` make. */
export const enum Vlc {
  /** Most zeros that are counted: a longer run counts as this many. */
  MOST_ZEROS = 15,
  /** `fillTokens`': a column of Table 9-5 has this many entries: [zeros * 8 + the three bits after the 1]. 0: no such code; else length << 8 | total_coeff << 2 | trailing_ones. */
  TOKEN_COLUMN = 128,
  /** The columns: nC below 2, 4, 8; then codes of six bits, [the bits]; then chroma DC's, 4:2:0 and 4:2:2. */
  TOKEN_FIXED = 3,
  TOKEN_DC420 = 4,
  TOKEN_DC422 = 5,
  TOKENS = 768,
  /** `fillZeros`': [(kind + total_coeff) * 64 + zeros * 4 + the two bits after the 1]. 0: no such code; else length << 4 | total_zeros. */
  ZEROS_4X4 = 0,
  ZEROS_DC420 = 16,
  ZEROS_DC422 = 20,
  ZEROS = 1792,
  /** `fillRuns`': [zerosLeft (7: more than 6) * 8 + the next three bits]. 0: a longer code, which is run_before - 4 zeros and a 1; else length << 4 | run_before. */
  RUNS = 64,
}

/** Table 9-5, a column each: the codes of (TotalCoeff, TrailingOnes) (0, 0), (1, 0), (1, 1), (2, 0), (2, 1), (2, 2), (3, 0), ..., in its order. */
export const COEFF_TOKEN: readonly string[] = [
  // 0 <= nC < 2
  "1 000101 01 00000111 000100 001 000000111 00000110 0000101 00011 " +
    "0000000111 000000110 00000101 000011 00000000111 0000000110 " +
    "000000101 0000100 0000000001111 00000000110 0000000101 00000100 " +
    "0000000001011 0000000001110 00000000101 000000100 0000000001000 " +
    "0000000001010 0000000001101 0000000100 00000000001111 00000000001110 " +
    "0000000001001 00000000100 00000000001011 00000000001010 " +
    "00000000001101 0000000001100 000000000001111 000000000001110 " +
    "00000000001001 00000000001100 000000000001011 000000000001010 " +
    "000000000001101 00000000001000 0000000000001111 000000000000001 " +
    "000000000001001 000000000001100 0000000000001011 0000000000001110 " +
    "0000000000001101 000000000001000 0000000000000111 0000000000001010 " +
    "0000000000001001 0000000000001100 0000000000000100 0000000000000110 " +
    "0000000000000101 0000000000001000",
  // 2 <= nC < 4
  "11 001011 10 000111 00111 011 0000111 001010 001001 0101 00000111 " +
    "000110 000101 0100 00000100 0000110 0000101 00110 000000111 00000110 " +
    "00000101 001000 00000001111 000000110 000000101 000100 00000001011 " +
    "00000001110 00000001101 0000100 000000001111 00000001010 00000001001 " +
    "000000100 000000001011 000000001110 000000001101 00000001100 " +
    "000000001000 000000001010 000000001001 00000001000 0000000001111 " +
    "0000000001110 0000000001101 000000001100 0000000001011 0000000001010 " +
    "0000000001001 0000000001100 0000000000111 00000000001011 " +
    "0000000000110 0000000001000 00000000001001 00000000001000 " +
    "00000000001010 0000000000001 00000000000111 00000000000110 " +
    "00000000000101 00000000000100",
  // 4 <= nC < 8
  "1111 001111 1110 001011 01111 1101 001000 01100 01110 1100 0001111 " +
    "01010 01011 1011 0001011 01000 01001 1010 0001001 001110 001101 1001 " +
    "0001000 001010 001001 1000 00001111 0001110 0001101 01101 00001011 " +
    "00001110 0001010 001100 000001111 00001010 00001101 0001100 " +
    "000001011 000001110 00001001 00001100 000001000 000001010 000001101 " +
    "00001000 0000001101 000000111 000001001 000001100 0000001001 " +
    "0000001100 0000001011 0000001010 0000000101 0000001000 0000000111 " +
    "0000000110 0000000001 0000000100 0000000011 0000000010",
  // 8 <= nC
  "000011 000000 000001 000100 000101 000110 001000 001001 001010 " +
    "001011 001100 001101 001110 001111 010000 010001 010010 010011 " +
    "010100 010101 010110 010111 011000 011001 011010 011011 011100 " +
    "011101 011110 011111 100000 100001 100010 100011 100100 100101 " +
    "100110 100111 101000 101001 101010 101011 101100 101101 101110 " +
    "101111 110000 110001 110010 110011 110100 110101 110110 110111 " +
    "111000 111001 111010 111011 111100 111101 111110 111111",
  // nC = -1
  "01 000111 1 000100 000110 001 000011 0000011 0000010 000101 000010 " +
    "00000011 00000010 0000000",
  // nC = -2
  "1 0001111 01 0001110 0001101 001 000000111 0001100 0001011 00001 " +
    "000000110 000000101 0001010 000001 0000000111 0000000110 000000100 " +
    "0001001 00000000111 00000000110 0000000101 0001000 000000000111 " +
    "000000000110 00000000101 0000000100 0000000000111 000000000101 " +
    "000000000100 00000000100",
];

/** Tables 9-7 and 9-8: tzVlcIndex 1 to 15, the codes of total_zeros 0, 1, ... */
export const TOTAL_ZEROS: readonly string[] = [
  "1 011 010 0011 0010 00011 00010 000011 000010 0000011 0000010 " +
    "00000011 00000010 000000011 000000010 000000001",
  "111 110 101 100 011 0101 0100 0011 0010 00011 00010 000011 000010 " +
    "000001 000000",
  "0101 111 110 101 0100 0011 100 011 0010 00011 00010 000001 00001 " +
    "000000",
  "00011 111 0101 0100 110 101 100 0011 011 0010 00010 00001 00000",
  "0101 0100 0011 111 110 101 100 011 0010 00001 0001 00000",
  "000001 00001 111 110 101 100 011 010 0001 001 000000",
  "000001 00001 101 100 011 11 010 0001 001 000000",
  "000001 0001 00001 011 11 10 010 001 000000",
  "000001 000000 0001 11 10 001 01 00001",
  "00001 00000 001 11 10 01 0001",
  "0000 0001 001 010 1 011",
  "0000 0001 01 1 001",
  "000 001 1 01",
  "00 01 1",
  "0 1",
];

/** Table 9-9 (a): tzVlcIndex 1 to 3. */
export const TOTAL_ZEROS_DC420: readonly string[] = [
  "1 01 001 000",
  "1 01 00",
  "1 0",
];

/** Table 9-9 (b): tzVlcIndex 1 to 7. */
export const TOTAL_ZEROS_DC422: readonly string[] = [
  "1 010 011 0010 0011 0001 00001 00000",
  "000 01 001 100 101 110 111",
  "000 001 01 10 110 111",
  "110 00 01 10 111",
  "00 01 10 11",
  "00 01 1",
  "0 1",
];

/** Table 9-10: zerosLeft 1 to 6, and more than 6; the codes of run_before 0, 1, ... */
export const RUN_BEFORE: readonly string[] = [
  "1 0",
  "1 01 00",
  "11 10 01 00",
  "11 10 01 001 000",
  "11 10 011 010 001 000",
  "11 000 001 011 010 101 100",
  "111 110 101 100 011 010 001 0001 00001 000001 0000001 00000001 " +
    "000000001 0000000001 00000000001",
];

/** Table 9-4 (a): coded_block_pattern of codeNum, ChromaArrayType 1 or 2, Intra_4x4 and Intra_8x8. */
export const CBP_INTRA = new Uint8Array([
  47, 31, 15, 0, 23, 27, 29, 30, 7, 11, 13, 14, 39, 43, 45, 46, 16, 3, 5, 10,
  12, 19, 21, 26, 28, 35, 37, 42, 44, 1, 2, 4, 8, 17, 18, 20, 24, 6, 9, 22, 25,
  32, 33, 34, 36, 40, 38, 41,
]);

/** The same for inter macroblocks. */
export const CBP_INTER = new Uint8Array([
  0, 16, 1, 2, 4, 8, 32, 3, 5, 10, 12, 15, 47, 7, 11, 13, 14, 6, 9, 31, 35, 37,
  42, 44, 33, 34, 36, 40, 39, 43, 45, 46, 17, 18, 20, 24, 19, 21, 26, 28, 23,
  27, 29, 30, 22, 25, 38, 41,
]);

/** Table 9-4 (b): ChromaArrayType 0 or 3. */
export const CBP_INTRA_LUMA = new Uint8Array([
  15, 0, 7, 11, 13, 14, 3, 5, 10, 12, 1, 2, 4, 8, 6, 9,
]);

/** The same for inter macroblocks. */
export const CBP_INTER_LUMA = new Uint8Array([
  0, 1, 2, 4, 8, 3, 5, 10, 12, 15, 7, 11, 13, 14, 6, 9,
]);

/** Put `value` wherever `code` is found: `table` from `at` on is [zeros << tail | the `tail` bits after the 1]. */
function fillCode(
  table: Uint8Array | Uint16Array,
  at: number,
  tail: number,
  code: string,
  value: number,
): void {
  const zeros = code.indexOf("1");
  if (zeros < 0) {
    // Only zeros: whatever follows them.
    const end = (Vlc.MOST_ZEROS + 1) << tail;
    for (let i = code.length << tail; i < end; i++) table[at + i] = value;
    return;
  }
  const after = code.length - zeros - 1;
  const free = tail - after;
  const from = (zeros << tail) | ((parseInt(code, 2) - (1 << after)) << free);
  for (let i = 0; i < 1 << free; i++) table[at + from + i] = value;
}

/** Fill the table for coeff_token (`Vlc.TOKENS` entries). */
export function fillTokens(table: Uint16Array): void {
  COEFF_TOKEN.forEach((column, c) => {
    let total = 0;
    let ones = 0;
    for (const code of column.split(" ")) {
      const value = (code.length << 8) | (total << 2) | ones;
      const at = c * Vlc.TOKEN_COLUMN;
      if (c === Vlc.TOKEN_FIXED) table[at + parseInt(code, 2)] = value;
      else fillCode(table, at, 3, code, value);
      if (ones < Math.min(total, 3)) ones++;
      else {
        total++;
        ones = 0;
      }
    }
  });
}

/** Fill the table for total_zeros (`Vlc.ZEROS` entries). */
export function fillZeros(table: Uint8Array): void {
  const fill = (kind: number, columns: readonly string[]): void => {
    columns.forEach((column, i) => {
      column.split(" ").forEach((code, zeros) => {
        const at = (kind + i + 1) * 64;
        fillCode(table, at, 2, code, (code.length << 4) | zeros);
      });
    });
  };
  fill(Vlc.ZEROS_4X4, TOTAL_ZEROS);
  fill(Vlc.ZEROS_DC420, TOTAL_ZEROS_DC420);
  fill(Vlc.ZEROS_DC422, TOTAL_ZEROS_DC422);
}

/** Fill the table for run_before (`Vlc.RUNS` entries). */
export function fillRuns(table: Uint8Array): void {
  RUN_BEFORE.forEach((column, i) => {
    column.split(" ").forEach((code, run) => {
      if (code.length > 3) return;
      const free = 3 - code.length;
      const from = parseInt(code, 2) << free;
      for (let k = 0; k < 1 << free; k++)
        table[(i + 1) * 8 + from + k] = (code.length << 4) | run;
    });
  });
}
