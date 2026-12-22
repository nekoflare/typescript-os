// Where a CPU's state is, as 32-bit words of one array: what the
// interpreter and compiled code share.

/** rax, rcx, rdx, rbx, rsp, rbp, rsi, rdi, r8-r15: two words each, the lower first. */
export const RAX = 0;
export const RCX = 1;
export const RDX = 2;
export const RBX = 3;
export const RSP = 4;
export const RBP = 5;
export const RSI = 6;
export const RDI = 7;
export const R11 = 11;

export const PC = 32;
/** The direction flag: 0, or 1. */
export const DIRECTION = 34;
/**
 * The status flags, as what they came of: a kind (0: they're in FLAG_A, as
 * EFLAGS has them), two operands and a result, two words each.
 */
export const FLAG_KIND = 35;
export const FLAG_A = 36;
export const FLAG_B = 38;
export const FLAG_R = 40;
export const FS_BASE = 42;
export const GS_BASE = 44;
export const MXCSR = 46;
/** EFLAGS' bits that do nothing, but stay as they're set (AC, ID). */
export const IDLE_FLAGS = 47;
/** Why it stopped (Exit), and what goes with that. */
export const EXIT = 48;
export const CODE = 49;
export const ERROR = 50;
export const ADDRESS = 51;
/** How much longer until somebody looks at the clock. */
export const FUEL = 53;
/** The upper half of what a helper gives back. */
export const UPPER = 54;
/** Compiled code stopped at an instruction that's for the interpreter. */
export const STEP = 55;
/** Which ymm registers' upper halves may be anything but 0: a bit each. */
export const UPPERS = 56;
/** The maps were told of a page since this was last 0. */
export const FRESH = 57;
/** How often pages may have gone elsewhere: what's kept of where one is holds for that only. */
export const ERA = 58;
/**
 * The vector registers, four words each: xmm0-xmm15 (the lower halves of
 * ymm0-ymm15), two more for operands on their way, and from UPPER_HALF on
 * the same again for the upper halves. So what does something with a lane is
 * the same function for either.
 */
export const XMM = 64;
export const TEMP = 16;
export const TEMP2 = 17;
export const UPPER_HALF = 32;
export const WORDS = XMM + 4 * 64;

/** Kinds of FLAG_KIND: those, with the operands' size (0-3: 1-8 bytes) above them. */
export const enum Kind {
  Packed,
  Add,
  Sub,
  /** A subtraction with a borrow: what's less than what can't be told by comparing. */
  Sbb,
  Logic,
  /** CF, which stays, is in the second operand. */
  Inc,
  Dec,
  /** CF and OF are in the second operand. */
  Shift,
}
export const KIND_SIZE = 4;

/** Why a CPU stopped. */
export enum Exit {
  /** It ran for as long as it was let. */
  Interrupted,
  /** It's at a syscall (`code` 0) or a sysenter (1), which its rip still points to. */
  Call,
  /** It can't reach memory: `address`, `code` being 1 to read, 2 to write, 4 to run. */
  Fault,
  /** An exception: `code` is its vector, `error` its error code. */
  Exception,
}
