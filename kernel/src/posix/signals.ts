// Signals: what they do by default, and running handlers. A handler is
// entered by way of the process's signal entry, an address its libc gave the
// kernel (call signal_entry), as a function of the signal, its siginfo_t, the
// ucontext_t of what it interrupts and the handler. It's on the entry to call
// that, and then signal_return with the ucontext_t.
import { FP_BYTES, REGISTERS, RED_ZONE } from "./cpu";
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
// registers as they are in the context, then those of the FPU.
const UC = SIGINFO.size;
const REGS = UC + UCONTEXT.size;
const FRAME = REGS + MCONTEXT[__JSOS_ARCH__ as keyof typeof MCONTEXT].size;

/** What an exception of the architecture's is to a program. */
export function signalOf(cpu: Cpu): SigInfo {
  const { code, pc: addr, address } = cpu;
  if (__JSOS_ARCH__ === "x86_64") {
    switch (code) {
      case 0:
        return { signo: SIG.FPE, code: SI_CODES.FPE_INTDIV, addr };
      case 1:
        return { signo: SIG.TRAP, code: SI_CODES.TRAP_TRACE, addr };
      case 3:
        return { signo: SIG.TRAP, code: SI_CODES.TRAP_BRKPT, addr };
      case 6:
        return { signo: SIG.ILL, code: SI_CODES.ILL_ILLOPC, addr };
      case 16:
      case 19:
        return { signo: SIG.FPE, code: SI_CODES.FPE_FLTINV, addr };
      case 17:
        return { signo: SIG.BUS, code: SI_CODES.BUS_ADRALN, addr };
    }
    return { signo: SIG.SEGV, code: SI_CODES.SEGV_MAPERR };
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
  let sp = cpu.sp - RED_ZONE;
  if (flags & SA_ONSTACK && t.altStack !== null && !onAltStack(t, cpu.sp))
    sp = t.altStack.sp + t.altStack.size;
  const at = Math.floor((sp - FRAME) / 16) * 16;
  if (at < 0 || t.proc.signalEntry === 0) return false;
  const mask = t.savedMask ?? t.mask;
  t.savedMask = null;
  const b = new Uint8Array(FRAME);
  b.set(siginfoBytes(info));
  b.set(UCONTEXT.encode({ uc_sigmask: mask, uc_stack: altStackBytes(t) }), UC);
  b.set(cpu.registers(), REGS);
  b.set(cpu.fp, REGS + 8 * REGISTERS);
  if (!t.proc.space.write(at, b)) return false;
  cpu.flags = 0;
  cpu.sp = at;
  cpu.setArgument(0, info.signo);
  cpu.setArgument(1, at);
  cpu.setArgument(2, at + UC);
  cpu.setArgument(3, handler);
  cpu.pc = t.proc.signalEntry;
  return true;
}

/** signal_return: goes on as a ucontext_t says. False if it can't be read. */
export function signalReturn(t: Thread, at: number): boolean {
  const b = new Uint8Array(FRAME - UC);
  if (!t.proc.space.read(at, b)) {
    t.kernel.nodes.orWait();
    return false;
  }
  const regs = REGS - UC;
  const fp = regs + 8 * REGISTERS;
  t.cpu.restore(b.subarray(regs, fp), b.subarray(fp, fp + FP_BYTES));
  t.mask = UCONTEXT.set(b, "uc_sigmask") & ~UNBLOCKABLE;
  return true;
}

const bit = (sig: number): bigint => 1n << BigInt(sig - 1);
/** SIGKILL and SIGSTOP. */
export const UNBLOCKABLE = bit(SIGNAL.SIGKILL) | bit(SIGNAL.SIGSTOP);
