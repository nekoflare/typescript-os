// Signals: what they do by default, and running handlers, with Linux's
// riscv64 signal frame (rt_sigframe: siginfo, ucontext, the vector state in
// its extension).
import { CTX_F, CTX_FFLAGS, CTX_FRM, CTX_VL, CTX_VSTART, CTX_VTYPE, CTX_VXRM, CTX_VXSAT, VLENB } from "../riscv/cpu";
import type { Thread } from "./process";

export const SIG = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13, ALRM: 14, TERM: 15, STKFLT: 16, CHLD: 17,
  CONT: 18, STOP: 19, TSTP: 20, TTIN: 21, TTOU: 22, URG: 23, XCPU: 24, XFSZ: 25, VTALRM: 26, PROF: 27, WINCH: 28, IO: 29, PWR: 30, SYS: 31,
} as const;
export const SIGNAL_NAMES: string[] = [];
for (const [name, n] of Object.entries(SIG)) SIGNAL_NAMES[n] = `SIG${name}`;

const SA_ONSTACK = 0x08000000;
const SA_NODEFER = 0x40000000;
const SA_RESETHAND = 0x80000000;
const SS_DISABLE = 2;

/** An action: handler 0 is the default, 1 ignoring. */
export type SigAction = { handler: number; flags: number; mask: bigint };
export type SigInfo = {
  signo: number;
  code: number;
  pid?: number;
  uid?: number;
  status?: number;
  addr?: number;
  value?: number;
  /** Called when it's taken off the pending ones. */
  taken?: () => void;
  /** It was run by a handler (deliver says so). */
  handled?: boolean;
};

export function defaultAction(sig: number): "terminate" | "core" | "stop" | "continue" | "ignore" {
  switch (sig) {
    case SIG.CHLD:
    case SIG.URG:
    case SIG.WINCH:
      return "ignore";
    case SIG.CONT:
      return "continue";
    case SIG.STOP:
    case SIG.TSTP:
    case SIG.TTIN:
    case SIG.TTOU:
      return "stop";
    case SIG.QUIT:
    case SIG.ILL:
    case SIG.TRAP:
    case SIG.ABRT:
    case SIG.BUS:
    case SIG.FPE:
    case SIG.SEGV:
    case SIG.XCPU:
    case SIG.XFSZ:
    case SIG.SYS:
      return "core";
  }
  return "terminate";
}

// The frame: siginfo (128 bytes), then ucontext.
const UC = 128;
const UC_STACK = UC + 16;
const UC_MASK = UC + 40;
const MCONTEXT = UC + 176;
const FPREGS = MCONTEXT + 256;
/** The extension's header, in the last bytes of what could be quad-precision registers. */
const EXT = FPREGS + 520;
const V_MAGIC = 0x53465457;
const V_HEADER = 8;
const V_STATE = 48;
const V_SIZE = V_HEADER + V_STATE + 32 * VLENB;
const FRAME = EXT + V_SIZE + 8;

export function siginfoBytes(info: SigInfo): Uint8Array {
  const b = new Uint8Array(128);
  const d = new DataView(b.buffer);
  d.setInt32(0, info.signo, true);
  d.setInt32(8, info.code, true);
  if (info.addr !== undefined) {
    d.setUint32(16, info.addr % 4294967296, true);
    d.setUint32(20, Math.floor(info.addr / 4294967296), true);
  } else {
    d.setInt32(16, info.pid ?? 0, true);
    d.setInt32(20, info.uid ?? 0, true);
    if (info.value !== undefined) {
      d.setUint32(24, info.value % 4294967296, true);
      d.setUint32(28, Math.floor(info.value / 4294967296), true);
    } else d.setInt32(24, info.status ?? 0, true);
  }
  return b;
}

/** Acts on a signal taken off the pending ones; whether the thread goes on. */
export function deliver(t: Thread, info: SigInfo): boolean {
  const p = t.proc;
  const sig = info.signo;
  const a = p.actions[sig];
  if (a.handler === 1) return true;
  if (a.handler === 0) {
    switch (defaultAction(sig)) {
      case "ignore":
      case "continue":
        return true;
      case "stop": {
        // The terminal's stop signals do nothing to a group nobody could continue.
        if (sig !== SIG.STOP) {
          const guarded = t.kernel.group(p.pgid).some((m) => m.status === null && m.parent !== null && m.parent.pgid !== p.pgid && m.parent.session === m.session);
          if (!guarded) return true;
        }
        t.kernel.stop(p, sig);
        return false;
      }
      case "core":
        t.kernel.exitProcess(p, sig | 0x80);
        return false;
      default:
        t.kernel.exitProcess(p, sig);
        return false;
    }
  }
  info.handled = true;
  const handler = a.handler;
  const flags = a.flags;
  if (!pushFrame(t, info, handler, flags)) {
    // No room for the frame: the process can't go on.
    t.kernel.exitProcess(p, SIG.SEGV | 0x80);
    return false;
  }
  t.mask |= a.mask;
  if (!(flags & SA_NODEFER)) t.mask |= 1n << BigInt(sig - 1);
  if (flags & SA_RESETHAND) a.handler = 0;
  return true;
}

function onAltStack(t: Thread, sp: number): boolean {
  const s = t.altStack;
  return (s.flags & SS_DISABLE) === 0 && sp > s.sp && sp <= s.sp + s.size;
}

function pushFrame(t: Thread, info: SigInfo, handler: number, flags: number): boolean {
  const cpu = t.cpu;
  let sp = cpu.reg(2);
  if (flags & SA_ONSTACK && (t.altStack.flags & SS_DISABLE) === 0 && !onAltStack(t, sp)) sp = t.altStack.sp + t.altStack.size;
  const at = Math.floor((sp - FRAME) / 16) * 16;
  if (at < 0) return false;
  const b = new Uint8Array(FRAME);
  const d = new DataView(b.buffer);
  b.set(siginfoBytes(info));
  const put64 = (off: number, v: number): void => {
    d.setUint32(off, v % 4294967296, true);
    d.setUint32(off + 4, Math.floor(v / 4294967296), true);
  };
  put64(UC_STACK, t.altStack.sp);
  d.setInt32(UC_STACK + 8, t.altStack.flags & SS_DISABLE ? SS_DISABLE : onAltStack(t, cpu.reg(2)) ? 1 : 0, true);
  put64(UC_STACK + 16, t.altStack.size);
  const mask = t.savedMask ?? t.mask;
  t.savedMask = null;
  for (let i = 0; i < 8; i++) b[UC_MASK + i] = Number((mask >> BigInt(8 * i)) & 255n);
  // sc_regs: pc in place of x0.
  const c = cpu.ctx;
  for (let i = 0; i < 64; i++) d.setInt32(MCONTEXT + 4 * i, cpu.x[i], true);
  put64(MCONTEXT, cpu.pc);
  for (let i = 0; i < 64; i++) d.setInt32(FPREGS + 4 * i, c[(CTX_F >> 2) + i], true);
  d.setInt32(FPREGS + 256, c[CTX_FFLAGS >> 2] | (c[CTX_FRM >> 2] << 5), true);
  // The vector state: header, vstart, vl, vtype, vcsr, vlenb, where the registers are.
  d.setUint32(EXT, V_MAGIC, true);
  d.setUint32(EXT + 4, V_SIZE, true);
  const v = EXT + V_HEADER;
  put64(v, c[CTX_VSTART >> 2]);
  put64(v + 8, c[CTX_VL >> 2]);
  const vtype = c[CTX_VTYPE >> 2];
  d.setUint32(v + 16, vtype & 0x7fffffff, true);
  d.setUint32(v + 20, vtype & 0x80000000, true);
  put64(v + 24, c[CTX_VXSAT >> 2] | (c[CTX_VXRM >> 2] << 1));
  put64(v + 32, VLENB);
  put64(v + 40, at + v + V_STATE);
  b.set(cpu.v8, v + V_STATE);
  if (!t.proc.space.write(at, b)) return false;
  cpu.setReg(1, TRAMPOLINE);
  cpu.setReg(2, at);
  cpu.setReg(10, info.signo);
  cpu.setReg(11, at);
  cpu.setReg(12, at + UC);
  cpu.pc = handler;
  return true;
}

/** rt_sigreturn: back to what the handler interrupted. False if the frame can't be read. */
export function sigreturn(t: Thread): boolean {
  const cpu = t.cpu;
  const at = cpu.reg(2);
  const b = new Uint8Array(FRAME);
  if (!t.proc.space.read(at, b)) return false;
  const d = new DataView(b.buffer);
  const c = cpu.ctx;
  for (let i = 2; i < 64; i++) cpu.x[i] = d.getInt32(MCONTEXT + 4 * i, true);
  cpu.pc = d.getUint32(MCONTEXT, true);
  for (let i = 0; i < 64; i++) c[(CTX_F >> 2) + i] = d.getInt32(FPREGS + 4 * i, true);
  const fcsr = d.getInt32(FPREGS + 256, true);
  c[CTX_FFLAGS >> 2] = fcsr & 31;
  c[CTX_FRM >> 2] = (fcsr >> 5) & 7;
  if (d.getUint32(EXT, true) === V_MAGIC) {
    const v = EXT + V_HEADER;
    c[CTX_VSTART >> 2] = d.getInt32(v, true);
    c[CTX_VL >> 2] = d.getInt32(v + 8, true);
    c[CTX_VTYPE >> 2] = d.getInt32(v + 16, true) | d.getInt32(v + 20, true);
    const vcsr = d.getInt32(v + 24, true);
    c[CTX_VXSAT >> 2] = vcsr & 1;
    c[CTX_VXRM >> 2] = (vcsr >> 1) & 3;
    cpu.v8.set(b.subarray(v + V_STATE, v + V_STATE + 32 * VLENB));
  }
  let mask = 0n;
  for (let i = 7; i >= 0; i--) mask = (mask << 8n) | BigInt(b[UC_MASK + i]);
  t.mask = mask & ~UNBLOCKABLE;
  return true;
}

/** SIGKILL and SIGSTOP. */
export const UNBLOCKABLE = (1n << 8n) | (1n << 18n);

/** Where every process has the code handlers return to. */
export const TRAMPOLINE = 0xf0001000;
/** li a7, 139 (rt_sigreturn); ecall. */
export const TRAMPOLINE_CODE = Uint8Array.of(0x93, 0x08, 0xb0, 0x08, 0x73, 0x00, 0x00, 0x00);
