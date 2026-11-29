// Compressed instructions as the 32-bit ones they stand for (RV64C, Zcb,
// Zcmop), in a table, so everything else decodes only 32-bit instructions.
// 0 is none (a 32-bit instruction of zeros is illegal too).

const OP_LOAD = 0x03;
const OP_LOAD_FP = 0x07;
const OP_IMM = 0x13;
const OP_IMM32 = 0x1b;
const OP_STORE = 0x23;
const OP_STORE_FP = 0x27;
const OP = 0x33;
const OP_LUI = 0x37;
const OP32 = 0x3b;
const OP_BRANCH = 0x63;
const OP_JALR = 0x67;
const OP_JAL = 0x6f;

const i = (op: number, f3: number, rd: number, rs1: number, imm: number): number => (op | (rd << 7) | (f3 << 12) | (rs1 << 15) | (imm << 20)) >>> 0;
const r = (op: number, f3: number, f7: number, rd: number, rs1: number, rs2: number): number =>
  (op | (rd << 7) | (f3 << 12) | (rs1 << 15) | (rs2 << 20) | (f7 << 25)) >>> 0;
const s = (op: number, f3: number, rs1: number, rs2: number, imm: number): number =>
  (op | ((imm & 31) << 7) | (f3 << 12) | (rs1 << 15) | (rs2 << 20) | ((imm >> 5) << 25)) >>> 0;
const b = (f3: number, rs1: number, rs2: number, imm: number): number =>
  (OP_BRANCH | (((imm >> 11) & 1) << 7) | (((imm >> 1) & 15) << 8) | (f3 << 12) | (rs1 << 15) | (rs2 << 20) | (((imm >> 5) & 63) << 25) | (((imm >> 12) & 1) << 31)) >>> 0;
const j = (rd: number, imm: number): number =>
  (OP_JAL | (rd << 7) | (((imm >> 12) & 255) << 12) | (((imm >> 11) & 1) << 20) | (((imm >> 1) & 1023) << 21) | (((imm >> 20) & 1) << 31)) >>> 0;

export function expand(c: number): number {
  /** Bits hi..lo of c, at position `to`. */
  const bits = (hi: number, lo: number, to: number): number => ((c >> lo) & ((1 << (hi - lo + 1)) - 1)) << to;
  const f3 = c >> 13;
  const rd = (c >> 7) & 31;
  const rs2 = (c >> 2) & 31;
  const rdp = 8 + ((c >> 2) & 7);
  const rs1p = 8 + ((c >> 7) & 7);
  const imm6 = bits(12, 12, 5) | bits(6, 2, 0);
  const simm6 = (imm6 << 26) >> 26;
  if ((c & 3) === 0) {
    const uimmD = bits(12, 10, 3) | bits(6, 5, 6);
    const uimmW = bits(12, 10, 3) | bits(6, 6, 2) | bits(5, 5, 6);
    switch (f3) {
      case 0: {
        const uimm = bits(12, 11, 4) | bits(10, 7, 6) | bits(6, 6, 2) | bits(5, 5, 3);
        return uimm === 0 ? 0 : i(OP_IMM, 0, rdp, 2, uimm); // c.addi4spn
      }
      case 1:
        return i(OP_LOAD_FP, 3, rdp, rs1p, uimmD);
      case 2:
        return i(OP_LOAD, 2, rdp, rs1p, uimmW);
      case 3:
        return i(OP_LOAD, 3, rdp, rs1p, uimmD);
      case 4: {
        // Zcb's loads and stores.
        const byteOff = bits(6, 6, 0) | bits(5, 5, 1);
        const halfOff = bits(5, 5, 1);
        switch ((c >> 10) & 7) {
          case 0:
            return i(OP_LOAD, 4, rdp, rs1p, byteOff); // c.lbu
          case 1:
            return i(OP_LOAD, c & 0x40 ? 1 : 5, rdp, rs1p, halfOff); // c.lh, c.lhu
          case 2:
            return s(OP_STORE, 0, rs1p, rdp, byteOff); // c.sb
          case 3:
            return c & 0x40 ? 0 : s(OP_STORE, 1, rs1p, rdp, halfOff); // c.sh
        }
        return 0;
      }
      case 5:
        return s(OP_STORE_FP, 3, rs1p, rdp, uimmD);
      case 6:
        return s(OP_STORE, 2, rs1p, rdp, uimmW);
      case 7:
        return s(OP_STORE, 3, rs1p, rdp, uimmD);
    }
  }
  if ((c & 3) === 1) {
    switch (f3) {
      case 0:
        return i(OP_IMM, 0, rd, rd, simm6); // c.nop, c.addi
      case 1:
        return rd === 0 ? 0 : i(OP_IMM32, 0, rd, rd, simm6); // c.addiw
      case 2:
        return i(OP_IMM, 0, rd, 0, simm6); // c.li
      case 3: {
        if (rd === 2) {
          const imm = ((bits(12, 12, 9) | bits(6, 6, 4) | bits(5, 5, 6) | bits(4, 3, 7) | bits(2, 2, 5)) << 22) >> 22;
          return imm === 0 ? 0 : i(OP_IMM, 0, 2, 2, imm); // c.addi16sp
        }
        if (simm6 === 0) {
          // Zcmop: c.mop.1, 3, ... 15 write nothing.
          return rd < 16 && (rd & 1) === 1 && (c & 0x1000) === 0 ? i(OP_IMM, 0, 0, 0, 0) : 0;
        }
        return (OP_LUI | (rd << 7) | (simm6 << 12)) >>> 0; // c.lui
      }
      case 4:
        switch ((c >> 10) & 3) {
          case 0:
            return i(OP_IMM, 5, rs1p, rs1p, imm6); // c.srli
          case 1:
            return i(OP_IMM, 5, rs1p, rs1p, imm6 | 0x400); // c.srai
          case 2:
            return i(OP_IMM, 7, rs1p, rs1p, simm6); // c.andi
        }
        if ((c & 0x1000) === 0) {
          const ops = [r(OP, 0, 0x20, rs1p, rs1p, rdp), r(OP, 4, 0, rs1p, rs1p, rdp), r(OP, 6, 0, rs1p, rs1p, rdp), r(OP, 7, 0, rs1p, rs1p, rdp)];
          return ops[(c >> 5) & 3]; // c.sub, c.xor, c.or, c.and
        }
        switch ((c >> 5) & 3) {
          case 0:
            return r(OP32, 0, 0x20, rs1p, rs1p, rdp); // c.subw
          case 1:
            return r(OP32, 0, 0, rs1p, rs1p, rdp); // c.addw
          case 2:
            return r(OP, 0, 1, rs1p, rs1p, rdp); // c.mul
        }
        switch ((c >> 2) & 7) {
          case 0:
            return i(OP_IMM, 7, rs1p, rs1p, 0xff); // c.zext.b
          case 1:
            return i(OP_IMM, 1, rs1p, rs1p, 0x604); // c.sext.b
          case 2:
            return r(OP32, 4, 4, rs1p, rs1p, 0); // c.zext.h
          case 3:
            return i(OP_IMM, 1, rs1p, rs1p, 0x605); // c.sext.h
          case 4:
            return r(OP32, 0, 4, rs1p, rs1p, 0); // c.zext.w
          case 5:
            return i(OP_IMM, 4, rs1p, rs1p, -1); // c.not
        }
        return 0;
      case 5: {
        const imm = bits(12, 12, 11) | bits(11, 11, 4) | bits(10, 9, 8) | bits(8, 8, 10) | bits(7, 7, 6) | bits(6, 6, 7) | bits(5, 3, 1) | bits(2, 2, 5);
        return j(0, (imm << 20) >> 20); // c.j
      }
      default: {
        const imm = bits(12, 12, 8) | bits(11, 10, 3) | bits(6, 5, 6) | bits(4, 3, 1) | bits(2, 2, 5);
        return b(f3 === 6 ? 0 : 1, rs1p, 0, (imm << 23) >> 23); // c.beqz, c.bnez
      }
    }
  }
  if ((c & 3) === 2) {
    const uimmD = bits(12, 12, 5) | bits(6, 5, 3) | bits(4, 2, 6);
    const uimmW = bits(12, 12, 5) | bits(6, 4, 2) | bits(3, 2, 6);
    const simmD = bits(12, 10, 3) | bits(9, 7, 6);
    const simmW = bits(12, 9, 2) | bits(8, 7, 6);
    switch (f3) {
      case 0:
        return i(OP_IMM, 1, rd, rd, imm6); // c.slli
      case 1:
        return i(OP_LOAD_FP, 3, rd, 2, uimmD); // c.fldsp
      case 2:
        return rd === 0 ? 0 : i(OP_LOAD, 2, rd, 2, uimmW); // c.lwsp
      case 3:
        return rd === 0 ? 0 : i(OP_LOAD, 3, rd, 2, uimmD); // c.ldsp
      case 4:
        if ((c & 0x1000) === 0) {
          if (rs2 === 0) return rd === 0 ? 0 : i(OP_JALR, 0, 0, rd, 0); // c.jr
          return r(OP, 0, 0, rd, 0, rs2); // c.mv
        }
        if (rs2 === 0) return rd === 0 ? 0x00100073 : i(OP_JALR, 0, 1, rd, 0); // c.ebreak, c.jalr
        return r(OP, 0, 0, rd, rd, rs2); // c.add
      case 5:
        return s(OP_STORE_FP, 3, 2, rs2, simmD); // c.fsdsp
      case 6:
        return s(OP_STORE, 2, 2, rs2, simmW); // c.swsp
      case 7:
        return s(OP_STORE, 3, 2, rs2, simmD); // c.sdsp
    }
  }
  return 0;
}

/** The expansion of every 16-bit instruction, by its bits. */
export const EXPANDED: Int32Array = new Int32Array(65536);
for (let c = 0; c < 65536; c++) if ((c & 3) !== 3) EXPANDED[c] = expand(c);

/** The immediates of 32-bit instructions. */
export const immI = (ins: number): number => ins >> 20;
export const immS = (ins: number): number => ((ins >> 25) << 5) | ((ins >> 7) & 31);
export const immB = (ins: number): number => ((ins >> 31) << 12) | ((ins << 4) & 0x800) | ((ins >> 20) & 0x7e0) | ((ins >> 7) & 0x1e);
export const immJ = (ins: number): number => ((ins >> 31) << 20) | (ins & 0xff000) | ((ins >> 9) & 0x800) | ((ins >> 20) & 0x7fe);
