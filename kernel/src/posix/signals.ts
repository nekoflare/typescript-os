// Signals: what they do by default, and running handlers. A handler is
// entered by way of the process's signal entry, an address its libc gave the
// kernel (call signal_entry), as a function of the signal, its siginfo_t, the
// ucontext_t of what it interrupts and the handler. It's on the entry to call
// that, and then signal_return with the ucontext_t.
import { REGISTERS, RED_ZONE } from "./cpu";
import type { Cpu } from "./cpu";
import {
  MCONTEXT,
  SA,
  SIGINFO,
  SIGNAL,
  SI_CODES,
  SS,
  STACK,
  UCONTEXT,
} from "./abi";
import type { Thread } from "./process";

/** The signals, by their names without SIG. */
export const SIG = {} as {
  [N in keyof typeof SIGNAL as N extends `SIG${infer S}` ? S : never]: number;
};
export const SIGNAL_NAMES: string[] = [];
for (const [name, n] of Object.entries(SIGNAL)) {
  SIGNAL_NAMES[n] = name;
  (SIG as Record<string, number>)[name.slice(3)] = n;
}

const { SA_ONSTACK, SA_NODEFER, SA_RESETHAND } = SA;

/** An action: handler 0 is the default, 1 ignoring. */
export type SigAction = { handler: number; flags: number; mask: bigint };
export type SigInfo = {
  signo: number;
  code: number;
  pid?: number;
  uid?: number;
  status?: number;
  addr?: number;
  /** A union sigval. */
  value?: bigint;
  /** Called when it's taken off the pending ones. */
  taken?: () => void;
  /** It was run by a handler (deliver says so). */
  handled?: boolean;
  /** x86-64: the exception that raised it (its vector), and its error code. */
  trap?: number;
  error?: number;
};

export function defaultAction(
  sig: number,
): "terminate" | "core" | "stop" | "continue" | "ignore" {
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

// The frame: the siginfo_t, then the ucontext_t, at whose end the mcontext_t is: the
// registers as they are in the context, then those of the FPU. On x86-64 those
// are an XSAVE area, as big as the CPU's state is, above the rest, 64-byte
// aligned, where __fpregs says (and __fpsize how big it is); after that, the
// exception there was, and the segments.
const UC = SIGINFO.size;
const REGS = UC + UCONTEXT.size;
const MC = MCONTEXT.x86_64;
const FRAME = REGS + MCONTEXT[__JSOS_USER_ARCH__ as keyof typeof MCONTEXT].size;
const FPREGS = REGS + MC.offset("__fpregs");
const FPSIZE = REGS + MC.offset("__fpsize");
const TRAPNO = REGS + MC.offset("__trapno");
const ERR = REGS + MC.offset("__err");
/** CS, SS, DS, ES, FS and GS, 8 bytes each; FS's and GS's bases after them. */
const SELECTORS = REGS + MC.offset("__cs");
const BASES = REGS + MC.offset("__fsbase");
/** Code and stack segments (abi.ts's GDT_SEL), which a context's 0 is. */
const USER_CS = 0x4b;
const USER_SS = 0x53;

/** The most a signal's frame takes, with FPU state of so many bytes (AT_MINSIGSTKSZ). */
export function signalStackBytes(fpBytes: number): number {
  return __JSOS_USER_ARCH__ === "x86_64"
    ? FRAME + 15 + fpBytes + 63
    : FRAME + 15;
}

/** What an exception of the architecture's is to a program. */
export function signalOf(cpu: Cpu): SigInfo {
  const { code, pc: addr, address } = cpu;
  if (__JSOS_USER_ARCH__ === "x86_64") {
    const trap = { trap: code, error: cpu.error };
    switch (code) {
      case 0:
        return { signo: SIG.FPE, code: SI_CODES.FPE_INTDIV, addr, ...trap };
      case 1:
        return { signo: SIG.TRAP, code: SI_CODES.TRAP_TRACE, addr, ...trap };
      case 3:
        return { signo: SIG.TRAP, code: SI_CODES.TRAP_BRKPT, addr, ...trap };
      case 6:
        return { signo: SIG.ILL, code: SI_CODES.ILL_ILLOPC, addr, ...trap };
      case 16:
      case 19:
        return { signo: SIG.FPE, code: SI_CODES.FPE_FLTINV, addr, ...trap };
      case 17:
        return { signo: SIG.BUS, code: SI_CODES.BUS_ADRALN, addr, ...trap };
    }
    return { signo: SIG.SEGV, code: SI_CODES.SEGV_MAPERR, ...trap };
  }
  switch (code) {
    case 0x20:
    case 0x24:
      // (The memory, or an exclusive access, failed.)
      return { signo: SIG.BUS, code: SI_CODES.BUS_ADRALN, addr: address };
    case 0x22:
    case 0x26:
      return { signo: SIG.BUS, code: SI_CODES.BUS_ADRALN, addr };
    case 0x2c:
      return { signo: SIG.FPE, code: SI_CODES.FPE_FLTINV, addr };
    case 0x30:
    case 0x3c:
      return { signo: SIG.TRAP, code: SI_CODES.TRAP_BRKPT, addr };
    case 0x32:
      return { signo: SIG.TRAP, code: SI_CODES.TRAP_TRACE, addr };
  }
  return { signo: SIG.ILL, code: SI_CODES.ILL_ILLOPC, addr };
}

export function siginfoBytes(info: SigInfo): Uint8Array {
  return SIGINFO.encode({
    si_signo: info.signo,
    si_code: info.code,
    si_pid: info.pid ?? 0,
    si_uid: info.uid ?? 0,
    si_status: info.status ?? 0,
    si_addr: info.addr ?? 0,
    si_value: info.value ?? 0,
  });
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
          const guarded = t.kernel
            .group(p.pgid)
            .some(
              (m) =>
                m.status === null &&
                m.parent !== null &&
                m.parent.pgid !== p.pgid &&
                m.parent.session === m.session,
            );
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

export function onAltStack(t: Thread, sp: number): boolean {
  const s = t.altStack;
  return s !== null && sp > s.sp && sp <= s.sp + s.size;
}

/** What sigaltstack says of a thread. */
export function altStackBytes(t: Thread): Uint8Array {
  const s = t.altStack;
  return s === null
    ? STACK.encode({ ss_flags: SS.SS_DISABLE })
    : STACK.encode({
        ss_sp: s.sp,
        ss_size: s.size,
        ss_flags: onAltStack(t, t.cpu.sp) ? SS.SS_ONSTACK : 0,
      });
}

function pushFrame(
  t: Thread,
  info: SigInfo,
  handler: number,
  flags: number,
): boolean {
  const { cpu } = t;
  const alt = t.altStack;
  let sp = cpu.sp - RED_ZONE;
  let floor = 0;
  if (alt !== null && onAltStack(t, cpu.sp)) floor = alt.sp;
  else if (flags & SA_ONSTACK && alt !== null) {
    sp = alt.sp + alt.size;
    floor = alt.sp;
  }
  const fpAt =
    __JSOS_USER_ARCH__ === "x86_64"
      ? Math.floor((sp - cpu.fp.length) / 64) * 64
      : 0;
  const at =
    Math.floor(((__JSOS_USER_ARCH__ === "x86_64" ? fpAt : sp) - FRAME) / 16) *
    16;
  // (Nor below the alternate stack, which it doesn't fit.)
  if (at < floor || t.proc.signalEntry === 0) return false;
  const mask = t.savedMask ?? t.mask;
  t.savedMask = null;
  const b = new Uint8Array(
    __JSOS_USER_ARCH__ === "x86_64" ? fpAt + cpu.fp.length - at : FRAME,
  );
  b.set(siginfoBytes(info));
  b.set(UCONTEXT.encode({ uc_sigmask: mask, uc_stack: altStackBytes(t) }), UC);
  b.set(cpu.registers(), REGS);
  if (__JSOS_USER_ARCH__ === "x86_64") {
    const d = new DataView(b.buffer);
    d.setUint32(FPREGS, fpAt % 4294967296, true);
    d.setUint32(FPREGS + 4, Math.floor(fpAt / 4294967296), true);
    d.setUint32(FPSIZE, cpu.fp.length, true);
    d.setInt32(TRAPNO, info.trap ?? -1, true);
    d.setInt32(TRAPNO + 4, info.trap === undefined ? -1 : 0, true);
    d.setUint32(ERR, info.error ?? 0, true);
    const sel = cpu.segments;
    d.setUint16(SELECTORS, sel[0] || USER_CS, true);
    d.setUint16(SELECTORS + 8, sel[1] || USER_SS, true);
    for (let i = 2; i < 6; i++) d.setUint16(SELECTORS + 8 * i, sel[i], true);
    b.set(cpu.bases, BASES);
    b.set(cpu.fp, fpAt - at);
  } else b.set(cpu.fp, REGS + 8 * REGISTERS);
  if (!t.proc.space.write(at, b)) return false;
  // (x86-64: in its 64-bit code, FS's base the thread pointer; GS is as it was.)
  if (__JSOS_USER_ARCH__ === "x86_64") cpu.enterHandler();
  cpu.flags = 0;
  cpu.sp = at;
  cpu.setArgument(0, info.signo);
  cpu.setArgument(1, at);
  cpu.setArgument(2, at + UC);
  cpu.setArgument(3, handler);
  cpu.pc = t.proc.signalEntry;
  return true;
}

/**
 * signal_return: goes on as a ucontext_t says. False if it can't be read, or
 * (x86-64) its FPU state isn't the size this CPU's is; with no __fpregs, the
 * FPU and the vectors are as a program starts.
 */
export function signalReturn(t: Thread, at: number): boolean {
  const { cpu } = t;
  const b = new Uint8Array(FRAME - UC);
  const read = (from: number, into: Uint8Array): boolean => {
    if (t.proc.space.read(from, into)) return true;
    t.kernel.nodes.orWait();
    return false;
  };
  if (!read(at, b)) return false;
  const regs = REGS - UC;
  let fp: Uint8Array | null;
  if (__JSOS_USER_ARCH__ === "x86_64") {
    const mc = b.subarray(regs);
    const where = MC.get(mc, "__fpregs");
    if (where === 0) fp = null;
    else {
      if (MC.get(mc, "__fpsize") !== cpu.fp.length) return false;
      fp = new Uint8Array(cpu.fp.length);
      if (!read(where, fp)) return false;
    }
  } else {
    const from = regs + 8 * REGISTERS;
    fp = b.subarray(from, from + cpu.fp.length);
  }
  cpu.restore(b.subarray(regs, regs + 8 * REGISTERS), fp);
  if (__JSOS_USER_ARCH__ === "x86_64") {
    const d = new DataView(b.buffer, b.byteOffset);
    const sel = SELECTORS - UC;
    cpu.restoreSegments(
      [0, 1, 2, 3, 4, 5].map((i) => d.getUint16(sel + 8 * i, true)),
      b.subarray(BASES - UC, BASES - UC + 16),
    );
  }
  t.mask = UCONTEXT.set(b, "uc_sigmask") & ~UNBLOCKABLE;
  return true;
}

const bit = (sig: number): bigint => 1n << BigInt(sig - 1);
/** SIGKILL and SIGSTOP. */
export const UNBLOCKABLE = bit(SIGNAL.SIGKILL) | bit(SIGNAL.SIGSTOP);
