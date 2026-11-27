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
- esbuild bundles the kernel's npm imports into one file before `jsosc` sees it (`kernel/Makefile`, `--platform=neutral`).
- Test packages: each real npm package the kernel uses shows what's missing. `clsx` needed objects, arrays, `for...in` and `arguments`; `mitt` needed closures, functions as values, method calls, `Map` and `Array.prototype`; `tinyqueue` needed classes (with fields, which tsc emits for ES2022) and destructuring. All three run in the kernel (`kernel/src/*-demo.ts`).
- Calling convention: every function, compiled or native, is `i64 (i64 callee, i64 this, i64 argc, ptr argv)`; a function object points at a static descriptor (code, name, source text, length, flags). Calls to top-level functions that are never reassigned skip the lookup.
- Closures: variables that a nested function mentions (by name, over-approximated) live in heap boxes; a closure's environment holds the boxes it captures. Top-level bindings are globals and never boxed.

## Compiler: language features

### Values and types
- [x] Strings: literals (exact UTF-16, lone surrogates included), `+` / `+=` concatenation with ToString, `===`/`==`, relational comparison by code units, truthiness, `switch` on strings
- [x] Template literals (untagged)
- [ ] Tagged templates
- [x] ToNumber of a string (`"5" * 2`, `"1" == 1`, `+"0x1f"`): StringToNumber in `numparse.c`, correctly rounded like V8 (0 mismatches vs node on ~715k strings: halfway points, subnormals, overflow, 1000+ digits, hex/octal/binary, Unicode whitespace)
- [ ] StringToNumber's slow path divides bignums a bit at a time (a few µs); add Eisel-Lemire before it if parsing numbers ever shows up in a profile
- [x] String `length` and indexing (`s[i]` is a one-unit string)
- [x] `String.prototype`: at, charAt, charCodeAt, concat, endsWith, includes, indexOf, lastIndexOf, padEnd, padStart, repeat, slice, split (string separators), startsWith, substring, toLowerCase/toUpperCase (Latin-1 only), trim/trimStart/trimEnd, toString, valueOf
- [ ] Case mapping beyond Latin-1 (traps), `split`/`replace`/`match` with RegExp, `codePointAt`, `normalize`, `localeCompare`, iterating strings
- [ ] Ropes: `s += x` in a loop copies the whole string each time (quadratic)
- [ ] String interning and hashing (for property keys)
- [x] Objects (`object.c`): literals (computed and numeric keys, spread), `o.x` / `o[k]` get and set with ToPropertyKey, compound/logical/update assignment to properties, insertion order with integer keys first
- [ ] Property lookup is a linear scan of (key, value) pairs; needs hidden classes/shapes or hash tables
- [x] Methods, getters and setters in object literals
- [ ] `__proto__: x` in literals (compile error now)
- [x] Property attributes (writable/enumerable/configurable bits; built-in methods are non-enumerable, writes to read-only properties trap), accessors, `delete`
- [ ] `Object.defineProperty`/`getOwnPropertyDescriptor`/`freeze`, `Object.create` with descriptors
- [ ] Functions' `name` and `length` are virtual and can't be deleted or redefined; bound functions' are own properties
- [ ] `TypeError`s from property access on null/undefined (and setting on primitives) trap instead of throwing
- [x] Arrays: literals with holes, `length` (setting it truncates/extends, `RangeError` on bad values), indexing, growth, named properties on arrays, `Array.isArray`
- [ ] Array elements are dense storage: writing past index 2^24 traps (no sparse/dictionary mode)
- [ ] Spread in array literals (needs the iterator protocol)
- [x] `Array.prototype`: at, concat, every, fill, filter, find, findIndex, findLast, findLastIndex, forEach, includes, indexOf, join (cycles join to ""), lastIndexOf, map, pop, push, reduce, reduceRight, reverse, shift, slice, some, sort (stable merge sort), splice, toString, unshift. All are the spec's generic versions (Get/Set/HasProperty per element): correct on array-likes, slow on arrays
- [ ] `Array.prototype`: keys/values/entries/flat/flatMap/copyWithin/toSorted/... (need iterators or just aren't written); `Array.from`; species constructors
- [x] Prototypes (`[[Prototype]]` chain for get/set/has), `this`, `new`, `instanceof`, `in`, `Object.create/getPrototypeOf/setPrototypeOf`
- [x] Classes : declarations (block-scoped, TDZ) and expressions (named ones bind their name inside), constructors, methods, getters/setters, static methods, computed and numeric method names, instance fields (defined on `this` before the constructor body, by a hidden initialiser function the runtime calls from `[[Construct]]`), static fields, `toString` giving the class source; calling a class without `new` traps with V8's message
- [ ] `extends` and `super` (compile error now)
- [ ] Private members (`#x`, `#m()`, `#x in o`), static blocks, `accessor` fields, computed field names (compile errors now)
- [ ] A class constructor returning a primitive other than undefined should throw; it is ignored
- [x] `Map` (`map.c`): insertion-ordered hash table, SameValueZero keys, get/set/has/delete/clear/size/forEach, `new Map(array of entries)`
- [ ] `Map` iterators (keys/values/entries/for-of), `Set`, `WeakMap`
- [ ] Wrapper objects (`new String`, `Object(1)`) trap; `this` of primitive methods is the primitive
- [ ] Symbols
- [ ] BigInt
- [ ] RegExp
- [ ] int32 fast path in the value representation (tags 0xFFFA..0xFFFF reserved)

### Functions
- [x] Closures and nested functions (block-scoped function declarations are hoisted to their block)
- [x] Function expressions (named ones see their own name) and arrow functions (lexical `this`/`arguments`)
- [x] Functions as values, with `name` inference (`const f = () => {}`, object keys), `length`, `toString` returning the source text
- [x] `Function.prototype.call/apply/bind`; intrinsics as values (`[1, 2].forEach(print)`)
- [ ] Function names for computed keys; `new.target`; `bind` of a bound function's `instanceof`
- [x] Default parameters (evaluated left to right, in the TDZ of later parameters, can't see body `var`s)
- [x] Rest parameters
- [ ] Spread arguments (needs iterators)
- [x] `arguments` (strict, unmapped), built from argv by functions that mention it (or whose arrows do)
- [ ] Adding elements to `arguments` or assigning `arguments.length` traps
- [x] Method calls (`o.f()`, `o[k]()`) with `this`; calling a non-function traps with V8's message (`TypeError: o.f is not a function`)
- [ ] Generators
- [ ] async/await and Promises (currently trap)
- [x] Duplicate top-level functions and `var f; function f(){}` are errors (correct: we parse as a module, where top-level functions are lexical; node rejects both too)
- [ ] Duplicate function declarations in one function body are an error here; in JS the last one wins

### Variables
- [x] `var` (function-scoped and hoisted, also from blocks/loops/switch/labels)
- [x] Top-level `let`/`const`/`var` are LLVM globals visible to top-level functions
- [x] TDZ for `let`/`const`/parameters: checked at compile time where the order is static, at run time (a `HOLE` value in the slot) for `switch` scopes and top-level `let`s read from functions
- [ ] TDZ violations trap instead of throwing a catchable `ReferenceError` (needs exceptions)
- [x] `for (let ...)` and `for (let/const ... in ...)` get a fresh binding per iteration when closures capture it
- [x] Assigning to a `const` traps with `TypeError: Assignment to constant variable.` only when that code runs (after the TDZ check, so the ReferenceError wins)
- [ ] Const assignment traps instead of throwing a catchable `TypeError` (needs exceptions)
- [x] Destructuring in `let`/`const`/`var` declarations, parameters (also rest parameters) and assignment: object patterns (shorthand, renames, computed keys, defaults, nesting, `...rest`) and array patterns (holes, defaults, nesting, `...rest`), with anonymous defaults named after their binding; destructuring null/undefined traps with V8's message
- [ ] Array patterns read arrays by index; anything else (strings, Maps, iterables) traps until the iterator protocol exists
- [ ] Destructuring in `for...in`/`for...of` heads and `catch` parameters
- [ ] Global object / globals other than `undefined`, `NaN`, `Infinity`
- [x] Built-in globals are values: `Object`, `Function`, `Array`, `String`, `Number`, `Boolean`, `Map` (and their static methods: `Object.keys/values/entries/assign/create/getPrototypeOf/setPrototypeOf`, `Array.isArray/of`, `Number.isInteger/isFinite/isNaN`)
- [ ] `Math`, `JSON`, `Error` and its subclasses, `Symbol`, `globalThis`, `parseInt`/`parseFloat`

### Operators
- [x] `==` / `!=` for numbers, booleans, null, undefined
- [x] `==` / `!=` with strings, including string/number mixes
- [x] `==` / `!=` with objects; ToPrimitive in `+`, relational operators, ToNumber and ToString, calling `valueOf`/`toString` (user-defined or inherited)
- [ ] `Symbol.toPrimitive`, `Symbol.toStringTag`
- [x] `typeof` (an undeclared name gives `"undefined"`; functions give `"function"`)
- [x] `instanceof`, `in`, `delete`
- [x] `**` and `**=` (with JS's NaN and ±1 ** ±Infinity rules)
- [x] Bitwise ops `& | ^ ~ << >> >>>` and compound forms (exact ToInt32/ToUint32)
- [x] Logical assignment `&&= ||= ??=` (to variables)
- [ ] Optional chaining `?.`
- [x] Comma operator in statements, conditions, loop heads, returns, arguments, defaults, `switch` (`tests/cases/comma.js`)

### Statements
- [x] `switch` (strict equality, fall-through, `default` anywhere, one shared scope)
- [x] Labeled statements, labeled `break`/`continue`
- [x] `for...in` over own keys (`var`/`let`/`const`/any assignment target), snapshot at loop start
- [ ] `for...in`: skip keys deleted during the loop, walk the prototype chain (enumerable inherited keys)
- [ ] `for...of` (needs the iterator protocol)
- [ ] `throw`, `try`/`catch`/`finally` (exception model: setjmp-style, LLVM `invoke`, or return codes?)
- [x] `debugger` (a no-op; could become a breakpoint once the kernel has a debugger)

### Modules
- [ ] `export` beyond `export function` / `export const|let` (named lists, default, re-exports)
- [x] Bundler integration: esbuild in `kernel/Makefile`; Node built-ins fail to resolve (`--platform=neutral`)
- [ ] `export` lists / `export default` in the entry module (esbuild drops them from bundled packages)

## Runtime

- [x] Heap allocator (`gc.c`): 64 KiB aligned blocks from the platform, 32 size classes (16 B to 8 KiB) with free lists, larger cells get their own blocks
- [x] Mark-sweep GC: conservative over the stack, callee-saved registers and the `jsos_roots` section (JS top-level bindings), precise over cells and `jsos_gc_add_root` slots; collects when the heap reaches 2x the last live size (at least 4 MiB)
- [x] Cell kinds are `VALUES` and `OBJECT` (all slots traced), `BYTES`, `STR8` and `STR16` (not traced). Functions, Maps and accessors are objects with extra slots; raw slots hold small integers or pointers outside the heap, never cell-tagged
- [ ] Conservative-scan risk: LLVM could keep a pointer only in a form that is neither boxed nor inside the cell (e.g. one before the start after loop strength reduction). JSC lives with this; revisit if it ever bites
- [ ] Sweeping is eager (the whole heap per collection); lazy sweeping per block when pause times matter
- [ ] Incremental/generational collection (sticky mark bits fit this design)
- [ ] Empty blocks beyond a pool of 16 go back to the platform, but the block map's tombstones only clear when it grows
- [ ] Finalizers and weak references (`WeakRef`, `FinalizationRegistry`, `WeakMap`)
- [x] Kernel platform layer (`kernel/platform/boot.c`) provides `jsos_platform_alloc`, the stack base and the traps; `kernel/linker.ld` keeps `jsos_roots` and defines `__start_jsos_roots`/`__stop_jsos_roots`
- [ ] GC with more than one thread/CPU (currently single-threaded; interrupt handlers must not allocate)
- [x] Exact ECMAScript `Number::toString` (radix 10) in freestanding `number.c`: shortest round-trip digits via Burger & Dybvig on bignums (fuzzed against node on ~450k values)
- [ ] `Number::toString` is exact but slow (bignum arithmetic per digit); switch to Ryu if it ever matters
- [x] `Number.prototype.toString(radix)` for safe integers
- [ ] `toString(radix)` of non-integers (traps), `toFixed`/`toPrecision`/`toExponential`
- [ ] `print` writes ToString(v), so `print(-0)` gives `0` and `print([1, 2])` gives `1,2` where node's `console.log` gives `-0` and `[ 1, 2 ]`
- [x] Kernel C build: `memcpy`/`memset`/`memmove`/`memcmp` in `kernel/platform/libc.c`; `-fno-stack-protector`, `-fno-math-errno` (else `__builtin_fma` becomes a call to `fma`)
- [x] Own `fmod` and `pow` in freestanding `jsmath.c` (no libm; the test build no longer links `-lm`). `fmod` is exact (0 mismatches vs node on ~700k pairs); `pow` is musl's Arm pow
- [x] `pow` uses FMA (x86-64-v3) and matches V8 in all but 4 of ~700k fuzzed pairs
- [ ] V8 returns the correctly rounded square root for `x ** 0.5` where Arm pow is 1 ulp off (e.g. `(1 - 2**-53) ** 0.5`); special-case `y == 0.5` with sqrt if exact V8 agreement matters
- [ ] Link the runtime as LLVM bitcode so operators can be inlined
- [x] Built-ins in `builtins.c` (Object, Function, Array, String, Number, Boolean) and `map.c`, set up by `jsos_runtime_init` (called first thing in `jsos_main`)
- [ ] Built-in methods are found by linear scans of their prototypes' property lists (slow for every `[].push`)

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
