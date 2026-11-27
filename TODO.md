# TODO

What's missing, known bugs and open decisions. Keep this up to date.

## Decisions so far

- The kernel is written in TypeScript, compiled to JS with `tsc`, then AOT-compiled by `jsosc`.
- npm packages that need no Node APIs (freestanding) must work, so `jsosc` compiles real JS semantics, not a typed subset.
- `jsosc` is written in Rust (self-hosting is not a goal) and parses with `oxc`.
- The compiler emits textual LLVM IR; no `inkwell`/`llvm-sys` bindings.
- `async`, `await` and `Promise` trap when they run (to revisit later).
- The CPU target is x86-64-v3 (AVX2, FMA, BMI2, ...): the runtime and generated code may assume it. Everything is built with `-march=x86-64-v3`.
- Strings are UTF-16 code units (as JS requires), stored one byte per unit when all fit in Latin-1 (`STR8`) and two otherwise (`STR16`), like V8. Literals are static cells in the program image, flagged so the GC skips them.
- Memory: a non-moving mark-sweep GC (JavaScriptCore-style) that scans the stack and registers conservatively and traces heap cells precisely. Cell pointers are NaN-boxed with tag 0xFFFC.
- Plan: a bundler (esbuild/rollup) resolves npm imports into a single file before `jsosc` sees it.

## Compiler: language features

### Values and types
- [x] Strings: literals (exact UTF-16, lone surrogates included), `+` / `+=` concatenation with ToString, `===`/`==`, relational comparison by code units, truthiness, `switch` on strings
- [x] Template literals (untagged)
- [ ] Tagged templates
- [x] ToNumber of a string (`"5" * 2`, `"1" == 1`, `+"0x1f"`): StringToNumber in `numparse.c`, correctly rounded like V8 (0 mismatches vs node on ~715k strings: halfway points, subnormals, overflow, 1000+ digits, hex/octal/binary, Unicode whitespace)
- [ ] StringToNumber's slow path divides bignums a bit at a time (a few µs); add Eisel-Lemire before it if parsing numbers ever shows up in a profile
- [ ] String `length`, indexing and methods (need property access)
- [ ] Ropes: `s += x` in a loop copies the whole string each time (quadratic)
- [ ] String interning and hashing (for property keys)
- [ ] Objects (literals, property get/set, hidden classes/shapes)
- [ ] Arrays
- [ ] Prototypes, `this`, `new`, classes
- [ ] Symbols
- [ ] BigInt
- [ ] RegExp
- [ ] int32 fast path in the value representation (tags 0xFFFA..0xFFFF reserved)

### Functions
- [ ] Closures and nested functions (needs captured-variable environments)
- [ ] Function expressions and arrow functions
- [ ] Functions as values (calling through a variable)
- [x] Default parameters (evaluated left to right, in the TDZ of later parameters, can't see body `var`s)
- [ ] Rest parameters and spread arguments
- [ ] `arguments` object
- [ ] Generators
- [ ] async/await and Promises (currently trap)
- [x] Duplicate top-level functions and `var f; function f(){}` are errors (correct: we parse as a module, where top-level functions are lexical; node rejects both too)
- [ ] Inside function bodies (once nested functions exist), duplicate function declarations are allowed and the last one wins

### Variables
- [x] `var` (function-scoped and hoisted, also from blocks/loops/switch/labels)
- [x] Top-level `let`/`const`/`var` are LLVM globals visible to top-level functions
- [x] TDZ for `let`/`const`/parameters: checked at compile time where the order is static, at run time (a `HOLE` value in the slot) for `switch` scopes and top-level `let`s read from functions
- [ ] TDZ violations trap instead of throwing a catchable `ReferenceError` (needs exceptions)
- [ ] A `for (let ...)` loop should get a fresh binding per iteration (only observable once closures exist)
- [x] Assigning to a `const` traps with `TypeError: Assignment to constant variable.` only when that code runs (after the TDZ check, so the ReferenceError wins)
- [ ] Const assignment traps instead of throwing a catchable `TypeError` (needs exceptions)
- [ ] Destructuring (declarations, parameters, assignment)
- [ ] Global object / globals other than `undefined`, `NaN`, `Infinity`

### Operators
- [x] `==` / `!=` for numbers, booleans, null, undefined
- [x] `==` / `!=` with strings, including string/number mixes
- [ ] `==` / `!=` with objects (ToPrimitive)
- [x] `typeof` (an undeclared name gives `"undefined"`; top-level functions and intrinsics give `"function"` at compile time)
- [ ] `instanceof`, `in`, `delete`
- [x] `**` and `**=` (with JS's NaN and ±1 ** ±Infinity rules)
- [x] Bitwise ops `& | ^ ~ << >> >>>` and compound forms (exact ToInt32/ToUint32)
- [x] Logical assignment `&&= ||= ??=` (to variables)
- [ ] Optional chaining `?.`
- [x] Comma operator in statements, conditions, loop heads, returns, arguments, defaults, `switch` (`tests/cases/comma.js`)

### Statements
- [x] `switch` (strict equality, fall-through, `default` anywhere, one shared scope)
- [x] Labeled statements, labeled `break`/`continue`
- [ ] `for...in`, `for...of` (needs the iterator protocol)
- [ ] `throw`, `try`/`catch`/`finally` (exception model: setjmp-style, LLVM `invoke`, or return codes?)
- [x] `debugger` (a no-op; could become a breakpoint once the kernel has a debugger)

### Modules
- [ ] `export` beyond `export function` / `export const|let` (named lists, default, re-exports)
- [ ] Bundler integration (esbuild/rollup, flagging Node built-ins)

## Runtime

- [x] Heap allocator (`gc.c`): 64 KiB aligned blocks from the platform, 32 size classes (16 B to 8 KiB) with free lists, larger cells get their own blocks
- [x] Mark-sweep GC: conservative over the stack, callee-saved registers and the `jsos_roots` section (JS top-level bindings), precise over cells and `jsos_gc_add_root` slots; collects when the heap reaches 2x the last live size (at least 4 MiB)
- [ ] Cell kinds are `VALUES` (all traced), `BYTES`, `STR8` and `STR16` (not traced); objects/closures will need their own layouts and trace functions
- [ ] Conservative-scan risk: LLVM could keep a pointer only in a form that is neither boxed nor inside the cell (e.g. one before the start after loop strength reduction). JSC lives with this; revisit if it ever bites
- [ ] Sweeping is eager (the whole heap per collection); lazy sweeping per block when pause times matter
- [ ] Incremental/generational collection (sticky mark bits fit this design)
- [ ] Empty blocks beyond a pool of 16 go back to the platform, but the block map's tombstones only clear when it grows
- [ ] Finalizers and weak references (`WeakRef`, `FinalizationRegistry`, `WeakMap`)
- [x] Kernel platform layer (`kernel/platform/boot.c`) provides `jsos_platform_alloc`, the stack base and the traps; `kernel/linker.ld` keeps `jsos_roots` and defines `__start_jsos_roots`/`__stop_jsos_roots`
- [ ] GC with more than one thread/CPU (currently single-threaded; interrupt handlers must not allocate)
- [x] Exact ECMAScript `Number::toString` (radix 10) in freestanding `number.c`: shortest round-trip digits via Burger & Dybvig on bignums (fuzzed against node on ~450k values)
- [ ] `Number::toString` is exact but slow (bignum arithmetic per digit); switch to Ryu if it ever matters
- [ ] Radix other than 10 (`n.toString(2)`), `toFixed`/`toPrecision`/`toExponential` (need strings first)
- [ ] `print` writes ToString(v), so `print(-0)` gives `0` where node's `console.log` gives `-0`
- [x] Kernel C build: `memcpy`/`memset`/`memmove`/`memcmp` in `kernel/platform/libc.c`; `-fno-stack-protector`, `-fno-math-errno` (else `__builtin_fma` becomes a call to `fma`)
- [x] Own `fmod` and `pow` in freestanding `jsmath.c` (no libm; the test build no longer links `-lm`). `fmod` is exact (0 mismatches vs node on ~700k pairs); `pow` is musl's Arm pow
- [x] `pow` uses FMA (x86-64-v3) and matches V8 in all but 4 of ~700k fuzzed pairs
- [ ] V8 returns the correctly rounded square root for `x ** 0.5` where Arm pow is 1 ulp off (e.g. `(1 - 2**-53) ** 0.5`); special-case `y == 0.5` with sqrt if exact V8 agreement matters
- [ ] Link the runtime as LLVM bitcode so operators can be inlined
- [ ] Built-ins: `Math`, `Object`, `Array`, `String`, `JSON`, `Error` ...

## Compiler: infrastructure

- [x] Compile-error tests (`tests/errors/*.js`, first line `// error LINE:COL: MESSAGE`)
- [ ] Run `oxc_semantic` for the early errors the parser alone misses (redeclarations, etc.) instead of re-checking them by hand
- [ ] Report more than the first error
- [ ] test262 harness
- [x] x86-64 data layout in the emitted IR; code generated for x86-64-v3 via `-march`
- [x] Target triple left to clang (host tests vs the kernel's `x86_64-unknown-none-elf`): the same IR works for both. Functions are `noredzone` because clang's `-mno-red-zone` doesn't apply to `.ll` input
- [ ] Optimisations: type-specialised fast paths, inline number ops

## Kernel / boot

`kernel/`: `make run` boots it in QEMU (KVM only, `-cpu host`), `make test` (also run by `cargo test`) checks its serial output.

- [x] First CPU target: x86-64-v3 (QEMU needs KVM with `-cpu host` on a Haswell or newer host); `_start` checks CPUID and says so on COM1 otherwise
- [x] Limine (base revision 6, BIOS and UEFI ISO), `_start` in assembly (enables SSE/AVX via CR0/CR4/XCR0, switches to a 1 MiB stack), linker script
- [x] Kernel platform layer replacing `runtime/src/host.c` (`kernel/platform/boot.c`): COM1 serial for `print`, traps print to serial and halt
- [x] Serial "hello" from TS in QEMU (`kernel/src/main.ts`, compiled with `tsc` then `jsosc`)
- [ ] Page allocator: `jsos_platform_alloc` bumps through the largest usable memory region only, and `jsos_platform_free` is a no-op, so blocks the GC gives back leak
- [ ] IDT and exception handlers: a CPU fault now triple-faults (QEMU with `-no-reboot` just exits)
- [ ] Interrupt handlers must save/restore SSE/AVX state (`xsave`): all code, runtime included, uses vector registers
- [ ] Intrinsics: port I/O, MMIO / volatile access, inline asm, interrupts (serial is in C until then)
- [ ] `print` writes `\n`, not `\r\n`; real serial terminals may want the latter
- [ ] QEMU's `isa-debug-exit` (port 0xF4) is written when `jsos_main` returns or traps, so tests can end QEMU; harmless elsewhere, but make it a debug-build option if it ever matters
