# TODO

What's missing, known bugs and open decisions. Keep this up to date.

## Decisions so far

- The kernel is written in TypeScript, compiled to JS with `tsc`, then AOT-compiled by `jsosc`.
- npm packages that need no Node APIs (freestanding) must work, so `jsosc` compiles real JS semantics, not a typed subset.
- `jsosc` is written in Rust (self-hosting is not a goal) and parses with `oxc`.
- The compiler emits textual LLVM IR; no `inkwell`/`llvm-sys` bindings.
- `async`, `await` and `Promise` trap when they run (to revisit later).
- Plan: a bundler (esbuild/rollup) resolves npm imports into a single file before `jsosc` sees it.

## Compiler: language features

### Values and types
- [ ] Strings (literals, concatenation, `+` with strings, comparisons)
- [ ] Template literals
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
- [ ] `==` / `!=` with strings and objects (ToPrimitive, string-to-number)
- [ ] `typeof`, `instanceof`, `in`, `delete`
- [x] `**` and `**=` (with JS's NaN and ±1 ** ±Infinity rules)
- [x] Bitwise ops `& | ^ ~ << >> >>>` and compound forms (exact ToInt32/ToUint32)
- [x] Logical assignment `&&= ||= ??=` (to variables)
- [ ] Optional chaining `?.`
- [ ] Comma in more positions (check coverage)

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

- [ ] Heap allocator
- [ ] Garbage collector (design undecided: tracing vs refcount; how to find stack roots)
- [x] Exact ECMAScript `Number::toString` (radix 10) in freestanding `number.c`: shortest round-trip digits via Burger & Dybvig on bignums (fuzzed against node on ~450k values)
- [ ] `Number::toString` is exact but slow (bignum arithmetic per digit); switch to Ryu if it ever matters
- [ ] Radix other than 10 (`n.toString(2)`), `toFixed`/`toPrecision`/`toExponential` (need strings first)
- [ ] Kernel C build: provide `memcpy`/`memset`/`memmove` (clang emits calls to them even with `-ffreestanding`) and build with `-fno-stack-protector`
- [ ] Own `fmod` and `pow` so `ops.c` is truly freestanding (`__builtin_fmod`/`__builtin_pow` may call libm)
- [ ] Link the runtime as LLVM bitcode so operators can be inlined
- [ ] Built-ins: `Math`, `Object`, `Array`, `String`, `JSON`, `Error` ...

## Compiler: infrastructure

- [x] Compile-error tests (`tests/errors/*.js`, first line `// error LINE:COL: MESSAGE`)
- [ ] Run `oxc_semantic` for the early errors the parser alone misses (redeclarations, etc.) instead of re-checking them by hand
- [ ] Report more than the first error
- [ ] test262 harness
- [ ] Target triple / data layout in the emitted IR (currently left to clang)
- [ ] Optimisations: type-specialised fast paths, inline number ops

## Kernel / boot

- [ ] Choose the first CPU target (QEMU x86-64 is installed)
- [ ] Bootloader (Limine or Multiboot2), entry stub, linker script
- [ ] Kernel platform layer replacing `runtime/src/host.c`
- [ ] Intrinsics: port I/O, MMIO / volatile access, inline asm, interrupts
- [ ] Serial "hello" from TS in QEMU
