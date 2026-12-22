# x86-64.js: why it's slow

An audit of `packages/x86-64.js` at commit b8b2d20, 22 December 2026. The JIT's
source wasn't changed; experiments ran on scratch copies.

Each claim is labelled: **[M]** measured, **[C]** seen in code, **[E]** estimated.
Line numbers without a file are in `packages/x86-64.js/src/translate.ts`.
WebAssembly is left out, as asked and as `DESIGN.md` has it.

## 1. Summary

1. Hot loops are fast (1 to 5 times native's time), but real programs aren't
   loops: Bash and Python hop between hundreds of small compiled regions, about
   50 guest instructions at a time, and run 30 to 50 times slower than native
   even once warm. **[M]**
2. Warming up takes about 3.5 s: code is interpreted 3000 times (at 50 to 74
   MIPS) before it's compiled, and V8 then takes seconds more to optimize what
   was made. **[M]**
3. Regions of up to 50,000 characters of source are too big for V8: in `sort`
   they're optimized and thrown away over and over, and a cap of 15,000 makes it
   3 times faster. **[M]**
4. SSE/AVX registers live in memory, each access looks its page up again, and
   the x87 and some 64-bit instructions go through BigInt or the interpreter.
   **[M]**
5. Tuning the other constants (threshold, region size, when to recompile) gains
   nothing: what's left is structural. **[M]**

## 2. How it works today

`find packages -name x86-64.js` gives one match, and it's a directory: the
package. The JIT's source is `src/*.ts`; `dist/` is `tsc`'s output (ignored by
git, and identical to a fresh build).

| Question | Answer [C] |
|---|---|
| Scope | User mode only. The host gives page translation and system calls. |
| Tiers | Interpreter (`interpret.ts:2546`), then JavaScript made with `new Function` (:778) |
| Compiled after | 3000 arrivals at an address (`cpu.ts:83`, `cpu.ts:241`) |
| Unit | A region: blocks reached by jumps, calls and known returns, over at most 12 pages; 40 instructions at first, 400 when remade (:115), 50,000 characters (:122) |
| Registers | Two int32 halves each, in JS locals; upper halves known to be 0 or the sign aren't kept |
| Flags | Lazy: what they came of, with liveness over the region |
| Vectors | Words of the state array `S`; doubles and floats also have names |
| Memory | Flat page maps (`R`, `W`: 2^20 entries each) and typed arrays, inlined |
| Dispatch | `enter` (:419): a direct-mapped table of 16,384 entries, then a call |

From decoding to running:

1. `cpu.run` finds the page and, without a region there, calls `walk`, which
   decodes each instruction once and keeps it (`cpu.ts:119`).
2. `walk` counts arrivals at jump targets. Past the threshold, `compile` (:748)
   runs `explore`, `arrange`, `liveness` and `generate`, then `new Function`.
3. `practise` (:819) runs each of the region's ends 4 times to give V8 feedback.
4. `enter` runs it. The region loads registers from `S`, runs, stores what it
   changed and the next PC, and returns; `enter` looks up the next region.
5. What compiled code can't do (a page the maps haven't, an unaligned access)
   leaves the region at that instruction, for the interpreter.

The web's caller is `kernel/platform/web/machine.ts`, which walks the kernel's
page tables in `translate` and calls `cpu.run`.

## 3. Measurements

### Setup

Ryzen 5 5600 (6 cores), Linux 7.3.3, Node 26.13.1, GCC 16.2.1. Processes were
pinned to cores of their own, up to four at a time, on a desktop in use.

- **Kernels** (`kernels.c`): `gcc -O2 -fno-tree-vectorize -march=x86-64 -static`,
  8 repetitions; the median of the last 4.
- **Programs**: the package's `test/program.c` at its big sizes.
- **Userland**: the ports' Bash, Python, awk and so on, by `test/tsos.js`.
- Guest instructions are counted by a scratch copy with counters. It agreed with
  `perf stat` on the native binary (59.3 M against 59.2 M a repetition).

### Kernels [M]

| Kernel | JIT ms | Native ms | Ratio | Guest MIPS |
|---|---:|---:|---:|---:|
| int32loop | 20.2 | 20.5 | 1.0x | 8893 |
| indirect (calls by pointer) | 19.8 | 17.4 | 1.1x | 1701 |
| mul64 | 19.8 | 9.3 | 2.1x | 3543 |
| branches | 73.9 | 33.3 | 2.2x | 2706 |
| repmovs | 4.8 | 1.8 | 2.7x | n/a |
| memread | 30.0 | 9.0 | 3.3x | 3275 |
| fp (scalar doubles) | 167.0 | 37.2 | 4.5x | 719 |
| arith64 | 71.1 | 15.4 | 4.6x | 2111 |
| calls (fib) | 27.6 | 4.9 | 5.6x | 2148 |
| memloop | 38.4 | 5.0 | 7.7x | 2388 |
| mulhi (64x64 to 128) | 35.2 | 3.2 | 11x | 569 |
| matmul | 12.5 | 1.0 | 13x | 1203 |
| unaligned loads | 4.7 | 0.3 | 14x | 1274 |
| formats (snprintf) | 57 to 120 | 2.4 | 24 to 51x | 350 to 740 |
| div64, dividend above 2^53 | 117.8 | 1.1 | 110x | 31 |
| strings (glibc's AVX2) | 215 to 235 | 1.8 | 119 to 129x | 172 |
| x87 | 120.3 | 0.18 | 656x | 4 |

`formats` has two levels, 57 and 120 ms, depending on the run and the
repetition: V8 doesn't always settle.

### Programs [M]

Whole processes, Node's start (about 0.1 to 0.2 s) included.

| Program | JIT | Native | Ratio |
|---|---:|---:|---:|
| sieve | 0.43 s | 0.035 s | 12x |
| sha | 1.21 s | 0.165 s | 7x |
| bodies | 0.94 s | 0.062 s | 15x |
| sort | 3.76 s | 0.094 s | 40x |
| words | 2.29 s | 0.072 s | 32x |
| calls | 0.73 s | 0.028 s | 26x |
| machine | 1.52 s | 0.301 s | 5x |
| odds | 4.09 s | 0.029 s | 141x |
| Bash, 300,000 rounds of `((x+=i*3))` | 17.0 s | 0.28 s | 62x |
| Python, 3 M rounds of arithmetic | 11.3 s | 0.26 s | 43x |
| Python, `print(1)` | 2.4 s | 0.01 s | n/a |
| awk, 300,000 rounds | 2.8 s | 0.05 s | 60x |

Native's Bash, Python and awk are this machine's own, not the ports' builds. They
execute about as many instructions (842 M against 1036 M for 60,000 Bash rounds),
so the ratios are fair, but not exact.

Through the real POSIX kernel (`kernel/tests/userland.mjs`, the web's path), 60,000
Bash rounds take 6.8 s, against 6.4 s here. SharedArrayBuffer memory, which the
web uses, costs nothing measurable.

### Warm-up and steady state [M]

By the difference between a short run and a long one:

| | Bash loop | Python loop |
|---|---:|---:|
| Warm-up | about 3.7 s | about 3.5 s |
| Steady, a round | 44 us (native 0.9) | 2.6 us (native 0.09) |
| Guest instructions a round | 17,400 | 1,570 |
| Steady guest MIPS | about 390 | about 600 |
| Dispatches a round | 397 | 28 |
| Guest instructions a dispatch | 44 | 57 |
| Time a dispatch, all in | about 110 ns | about 94 ns |

### Where the time goes [M]

Main thread, steady state (`perf`, cycles):

| | Bash | Python |
|---|---:|---:|
| Generated code | 53.5% | 68.1% |
| `enter` | 26.2% | 14.9% |
| V8's call builtins (calling the region) | 9.7% | 4.9% |
| Other builtins (inline caches, baseline) | 3.3% | 5.3% |
| `run`, `walk`, interpreter, compiler | 4.3% | 4.2% |
| V8's C++ | 3.0% | 2.7% |

V8's compiler threads use another quarter or so of the process's instructions in
Bash. They're on other cores.

Whole runs, warm-up included (`--cpu-prof`):

| | Bash, 60,000 | Python start | Python, 1 M | awk, 200,000 |
|---|---:|---:|---:|---:|
| Total | 6.4 s | 2.5 s | 6.1 s | 2.2 s |
| Generated code | 41.6% | 15.3% | 40.5% | 23.7% |
| Dispatch (`enter`, `fits`, `run`) | 32.3% | 19.8% | 23.5% | 14.5% |
| Interpreter (`walk`) | 10.1% | 40.2% | 17.8% | 16.7% |
| Interpreter called by compiled code | 0.6% | 0.4% | 1.4% | 26.3% |
| Left to the interpreter | 0.6% | 2.1% | 0.9% | 1.8% |
| Helpers (memory, flags, SSE) | 3.4% | 0.9% | 0.6% | 1.6% |
| Explore, arrange, generate | 3.6% | 5.6% | 3.8% | 5.4% |
| `new Function` | 2.9% | 5.5% | 4.2% | 2.7% |
| Decoding | 0.7% | 2.8% | 1.0% | 1.3% |
| GC | 1.4% | 3.6% | 2.2% | 3.0% |

### Counts [M]

| | Bash, 60,000 | Python start | Python, 300,000 | awk, 100,000 |
|---|---:|---:|---:|---:|
| Guest instructions, compiled | 1021 M | 31 M | 499 M | 138 M |
| Guest instructions, interpreted | 14 M (1.4%) | 25 M (45%) | 29 M (5.5%) | 6 M (4.4%) |
| Regions compiled | 424 | 348 | 476 | 120 |
| Entry points | 385 | 334 | 442 | 111 |
| Region runs (dispatches) | 35.6 M | 1.3 M | 19.3 M | 4.4 M |
| Table lookups that hit | 97% | 52% | 96% | 96% |
| Regions killed by writes to code | 0 | 0 | 0 | 0 |

How regions are left:

| | Bash | Python | words | sort |
|---|---:|---:|---:|---:|
| `ret` to a caller that isn't in the region | 51% | 46% | 55% | 38% |
| Conditional jump to what was left out | 34% | 32% | 27% | 47% |
| Computed jump | 2% | 11% | 10% | 6% |
| Direct call | 9% | 6% | 3% | 0% |
| Words loaded, registers stored, each time | 10, 6 | 11, 7 | 13, 8 | 17, 9 |

### Experiments on scratch copies [M]

Wall time of whole programs in ms, one run each:

| Change | bash 100k | py 1M | python start | sort | words | awk |
|---|---:|---:|---:|---:|---:|---:|
| None (two runs) | 8486, 8250 | 6353, 6065 | 2630, 2577 | 3773, 3661 | 2182, 2246 | 2116, 2201 |
| Threshold 1000 | 8365 | 6983 | 3116 | 4470 | 2106 | 2168 |
| Threshold 300 | 8280 | 8284 | 4194 | 4259 | 2005 | 2251 |
| First regions of 200 | 8070 | 6856 | 3199 | 4714 | 2239 | 2370 |
| First regions of 400 | 8177 | 6829 | 3395 | 4642 | 2394 | 2473 |
| Remade after 20,000 entries, not 200,000 | 9045 | 6320 | 2620 | 4954 | 2134 | 2358 |
| `practise` 30 times, not 4 | 8412 | 6410 | 2760 | 3852 | 2205 | 2165 |
| **`LONG` 15,000, not 50,000** | 8548 | 6399 | 2706 | **1489** | 2467 | 2233 |
| Leaner `enter` (one table, no boxed counter) | 7994 | 5991 | 2427 | 3623 | 2287 | 2166 |
| Unaligned vectors expected from the start | 8104 | 6167 | 2435 | 3204 | 2148 | 2135 |

One run differs from the next by about 5%, and `sort` by more, so only `LONG`'s
effect on `sort` stands out. It was run again, four times for each value (ms, the
work alone, sorted):

| `LONG` | sort | words |
|---|---|---|
| 50,000 (now) | 3893 to 4111; later 4177 to 4388 | 2080 to 2116; later 2222 to 2308 |
| 35,000 | 2440 to 2677 | 2433 to 2730 |
| 25,000 | 1954 to 2078 | 2419 to 2589 |
| 20,000 | 1743 to 1922 | 2338 to 2488 |
| 15,000 | 1348 to 1369 | 2467 (one run, whole program) |
| 8,000 | 1196 to 1211 | 2472 to 2585 |
| 4,000 | 1335 to 1347 | not run |

At 15,000, `machine`, `bodies` and `sieve` were the same or faster (`sieve` by 12%);
at 8,000 `sha` was the same.

## 4. Top bottlenecks

### 4.1 Control hops between small regions

**Evidence.** Bash runs 44 guest instructions a dispatch, Python 57 **[M]**.
`enter` (:419) and the call into the region take 36% of Bash's cycles and 20% of
Python's **[M]**. Half of the exits are returns to a caller that isn't in the region,
a third are conditional jumps to what was left out **[M]**.

**Why it's slow.**

- Each hop stores registers, returns, looks the next region up, calls it through a
  V8 builtin (the target always changes) and loads registers again (:3344, :3339)
  **[C]**.
- It's mostly cache misses. In a test with one-block regions and few of them, a
  hop costs 8 ns; in Bash, `enter` and the call alone take about 40 ns **[M]**. Samples
  in `enter` gather at its first look at the `Region`, at `region.left` and at `tags`
  **[M]**. Bash's process has 16 L1 data misses a dispatch **[M]**.
- `region.left` is a boxed double, as `ENTERED` (:93) has `Infinity` in it **[M]**.

A leaner `enter` gained 0 to 6%, and bigger first regions nothing **[M]**. So it's
the number of hops that has to fall, by growing regions where control really goes.

**Fix.**

1. Count exits, and once one is hot, make the region again with its target in it,
   first of all the caller's side of a hot `ret`.
2. For calls that stay outside, call the callee's region from the caller's as a
   JavaScript function, and go on if it came back to the right place.

```js
// Now: a call and its return are two trips through enter()
S[8]=a4; /* … every changed register … */ S[32]=callee; return false;   // enter() → callee
S[0]=a0; /* … */ S[32]=t16; return false;                               // enter() → caller

// Proposed: the caller goes on by itself
S[8]=a4; /* what changed */
if (L3.dead || L3.run(b3, 0) || S[32] !== back) return leave();
a0=S[0]; a4=S[8]; /* what's read after the call */
```

**Expected gain [E]:** 1.3 to 1.8 times on Bash's steady state, 1.2 to 1.5 on
Python's. Avoiding two thirds of 36% is 1.3 times by itself; the rest would be
from register traffic. **Effort:** L. **Risks:** fuel and signals (a nested region
that runs out has to unwind to `run`), deep recursion on the JS stack, `longjmp`,
regions that die while they're on the stack, and a slower second look at typed
arrays after calls, which commit 25421b9 found.

### 4.2 Warm-up

**Evidence.** About 3.5 s before the speed is steady **[M]**. In `python3 -c
'print(1)'`, 45% of the instructions are interpreted, which takes 40% of the time
**[M]**. The interpreter does 50 to 74 MIPS **[M]**. In Bash, optimized code takes
0% of the main thread's time in the first 1.5 s, 18% after 2.2 s and 40% only after
3.8 s **[M]**.

**Why it's slow.** Each entry point is interpreted 3000 times, about 13 instructions
each time (`cpu.ts:83`): 385 of them come to the 14 M instructions that Bash
interprets. Then every region goes through V8's own four tiers. A lower threshold
makes Python's start worse (2.6 s to 4.2 s at 300), as more code is compiled that
doesn't pay **[M]**.

**Fix.** Remember what was hot. A region's source is relative to its page and
depends on the page's bytes and on the jumps that were seen **[C]**, so the host
could keep it, by a hash of the pages, and give it back when the program is run
again:

```js
// Now: every start of Bash
walk() x3000 → explore → generate → new Function → practise
// Proposed: from the second start on
hash(page) → stored source → new Function → practise
```

**Expected gain [E]:** 1.3 to 1.8 times on programs' second start (most of `walk`,
half of the compiler); nothing on the first. **Effort:** M. **Risks:** source from a
store is run as code, so it has to be as trusted as the page itself; the key must
cover every page and jump target the region counts on. Where it would be kept needs a
decision.

### 4.3 Regions too big for V8 to settle on

**Evidence.** In `sort`, 64% of the main thread's cycles are outside optimized code:
34% in V8's builtins, 23% in Maglev's, 7% in Sparkplug's **[M]**. It has 142 deopts
in 18 regions, for "insufficient type feedback" **[M]**. One region alone has 63, most
of them at the same place, bytecode offset 44543 of 45216, which is `if(m&1)` in the
exit to the interpreter **[M]**. Bash (33) and Python (66) deopt mostly once a
region **[M]**.

**Why it's slow.** The first time any cold path runs, V8 throws the whole function
away, and one of 45 KB of bytecode takes 20 to 30 ms to optimize again **[M]**.
`LONG` (:122) keeps regions just below V8's limit of 60 KB, where each is at its most
expensive **[C]**. The deopts at one place repeat as V8 keeps code it entered in
the middle of a loop when the deopt is outside of that loop **[E]**. `practise` (:819) is
meant to prevent this, but more rounds don't help **[M]**; why isn't known (section 9).

**Fix.** One constant:

```ts
const LONG = 50000; // now
const LONG = 15000; // proposed
```

**Expected gain [M]:** `sort` 3 times faster. **Cost [M]:** `words` 10 to 17% slower,
as it hops more. 4.1's work should win that back **[E]**. **Effort:** S.
**Risks:** none to correctness.

### 4.4 The x87 is BigInt

**Evidence.** The `x87` kernel is 656 times slower than native: about 2 us a round of
one multiplication, one division and one addition **[M]**. In awk, a quarter of the time
is instructions called from compiled code, six in seven of them the x87's (`fprem`, for
`%`) and the rest `sahf` **[M]**.

**Why it's slow.** Every significand is a BigInt in an object of its own (`x87.ts:14`),
so each operation allocates several times. Compiled code has no x87 instructions of its
own, so each is a `perform` (:1088): registers stored, a call, all registers loaded
again **[C]**.

**Fix.** Keep a register as a double while it's one exactly, and BigInt only for the
rest:

```ts
// Now
stack[r] = { se, m: 0x8000000000000000n };
// Proposed: a value is a double, or (rarely) a Float80
if (isDouble(a) && isDouble(b)) r = a % b;   // fprem: exact in doubles
const s = a + b, e = twoSumError(a, b, s);   // fadd: if e is 0, s is exact
```

**Expected gain [E]:** 5 to 20 times where values are doubles (awk's `%`, most of
`printf`), so 1.2 to 1.35 times on awk; little on true `long double` arithmetic.
**Effort:** M. **Risks:** precision control, denormals, NaNs' bits, signed zeros. The
package's comparison with the real CPU covers these.

### 4.5 Vector registers live in memory

**Evidence.** The `fp` loop written with locals is 3.8 times faster (43.6 ms against
11.6), with the same registers at the end **[M]**. `memchr`'s AVX2 loop is 2.3 times
faster (7.1 against 3.1 ms) **[M]**.

**Why it's slow.** `movapd` copies four words of `S` (:1623), every result is stored
even if it's written over at once, and each operation has its own NaN exit (:1693). A
`vpcmpeqb` is worked out in full, a word at a time (:1836), and `vpmovmskb` makes 32
bits of it (:2308) when the program only asks whether there are any **[C]**.

**Fix.** Give xmm registers locals, as general ones have, and store them when the
region is left. Fuse `pcmpeqb`, `pmovmskb` and `test`. Section 6 has the code.

**Expected gain:** 2 to 4 times on loops of doubles **[M]** for those two by hand;
1.5 to 2 times on string functions **[E]**. **Effort:** M. **Risks:** NaNs' bits, and
exits that have to store what's only in locals.

### 4.6 Every access looks its page up

**Evidence.** A 64-bit load is about 13 machine instructions **[M]**. Doing
`memloop`'s lookups once a page makes it 4.3 times faster (10.0 against 2.3 ms),
with the same registers **[M]**.

**Why it's slow.** `located` (:1190) and `sure` (:1084) are said for each access, even
of the same element or stack frame **[C]**. V8 also checks the bounds of `R`, which
`>>>12` can't exceed, and of `I` twice for 8 bytes **[M]**.

**Fix.** One check for accesses from the same register that are close together
(stack frames, structures); later, one a page in loops.

```js
// Now, for each of [rsp+8], [rsp+16], [rsp+24]:
const t5=R[t4>>>12]|t4&4095; if(!((t5&-2147483641|h)===0)){…}
// Proposed:
const u=R[a4>>>12]|a4&4095; if(!((u&-2147483641|h4)===0&&(a4&4095)<=4064)){…}
const t6=I[(u>>2)+2], t8=I[(u>>2)+4], t10=I[(u>>2)+6];
```

**Expected gain [E]:** 1.1 to 1.3 times on ordinary code, 2 to 4 on simple loops.
**Effort:** M for the first, L for loops. **Risks:** frames across two pages need the old
way as well, and a fault has to be at the right instruction.

### 4.7 Integer instructions that go to the interpreter

**Evidence and cause.**

- 64-bit shifts by CL whose flags may be read (:2956): about 30 ns each **[M]**.
  `reads` (:202) says every shift by CL reads all flags, as a count of 0 leaves them,
  so the first of two in a row is always interpreted **[C]**. Python: 2 a round; `formats`:
  928,000 in 6 repetitions **[M]**.
- 64-bit division of more than 2^53 (:2914, then BigInt at `interpret.ts:496`): 110
  times slower than native **[M]**.
- `bt` with flags besides CF read later (:2607), and `shld` and `shrd` always (:2910):
  6 `bt` a round in Bash **[M]**.

**Fix.** Shift inline and work out flags only if the count isn't 0. Divide in two steps
of doubles:

```ts
// Now
const q = big(al, ah) / big(bl, bh);
// Proposed, for divisors below 2^21
const qh = Math.floor(h / b);
const q = Math.floor(((h - qh * b) * 4294967296 + l) / b);
```

**Expected gain:** division 21 times faster (177 against 8 ms for a million; 100,000
random ones agreed) **[M]**; 1.05 to 1.15 times on `formats` and Python **[E]**.
**Effort:** S. **Risks:** flags, which the package's tests compare with the CPU.

### 4.8 Unaligned vector loads are learned one by one

**Evidence.** In `strings`, 242,000 of 308,000 entries end at an unaligned AVX load or
store **[M]**. Expecting them from the start takes 1.00 s of the first repetition to
0.74 to 0.79 s; the steady speed stays **[M]**.

**Why it's slow.** An instruction has to fail 30 times before its region is made
again (:95), which then waits for 300 more entries (:99) **[C]**.

**Fix.** Set `strays` to `SOME` when a vector load or store that needn't be aligned
is decoded (`cpu.ts:141`). **Effort:** S. **Risks:** none seen; the `strays` tests
already do every instruction so.

## 5. Checklist

| Item | Status | Evidence | Priority |
|---|---|---|---|
| **Tiering and dispatch** | | | |
| Compiled code cached and reused | Present | `cpu.ts:225`; 424 regions for 385 entries; not kept between runs | High (4.2) |
| Cold code interpreted, counters | Present | `cpu.ts:241` | None |
| Fast block lookup | Present | :403, :433; typed array, no strings | Low |
| Chaining; loops are JS loops | Partial | Loops :3285; regions go through `enter` | High (4.1) |
| Multi-block regions | Present | :508 | None |
| Inline caches for indirect jumps | Present | `switch` on seen targets, :3077 | None |
| Return prediction | Partial | Only to callers in the region, :620 | High (4.1) |
| Fuel once a back-edge | Present | :3264 | None |
| **Registers and flags** | | | |
| Registers in locals | Present for general ones | :3339, :3344 | None |
| The same for xmm and ymm | Partial | Names for doubles; words in `S`, :1515 | Medium (4.5) |
| 32-bit zero extension, partial registers | Present | :960 | None |
| Dead flags, lazy flags, fused jumps | Present | :714, :1271, :1303 | None |
| **64-bit integers** | | | |
| Representation | Int32 pairs | :940 | None |
| BigInt in hot paths | Partial | x87 (`x87.ts:14`), division (`interpret.ts:496`) | High for x87 |
| Narrowing to 32 bits | Present | `kinds`, :3131; an `add` loses it, section 6 | Low |
| **Memory** | | | |
| Typed arrays, inlined | Present | :1234 | None |
| Unaligned accesses | Partial | `DataView`, once learned, :1196 | Medium (4.8) |
| Software TLB | Present | Flat maps, `memory.ts:45` | None |
| Redundant checks merged | Missing | :1190 | Medium (4.6) |
| MMIO | Not applicable | User mode | None |
| Faults off the hot path | Present | :1077 | None |
| Bulk `rep movs`, `rep stos` | Present | `interpret.ts:749`, `:788` | None |
| **Compiler passes** | | | |
| IR | Missing | Strings straight from instructions, :911 | Medium |
| Copy propagation, constants | Partial | `keep` and `lower`, :914 | Low |
| Dead code, CSE | Partial | Left to V8, which can't drop stores to `S` | Medium |
| Loop-invariant code motion | Partial | V8's alone; not page checks | Medium |
| Redundant loads and stores | Missing | Seen in section 6 | Medium |
| **Speculation and correctness** | | | |
| Guards with fallback | Present | :1084, :449 | None |
| No repeated deopts | Partial | `sort`: 63 in one region | High (4.3) |
| Self-modifying code | Present | A write to a page of code once, `memory.ts:53`; no cost to other writes | None |
| State saved only where needed | Present | At exits, by mask, :1077 | None |
| **JS engine** | | | |
| Values stay int32 | Present | `|0`, `imul` throughout | None |
| Monomorphic call sites | Partial | `region.run` and `i.run` can't be | High (4.1) |
| No allocation in hot code | Partial | None in regions; x87, `xsave`, some SSE | Medium |
| No out-of-bounds reads | Present | None seen in deopts | None |
| Functions not too large | Partial | Below the limit, but too big: 4.3 | High |
| Batched `new Function`; no `eval` | Partial | One each; 3 to 6% of the time | Low |
| No leftover tracing | Present | None found | None |
| **Bigger options** | | | |
| Floating point as JS numbers | Present | :1699 | None |
| SIMD | Partial | A word at a time; JavaScript has none | Medium |
| WebAssembly | Not applicable | Excluded, by request and by `DESIGN.md` | None |

## 6. Generated code review

### `memloop`'s inner loop

```asm
mov ecx,[rax+4]
add edx,[rax]
add rax,4
xor ecx,edx
mov [rax-4],ecx
cmp rax,rsi
jne …
```

The real output, with notes:

```js
L0:for(;;){
const t0=a0;
const t1=h0;                                       // rax's upper half: always 0 here
const t2=t0+4|0;
const t3=R[t2>>>12]|t2&4095;                       // lookup 1
if(!((t3&-2147483645|t1)===0)){k=0;m=7;break X;}
const t4=I[t3>>2];
a1=t4;                                             // dead: a1 is set again below
const t5=R[t0>>>12]|t0&4095;                       // lookup 2, the element before
if(!((t5&-2147483645)===0)){k=1;m=7;break X;}
const t6=I[t5>>2];
const t7=a2;
const t8=t7+t6|0;
a2=t8;
const t9=t0+4|0;                                   // t2 again
const t10=(t9>>>0<t0>>>0?1:0)|0;                   // a carry that can't be: t2 was just reached
a0=t9;h0=t10;
const t11=t4^t8;
a1=t11;
const t12=t9+(-4)|0;                               // t0 again
const t13=W[t12>>>12]|t12&4095;                    // lookup 3, the same as 2
if(!((t13&-2147483645|t10)===0)){k=2;m=7;break X;}
I[t13>>2]=t11;
const t14=a6;
const t15=h6;
if(!(((t9^t14)|(0^t15))===0)){                     // 64 bits, for a 32-bit pointer
h0=0;h1=0;h2=0;                                    // upper halves, written every round
if((f-=5)<0){o=2880;break E7;}
continue L0;
}else{h0=0;h1=0;h2=0;o=2899;break E7;}
}
```

What it should be (hand-written, the same results, 4.3 times faster **[M]**):

```js
for(;;){
  const r=R[a0>>>12], w=W[a0>>>12], at=a0&4095;    // once a page
  if(((r|w)&-2147483648)!==0||r!==w||(at&3)!==0) return true;
  let u=(r|at)>>2;
  const n=Math.min((4096-at>>2)-1,(a6-a0)>>>2), e=u+n;
  for(;u<e;u++){ a2=a2+I[u]|0; a1=I[u+1]^a2; I[u]=a1; }
  a0=a0+4*n|0; f-=5*n;
  /* the element whose next one is on another page, then the ends */
}
```

### `fp`'s inner loop

The first third of the real output:

```js
const t0=D[32];const t1=D[42];
const t2=t0*t1;
if(!(t2===t2)){k=0;m=1;break X;}                   // an exit for each operation
D[32]=t2;                                          // dead: written again below
S[80]=S[68];S[81]=S[69];S[82]=S[70];S[83]=S[71];   // movapd, through memory
const t3=D[40];const t4=D[38];
const t5=t3*t4;
if(!(t5===t5)){k=1;m=1;break X;}
D[40]=t5;                                          // dead
const t6=t2+t5;
if(!(t6===t6)){k=2;m=1;break X;}
D[32]=t6;
```

What it should be (3.8 times faster **[M]**). A NaN goes through `+`, `-` and `*`, so
one question a round is enough, and the round is given up from its beginning:

```js
const x1=x*c1+y*c2, y1=y-x1*c2, w1=w+x1*y1;
if(!(w1===w1)) break X;                            // x, y and w are still the round's first
x=x1;y=y1;w=w1;
```

## 7. Roadmap

**Quick wins (S)**

1. `LONG` = 15,000 (4.3).
2. Unaligned vectors expected from the start (4.8).
3. 64-bit shifts by CL, `bt`, and division above 2^53 inline (4.7).
4. `ENTERED` without `Infinity`, so that `left` isn't boxed (4.1). Small.

**Medium work (M)**

5. x87 registers as doubles where they're exact (4.4).
6. xmm and ymm registers in locals, and `pcmpeqb` fused (4.5).
7. One page check for accesses close together (4.6).
8. Compiled source kept between runs (4.2).

**Architecture (L)**

9. Regions that grow by their hot exits, then calls between regions (4.1).
10. A small IR between instructions and text: dead stores, common subexpressions, page
    checks moved out of loops.

**What depends on what**

- 9 after 1: growth needs a limit on size that V8 can live with.
- 8 after 9: what's kept would change form otherwise.
- 6 and 7 are easier on 10, but don't need it.
- 2, 3, 4 and 5 depend on nothing.

## 8. Correctness

No wrong result was found. All 693 of the package's instruction, page and sequence
tests pass, against this machine's CPU, as do the 6 of `program.test.js` and all of
`kernel/tests/userland.mjs`. All 17 kernels'
results are the same as natively, after 8 repetitions.

- `TODO.md` says 64-bit `imul` whose flags are read is interpreted. That's so for the
  form with one operand (:2575); those with two or three are compiled (:2556).
- Known limits are in the package's `README.md` (MMX's instructions, rounding modes,
  code that changes itself in place). None was looked into here.

## 9. Unknowns

- **Browsers.** Only Node was measured. Chrome has the same engine, perhaps with other
  settings; Firefox's and Pale Moon's may behave otherwise, `LONG` above all.
- **Why `practise` doesn't prevent `sort`'s deopts.** More rounds don't help, and
  neither did V8's `--no-lazy-feedback-allocation`, in one run.
- **`words` with a smaller `LONG`.** More hops are the likely reason for the 10 to 17%;
  it wasn't confirmed.
- **Processes that switch.** Each switch clears the page maps (`machine.ts`), and what
  that costs with many processes wasn't measured by itself.
- **GTK and GCC.** GTK's programs weren't run; GCC ran only in the kernel's test (8.2 s
  for one small file) and wasn't profiled.
- **Gains marked [E]** are from shares of time. Nothing of 4.1, 4.2, 4.4 or 4.6 was
  built.

## Appendix: scripts and commands

Everything is in `/tmp/claude-1000/s/386409832178/scratchpad`, which a restart clears.

| Path there | What it is |
|---|---|
| `jit/`, `count/`, `exp/`, `exp2/` | The package's copies: as it is; with counters; with constants from the environment; with a leaner `enter` |
| `bench/kernels.c`, `bench/shifts.c` | Guest kernels |
| `bench/runner.mjs`, `bench/time.mjs` | `test/linux.js` with a clock at each write; `DUMP=dir` keeps generated code |
| `bench/matrix.sh`, `progs.sh`, `user.sh`, `ub.sh`, `delta.sh` | Kernels, programs, userland; steady state by difference |
| `bench/sweep.sh`, `sweep2.sh`, `rep.sh` | Experiments, one run and four |
| `bench/hot.mjs`, `cnt.mjs`, `count/report.mjs` | Which regions run; counts |
| `bench/prof.mjs`, `tiers.sh`, `cat.py`, `cat2.py`, `tl.py`, `shares.py`, `deopt.py` | Profiles by category, tier and time; deopts |
| `bench/ideal.mjs`, `vec-js.mjs`, `div.mjs` | Real output against hand-written code |

```sh
node time.mjs ./k-x86-64 memloop 8                     # a kernel
DUMP=out node time.mjs ./k-x86-64 memloop 8            # and its generated code
node --cpu-prof ../jit/test/tsos.js --root=SYSROOT bash -c '…'
node --trace-opt --trace-deopt time.mjs ./p-x86-64 sort many
perf record -e cycles:u node --perf-basic-prof ../jit/test/tsos.js …
./rep.sh exp LONG=15000 sort                           # an experiment, four runs
node tests/userland.mjs bash -c '…'                    # the web's path, from kernel/
```
