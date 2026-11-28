# TODO

What's missing, known bugs and open decisions. Keep this up to date.

## Decisions so far

- The kernel is written in TypeScript, compiled to JS with `tsc`, then AOT-compiled by `jsosc`.
- npm packages that need no Node APIs (freestanding) must work, so `jsosc` compiles real JS semantics, not a typed subset.
- `jsosc` is written in Rust (self-hosting is not a goal) and parses with `oxc`; `oxc_semantic` resolves scopes and references.
- The compiler emits textual LLVM IR; no `inkwell`/`llvm-sys` bindings.
- `async`, `await` and `Promise` trap when they run (to revisit later).
- Exceptions: setjmp/longjmp. A `try` block registers a handler (saved callee-saved registers, in its frame) on the runtime's handler stack (`runtime/src/exception.c`); `throw` pops the innermost one and jumps back into it. Leaving a try block by any other path pops its handler; finally blocks are compiled once, with a dispatch on why they were entered. Entering a try costs a few stores, throwing one jump; no unwind tables, and exceptions pass through C natives (the ones with state to restore use `JSOS_TRY`). Variables assigned inside try blocks are volatile, as C requires around setjmp.
- Errors the language raises (TypeError, RangeError, ReferenceError) are thrown as real `Error` objects with V8's messages; an uncaught exception traps with `Uncaught <ToString(value)>`. Traps are left for unsupported features and for running out of memory.
- Every `tests/cases/*.js` runs on the host and, built as its own kernel, in QEMU (`make cases`, checked by `cargo test`): the serial output must equal the host's stdout plus the trap line.
- The CPU target is x86-64-v3 (AVX2, FMA, BMI2, ...): the runtime and generated code may assume it. Everything is built with `-march=x86-64-v3`.
- Strings are UTF-16 code units (as JS requires), stored one byte per unit when all fit in Latin-1 (`STR8`) and two otherwise (`STR16`), like V8. Literals are static cells in the program image, flagged so the GC skips them.
- Memory: a non-moving mark-sweep GC (JavaScriptCore-style) that scans the stack and registers conservatively and traces heap cells precisely. Cell pointers are NaN-boxed with tag 0xFFFC.
- esbuild bundles the kernel's npm imports into one file before `jsosc` sees it (`kernel/Makefile`, `--platform=neutral`, production builds via `process.env.NODE_ENV`).
- Host globals npm packages expect (`setTimeout`, `clearTimeout`, `queueMicrotask`, `performance`, `console`) come from `kernel/src/globals.ts`, injected by esbuild (`--inject`): free references to them in the bundle become imports. Timers run on a virtual clock in `runEventLoop()` until there is a timer interrupt.
- An unbound name is a ReferenceError when the code reading or assigning it runs (as in JS), not a compile error, so `typeof x === "undefined" ? ... : x` guards work.
- Test packages: each real npm package the kernel uses shows what's missing. `clsx` needed objects, arrays, `for...in` and `arguments`; `mitt` needed closures, functions as values, method calls, `Map` and `Array.prototype`; `tinyqueue` needed classes (with fields, which tsc emits for ES2022) and destructuring; React 19 (`react` + `react-reconciler`, rendering to serial through `kernel/src/react-text.ts`) needed exceptions, symbols, `Set`/`WeakMap`/`WeakSet`, `Math`, `for...of` and spread (the iterator protocol), `Object.defineProperty`/`getOwnPropertyDescriptor`/`getOwnPropertyNames` (esbuild's CommonJS wrappers), RegExp objects and `__proto__` in literals. All of them run in the kernel (`kernel/src/*-demo.ts*`). `js-chess-engine` 1.0.3 (the Chess app) needed `JSON`, `parseInt`, `Array.prototype.flatMap` and `Object.fromEntries`; its 2.x and `chess.js` need BigInt (bitboards, Zobrist hashes).
- Calling convention: every function, compiled or native, is `i64 (i64 callee, i64 this, i64 argc, ptr argv)`; [[Construct]] of natives and derived class constructors passes newTarget as `this` (derived constructors make no object; super() constructs the parent with that newTarget, then binds `this` and runs the fields); a function object points at a static descriptor (code, name, source text, length, flags). Calls to top-level functions that are never reassigned skip the lookup.
- Graphics: Limine sets up a linear framebuffer (`resolution:` in `kernel/limine.conf`). Drawing goes into a back buffer of 0xAARRGGBB pixels, and `fbPresent` copies the touched rectangle to the screen. The drawing state (the target: the back buffer, which C allocates and JS sees as a `Uint32Array` over the same memory, or a surface, a `Uint32Array` of its own; the clip rectangle) all the drawing but text is TypeScript (`kernel/src/fb.ts`): fill, dither, clear, gradients, antialiased rounded rectangles and soft shadows (signed distances), compositing surfaces, icons (decoded from the `.ico` files embedded in the kernel, which `fbIconFile` shows as a `Uint8Array`) and `snapshot`/`compare` (react-fb's repaint check), which tells C the target and clip (`fbTarget`, `fbClip`) and what it drew on screen (`fbTouch`); text (`font.c`), presenting, the pointer and the panic screen are still C (`kernel/platform/fb.c`) behind `fb*` intrinsics, drawing into the same pixels. On the host a fill runs as fast as fb.c's did and compositing within about 6% of it (both vectorised); every port matched fb.c pixel for pixel on thousands of random calls before the C went. Text is TrueType, in `kernel/platform/font.c`: DejaVu Sans, Sans Mono and Serif in four styles each, with Noto Sans Arabic, Hebrew, Devanagari and Thai as fallbacks (`kernel/fonts/`, Bitstream Vera license and OFL), all embedded in the kernel. A fourth family, `pixel`, is Wine's MS Sans Serif (LGPL 2.1, `fonts/ms_sans_serif.sfd`): `kernel/tools/pixelfont.py` (fontTools) turns its 8, 10 and 12 point bitmap strikes into TrueType outlines made of pixels, bold and italic simulated the way Windows did; font.c draws the strike for the size (11-16px: 8pt, 17-20: 10pt, 21-26: 12pt, at its own em) on whole pixels, and DejaVu Sans at other sizes or for what it lacks. The classic look sets it at the shell's root. A fifth, `pixel-mono`, is Wine's Fixedsys (8x15 cells, `fonts/fixedsys.sfd`, the same license), with code page 437's box drawing, blocks and shades drawn by pixelfont.py; it draws at 10-20px, DejaVu Sans Mono otherwise. The classic terminal uses it. kb_text_shape (`kernel/platform/third_party/`, zlib) segments text by direction, script and font and shapes it with OpenType rules; font.c reorders the runs for bidi (rule L2) and stb_truetype (public domain) rasterizes the glyphs, cached per size and quarter-pixel offset and blended onto the back buffer (`fbText`, `fbTextWidth`, `fbLineHeight`, `fbTextDirection`, `fbTextLine`; sizes are pixels per em, a font number is family * 4 + bold + 2 * italic). react-fb wraps by measuring words, then shapes each line as a whole, so joining and bidi work across its styled pieces. UIs are React: `kernel/src/react-fb.ts` is a react-reconciler renderer with React Native-style `View`/`Text` host components laid out by Yoga (flexbox: `kernel/src/layout.ts`); commits schedule a frame (at most 60 a second) that repaints only damaged rectangles (old and new rects of boxes that moved, resized or changed), each by drawing the tree clipped to it (`fbClip`); boxes with the `layer` prop are composited from surfaces of their own; its `verify` option (on in `make test`) repaints everything after each commit and reports pixels the incremental repaint got wrong (fb.ts's `snapshot`/`compare`), and boxes in the flex flow that stick out of their parent's content box. It is the primary renderer; `react-text.ts` (serial) is secondary, and both share `react-host.ts` and can run at the same time. Boxes also take absolute positions, shadows, gradients and `onLayout`, and mouse/keyboard handlers as props (see Input).
- Input and time: the PS/2 controller is a TypeScript driver (`kernel/src/hw/ps2.ts`), interrupt-driven (IRQ 1 and 12 through the IOAPIC; see Hardware): keyboard scancodes become KeyboardEvent.code names, the mouse is PS/2 (with a wheel) or, when QEMU has it, vmmouse (`hw/vmmouse.ts`, through the VMware backdoor: absolute, the pointer follows the host's without a grab). Time is the TSC, calibrated against PIT channel 2 at boot; wall time is the CMOS RTC read at boot plus the TSC (`kernel/platform/machine.c`). `kernel/src/input.ts` adds modifiers and `key` (US layout) and is the event loop's Host: with one, `runEventLoop` runs timers by real time, dispatches interrupts, halts in `irqWait` between them (the LAPIC timer armed for the next timer), and never returns. react-fb dispatches input like the DOM: the box under the pointer gets it (the one a button went down on, while held: implicit capture), it bubbles to the ancestors, a press focuses the nearest box up from it with `onKeyDown` (or, inside a `focusScope`, the first box there with one), so a press on something that then goes away leaves the keyboard where it was, keys go to the focused box, discrete events get React's discrete update priority.
- The desktop shell (`kernel/src/shell/`): React all the way, rendered by react-fb. A window manager in a reducer (stacking order, focus, move/resize/minimize/maximize), windows with title bars, a taskbar with a start menu and clock, desktop icons, and apps: Terminal (a small shell with a made-up filesystem, `npm ls`, `calc`, `fib`, `open`), Notepad (`shell/apps/notepad.tsx`: Windows 95's, in Win95 chrome whatever the look, built from Paint's widgets: File/Edit/Search/Help menus, Fixedsys, selection by mouse and Shift, a shared clipboard, the edit control's one-level undo, Word Wrap, a modeless Find, Time/Date, `.LOG`, the right-click menu and the save-changes prompt), Calculator, Minesweeper, Chess (js-chess-engine, `shell/apps/chess.tsx`), System Monitor, Task Manager (Windows XP's layout: menus, tabs, LED meters and green-grid history graphs; Ctrl+Shift+Esc), Packages, Devices, Fonts & Scripts, Settings (look, accent and wallpaper through context), About, and Paint (`shell/apps/paint/`: Windows 95's Paint in its own Win95 chrome whatever the look: 16 tools with option boxes, the 28-color box, zoom with grid and thumbnail, free-form and rectangular selections to move, stretch and paste, text with a Fonts toolbar, 3 undo levels, menus with shortcuts and status bar help, the Attributes/Flip and Rotate/Stretch and Skew/Edit Colors dialogs, Set As Wallpaper). react-fb boxes take an `image` (a surface, scaled or tiled; `redraw()` repaints part of one) and a `cursor` (`fbCursorImage`: up to 32x32, with Windows' inverting pixels). Two looks (`shell/theme.ts`): classic (the default: a gray, beveled 90s desktop on teal with navy title bars, a Start button and a cascading start menu, square corners everywhere through react-fb's `setSquareCorners`, text in the `pixel` font (MS Sans Serif); Windows 95 caption buttons drawn pixel for pixel; the terminal a Command Prompt: Fixedsys, gray on black, a `C:\HOME\ROOT>` prompt, a blinking underscore cursor, cmd's messages, `dir`, `cls`, `type`, `ver`) and modern (Catppuccin Mocha, rounded, antialiased, with soft shadows). Components read the look's colors by role from the theme context (`useColors()`); chrome that differs in shape asks `useClassic()`. Switching keeps every app's state. Booted normally it is interactive forever; `make test` passes `-fw_cfg name=opt/jsos/script` (read by `bootOption`), and the desktop runs `shell/script.ts` instead: the same input path driven by testIDs on the virtual clock, logging to serial, then unmounts so the event loop ends.
- The Packages app and `npm ls` list the npm packages in the kernel from the build itself: a first esbuild pass writes a metafile, `kernel/tools/packages.mjs` turns it and package-lock.json into the list (versions, licenses, descriptions, bytes each leaves in the bundle), and the real bundle gets it as `__JSOS_PACKAGES__` (`--define`).
- Closures: variables that a nested function refers to (by symbol, `symbols.rs`) live in heap boxes; a closure's environment holds the boxes it captures. Top-level bindings are globals and never boxed.

## Notepad

- [ ] Open and Save keep files in memory for the session (`DOCUMENTS` in `apps/notepad.tsx`), like Paint's pictures; no Print or Page Setup (no printer)
- [ ] Menus open by mouse and Alt+letter only: no arrow keys or access keys inside an open menu (Paint's too)
- [ ] Paint's `TextField` reads its value from props, so keys that arrive before a render (the script typing a word in one step) see a stale value; the script types into the Find field a key per step
- [ ] Not imitated: the 64K text limit, Help Topics is a message box rather than WinHelp

## Paint

- [ ] Open and Save keep pictures in memory for the session (`PICTURES` in `paint/dialogs.tsx`): there is no disk or filesystem yet; no BMP encoder/decoder either
- [ ] No printing (Print, Print Preview, Page Setup say there is no printer), no Send, Copy To/Paste From, Get/Save Colors
- [ ] Math has no sin/cos/tan/hypot: the airbrush samples a square, skew uses its own series for tan
- [ ] Text is drawn with antialiased DejaVu at sizes the pixel fonts lack (Windows 95 had no font smoothing); no caret in the text box
- [ ] View Bitmap fills the Paint window, not the screen
- [ ] `make test` also reports Monitor and About sticking out of their windows in the modern look (before Paint too)

## Compiler: language features

### Values and types
- [x] Strings: literals (exact UTF-16, lone surrogates included), `+` / `+=` concatenation with ToString, `===`/`==`, relational comparison by code units, truthiness, `switch` on strings
- [x] Template literals (untagged)
- [ ] Tagged templates
- [x] ToNumber of a string (`"5" * 2`, `"1" == 1`, `+"0x1f"`): StringToNumber in `numparse.c`, correctly rounded like V8 (0 mismatches vs node on ~715k strings: halfway points, subnormals, overflow, 1000+ digits, hex/octal/binary, Unicode whitespace)
- [ ] StringToNumber's slow path divides bignums a bit at a time (a few µs); add Eisel-Lemire before it if parsing numbers ever shows up in a profile
- [x] String `length` and indexing (`s[i]` is a one-unit string)
- [x] `String.prototype`: at, charAt, charCodeAt, concat, endsWith, includes, indexOf, lastIndexOf, padEnd, padStart, repeat, slice, split (string separators), startsWith, substring, toLowerCase/toUpperCase (Latin-1 only), trim/trimStart/trimEnd, toString, valueOf
- [ ] Case mapping beyond Latin-1 (traps), `split`/`replace`/`match`, `codePointAt`, `normalize`, `localeCompare`
- [x] Iterating strings (by code point)
- [ ] Ropes: `s += x` in a loop copies the whole string each time (quadratic)
- [ ] String interning and hashing (for property keys)
- [x] Objects (`object.c`): literals (computed and numeric keys, spread), `o.x` / `o[k]` get and set with ToPropertyKey, compound/logical/update assignment to properties, insertion order with integer keys first
- [x] Property keys are interned (`jsos_intern`, a weak table in `jsstring.c` that each collection prunes): objects store only canonical strings, flagged `JSOS_CELL_INTERNED`, so keys compare by address. The program's literals are interned first (jsosc emits a table of them), so property names written in the program are canonical; other lookup strings (the runtime's own `next`/`done`/`value`) go through a small address cache. Objects with room for 16 or more properties get a hash index by key address. In `make perf` the scripted session went from 1648 to 1242 ms
- [x] Shapes and inline caches (`runtime/src/object.c`): objects with the same properties added in the same order share a shape (a chain of cells: parent, key, attributes; a key table made on first lookup, or a walk up to 8), and keep their values in a plain array. Transitions are found in one weak table, so unused shapes are collected. Deleting, changing attributes or passing 64 properties makes an object a dictionary (the old property table). Each `o.name` read, write, method call and destructured name in compiled code has an inline cache (in `jsos_roots`): an own data property of the cached shape is read or written inline (a shape compare and a load); the runtime checks a cached prototype hit (receiver shape, prototype, its shape) and fills the cache. Other lookups go through a global (shape, key) -> slot cache, emptied by each collection. Math is a dictionary, so caches never write to it. A cached miss (receiver shape, prototype and its shape, with no further prototype) gives undefined. `make perf`: 1242 -> 1062 ms; property lookup went from about a third of the samples to about a seventh
- [x] More caches: `this.x = v` remembers additions (old shape, new shape, receiver's prototype, and an epoch that goes up whenever a read-only property or accessor is defined anywhere or an existing object's prototype changes); object literals and class members remember their transitions (`jsos_define_ic`); cache misses, megamorphic sites and computed keys on plain objects (`jsos_get_keyed`/`jsos_set_keyed`) answer from shapes up the prototype chain through the (shape, key) cache before the generic path; `for...of` over arrays reads elements in place and finds `Symbol.iterator`/`next` from shapes. `make perf`: 1038 -> 1018 ms; property lookup is about 9% of the samples
- [ ] Inline caches: one shape per site (no polymorphic caches), prototype hits only one level up and through a C call, misses cached only for plain objects; `in`/`hasOwnProperty` and deleting use the generic path; the epoch is global, so defining any setter or read-only property drops every cached addition
- [x] Methods, getters and setters in object literals
- [x] `__proto__: x` in literals sets the prototype (object or null)
- [x] Property attributes (writable/enumerable/configurable bits; built-in methods are non-enumerable, writes to read-only properties throw), accessors, `delete`
- [x] `Object.defineProperty`/`defineProperties`/`getOwnPropertyDescriptor`/`getOwnPropertyNames`/`getOwnPropertySymbols`/`is`, `Object.create` with descriptors
- [ ] `Object.freeze`/`seal`/`preventExtensions` (no extensibility flag yet); `defineProperty` on array elements with non-default attributes or on functions' `name`/`length` traps
- [ ] Functions' `name` and `length` are virtual and can't be deleted or redefined; bound functions' are own properties
- [x] `TypeError`s from property access on null/undefined and setting on primitives are thrown
- [x] Arrays: literals with holes, `length` (setting it truncates/extends, `RangeError` on bad values), indexing, growth, named properties on arrays, `Array.isArray`
- [ ] Array elements are dense storage: writing past index 2^24 traps (no sparse/dictionary mode)
- [x] `ArrayBuffer` (`byteLength`, `slice`, `isView`) and typed arrays (`runtime/src/typedarray.c`): Int8/Uint8/Uint8Clamped/Int16/Uint16/Int32/Uint32/Float32/Float64Array, constructed from a length, an ArrayBuffer (offset, length), another typed array, an iterable or an array-like; `length`/`byteLength`/`byteOffset`/`buffer`, `BYTES_PER_ELEMENT`, `set` (overlap-safe), `subarray`, `slice`, `fill`, `map`, `filter`, `sort` (numeric, stable), `from`/`of`, and Array.prototype's generic at/every/find.../forEach/includes/indexOf/join/reduce/reverse/some/toString/keys/values/entries. Elements are integer-indexed (numeric keys never reach the prototype; out-of-range writes are dropped). `o[k]` and `o[k] = v` read and write array and typed array elements inline (`fastpath.rs`)
- [ ] BigInt64Array/BigUint64Array, DataView, resizable/transferable/detached buffers, subclassing typed arrays, `copyWithin`/`toSorted`/`with`/`toLocaleString`; `"-1"`-style canonical numeric string keys on typed arrays are ordinary properties; `Object.defineProperty` on typed array elements is not special-cased; the getters accept any receiver instead of throwing
- [x] Spread in array literals (any iterable; elisions after a spread too)
- [x] `Array.prototype`: at, concat, every, fill, filter, find, findIndex, findLast, findLastIndex, forEach, includes, indexOf, join (cycles join to ""), lastIndexOf, map, pop, push, reduce, reduceRight, reverse, shift, slice, some, sort (stable merge sort), splice, toString, unshift. All are the spec's generic versions (Get/Set/HasProperty per element): correct on array-likes, slow on arrays
- [x] `Array.prototype.keys/values/entries/[Symbol.iterator]`, `Array.from` (iterables, array-likes, map function)
- [x] `Array.prototype.flat/flatMap`
- [ ] `Array.prototype`: copyWithin/toSorted/toReversed/toSpliced/with/... (not written yet); species constructors
- [x] Prototypes (`[[Prototype]]` chain for get/set/has), `this`, `new`, `instanceof`, `in`, `Object.create/getPrototypeOf/setPrototypeOf`
- [x] Classes : declarations (block-scoped, TDZ) and expressions (named ones bind their name inside), constructors, methods, getters/setters, static methods, computed and numeric method names, instance fields (defined on `this` before the constructor body, by a hidden initialiser function the runtime calls from `[[Construct]]`), static fields, `toString` giving the class source; calling a class without `new` throws with V8's message
- [x] `extends` and `super`: `super(...)` (spread too, also from arrows), `super.x`/`super[k]` reads and calls in methods, accessors, static members, field initialisers and arrows; default derived constructors; `extends null`; V8's errors (bad parent, `this` before super(), super() twice, returning a primitive); subclasses of Error, Map, Set, Array, Object (`tests/cases/class-extends.js`)
- [ ] Assigning to or deleting `super.x` (compile error), `super` in object literal methods (compile error), `new.target` expressions (only derived constructors have it, internally)
- [ ] Extending String/Number/Boolean (no wrapper objects) or Function (no eval); native parents only get the subclass prototype after they've built the object, so a native constructor can't see newTarget otherwise
- [ ] Private members (`#x`, `#m()`, `#x in o`), static blocks, `accessor` fields, computed field names (compile errors now)
- [ ] A class constructor returning a primitive other than undefined should throw; it is ignored
- [x] `Map` (`map.c`): insertion-ordered hash table, SameValueZero keys, get/set/has/delete/clear/size/forEach, `new Map(array of entries)`
- [x] `Map` iterators (keys/values/entries/@@iterator), `new Map(iterable)`; `Set` (add/has/delete/clear/size/forEach, iterators, `new Set(iterable)`); `WeakMap`, `WeakSet` (objects and unregistered symbols as keys)
- [ ] `WeakMap`/`WeakSet` hold their keys strongly (no ephemerons in the GC yet)
- [ ] A Map/Set iterator abandoned before its end keeps that map from compacting deleted entries (it only grows)
- [ ] Wrapper objects (`new String`, `Object(1)`) trap; `this` of primitive methods is the primitive
- [x] Symbols (`Symbol()`, `Symbol.for/keyFor`, `description`, the well-known symbols, symbol property keys kept apart from string keys, `getOwnPropertySymbols`, copied by assign/spread)
- [ ] Symbol wrapper objects (`Object(sym)`)
- [ ] BigInt
- [x] RegExp objects: literals and `new RegExp` (source with `/` escaped, canonical and validated flags, the flag getters, `lastIndex`, `toString`)
- [x] RegExp matching (`regexp.c`): a backtracking engine compiled to bytecode, with the backtrack stack on the heap. ES2024 syntax with Annex B (octal escapes, literal `{`/`]`, `\8`), flags dgimsuy, captures, named groups, backreferences, lookahead and lookbehind (matched right to left), lazy and counted quantifiers, V8's syntax error messages. `exec`/`test`, `@@match/matchAll/replace/search/split` (generic over a user-defined `exec`, `Symbol.species`), and `String.prototype.match/matchAll/replace/replaceAll/search/split`
- [ ] RegExp: `\p{...}` property escapes trap; `v`-flag set operations and nested classes trap; modifiers `(?i:...)` trap; duplicate named groups (in different alternatives) are a SyntaxError; `RegExp.escape`, `compile`, the legacy `RegExp.$1`
- [ ] RegExp case-insensitive matching only knows ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic (no Unicode case-folding tables, also missing for `toUpperCase` of non-Latin-1 strings)
- [ ] RegExp literals are compiled each time they are evaluated; cache per literal
- [ ] Invalid RegExp literals are a runtime SyntaxError, not an early error
- [ ] String concatenation copies: building a long string piece by piece is quadratic (ropes, or a builder in `+=` loops). `repeat`, `replace` and `replaceAll` use buffers
- [ ] int32 fast path in the value representation (tags 0xFFFA..0xFFFF reserved)

### Functions
- [x] Closures and nested functions (block-scoped function declarations are hoisted to their block)
- [x] Function expressions (named ones see their own name) and arrow functions (lexical `this`/`arguments`)
- [x] Functions as values, with `name` inference (`const f = () => {}`, object keys), `length`, `toString` returning the source text
- [x] `Function.prototype.call/apply/bind`; intrinsics as values (`[1, 2].forEach(print)`)
- [ ] Function names for computed keys; `new.target`; `bind` of a bound function's `instanceof`
- [x] Default parameters (evaluated left to right, in the TDZ of later parameters, can't see body `var`s)
- [x] Rest parameters
- [x] Spread arguments, also with `new` and method calls
- [x] `arguments` (strict, unmapped), built from argv by functions that mention it (or whose arrows do)
- [ ] Adding elements to `arguments` or assigning `arguments.length` traps
- [x] Method calls (`o.f()`, `o[k]()`) with `this`; calling a non-function throws with V8's message (`TypeError: o.f is not a function`, `o["f"]` printed as `o.f`)
- [ ] Generators
- [ ] async/await and Promises (currently trap)
- [x] Duplicate top-level functions and `var f; function f(){}` are errors (correct: we parse as a module, where top-level functions are lexical; node rejects both too)
- [ ] Duplicate function declarations in one function body are an error here; in JS the last one wins

### Variables
- [x] `var` (function-scoped and hoisted, also from blocks/loops/switch/labels)
- [x] Top-level `let`/`const`/`var` are LLVM globals visible to top-level functions
- [x] TDZ for `let`/`const`/parameters: checked at compile time where the order is static, at run time (a `HOLE` value in the slot) for `switch` scopes and top-level `let`s read from functions
- [x] TDZ violations throw a `ReferenceError`
- [x] `for (let ...)` and `for (let/const ... in ...)` get a fresh binding per iteration when closures capture it
- [x] Assigning to a `const` traps with `TypeError: Assignment to constant variable.` only when that code runs (after the TDZ check, so the ReferenceError wins)
- [x] Const assignment throws a `TypeError`
- [x] Destructuring in `let`/`const`/`var` declarations, parameters (also rest parameters) and assignment: object patterns (shorthand, renames, computed keys, defaults, nesting, `...rest`) and array patterns (holes, defaults, nesting, `...rest`), with anonymous defaults named after their binding; destructuring null/undefined throws a TypeError
- [ ] V8's message for destructuring null/undefined names the first property and the source (`Cannot destructure property 'a' of 'n' as it is null.`); ours is `Cannot destructure 'null' as it is null.`
- [ ] Array patterns read arrays by index; anything else (strings, Maps, iterables) traps (should use the iterator protocol, which exists now)
- [x] Destructuring in `for...of` heads and `catch` parameters
- [ ] Destructuring in `for...in` heads
- [x] A global object (`globalThis`, runtime/src/global.c): a name no scope binds is its property; reading a missing one throws a ReferenceError, `typeof` gives `"undefined"`, assigning to a missing one throws (no implicit globals). The kernel's host globals are injected by esbuild and also put on it, with `window` and `self`
- [ ] The built-in constructors (`Object`, `Map`, ...) are read from runtime variables, not the global object, so replacing `globalThis.Map` (a polyfill) doesn't change what `Map` means
- [ ] Global object lookups are linear property scans (see hidden classes below)
- [x] Built-in globals are values: `Object`, `Function`, `Array`, `String`, `Number`, `Boolean`, `Map` (and their static methods: `Object.keys/values/entries/assign/create/getPrototypeOf/setPrototypeOf`, `Array.isArray/of`, `Number.isInteger/isFinite/isNaN/parseInt/parseFloat`, `String.fromCharCode/fromCodePoint`, `Object.fromEntries`)
- [x] `Error`, `TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`, `EvalError`, `URIError`: with or without `new`, `message`, `cause`, `name`, `Error.prototype.toString`, prototype chains, `[object Error]`
- [ ] `Error.prototype.stack`, `Error.captureStackTrace`, `AggregateError`
- [x] `Math`: abs, ceil, clz32, floor, fround, imul, max, min, pow, random (xorshift128+, fixed seed), round, sign, sqrt, trunc, the constants
- [ ] `Math`: log/exp/sin/cos/atan2/hypot/cbrt/... (need correctly rounded or libm-quality implementations)
- [x] `JSON.parse`/`JSON.stringify` (`runtime/src/json.c`): the spec's algorithms (toJSON, replacer functions and arrays, gaps, reviver) with V8's error messages, the circular structure one included (`tests/cases/json.js`, checked against node)
- [ ] JSON: the reviver gets no third `context` argument (`{source}`, node 22+); no `JSON.rawJSON`/`isRawJSON`; parse and stringify recurse in C, so very deep nesting overflows the stack instead of throwing a RangeError; V8 elides the middle of a long circular-structure chain, we print all of it
- [x] `parseInt`/`parseFloat` (globals, also `Number.parseInt`/`parseFloat`): decimal digits correctly rounded through StringToNumber
- [ ] `parseInt` with a radix other than 10 accumulates in a double: inexact past 2^53 (V8 is exact for powers of two)
- [ ] `encodeURIComponent` (React's production error messages use it), `Date`

### Operators
- [x] `==` / `!=` for numbers, booleans, null, undefined
- [x] `==` / `!=` with strings, including string/number mixes
- [x] `==` / `!=` with objects; ToPrimitive in `+`, relational operators, ToNumber and ToString, calling `valueOf`/`toString` (user-defined or inherited)
- [x] `Symbol.toStringTag` in `Object.prototype.toString` (set on the built-in prototypes, `Math`, iterators)
- [ ] `Symbol.toPrimitive`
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
- [x] `for...of` over any iterable, with var/let/const/destructuring/assignment heads, a fresh binding per iteration, and IteratorClose on break, return, outer jumps and throws from the body (not on errors from `next`)
- [ ] `for await`, generators (to write iterators in JS), async iteration
- [x] `throw`, `try`/`catch`/`finally` (optional catch binding, destructured catch parameters), with every completion through finally: break/continue (labeled too), return, and a return/throw/break in finally overriding the pending one
- [ ] `catch (e) { var e }` is a compile error (`var` conflicts with the catch parameter); Annex B allows it
- [ ] Natives with state to restore when a callback throws use `JSOS_TRY` (`join`'s cycle stack, `Map.prototype.forEach`'s iteration count); new natives that keep state across calls into JS need the same
- [ ] A stack overflow (deep recursion) crashes instead of throwing `RangeError: Maximum call stack size exceeded`; in the kernel (a 4 MiB stack in .bss, no guard page) it silently overwrites what lies below the stack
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
- [ ] Built-in method calls (`[].push`) hit a prototype inline cache, but through a C call (see Inline caches)

## Compiler: infrastructure

- [x] Compile-error tests (`tests/errors/*.js`, first line `// error LINE:COL: MESSAGE`)
- [x] `oxc_semantic` runs after parsing: its symbols and references drive the numeric-locals analysis (`numeric.rs`)
- [x] `oxc_semantic`'s early errors (redeclarations, labels, `break`/`continue` targets, ...) are reported, all of them, instead of jsosc's hand-written checks
- [x] Whether a binding is boxed (captured by a nested function), volatile (assigned in a `try`/`catch` of its function) or ever assigned (direct calls to top-level functions) is decided per symbol (`compiler/src/symbols.rs`), not by name over-approximations; only the bindings codegen makes up (`this`, `arguments`, home objects) are still decided by name
- [x] Identifier references find their binding by symbol (`FnCtx::resolve`: the binding with the reference's symbol; unresolved names are global object properties); codegen's own bindings (`this`, `arguments`, home objects) are found by name
- [ ] Report more than the first error
- [ ] test262 harness
- [ ] Multiple architectures (investigated 2026-11-28). `__JSOS_ARCH__` is an esbuild `--define` (kernel/Makefile `ARCH`, `src/arch.d.ts`; only `"x86_64"` yet), and code for one architecture goes behind `if (__JSOS_ARCH__ === ...)` (or `?:`, `&&`/`||`/`??`, `switch`) tested directly. esbuild folds that test to `if (false)` and tree-shakes the modules only the dead branch uses, but keeps the dead branch (which still names what it removed) and doesn't fold through variables
  - [x] Constant conditions (`compiler/src/constant.rs`): when the test of `if`, `?:`, `switch` (discriminant and every case), or the left side of `&&`/`||`/`??`, is a literal, global `undefined`, or `!`/`void`/`typeof`/`-`/`===`/`!==`/`==`/`!=` (no conversions)/`&&`/`||`/`??` of them, only the branch that runs is compiled, so nothing in the other is referenced (`tests/cases/constant-conditions.js` puts `portWrite`, which the host lacks, in each dead branch). The kernel's code is the same size: LLVM already dropped its few such branches
  - [ ] Bindings aren't folded: a `var` (what esbuild makes of a module's `export const`) reads as undefined until its initialiser has run, which code can see. `const ARCH = __JSOS_ARCH__; if (ARCH === ...)` keeps both branches, and the dead one's references
  - [x] An imported intrinsic's function object (wrapping `jsos_intrinsic_NAME` in `jsi.NAME`) is made where code first uses the import as a value, not at start-up, so an import that is only called, or not at all, references nothing more (esbuild keeps external import specifiers whose uses it dropped). `tests/cases/intrinsic-values.js` imports `portWrite`, which the host runtime lacks
  - [ ] Maybe a per-arch intrinsic table (`--arch`), so x86-only intrinsics are compile errors elsewhere
  - [x] The data layout in `ir.rs` is x86-64's, and stays: LLVM needs one to parse the IR (without it, implicit alignments come out wrong and the kernel traps), clang then replaces it with its target's, and the ABI alignments jsosc's IR depends on are the same on any 64-bit little-endian target (the kernel built for aarch64 with it is the same as with aarch64's). `-Wno-override-module` is about the triple, which the IR leaves out
  - Outside the compiler: the runtime's x86 asm (`exception.c` setjmp, `gc.c` register spill, `math.c` sqrtsd), and the kernel's `platform/` and `src/hw/` (io.ts, lapic.ts, vmmouse.ts use port I/O, MSRs, CPUID). Whole driver sets might rather be picked per arch by an esbuild alias (`arch/x86_64/...`) than by `if`s
- [x] x86-64 data layout in the emitted IR; code generated for x86-64-v3 via `-march`
- [x] Target triple left to clang (host tests vs the kernel's `x86_64-unknown-none-elf`): the same IR works for both. Functions are `noredzone` because clang's `-mno-red-zone` doesn't apply to `.ll` input
- [x] Inline number fast paths (`compiler/src/fastpath.rs`): arithmetic, `%` on integers below 2^53, comparisons, `===`/`==`, bitwise ops and shifts (operands below 2^63), unary `-`/`+`/`~`/`!`, `++`/`--`, compound assignment and truthiness compute in place when the operands are numbers (`===` also when neither is a cell), and call the runtime otherwise. About 6x on a scalar integer loop
- [x] Unboxed numbers (`compiler/src/numeric.rs`, `codegen/typed.rs`): `let`/`const` locals that every assignment keeps a number (not captured, not assigned in `try`, every reference in a scope that declares them) live in `double` slots (bindings told apart by `oxc_semantic` symbols); arithmetic and bitwise expressions compute in doubles and int32s and box only where the value leaves typed code (ToNumber/ToInt32 after both operands are evaluated, as the spec orders them); comparisons with a number branch on `fcmp`. About 2x on loops over numbers
- [x] Typed array views (`codegen/typed.rs`): a `const` made with a built-in typed array constructor, and parameters a function indexes and never assigns, read their data pointer, length and kind once; `a[k]` with a numeric key then loads and stores elements directly (out of range: undefined, writes dropped after ToNumber). Parameters a function uses as numbers (and never assigns) are unboxed the same way. Functions with such parameters are compiled in versions picked on entry: when the views are typed arrays and the numbers are numbers, one per element kind when all views share it (bodies up to 4000 bytes) or one with dynamic views, with the numeric analysis redone assuming those parameters; else the generic one
- [x] Counted loops: `for (let i = a; i < b; i++)` (`<=`, `++i`, `i += 1`) whose body doesn't assign `i`, with `b` a numeric expression of literals, locals the loop doesn't assign and views' `length` (evaluated once), or a local that might not be a number, runs with an `i32` counter when `a` and the bound are int32s (else the generic copy, inside which loops aren't versioned again). Its accesses `v[i]`, `v[c + i]`, `v[i + c]` to views, with `c` invariant, are checked once on entry for the whole range: if they are all in bounds, a copy indexes them with plain integer adds and no bounds checks (LLVM vectorises such loops: a fill matches C), else the checked copy runs. ToInt32 of a double has no call (the rare path past 2^63 works on the bits), so it doesn't stop vectorisation either; a loop that LLVM vectorises through ToInt32 conversions can come out slightly slower than scalar
- [x] Integers with known bounds (`codegen/typed.rs`, `Val::Int`; the idea of SpiderMonkey's range analysis and JavaScriptCore's Int52): integer literals, `&` with a non-negative mask, `>>>` and `>>` by a constant, integer typed array elements read in unchecked loops, and `+`, `-`, `*`, `%` of such integers when the result is exactly the double one (within 2^53, never -0) stay in integer registers, in 32 bits when the bounds allow (so LLVM vectorises them in 32-bit lanes); comparisons of two are integer compares; a `const` initialised with one keeps it in an integer slot, and so does a `let` whose every value is one: a range analysis (`numeric.rs`) iterates over its initialiser, assignments and updates to a fixed point, and gives up on a range that keeps growing (a counter in an open loop) or could reach -0 or 2^53
- [x] `Math.sqrt/floor/ceil/trunc/round/abs/min/max/sign/fround/imul/clz32` compile inline (machine instructions, arguments converted in order) while Math is as the runtime made it (`jsos_math_pristine`, cleared when anything changes the Math object); otherwise the call is generic, and a replacement returning a non-number traps, since code may treat the result as a number. About 40x on a loop of distance math
- [x] Inlining (`codegen/inline.rs`): direct calls to small top-level functions (never reassigned; plain parameters; no `this`, `arguments`, nested functions, `try`, `var`, `yield`/`await`; bodies up to 400 source bytes, nested 3 deep, at most 3000 bytes inlined per function) are compiled in place, with the callee's numeric analysis redone for the parameters that receive numbers, views passed through, and a typed (even bounded-integer) result when every return gives a number. Recursion is inlined once. A callee that would get versioned bodies stays a call unless the call site supplies a view for each indexed parameter and a number for each numeric one (inlining `fillRows` into `fill`, whose arguments are module `let`s, made every pixel generic: 22% of the scripted session). The kernel's code grows about 13%; a pixel loop calling a helper per pixel runs about 3x faster
- [x] GC stress mode: building the runtime with `-DJSOS_GC_STRESS` collects every 61 allocations (`JSOS_GC_STRESS_EVERY`) once the runtime is set up and poisons freed cells, so a reference the collector can't see faults. It found the conservative scan missing pointers that clang keeps as bare 48-bit addresses across calls (fixed). Collecting during `jsos_runtime_init` breaks Symbol and friends: some objects made there are only held by C statics that aren't roots (harmless while nothing collects below 4 MiB, but fragile)
- [x] Profiling: `make perf` runs the scripted session without the repaint checks and prints where real time went (`kernel/src/profile.ts`: TSC-timed spans for the event loop and each frame phase), plus a sampling profile at 10 kHz on the LAPIC timer (`profileStart`/`profileDump`, `platform/irq.c`): the instruction pointer and up to 15 return addresses up the frame pointer chain (the kernel, Yoga and jsosc's code all keep frame pointers). `kernel/tools/profile.py` symbolizes it: by part (compiled TypeScript, C runtime, Yoga, platform), self and inclusive time by function, and the compiled TypeScript that calls the busiest runtime functions (`--callers NAME`). CPU exceptions print a backtrace too
- [x] Loops that can't run JavaScript (operators on primitives, locals, typed array views, inline Math, calls of pure top-level functions; `codegen/purity.rs`) get a copy with unguarded inline Math, taken when `jsos_math_pristine` is set at the loop, so pixel loops vectorise; Math.min/max are selects (x86 can't vectorise llvm.minimum/maximum); each versioned copy gets the whole inlining budget (only one runs), and inlining takes bodies up to 600 bytes. gradientRows went 5x faster; `make perf` 1018 -> about 985 ms
- [ ] Pixel loops that still don't vectorise: shadowRows and roundRectRows (ToInt32's out-of-range branch can't be if-converted, and nothing proves those values are in range: there's no floating range analysis), and anything with `continue` or big per-pixel branches
- [ ] Optimisations: parameters (other than views), `var`s, captured variables and function results are boxed, so a value read from a typed array into a `const` is boxed unless written `a[i] >>> 0`/`| 0`; calls that aren't inlined go through argv arrays; named property access is a runtime call; only counted loops whose accesses are unchecked can be vectorised

## Kernel / boot

`kernel/`: `make run` boots it in QEMU (KVM only, `-cpu host`), `make test` (also run by `cargo test`) checks its serial output, `make cases` boots every test case as a kernel of its own.

- [x] First CPU target: x86-64-v3 (QEMU needs KVM with `-cpu host` on a Haswell or newer host); `_start` checks CPUID and says so on COM1 otherwise
- [x] Limine (base revision 6, BIOS and UEFI ISO), `_start` in assembly (enables SSE/AVX via CR0/CR4/XCR0, switches to a 1 MiB stack), linker script
- [x] Kernel platform layer replacing `runtime/src/host.c` (`kernel/platform/boot.c`): COM1 serial for `print`, traps print to serial and halt
- [x] Serial "hello" from TS in QEMU (`kernel/src/main.ts`, compiled with `tsc` then `jsosc`)
- [x] Page allocator: the largest usable region, bumped, with freed ranges on an address-ordered free list (merged, first fit), so the GC's blocks are reused
- [ ] Only the largest usable memory region is used
- [ ] Chess: the engine searches on the event loop's thread, so the desktop (pointer included) stops while it thinks: about 2 s a move at Hard (level 3), which runs about 3.5x slower than under node; a worker or a search that yields would fix it. You always play white, pawns always become queens (the engine's rule), and the window borrows the `programs` icon (there is no chess icon among the Windows 95 ones)
- [ ] Known bug: in the modern look, System Monitor's and About's content sticks out of their windows (16 and 5 px; react-fb's `render:` lines) when the CPU's name is long enough to wrap (48 characters does). `make test` gives QEMU a short one, `jsOS test CPU`, so its output doesn't depend on the host; the default window sizes fit the classic look only
- [ ] Task Manager: no per-app CPU or memory (one address space, one thread: apps show CPU 00 and "shared" memory), no kernel/user split for the CPU graph's red line, "PF Usage" etc. relabeled to the GC heap; the history graphs are built from 1-pixel boxes (an `fbLine` intrinsic would be cheaper); the menu bar underlines its access keys but Alt+letter does nothing yet, and drop-down items have no mnemonics
- [ ] IDT and exception handlers: a CPU fault now triple-faults (QEMU with `-no-reboot` just exits)
- [ ] Interrupt handlers must save/restore SSE/AVX state (`xsave`): all code, runtime included, uses vector registers
- [ ] Intrinsics: port I/O, MMIO / volatile access, inline asm, interrupts (serial is in C until then)
- [ ] `print` writes `\n`, not `\r\n`; real serial terminals may want the latter
- [x] Framebuffer from Limine (32 bpp, 8-bit RGB channels in any order) with a back buffer; fills, `fbPresent`, clipping, `fbGradient`, `fbRoundRect` and `fbShadow` (antialiased rounded rectangles and soft rounded shadows, from signed distances), `fbCursor` (an antialiased arrow), surfaces (offscreen images with premultiplied alpha, `Uint32Array`s since fb.ts owns the drawing state, blended onto the back buffer by `fbCompose`). `make run` leaves out `isa-debug-exit` and passes `-rtc base=localtime`
- [x] Icons: Windows 95's (`kernel/icons/*.ico`, from github.com/trapd00r/win95-winxp_icons: shell32's, and Notepad's, Calculator's, Minesweeper's, MS-DOS Prompt's, System Monitor's and Object Packager's from Windows 98, the same pictures), embedded and decoded in `platform/fb.c` (BMP .ico frames of 1-32 bits; the 16-color 16x16 and 32x32 ones), drawn by `fbIcon` and react-fb's `icon` style; whole-factor scaling only, selected icons dithered with the highlight as Windows did. The modern look uses them too
- [ ] Icons: they're Microsoft's artwork, fine for a hobby desktop but not for anything distributed; only the 12 the shell uses are embedded, by name in two lists (`ICON_FILES` in fb.c, `ICONS` in fb.ts) that must agree
- [x] Power off (`shutdown`, the power button: ACPI S5 through AML on QEMU's q35, then isa-debug-exit)
- [ ] Other framebuffer formats (16/24 bpp, BGR masks wider than 8 bits) are ignored: the kernel just has no screen
- [ ] No pixel test against reference images: `make test` checks serial, and that every commit's incremental repaint matches a full repaint (react-fb's `verify`), not what the screen looks like. Check the screen with QEMU's `screendump` (the kernel must stay up until it's taken, e.g. wait for a byte on serial)
- [x] React renderer on the framebuffer (`src/react-fb.ts`): `View`/`Text` (nested `Text` = colored spans, word wrap), style props width/height, flexDirection, flexGrow, alignItems/alignSelf, justifyContent (start/center/end/space-between), gap, padding/paddingX/paddingY, backgroundColor, borderWidth/borderColor, `bevel` (classic 3D edges: raised, window, pressed, sunken, status, thin), color (inherited); damage-tracked repaints. `src/react-demo.tsx` renders its App to serial (through a context that hands App the host components to use); the screen belongs to the desktop shell
- [x] Layout is Yoga 3.2.2 (`kernel/platform/third_party/yoga`, MIT; the `<iostream>` include in `node/Node.cpp` removed), compiled as freestanding-ish C++ against the host's libstdc++ headers (`kernel/platform/cxx.cpp` has new/delete, the throw hooks, fmod), behind `layout*` intrinsics (`kernel/platform/layout.cpp`) and `kernel/src/layout.ts`: React Native's flexbox (shrink, basis, wrap, min/max, percentages, margins, absolute positions, aspect ratio, display none). Every View and outermost Text is a Yoga node; a Text is measured by a JS callback that wraps its text; Yoga's caches make layout incremental
- [ ] Boxes don't shrink unless given flexShrink (React Native's default), so text in a row next to other boxes needs `flexShrink: 1` (or the shell's `FILL`)
- [x] `numberOfLines` on Text: extra lines dropped, the last cut short with "…"
- [x] A frame only looks at what changed: `readLayout` descends into a box only if Yoga laid it out again (it never lays out what is inside a box it didn't), it moved, or something inside it changed (`subtreeDirty`, marked up the tree), and `diff` skips subtrees `readLayout` found unchanged (12 windows open, typing: 4.9 ms a frame before, 1.5 ms after)
- [ ] Damage rectangles merge when they touch, so two small changes at opposite corners of the screen still repaint separately, but a change next to a large one repaints their bounding box
- [x] Input: PS/2 keyboard and mouse (wheel) and QEMU's vmmouse, interrupt-driven, in TypeScript; react-fb events (`onMouseDown/Up/Move/Enter/Leave`, `onClick`, `onDoubleClick`, `onWheel`, `onKeyDown/Up`, focus, `autoFocus`, `focusScope`); the mouse pointer is drawn over the screen in C (`fbCursor`)
- [x] Real time: TSC calibrated with the PIT, RTC wall clock; the event loop runs in real time when interactive
- [x] Keys before the first click go to the first box with onKeyDown (the screen acts as a focus scope); apps stop only the keys they use, so the shell's shortcuts (Ctrl+Alt+T, Alt+F4, Meta) work from inside them
- [ ] Keyboard layouts other than US; key repeat is the keyboard's own typematic repeat
- [ ] USB keyboards and mice (only PS/2, which QEMU and most PCs' firmware emulate)
- [ ] react-fb: scrolling is the shell's ScrollView (an absolutely positioned child moved up); `overflow` only affects layout (painting always clips children to their parent), no `zIndex`, borderRadius doesn't clip children (gradients do get rounded corners)
- [ ] Padding is pixels only in react-fb (Yoga takes percentages, but painting text needs the inset)

### Shell rework (decided 2026-11-28)
- [x] Phase 0: check every commit's incremental repaint against a full one (`fbSnapshot`/`fbCompare`, react-fb's `verify` option: on in `make test`, or with `-fw_cfg name=opt/jsos/verify,string=1`). It found that restacking (a raised window) and hiding damaged nothing; both fixed
- [x] Phase 1: `verify` also reports boxes sticking out of their parent's content box; fixed all it found (IRQ counts and Devices/Packages cards in the classic look, classic title-bar glyphs, the calculator's window, Monitor's chart bars, taskbar buttons pushing the clock off screen with many windows open)
- [x] Phase 2a: Yoga as react-fb's layout (a node per box, style props sent when they change, text measured through a JS callback; an exception there is caught and rethrown after Yoga returns, so it never crosses C++ frames)
- [x] Phase 2a, part 2: apps lose their `width - N` arithmetic (`FILL` = grow/shrink from a zero basis, percentages, flexWrap; taskbar buttons shrink, their titles cut by `numberOfLines`); the calculator's keys fill its window
- [x] Phase 2b: a compositor: a box with the `layer` prop (windows) paints into a surface of its own (`newSurface`/`target` in fb.ts, premultiplied alpha, so rounded corners and shadows blend), with its own damage in its own coordinates, and the screen composes it (`fbCompose`) where it falls in paint order; moving or raising a window repaints nothing inside it. `verify` paints straight onto the screen, so it checks compositing too (within 2 per channel: blending into a transparent surface rounds twice)
- [x] Phase 2b, part 2: a frame loop: commits only move the focus and schedule a frame (at most 60 a second), which lays out, repaints and presents once however many commits came before it (react-fb's `onFrame` stats, Monitor's Frames row)
- [ ] Input between a commit and its frame hits boxes where the last frame put them (up to 17 ms old)
- [ ] Layers: the start menu could be one; a surface is kept at its box's size (a window resized pixel by pixel reallocates each time); at most 255 surfaces
- [x] Phase 3, part 1: `Window`'s memo works (plain-valued props; it renders its app itself), so a drag re-renders only the window being dragged; the look changes `C` when it is set and squares corners in a layout effect, not as side effects of rendering
- [x] Phase 3, part 2: colors come from the theme context (`const C = useColors()`, `useTerminalColors()`), not a module-level `C` swapped in place, so a look change re-renders whatever reads them, memoized or not (no `look` props); icons and terminal output name a color role, resolved when drawn
- [x] Phase 3, part 3: dragging a window renders nothing: react-fb's `nudge(box, dx, dy)` shows a box moved without a render or a layout pass (a window's surface just moves); the window manager hears the final position on release, and a layout effect drops the nudge in the same commit. The window manager now hears when the desktop's size changes (the taskbar's height differs between looks)
- [ ] `test.expected` has the bytes each npm package leaves in the bundle (`npm ls`), which move when esbuild renames a package's identifiers to dodge new top-level names in the kernel's own code
- [ ] Phase 3, rest: ScrollView on Yoga's `overflow: scroll` (it works as it is: an absolutely positioned child moved up); resizing still renders and relays out the window at every step (it has to), and reallocates its surface
- [x] TrueType text: DejaVu Sans through stb_truetype, antialiased, kerned, with a glyph cache; `fontSize` style in react-fb, which wraps text by measured pixel widths
- [x] Antialiasing: `borderRadius` corners (fill, outline, gradients), shadows and the mouse pointer get per-pixel coverage from the shape's signed distance (`fbRoundRect`, `fbShadow`, `fbGradient`'s radius in platform/fb.c)
- [ ] `shadow` assumes an opaque box: `fbShadow` skips the pixels the box covers, so a translucent box with a shadow shows a hole
- [x] Font styles and complex scripts: `fontFamily` (sans-serif/serif/monospace), `fontWeight`, `fontStyle` in react-fb (spans too); OpenType shaping by kb_text_shape (Arabic joining, Indic reordering, marks, ligatures, kerning) with Noto fallbacks, bidi run reordering, RTL paragraphs aligned right. The demo's task list is monospace so its columns line up, and a panel shows the fonts and scripts
- [ ] Text gaps: no CJK, emoji or other scripts beyond Latin/Greek/Cyrillic/Arabic/Hebrew/Devanagari/Thai (missing glyphs show as .notdef); fallback fonts have no italics; spans can't change `fontSize`; wrapping only breaks at spaces (Thai has none) and a word too long for a line is split by code points, not graphemes; bidi neutrals next to numbers can land on the wrong side (`19!` in an RTL line) and explicit embedding/isolate controls are ignored (kb_text_shape limits); no `textAlign`; widths are shaped again on every measure (no shaping cache); blending is in gamma-encoded sRGB; the glyph cache is emptied all at once when it fills
- [ ] `fbPresent` copies without waiting for vblank (tearing is possible); the back buffer is never freed
- [ ] QEMU's `isa-debug-exit` (port 0xF4) is written when `jsos_main` returns or traps, so tests can end QEMU; harmless elsewhere, but make it a debug-build option if it ever matters

## Hardware: ACPI, PCI, interrupts (in progress)

Drivers are TypeScript (`kernel/src/hw/`); C (`kernel/platform/hw.c`) only does what takes an instruction: port I/O, MSRs, CPUID, physical memory (`mapPhys` maps what Limine's direct map lacks, uncached for device registers), the RSDP pointer, and (milestones 3-4) the IDT and the interrupt entry itself. TypeScript never runs inside an interrupt: the runtime isn't reentrant (allocation, GC, the exception handler stack), so the C handler records the vector, masks a level-triggered line, sends EOI and returns, and the TS handler runs from the event loop. No BigInt yet: 64-bit registers are read as 32-bit halves, physical addresses fit in doubles.

- [x] 0. Primitives: `portRead/Write`, `msrRead/Write`, `cpuid`, `mapPhys`, `physRead/Write`, `acpiRsdp`, `halt`; `src/hw/io.ts` wraps them (`Phys` windows onto physical memory)
- [x] 1. ACPI in TS (`src/hw/acpi.ts`): RSDP, XSDT/RSDT, checksums, MADT (LAPICs, IOAPICs, ISOs, NMIs), MCFG, FADT (PM1 event/control blocks, GPE blocks, button flags), HPET, logged at boot
- [x] 1b. AML interpreter in TS (`src/hw/aml/`, after uACPI): the DSDT and SSDTs are run as they're parsed (recursive descent, `interpreter.ts`), the namespace built from them, then initialised as uACPI does (`index.ts`: `_REG` for the spaces with handlers, `\_INI`, `\_SB._INI`, each present device's `_STA`/`_INI`, `\_PIC(1)`). Every ACPI 6.5 opcode but Load/Unload; NT's store semantics (uACPI's: a named Integer/String/Buffer keeps its type and takes the source's bytes; locals, arguments and package elements are overwritten unless they hold a reference); 32-bit integers for revision 1 tables; 64-bit integers are `U64` pairs of halves (`u64.ts`, no BigInt); methods' names are temporary; `_OSI` answers the Windows strings uACPI does, `\_OS` is "Microsoft Windows NT", `\_REV` 2. Regions (`regions.ts`): SystemMemory, SystemIO, PCI_Config (ECAM, else 0xCF8; the function from `_ADR`, the bus and segment from the root bridge's `_BBN`/`_SEG`), CMOS, DataTableRegion; Field/IndexField/BankField with access widths and Preserve/WriteAsOnes/WriteAsZeros; BufferFields. The terminal's `aml` command lists the namespace (`aml ls \_SB_ 2`) and evaluates names (`aml eval \_SB_.PCI0._CRS`). Developed against QEMU's q35 DSDT (dumped from the machine, run on the host under node with fake intrinsics)
- [x] 1c. Power off (`src/hw/power.ts`, uACPI's sleep.c for S5): SLP_TYP from evaluating `\_S5`, `\_PTS(5)`, `\_SI._SST(0)`, then interrupts off, WAK_STS cleared, every event disabled, and SLP_TYP written to PM1 control before SLP_EN (two writes)
- [x] 1d. ACPI events (`src/hw/events.ts`, after uACPI's event.c): ACPI mode through SMI_CMD, all fixed events and GPEs disabled and cleared, then the fixed power button and every GPE with a `\_GPE._Lxx`/`_Exx` method enabled; the SCI routed (level, active low unless the MADT overrides it: on QEMU GSI 9, high). Its handler (from the event loop) clears and handles fixed events and runs GPE methods (edge: cleared first; level: after). `Notify` prints and goes to `onNotify`; a PNP0C0C device notified with 0x80 counts as the power button. The power button prints `acpi: power button pressed` and shuts down like the start menu (the shell's `onShutdown`; `onPowerButton` sets it). On QEMU: the window's Machine > Power Down, or `system_powerdown` in the monitor. CPU hotplug (`device_add` with `-smp 1,maxcpus=2,cores=2`) runs `_E02`, which notifies the new processor
- [ ] AML: no EmbeddedControl handler (laptops' EC regions and `_Qxx` query methods), nor SMBus/IPMI/GPIO/GenericSerialBus/PCC regions (an access throws: the method fails); Load (from a region) and Unload throw (LoadTable works)
- [ ] AML: one thread, so Acquire always succeeds (mutexes only count), Wait on an Event that isn't signalled times out at once, and Sleep/Stall spin
- [ ] AML: nothing reads `_PRT`, `_CRS`/`_PRS` (no resource template decoder) or sets link devices yet; Notify values other than the power button's are only printed (no device check/eject, no thermal zones); no `_PRW` wake GPEs, `_TTS`, S1-S4, sleep button or RTC alarm handling (they're logged); hardware-reduced ACPI (the GED device, sleep control/status registers) has no events
- [ ] AML: a load error skips the rest of the Scope/Device body it's in (uACPI aborts the table); method errors fail the evaluation (printed) and leave whatever it had done
- [x] 2. PCI over ECAM in TS (`src/hw/pci.ts`): buses walked from bus 0 through bridges, multi-function devices, BARs (sized, 64-bit), capability lists, vendor/device/class names (a small table); the Devices app, `lspci` and `acpi` in the terminal
- [x] 3. IDT and CPU exceptions in C (`platform/irq.c`, built `-mgeneral-regs-only`): a crash report (vector, RIP, CR2 and what kind of access, error code, registers) on serial and the screen instead of a triple fault; `crash --yes` in the terminal shows it
- [ ] Exceptions run on the faulting stack: a kernel stack overflow double-faults into a triple fault. Needs our own GDT with a TSS and an IST stack for #DF (and NMI, #MC)
- [x] 4. Interrupts: the 8259s remapped and masked (`src/hw/pic.ts`), the LAPIC (`lapic.ts`: spurious, error and timer vectors, MADT NMI pins, self-IPI) and IOAPICs (`ioapic.ts`) programmed from TS, ISA IRQs routed through the MADT's overrides, `src/hw/irq.ts` (`onIsaIrq`/`onGsi` give a vector and handler, `dispatch` runs them from the event loop, counts; level-triggered lines are masked by the C entry on arrival and unmasked after the handler). The C entry records the vector in a bitmap and sends EOI; `irqTake`/`irqWait` in `platform/hw.c`. The event loop halts in `irqWait(deadline)` with the LAPIC timer in TSC-deadline mode armed for the next timer (tickless): an idle desktop uses ~0.5% of a core instead of 100%. Boot self-test with a self-IPI; the Devices app shows live counts, System Monitor the CPU load, `uptime` the halted share
- [ ] Without TSC-deadline support `irqWait` spins until a deadline (no LAPIC timer calibration or HPET fallback yet)
- [x] 5. Interrupt-driven PS/2 in TS (`src/hw/ps2.ts`: i8042 setup, the IntelliMouse wheel knock, scancode set 1, mouse packets; `hw/vmmouse.ts` on IRQ 12 through a `vmwareBackdoor` intrinsic); `platform/input.c` is gone, and with it the last polling
- [ ] 6. MSI/MSI-X for PCI devices (legacy INTx routing needs `_PRT`: the interpreter can evaluate it now), with a first PCI driver

## DOM and CSS (planned)

Goal: `<div>`s and real CSS in the kernel, ideally with unmodified `react-dom`. Nothing here exists yet.

Decided (2026-11-28):
- Real, unmodified `react-dom` running on a DOM we implement (not DOM-flavoured react-fb host components).
- Layout: flexbox is Yoga's (C++, vendored into `kernel/platform/`, the same engine react-fb moves to); block and inline formatting contexts are written in TS. Not Taffy. (Revised 2026-11-28: it was a TS engine grown from react-fb's flexbox.)

Compiler/runtime gaps it needs:
- [x] `class extends` / `super` (a DOM is `Node` > `Element` > `HTMLElement` > `HTMLDivElement`)
- [x] RegExp matching and `String.prototype.replace/match/split` with RegExps (react-dom validates attribute names and hyphenates style names with RegExps; CSS libraries too)
- [x] `globalThis`/`window`/`self` globals (react-dom checks `typeof window` to decide whether it can use the DOM); `document` comes with the DOM

DOM (TS, `kernel/src/dom/`):
- [ ] Node tree: `Document`, `Element`, `Text`, `Comment`, `DocumentFragment`; appendChild/insertBefore/removeChild/replaceChild, parentNode/childNodes/firstChild/nextSibling, `textContent`, `nodeValue`; `window.document`
- [ ] Attributes, `id`, `className`/`classList`, `dataset`, `namespaceURI` (react-dom asks for it), `ownerDocument`
- [ ] `element.style` as a `CSSStyleDeclaration` (setProperty/removeProperty, camelCase and custom properties)
- [ ] Events: `EventTarget`, capture/target/bubble, `preventDefault`/`stopPropagation`, react-dom's delegation on the root container
- [ ] Mutation marks layout/style dirty and feeds the existing damage-tracked repaint

CSS:
- [ ] Tokenizer and parser (CSS Syntax Level 3), `<style>` text and inline styles
- [ ] Selectors: type, class, id, `*`, attribute, descendant/child/sibling combinators, `:hover`/`:focus`/`:first-child`/`:not()`; specificity
- [ ] Cascade (origin, specificity, order, `!important`), inheritance, a user-agent stylesheet (`div` is block, `span` inline, ...)
- [ ] Values: px, em, rem, %, vw/vh, `calc()`, colors (hex, rgb/hsl, named), custom properties (`var()`)
- [ ] Layout: block and inline formatting contexts (normal flow, line boxes, inline text wrapping), margins (with collapsing), box-sizing, flexbox (reuse react-fb's), position relative/absolute/fixed, overflow clipping and scrolling, `display: none`
- [ ] Paint: backgrounds, borders (per side), border-radius, text, opacity, z-index stacking contexts
- [ ] Input: wire react-fb's pointer and key dispatch (interrupt-driven PS/2, see Hardware) to DOM events for `:hover`, clicks and keyboard events
