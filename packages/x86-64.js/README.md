# x86-64.js

An x86-64 CPU, in TypeScript, for running programs' user mode code: an
interpreter, and a compiler of what runs often to JavaScript. It depends on
nothing: no packages, no Node.js, no DOM, no WebAssembly.

It's the CPU alone. There's no machine around it: what addresses mean, what a
system call does and which programs there are is yours, as a kernel's is. It
was written for TypeScriptOS, whose programs (glibc, Bash, Python, GCC) it
runs as they are, but knows nothing of it.

## Use

```ts
import { createX86, Exit, PAGE } from "x86-64.js";

const memory = new ArrayBuffer(64 * PAGE);
const pages = new Map([[0x400, 1 * PAGE]]); // address / PAGE -> where in memory

const cpu = createX86({
  memory,
  // `access` is 1 to read, 2 to write, 4 to run; -1: it can't be reached so.
  translate: (page, access) => pages.get(page) ?? -1,
});

// mov eax, 42; syscall
new Uint8Array(memory).set([0xb8, 42, 0, 0, 0, 0x0f, 0x05], 1 * PAGE);
cpu.pc = 0x400000;
const why = cpu.run(() => false); // until something stops it, or this says so
if (why === Exit.Call) {
  console.log(cpu.registers[0]); // 42: rax's lower half
  cpu.pc += 2; // it's still at the syscall
}
```

- `run` gives back why it stopped: `Interrupted` (what it was given said so),
  `Call` (`syscall` or `sysenter`), `Fault` (`address` and `code` say what
  couldn't be reached) or `Exception` (`code` is its vector).
- `registers` are rax, rcx, rdx, rbx, rsp, rbp, rsi, rdi, r8 to r15 and rip,
  two 32-bit words each; `pc`, `flags`, `fsBase` and `gsBase` are numbers.
- `saveFp` and `restoreFp` have the rest as FXSAVE does (512 bytes), or XSAVE
  (832, with AVX's upper halves).
- `flush(page)` and `flushAll()` say that `translate` would say otherwise now;
  `wrote(offset)` that somebody else than the CPU wrote to a page of the
  memory that may be run.

### Pages that come later

Not all of a program has to be there. Where `translate` says -1, `run` stops
with a `Fault`, `address` says where, and nothing of the instruction was done:
fetch what belongs there, let `translate` say where it is, and call `run`
again. `test/tsos.js` does that with files of a server's (`--from`, see
`piecemeal.js`).

## What there is

x86-64-v3: the integer instructions, the x87, SSE to SSE4.2, AVX, AVX2, FMA,
F16C, BMI1 and BMI2, POPCNT, LZCNT, MOVBE, CMPXCHG16B, XSAVE; and CPUID says
so. Its vendor is `GenuineIntel` unless you say (glibc takes a CPU of a vendor
it doesn't know for less than it is), its name `x86-64.js`.

`npm test` does each instruction, in random forms on random operands, here and
on the CPU it runs on, and compares everything they leave; then random
sequences of them, and a program. On anything but x86-64 Linux with AVX2 and a
C compiler those are skipped.

## What there isn't

- MMX's own instructions, though CPUID says they're there (glibc wants that).
- AVX-512, AES, SHA, PCLMULQDQ: CPUID says they aren't there.
- 32-bit code, segments but for FS's and GS's bases, anything of ring 0.
- Rounding of SSE's and AVX's arithmetic any other way than to the nearest
  (conversions to integers round as MXCSR says), and MXCSR's flags but for the
  invalid operation's and the division by zero's.
- The x87's flags for what's inexact, denormal or too small; its sines and the
  like are a double's. `rcpps` and `rsqrtps` are nearer than a CPU's.
- Flags as they'd be at a fault, where the next instructions would have
  written over them: compiled code doesn't keep those.
- Code that changes itself is noticed when it goes on somewhere else, not at
  the next instruction.
- Only code and data below 4 GiB are fast. Addresses above work, interpreted.

## License

MIT
