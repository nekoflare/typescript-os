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
- [ ] Default parameters
- [ ] Rest parameters and spread arguments
- [ ] `arguments` object
- [ ] Generators
- [ ] async/await and Promises (currently trap)
- [ ] Duplicate function declarations (JS lets the last one win; we error)

### Variables
- [ ] `var` (function-scoped and hoisted)
- [ ] TDZ for `let`/`const` (reading before init should throw; currently `let x = x` reads the outer `x`)
- [ ] Destructuring (declarations, parameters, assignment)
- [ ] Global object / globals other than `undefined`, `NaN`, `Infinity`

### Operators
- [ ] `==` / `!=` (loose equality)
- [ ] `typeof`, `instanceof`, `in`, `delete`
- [ ] `**` (exponent)
- [ ] Bitwise ops: `& | ^ ~ << >> >>>`
- [ ] Logical assignment: `&&= ||= ??=`
- [ ] Optional chaining `?.`
- [ ] Comma in more positions (check coverage)

### Statements
- [ ] `switch`
- [ ] Labeled statements, labeled `break`/`continue`
- [ ] `for...in`, `for...of` (needs the iterator protocol)
- [ ] `throw`, `try`/`catch`/`finally` (exception model: setjmp-style, LLVM `invoke`, or return codes?)
- [ ] `debugger` (could compile to a breakpoint trap)

### Modules
- [ ] `export` beyond `export function` / `export const|let` (named lists, default, re-exports)
- [ ] Bundler integration (esbuild/rollup, flagging Node built-ins)

## Runtime

- [ ] Heap allocator
- [ ] Garbage collector (design undecided: tracing vs refcount; how to find stack roots)
- [ ] Exact ECMAScript `Number::toString` formatting (`host.c` currently approximates it)
- [ ] Own `fmod` so `ops.c` is truly freestanding (`__builtin_fmod` may call libm)
- [ ] Link the runtime as LLVM bitcode so operators can be inlined
- [ ] Built-ins: `Math`, `Object`, `Array`, `String`, `JSON`, `Error` ...

## Compiler: infrastructure

- [ ] Compile-error tests (cases that must fail with a specific message)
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
