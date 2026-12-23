// What a message's descriptor says, for people, and for those who run code
// that isn't ours: gen_print.cpp's translations, in short. Only of what
// comes by descriptors that are in the instruction.
import { SFID } from "../machine";
import type { Send } from "../machine";

const LSC: ReadonlySet<number> = new Set([
  SFID.UGM,
  SFID.SLM,
  SFID.TGM,
  SFID.URB,
]);
export const isLsc = (sfid: number): boolean => LSC.has(sfid);
export const LSC_OP = { LOAD: 0, LOAD_CMASK: 2, STORE: 4, STORE_CMASK: 6 };

/** SFIDs' names, as gentool has them. */
export const SFIDS: Partial<Record<number, string>> = {
  0: "null",
  2: "smpl",
  3: "gtwy",
  4: "hdc2",
  5: "render",
  6: "urb",
  7: "btd",
  8: "rtaccel",
  9: "hdc_ro",
  10: "hdc0",
  11: "pi",
  12: "hdc1",
  13: "tgm",
  14: "slm",
  15: "ugm",
};
const LSC_OPS: Partial<Record<number, string>> = {
  0: "load",
  2: "load_cmask",
  3: "load_block2d",
  4: "store",
  6: "store_cmask",
  7: "store_block2d",
  31: "fence",
  49: "load_cmask_msrt",
  50: "store_cmask_msrt",
};
const DATA = ["d8", "d16", "d32", "d64", "d8u32", "d16u32", "d16bf32", "?"];
const SAMPLER: Partial<Record<number, string>> = {
  0: "sample",
  1: "sample_b",
  2: "sample_l",
  4: "sample_d",
  7: "ld",
  8: "gather4",
  9: "lod",
  10: "resinfo",
  11: "sampleinfo",
  24: "sample_lz",
  26: "ld_lz",
  28: "ld2dms_w",
  29: "ld_mcs",
};
type Known = Pick<Send, "sfid" | "desc" | "descFrom" | "ex" | "exFrom">;

export function onlyReads({ sfid, desc, descFrom }: Known): boolean {
  if (descFrom !== null) return false;
  if (sfid === SFID.SAMPLER) return true;
  return isLsc(sfid) && [0, 2, 3, 49].includes(desc & 63);
}

export function describe(s: Known, exec: number): string {
  const { sfid, desc, ex } = s;
  if (s.descFrom !== null) return "";
  if (sfid === SFID.SAMPLER) {
    const type = ((desc >>> 12) & 31) | ((desc >>> 31) << 5);
    const name = SAMPLER[type] ?? `sampler message ${type}`;
    return `${name} texture ${desc & 255}, sampler ${(desc >>> 8) & 15}`;
  }
  if (sfid === SFID.RENDER) {
    const type = (desc >>> 14) & 15;
    const name = type === 12 ? "rt_write" : type === 13 ? "rt_read" : "render";
    const last = (desc >>> 12) & 1 ? " last" : "";
    return `simd${exec} ${name} target ${desc & 255}${last}`;
  }
  if (!isLsc(sfid)) return "";
  const op = desc & 63;
  const name = LSC_OPS[op] ?? `atomic ${op}`;
  if (op === 31) return `${name}.${SFIDS[sfid]}`;
  const size = DATA[(desc >>> 9) & 7];
  let count = "";
  if (op === 2 || op === 6)
    count = `.${[..."xyzw"].filter((_, n) => (desc >>> (12 + n)) & 1).join("")}`;
  else {
    const n = [1, 2, 3, 4, 8, 16, 32, 64][(desc >>> 12) & 7];
    const transposed = (desc >>> 15) & 1 ? "t" : "";
    if (n > 1 || transposed) count = `x${n}${transposed}`;
  }
  const address = ["?", "a16", "a32", "a64"][(desc >>> 7) & 3];
  let what = `${name}.${SFIDS[sfid]}.${size}${count}.${address}`;
  const type = (desc >>> 29) & 3;
  const offset = type === 0 ? ex >> 12 : type === 3 ? (ex << 8) >> 20 : 0;
  if (type === 3 && s.exFrom === null) what += `.bti[${ex >>> 24}]`;
  else if (type === 1) what += ".bss";
  else if (type === 2) what += ".ss";
  if (offset !== 0) what += `[A${offset < 0 ? "-" : "+"}${Math.abs(offset)}]`;
  return what;
}
