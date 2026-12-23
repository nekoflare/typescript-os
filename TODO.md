# TODO

What's missing, known bugs and open decisions, and nothing else: what's decided is in `DESIGN.md`, what's done in the history.

## Open decisions

- [ ] Integers are doubles: NaN-boxing has no integer tag, so a counter, an accumulator or `this.pc++` is checked, converted to int32 and back and boxed at each step, and a loop-carried one is a chain of that through memory (V8 keeps such values as small integers in registers). It's most of what's left between jsosc and V8 on small benchmarks (a byte loop 10×, a loop of inlined calls on a top-level `let` 8×). An integer tag in the NaN-boxing (the whole runtime: every number check), or jsosc speculating that a variable stays an integer and falling back to a double when it doesn't?
- [ ] Icons: they're Microsoft's artwork, fine for a hobby desktop but not for anything distributed; only the ones the shell uses are embedded, by name in two lists (`ICON_FILES` in fb.c, `ICONS` in fb.ts) that must agree

## Compiler: language features

### Values and types

- [ ] StringToNumber's slow path divides bignums a bit at a time (a few µs); add Eisel-Lemire before it if parsing numbers ever shows up in a profile
- [ ] No `localeCompare`
- [ ] String concatenation copies, so `s += x` in a loop is quadratic (ropes); the built-ins that build strings use a buffer (`jsos_strbuf`)
- [ ] Inline caches: one shape per site (no polymorphic caches: a miss is read by the runtime's stub cache, but it's a call, and at a site whose objects come in random kinds a mispredicted branch too, about half of a tree walker's time; a call's cache of its callee is filled once and misses for good after), prototype hits only one level up, a getter that isn't inlined is a C call (`jsos_get_ic`), misses cached only for plain objects; `in`/`hasOwnProperty` and deleting use the generic path; the epoch is global, so defining any setter or read-only property drops every cached addition
- [ ] A function with a `try` (or a `for...of` or `for await` in a coroutine) has a `setjmp`, and GCC keeps every variable live across one in memory throughout the function, its loops included (a for...of elsewhere leaves a `jsos_closer` instead: 7% of a small decoder)
- [ ] No `Proxy` (Reflect is there, but nothing to forward to it from traps)
- [ ] `defineProperty` on array elements with non-default attributes or on functions' `name`/`length` traps (so an element can't be frozen alone); arguments objects' `length` is described like an array's
- [ ] Functions' `name` and `length` are virtual and can't be deleted or redefined; bound functions' are own properties
- [ ] Encoding, not yet: the other legacy encodings (ISO-8859-x, KOI8, Shift_JIS, GBK, ...: a RangeError), `TextEncoderStream`/`TextDecoderStream`, subclassing the two
- [ ] Array elements are dense storage: writing past index 2^24 traps (no sparse/dictionary mode)
- [ ] BigInt64Array/BigUint64Array, DataView's Float16 methods, resizable/transferable/detached buffers, subclassing typed arrays, `toSorted`/`with`/`toLocaleString`; `"-1"`-style canonical numeric string keys on typed arrays are ordinary properties; `Object.defineProperty` on typed array elements is not special-cased; the getters accept any receiver instead of throwing
- [ ] `Array.prototype`: copyWithin/toSorted/toReversed/toSpliced/with/... (not written yet); species constructors
- [ ] Assigning to or deleting `super.x` (compile error), `super` in object literal methods (compile error), `new.target` expressions (only derived constructors have it, internally)
- [ ] Extending String/Number/Boolean (no wrapper objects) or Function (no eval); native parents only get the subclass prototype after they've built the object, so a native constructor can't see newTarget otherwise
- [ ] Static blocks, `accessor` fields, computed field names (compile errors now)
- [ ] A class constructor returning a primitive other than undefined should throw; it is ignored
- [ ] `WeakMap`/`WeakSet` hold their keys strongly (no ephemerons in the GC yet)
- [ ] A Map/Set iterator abandoned before its end keeps that map from compacting deleted entries (it only grows)
- [ ] Wrapper objects (`new String`, `Object(1)`) trap; `this` of primitive methods is the primitive
- [ ] Symbol wrapper objects (`Object(sym)`)
- [ ] BigInt: no wrapper objects (`Object(1n)`); multiplication is schoolbook and division Knuth's (no Karatsuba, no fast paths for small values: every result is a heap cell)
- [ ] BigInt in typed code (numeric.ts): `a - b` is a number only when an operand is known not to be a BigInt (a number, or a typed array element), so arithmetic on two unknown values (`o.x * o.y`) is boxed and generic now, and a numeric `let` needs a known operand. A mixed operation's TypeError comes before the other operand's ToPrimitive in typed code (the spec converts both first)
- [ ] Date: no time zones: local time is UTC (getTimezoneOffset() is 0), and the RTC is taken as UTC, but `make run` starts QEMU with `-rtc base=localtime`, so there Date's UTC is really local time. No `Intl` (toLocale*String ignore their arguments); legacy parsing accepts less than V8's; `getYear` but no `setYear`; no NTP (an RTC that's wrong stays wrong)
- [ ] RegExp: `\p{...}` property escapes trap; `v`-flag set operations and nested classes trap; modifiers `(?i:...)` trap; duplicate named groups (in different alternatives) are a SyntaxError; `RegExp.escape`, `compile`, the legacy `RegExp.$1`
- [ ] RegExp case-insensitive matching only knows ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic (no simple case folding tables; `kernel/runtime/src/casemap.h` has the case mappings, which `/i` without `u` could use)
- [ ] `toLocaleLowerCase`/`toLocaleUpperCase` ignore their locale argument (no Turkish, Azeri or Lithuanian mappings)
- [ ] RegExp literals are compiled each time they are evaluated; cache per literal
- [ ] Invalid RegExp literals are a runtime SyntaxError, not an early error
- [ ] int32 fast path in the value representation (tags 0xFFFA..0xFFFF reserved)

### Functions

- [ ] Function names for computed keys; `bind` of a bound function's `instanceof`
- [ ] Adding elements to `arguments` or assigning `arguments.length` traps, and deleting `arguments.length` throws a TypeError (V8 deletes it); compiled `.length` reads (`jsosf_get_length`) take an arguments object's length slot as its length, which stops being so once these are supported
- [ ] `Promise.try` wraps a promise its callback returns, as V8 in node 26 does; test262 has a newer change (return it as is)
- [ ] Top-level `await` (a module's) is a compile error
- [ ] Duplicate function declarations in one function body are an error here; in JS the last one wins

### Variables

- [ ] V8's message for destructuring null/undefined names the first property and the source (`Cannot destructure property 'a' of 'n' as it is null.`); ours is `Cannot destructure 'null' as it is null.`
- [ ] A `return()` of a generator suspended in a default inside an array pattern (`[a = yield] = it`) doesn't close the pattern's iterator
- [ ] Destructuring in `for...in` heads
- [ ] The built-in constructors (`Object`, `Map`, ...) are read from runtime variables, not the global object, so replacing `globalThis.Map` (a polyfill) doesn't change what `Map` means
- [ ] Global object lookups are linear property scans
- [ ] `Error.prototype.stack`, `Error.captureStackTrace`
- [ ] JSON: the reviver gets no third `context` argument (`{source}`, node 22+); no `JSON.rawJSON`/`isRawJSON`; parse and stringify recurse in C, so nesting deeper than the stack goes is a RangeError, where V8 (which doesn't recurse) gets through; V8 elides the middle of a long circular-structure chain, we print all of it
- [ ] `parseInt` with a radix other than 10 accumulates in a double: inexact past 2^53 (V8 is exact for powers of two)
- [ ] `encodeURIComponent` (React's production error messages use it)

### Operators and statements

- [ ] `delete a?.b`
- [ ] `for...in`: skip keys deleted during the loop, walk the prototype chain (enumerable inherited keys)
- [ ] `Symbol.asyncDispose`/`Symbol.dispose` and `using` (explicit resource management) aren't there
- [ ] `catch (e) { var e }` is a compile error (`var` conflicts with the catch parameter); Annex B allows it

### Modules

- [ ] `export default` and re-exports (`export * from`, `export { a } from`) in the entry module (esbuild drops them from bundled packages)
- [ ] `import * as ns` of a module (the bundler leaves none); only `import()` gives a namespace object
- [ ] `import()`: import attributes are checked, but don't choose anything (no JSON modules); `import.source` and `import.defer` are compile errors
- [ ] Reading a namespace object's property is a lookup each time (no inline cache), so a loop that calls `ns.f()` is slower than with the function in a `const`

## Compiler: infrastructure

- [ ] Report more than the first error
- [ ] test262: 149 known failures (`tests/test262.known`) in the directories that are checked; most aren't, and what fails there is only counted (GitHub's weekly run of all of it)
- [ ] `__JSOS_ARCH__`: bindings aren't folded, as a `var` (what esbuild makes of a module's `export const`) reads as undefined until its initialiser has run, which code can see. `const ARCH = __JSOS_ARCH__; if (ARCH === ...)` keeps both branches, and the dead one's references. A dead branch also still names what esbuild removed
- [ ] Maybe a per-arch intrinsic table, now that jsosc knows the architecture, so x86-only intrinsics are compile errors elsewhere (on use: esbuild keeps import specifiers whose uses it dropped)
- [ ] Code size: `.text` is 40 MB for 7.5 MB of JavaScript. What runs once still has its own inline caches and call sequences; the kind and Math copies of versioned bodies are 3-4% of it; NaN-boxing's 64-bit constants (`movabs`, 10 bytes) are everywhere. `hot.txt` goes stale as the code changes (a function no longer listed only loses its fast paths outside loops)
- [ ] Pixel loops that still don't vectorise: shadowRows and roundRectRows (ToInt32's out-of-range branch can't be if-converted, and nothing proves those values are in range: there's no floating range analysis), and anything with `continue` or big per-pixel branches
- [ ] A key built at run time (`env[node.name]`, the name a template string) is interned again at each use: `seen` keeps 256 of them, and a key held by thousands of objects misses it (13% of a tree walker). String cells have no room to remember their interned twin
- [ ] Top-level bindings are always boxed globals, never numeric slots, so a loop over a top-level `let` reads, checks and writes it through memory at each step. And x86-64 has no callee-saved XMM registers: a numeric local live across any call in a loop (a slow path's included) is kept on the stack
- [ ] Optimisations: parameters (other than views), `var`s, captured variables and function results are boxed, so a value read from a typed array into a `const` is boxed unless written `a[i] >>> 0`/`| 0`; calls that aren't inlined go through argv arrays; only counted loops whose accesses are unchecked can be vectorised
- [ ] The interpreter under jsosc: `switch` on integers, 32-bit element reads and views of typed arrays could compile to better code (codegen)
- [ ] Modules: react-reconciler is ~38% of the kernel's code in one module, so it bounds a full build; jsosc can write a big module as several .c files (`--split`), but the kernel's build doesn't use it yet
- [ ] Modules: esbuild calls code splitting a work in progress, with a known issue where split builds can evaluate modules in a different order (the boot log is the same as with one bundle)
- [ ] kernel/tests/usbtest.mjs runs on real time, ten times fast, so a timeout in the code under test is a few ms of the host's: under load (compiler/tests/run.ts runs everything at once) a check can fail now and then. It needs a virtual clock
- [ ] `kernel/tests/session.expected` has the bytes each npm package leaves in the bundle (`npm ls`), which move when esbuild renames a package's identifiers to dodge new top-level names in the kernel's own code

## Runtime

- [ ] Conservative-scan risk: the C compiler could keep a pointer only in a form that is neither boxed nor inside the cell (e.g. one before the start after loop strength reduction). JSC lives with this; revisit if it ever bites
- [ ] What still allocates most (MiB per ~1 s session): React's own objects (fibers, props, `jsxProd`; ~100), new window surfaces (~35, one per window opened), objects turned into dictionaries by `delete` (~14), `Object.assign`/`Object.keys` key arrays (~15), the chess AI (~25)
- [ ] GC cost: marking ~2 ms per collection over ~7 MiB live, and the 2x trigger means one collection per ~7 MiB allocated. Cheaper options before going incremental: a bigger heap-growth factor, allocating less (the session allocates ~200 MiB/s), or a faster mark loop (skipping the conservative 48-bit retry for words that can't be pointers)
- [ ] Heap overhead: 19 MiB from the platform for 6.8 MiB live (the 2x trigger, partly-used blocks, the pool); no compaction, so long uptimes may fragment
- [ ] Concurrent or incremental marking, for the full collections' pauses (the write barrier is there, but marking alongside the program needs one that keeps what was overwritten too)
- [ ] A remembered cell is traced whole at the next minor collection: a large array stored into now and then costs its whole length each time (card marking inside large cells, if it shows)
- [ ] Each agent's TLS block is a copy of the image, 8.8 MiB, nearly all of it inline caches (~150k), copied a byte at a time (`jsos_tls_block_init`): most caches are never used
- [ ] Empty blocks beyond a pool of 16 go back to the platform, but the block map's tombstones only clear when it grows
- [ ] `tests/cases/stack-overflow.js` with `-DJSOS_GC_STRESS -DJSOS_GC_VERIFY` takes more than 1.5 GB (killed by a cgroup cap; without one it runs the machine out of memory): collections often, over a stack near its limit
- [ ] Objects made in `jsos_runtime_init` that only C statics hold aren't roots: a collection there (`-DJSOS_GC_STRESS` from the start) breaks Symbol and friends. Harmless while nothing collects below 4 MiB
- [ ] Finalizers and weak references (`WeakRef`, `FinalizationRegistry`)
- [ ] Agents share one pool of memory, but each collects by its own heap's growth (a full collection at twice what was live): when the platform has nothing left, only the agent that asked collects, and garbage in the others stays. The GC's bookkeeping (mark stack, block map, cards) still grows from the platform during a collection
- [ ] An app's agent costs ~26 MiB before it does anything: its TLS block (8.8 MiB), a 2 MiB stack, and a heap of ~15 MiB (~10 live) from instantiating every module
- [ ] GC with more than one thread or CPU
- [ ] `Number::toString` is exact but slow (bignum arithmetic per digit); switch to Ryu if it ever matters
- [ ] `toString(radix)` of non-integers (traps), `toPrecision`/`toExponential`
- [ ] `print` writes ToString(v), so `print(-0)` gives `0` and `print([1, 2])` gives `1,2` where node's `console.log` gives `-0` and `[ 1, 2 ]`
- [ ] V8 returns the correctly rounded square root for `x ** 0.5` where Arm pow is 1 ulp off (e.g. `(1 - 2**-53) ** 0.5`); special-case `y == 0.5` with sqrt if exact V8 agreement matters
- [ ] A class with more than 64 methods gets a dictionary prototype (MAX_SHAPED), so every method call on it misses the caches and hashes its way through `jsos_get` (the AML interpreter hit this at 68 methods: about a third of its time). Prototypes could be allowed more, or classes' prototypes kept shaped
- [ ] A typed array's `.length` takes the generic `jsos_get` path on every read, where compiled code can't prove the view (typed.ts); a fast path in `jsos_get_ic` for typed arrays' and arrays' length would help any byte-parsing code
- [ ] Constructing a derived class goes through `jsos_super_construct`/`jsos_super_bind`/`jsos_derived_return`, several times the cost of a base class (the AML objects stopped extending `Obj` for it)
- [ ] Thread-local accesses take two instructions: with the kernel's `*-none-elf` triple LLVM won't fold `mov %fs:0` plus an offset into one `%fs:` access (`make perf` is 3-8% slower for it)

## Agents and workers

- [ ] Not yet: transferring (`postMessage`'s transfer list copies), `MessageChannel`/`MessagePort`, `Atomics` (agents sync by messages; Atomics.wait/notify need the scheduler), growable SharedArrayBuffers, `importScripts` and classic workers, `messageerror`, an error event's filename/line/column
- [ ] Apps still in agent 0, for its state: Terminal (network, audio, devices, store), System Monitor and Task Manager (the system's heap, interrupts, the WM itself), System Properties (the device tree), Settings (theme and store), Users (accounts), Files (it starts programs), Internet Explorer, Video Player, Audio Player and mIRC (the network). Each Notepad and Paint window has its own clipboard (they were shared)
- [ ] A SharedArrayBuffer handle in a message that's never delivered (its receiver ended, or serialize threw after writing it) keeps its memory forever
- [ ] A worker that's quiet waiting for a message costs its whole TLS block, stack and heap until terminated; nothing ends a worker whose creator is gone
- [ ] A worker instantiates every module in the kernel (a closure for each top-level function) and copies the whole TLS image (~4 MB, mostly inline caches), not just what its entry reaches
- [ ] Nothing keeps a worker from calling the intrinsics that are agent 0's (`fb*`) or drivers' (the hardware ones): it corrupts its heap or races the drivers
- [ ] Drivers' agents (`hw/agent.ts`): one that dies or hangs isn't noticed: its interrupts stay routed and masked, its devices stay bound, nothing restarts it, and agent 0's calls to it time out (a probe after 10 s, a PCM's position after 50 ms, a mode set after 2 s). A device removed from Devices waits up to 10 s for its agent
- [ ] Drivers that are files (`/boot/drivers`, `src/loader/`), still missing: they're files on x86-64 only (elsewhere there's no room for a library's thread-local variables, no `libraryMap`, and `elf.ts` knows no other relocations); where `/boot` can't be read (a disk no driver of the kernel's is for) there's no PS/2 keyboard or mouse either; a library is never unloaded, and what a failed registration mapped isn't given back; the .inf files are read once, as the system starts, so what's put there later needs a restart (or `import()`); a virtio-mmio slot that isn't empty has every virtio driver's agent started, until one says it's its own; `drivers/` can't import npm packages (tsc looks for `node_modules` above it); nothing says who made a .sys (its Sha256 is in the .inf beside it, which tells damage, not intent)
- [ ] The kernel's DLLs (`/System32`), still missing: they're DLLs on x86-64 only, as drivers are files; `new Worker` of a module in one that's loaded when it's used doesn't load it (`import()` does); the profilers (`kernel/tools/hot.py`, `kernel/tools/kprof`) know the kernel's functions only, not those of DLLs and drivers' files, so `make hot` keeps what `hot.txt` has of theirs as it is, and `make perf` and `make run-profile` don't name them (where each is loaded is in the serial log, but for the scripted session's, its symbols in `NAME.dll.debug`); the ports' package with them (`ports/recipes/tsos-kernel`, `mkrootfs.sh`) is untried; every DLL that's loaded as the system starts has to be there for it to start, those that only one app needs too (`mshtml.dll`, `netsmb.dll`), as the modules that use them import them statically; reading and linking them takes most of a second as the system starts (nine of 59 MB, read at about 100 MB/s, most likely the filesystem's and the messages' copying, not the disk); `webp.dll` (12 MB), which should be loaded when it's used, is at every logon, as one of the pictures the system puts on the desktop is a WebP, which has a thumbnail; a source file that comes or goes in one may have the kernel linked once more (About's list of packages, which is in it, has their size as bundled, which changes by a few bytes with other files' names)
- [ ] A display driver that's a file and comes after the desktop has started (which waits for it 10 s): the mode and the scale that whoever is logged on had saved aren't taken then, nor the scale by the monitor's size, until the next restart
- [ ] Without an `/etc/fstab`, `/boot` is the kernel's partition as Limine tells it; by the Linux boot protocol nobody does, so there's none
- [ ] Drivers' agents: `askNow`'s wait (`awaitPeer`, `globals.ts`) looks at messages put aside only as it begins. If what an agent says while it's waited for makes the waiting one wait for a third, and the first's answer comes then, it isn't seen until the time is up. Nothing is known to do so
- [ ] Drivers' agents: an INTx line shared by devices whose drivers are in different agents (or with agent 0's SCI) is refused, so the second driver fails; config space is reached only by ECAM (a host that selects functions through an index register, the Raspberry Pi's, can't be given to an agent as it is)
- [ ] Drivers' agents: frames, sectors and input events are copied through messages (a structured clone, then the mailbox's copy); a PCM's position is a call to the agent each time the mixer asks; statuses and interrupt counts reach agent 0 when the agent goes idle (counts at most every 500 ms); a keyboard driver's agent knows the lock LEDs only from their next change; `lsusb` waits up to 500 ms for each agent
- [ ] The scripted session: drivers' agents run their interrupts on real time, after boot too, so what's below about it lacking interrupts (nothing plays; a drag of desktop icons hanging the disk) needs looking at again
- [ ] The scripted session fails on master (since at least a85f74f): Image Viewer's second window and About TypeScriptOS don't start ("There isn't enough memory to start ..."), so a window is left at the end. It's memory alone: with 2 GiB (`-m 2G`) the session differs only in addresses
- [ ] One CPU (no SMP); the scheduling policy is C (agent.c), not a TypeScript system agent's, and an agent's priority can't change
- [ ] Task Manager doesn't list agents or their CPU time
- [ ] Files: Escape doesn't close its menus
- [ ] A trap (a feature that isn't supported, an exception agent 0 doesn't catch) freezes the screen without the panic screen: `platform/boot.c` only writes it to the serial port
- [ ] The classic look's taskbar lists windows as they're stacked, not in the order they were opened
- [ ] Task Manager's lists: the selected row shows nothing but its highlight (the highlight is an absolute box, which react-fb paints over what isn't)

## Kernel and boot

- [ ] x86-64's direct map is as Limine made it: writable and executable, all of memory (but for libraries' code and read-only data, which aren't in it once they're loaded)
- [ ] Only the largest usable memory region is used
- [ ] `print` writes `\n`, not `\r\n`; real serial terminals may want the latter
- [ ] Other bootloader framebuffer formats (indexed, channels wider than 8 bits) are ignored: the kernel just has no screen
- [ ] QEMU's `isa-debug-exit` (port 0xF4) is written when `jsos_main` returns or traps, so tests can end QEMU; harmless elsewhere, but make it a debug-build option if it ever matters
- [ ] CPU exceptions run on the faulting stack, but for x86-64's double fault (`x86_64/irq.c`) and running out of stack on aarch64; NMI and #MC should have stacks of their own, too
- [ ] DMA memory is never freed (drivers allocate at start and reuse); of what is below 4 GiB (`below4G`) there is only the largest region of it, or 32 MiB, where the allocator goes past that
- [ ] MSI: one vector only (Multiple Message Enable stays 0); a device without per-vector masking can't be masked (Line.mask does nothing); every vector goes to the boot CPU

## Architectures

- [ ] riscv64: the kernel doesn't build; `kernel/platform/riscv64/` has only the Linux boot protocol's header (`image.S`), and `jsos_linux_entry`, the Limine entry, exceptions, interrupts, timers, the console and `cpu.h` are to be written
- [ ] loongarch64: no userland, POSIX programs or Bash (user mode, the ports, glibc's sysdeps); no profiler; no entropy instruction, so the random generator isn't seeded from the CPU (the device tree's /chosen rng-seed could); one CPU; the EIOINTC only (no AVEC/DMSI); ACPI (edk2's default, without `acpi=off`) isn't read by the platform C, so the device tree is needed; the scripted session has no expected log of its own (`make ARCH=loongarch64 test-image` checks it ends)
- [ ] Nothing ends QEMU on riscv64 (no isa-debug-exit on virt; aarch64 uses semihosting): SBI's system reset, or semihosting there too
- [ ] DMA memory is cached (`dmaAlloc`, `hw/dma.ts`) because x86's DMA is coherent; aarch64 SoCs' often isn't (cache maintenance or uncached mappings per device, from the device tree's `dma-coherent`)
- [ ] PCI, still missing: the Raspberry Pi 4/5's Broadcom controller (brcm,bcm2711-pcie / bcm2712-pcie: link bring-up, config through one window an index register selects, as a `PciConfig` that selects before each access; its own MSI controller; then the RP1 behind it on the Pi 5); `dma-ranges` (drivers write `DmaBuffer.phys` as the bus address, which is wrong behind an inbound offset like the Pi's: needs a per-host translation drivers go through); GICv3's ITS (MSIs on GICv3 machines: Qualcomm's); prefetchable bridge windows and 64-bit BARs behind bridges; I/O BARs on aarch64 are assigned but unusable (port I/O is x86's: drivers would need MMIO through the window); interrupt-map through more than one nexus
- [ ] The Qualcomm splash, still missing: channel order is assumed RGB with red highest (x8r8g8b8, r8g8b8, r5g6b5: a BGR splash needs an `fb.format=` or similar); command-mode DSI panels (the SHIFTphone 8's `..._cmd` panel) have their own frame memory and show only what MDSS pushes on a kick, so writes may never reach the glass until something triggers the MDP's frame updates (video-mode panels scan continuously); mainline-style `simple-framebuffer` nodes aren't read; `bootOption` on aarch64 still reads only fw_cfg, not the command line
- [ ] Still worth it on slow hosts: fewer device register accesses per audio period (HDA's DMA position buffer instead of reading LPIB, INTSTS/SDnSTS only as needed), a longer mixer period under emulation
- [ ] The power graph (`hw/pwr/`): only pl061 asks it for anything (its clock, `powerOf(dev).up()`); other drivers still assume firmware left their clocks, rails and resets on. Still missing: `assigned-clocks` and `assigned-clock-rates`, `operating-points-v2` with `required-opps` (users' `needs`); `releaseBoot` is never called, so what firmware left on stays on for good (to release it once devices settle, what the boot's display uses, a Qualcomm splash's MDSS clocks, has to be wanted first); a provider's nodes never leave the graph, though its device may; providers: `regulator-gpio`, `regulator-fixed`'s enable GPIO (one with it is taken to be on), the Pi firmware's clocks through its mailbox, Qualcomm's (below); pins (`pinctrl-*`) as another kind of node; a way to see the graph and ask it for plans (a `clk` command, or the desktop's)
- [ ] Qualcomm's power: the generator (`kernel/tools/`) that compiles Linux's `qcom_cc_desc` files (gcc, dispcc, gpucc, camcc, videocc, lpass, for every SoC, mainline's in /usr/src/linux and the vendor's) against shims and writes their clocks, GDSCs and BCRs as JSON, joins mainline's and the vendor's by register offset (the vendor's `vdd_data` voltage tables onto mainline's clocks) and says what it couldn't; it takes probe's writes (critical clocks) too, and `clk-rpmh.c`'s, `rpmhpd.c`'s and `qcom-rpmh-regulator.c`'s tables. Then the providers: RCG2, branches (halt checks, voted), alpha PLLs, GDSCs, BCRs on GCC's registers; the RSC's TCS and cmd-db for RPMh clocks, power domains and regulators; the SPMI arbiter for PMIC regulators. QCM6490/SC7280 first (GCC, RPMh XO, CX), for the GENI UART's serial engines
- [ ] The power graph's core, still missing: coupled rails (`regulator-coupled-with`, a maximum spread); how long a reset is held, between one plan and the next; a rail's mode from its load (only the sum is passed on); a clock whose inputs must be stopped can't have them stopped for it (only waited for); a clock that would run for a while for a step, but whose power domain is off, is refused rather than having the domain turned on for that while
- [ ] aarch64 devices, still missing: the Qualcomm GENI UART (`qcom,geni-debug-uart`, downstream `qcom,msm-geni-console`: needs the SE's TX packing and command sequence; untestable in QEMU), an RTC on either board (the Pi 5's through the firmware mailbox, Qualcomm's PMIC over SPMI), GICv3 extended SPI/PPI ranges and LPIs/ITS, more than one CPU; the TypeScript side: interrupts through cascaded controllers (Qualcomm's PDC: 2-cell specifiers whose parent is the GIC), input (virtio-input), the device tree's `simple-framebuffer` (in C, like the bootloader's), an expected log for `make test-image` (its hardware lines differ from test.expected's; zustand's size reads 1.6 KiB there, 1.7 on x86-64); the profiler is x86-64's only
- [ ] fdt.c: `interrupt-map` (PCI's INTx) and `dma-ranges` aren't followed; addresses of more than two cells (PCI buses) aren't translated
- [ ] aarch64 Limine route, still missing: ACPI-only firmware. edk2 hands over a device tree only without ACPI tables, so `make run` passes `-machine acpi=off`; booting with ACPI would need the GIC from the MADT, the console from SPCR and the timer from GTDT. Real UEFI boards (with Limine on them) untried. Limine's own direct map stays mapped, unused
- [ ] aarch64 Linux entry, still missing: a failure before the MMU is on can't be printed (the CPU waits in `hang` with the reason in x0); E2H-RES1 CPUs (no FEAT_E2H0) untried (QEMU has none); the identity map stays in TTBR0; one CPU (no PSCI CPU_ON); a framebuffer on this route only from a Qualcomm splash region (qcom_fb.c) or a TypeScript driver (no `simple-framebuffer` node yet)
- [ ] aarch64 by Limine has QEMU's ramfb as its screen, which can't say what changed: QEMU repaints all of it at every refresh, which under TCG starves the guest (`make run-image` has bochs-display instead)
- [ ] Never run on real aarch64 hardware: the Linux boot protocol entry, the Qualcomm splash

## Drivers as files

- [ ] A driver SDK, once our own drivers are files in `/boot/drivers` (`.sys` and `.inf`): a package to write, build and try a driver with outside this repository (the layers' types, the build, a template, documentation)
- [ ] The interface drivers from outside are promised (DESIGN.md): which functions and types it is, from what our own drivers turn out to use, and its version. Compiled code has the runtime's structures and inline caches built in (`compiled.h`), so such a driver has to be compiled to use only what's promised
- [ ] Installing a driver from a disk ("Have Disk…") in the Devices app

## Hardware: ACPI, PCI, USB

- [ ] acpi.js: no parser for vendors' tables whose fields nothing names: Lenovo's BATB (a GUID, two addresses and a size) and POAT, AMI's OEMB ("POST data") and ASRock's AAFT (records naming UEFI variables), 62, 29, 17 and 23 of the corpus's machines; no layout of them is published
- [ ] acpi.js: `compile` refuses `;`, which iasl's grammar takes after a term (`Noop; Local0 = 1;`)
- [ ] acpi.js: `compile` still has checks that iasl's grammar now makes first (a statement that's data or a bare name, a NameSeg that spells a keyword, `Zero` for a target, `Debug` read as a value, a `Load` of anything but a name, a `Name`'s value that isn't data); take them out
- [ ] acpi.js: an error at an operator iasl makes only once it has read what follows (`ToPLD`, a bare `Return`) can be a line off iasl's; one corner of a `Scope` of a path that doesn't exist reports differently from iasl
- [ ] acpi.js: `compile` doesn't give iasl's error 6148 (Illegal open scope on external object from within DSDT): a DSDT's `Scope` of a name that's only an `External` compiles
- [ ] acpi.js: `compile` doesn't take a method's name as a call where it's a target (`BAR = 5`, `CopyObject (Arg0, BAR)`), as iasl does: Too few arguments (6005), and in a method of that name Called method returns no value (6080) and the Recursive method call remark
- [ ] acpi.js: `compile` doesn't check `_OSI`'s arguments (`Local0 = _OSI`, `_OSI ("Linux", 2)`): iasl's Too few and Too many arguments (6005, 6004)
- [ ] acpi.js: real machines' tables are compared with uACPI's by hand (`node scripts/real-tables.mjs`, which downloads the dumps), not by `npm test`; on hardware that reads zero, so AML that depends on what registers, an EC or the global lock say isn't compared, nor anything but devices' identifying and resource objects
- [ ] Powering off a hardware-reduced machine (its FADT's sleep control register, `hw/power.ts`) has been tried only on the host, with tables of the corpus's
- [ ] PCI interrupt links firmware left disabled are set (`hw/enumerate.ts`'s `enableLink`), but only tried on the host and on the corpus's tables with simulated registers; links that are enabled are never moved (Linux's balancing), and none is disabled (`_DIS`) or set again after a sleep
- [ ] AML: the kernel gives acpi.js no SMBus/IPMI/GPIO/GenericSerialBus handlers (an access throws: the method fails), and its PCC one (acpi.js's `PccHandler`, polled) has run on no platform but a simulated one; the global lock (the FACS's, `aml.ts`) is polled, a second at most, and has been tried only against a simulated FACS; the EC (`aml.ts`'s `embeddedController()`) has run only against a simulated one on the host, never on a real machine; an EC whose GPE is a GPE block device's isn't serviced, and none is polled
- [ ] AML: one thread, so Acquire always succeeds (mutexes only count), Wait on an Event that isn't signalled times out at once, and Sleep/Stall spin
- [ ] AML: Notify values other than the power button's, thermal zones', power supplies' and hotplug's (bus check, device check, eject request: `hw/enumerate.ts`'s `acpiHotplug`, tried only on the host) are only printed; batteries, AC adapters and lids (`hw/acpi/battery.ts`) are printed and the taskbar's power applet shows them, but a closed lid or a critical battery does nothing; they've been tried only on the host, and the applet has never been seen drawn; thermal zones (`hw/acpi/thermal.ts`) only power off at `_CRT`: no passive or active cooling of our own (`_PSV`, `_ACx`, `_SCP`), `_HOT` is only printed, and they've been tried only on the host; no `_PRW` wake GPEs, `_TTS`, S1-S4, sleep button or RTC alarm handling (they're logged); hardware-reduced ACPI (the GED device, sleep control/status registers) has no events
- [ ] AML: method errors fail the evaluation (printed) and leave whatever it had done
- [ ] AML speed, left: uACPI allocates less in one of `npm run bench -- --uacpi`, decoding _CRS: a resource is an object, whose addresses V8 boxes; register values the host takes and returns are boxed numbers; PCI_Config reads through ECAM are VM exits
- [ ] HID: horizontal scrolling (AC Pan) goes no further than input events (inputdev.ts's `pan`): input.ts, react-fb, apps and Wayland clients don't scroll sideways; nothing lights the Compose and Kana LEDs (input.ts has no compose or kana state to give inputdev.ts); joysticks and gamepads are bound and left alone (no driver uses them); keyboard usages KeyboardEvent.code has no name for (International6-9, Lang6-9, the mainframes' keys) are dropped, and so are the brightness and microphone mute keys; a pen's pressure and tilt are ignored; a touchpad only moves the pointer and scrolls with two fingers (no tapping, gestures or palm rejection beyond Confidence); touchscreens and pens are the one pointer (apps get no touches); digitizers, media and power keys, the boot-protocol fallback, the quirks, LEDs on an interrupt OUT endpoint and GET_REPORT were tried only against kernel/tests/usbtest.mjs's simulated devices
- [ ] Hubs: high speed hubs (their TTs, one per port, and clearing them), SuperSpeed hubs, port indicators and over-currents were tried only against kernel/tests/usbtest.mjs's simulated hubs (QEMU's usb-hub is full speed); a SuperSpeed hub's two halves show as two hubs; hubs themselves are never suspended
- [ ] USB: isochronous transfers are xHCI's, EHCI's, UHCI's and OHCI's, and untried on devices (no class driver uses them yet; they were tried against kernel/tests/usbtest.mjs's simulated controllers); no class drivers but hubs, HID, storage, CDC and RNDIS network adapters and serial ports (audio, video, printers); only devices no driver has are suspended (no selective suspend of an idle keyboard with remote wakeup, no system sleep); an enumeration that fails isn't tried with the old scheme (GET_DESCRIPTOR before SET_ADDRESS: xHCI's Block Set Address Request)
- [ ] UHCI: x86-64's only (its registers are I/O ports, and pci.ts gives I/O BARs elsewhere their bus addresses, which aren't reached); no bandwidth accounting for periodic endpoints (too many overrun their frames unnoticed) and no full speed bandwidth reclamation (bulk gets what's left of each frame, the newest queue first); over-current is read where Intel's ICH has it (PORTSC bits 10-11) and only said of a port with nothing on it (an input left floating says so all the time; other vendors may have it elsewhere); no global suspend; never run on real hardware (QEMU's piix3-usb-uhci and ich9-usb-uhci1 only), nor as an EHCI controller's companion; its PCI quirks table is empty
- [ ] OHCI: tried only in QEMU (pci-ohci) and against kernel/tests/usbtest.mjs's simulated controller, never on a real one; writes to a USB disk only against the simulated one, as QEMU's controller gives up (an unrecoverable error) once it has moved 34 packets of one queue in a frame, which more than a bus has room for; no PCI quirks are known (`usbhc.quirks=` adds them); the interrupt tree is a plain one, every endpoint of an interval polled in the same frames, and periodic bandwidth isn't accounted for (too much is a scheduling overrun, not a refusal); on QEMU's, a USB network adapter gets no answer from DHCP: transfers that end short count as empty, perhaps as QEMU doesn't say how far such a one got
- [ ] USB serial ports: the converters (FTDI, PL2303, CH34x, CP210x) and CDC ACM were tried only against kernel/tests/usbtest.mjs's simulated devices and QEMU's usb-serial (an FT232), never real ones; reads are a transfer at a time; FTDI's first chip (SIO) isn't driven; no DTR/DSR or XON/XOFF flow control in the hardware, CP210x's rate isn't read back (it takes the nearest it has); malformed characters (parity, framing) aren't marked as PARMRK says, only breaks are seen, and a PL2303's come with a NUL in the data besides (its status and its data are endpoints of their own, in no order); `tcflush` throws away what's still to go to the adapter, but what's in its own buffer only on a CP210x; a CH343's modem lines aren't known until one changes; serial.ts has no drivers but USB's (none for 16550s or PL011s)
- [ ] Serial terminals, left: who may open them is open (0666 now, as `/dev/dsp`; a dialout group, or who's logged on?); CLOCAL off neither waits for a carrier nor hangs up when it goes; no IXOFF (no STOP is sent when the input is full); no TIOCEXCL; the last close doesn't wait for what was written (it's written after it, for up to 30 s); glibc's `tcsendbreak` sends no break (it could send TIOCSBRK, wait and send TIOCCBRK, as the BSDs' does)
- [ ] xHCI: rings don't grow (a transfer that doesn't fit an empty ring fails; others wait for room); its quirks (Intel's port routing, the control transfers in steps, slower interrupt moderation, 32-bit DMA, INTx, no soft retries) and Protocol Speed IDs other than the default ones were never tried on the hardware that needs them; linear primary stream arrays only; interrupter 0 only; commands that hang, doorbells that take effect late, soft retries, missed isochronous intervals, TD Size before xHCI 1.0 and falling back to a port's USB 2.0 pair were tried only against kernel/tests/usbtest.mjs's simulated controller, and restarting after a host controller error there and on one QEMU made fail; an endpoint whose Reset Endpoint works but whose Set TR Dequeue Pointer then fails is taken for cleared the next time, and goes on at the old TRBs; a soft retry whose Reset Endpoint fails gives the transfers' buffers back though the endpoint may not have halted
- [ ] EHCI: split transactions, isochronous transfers (iTDs, siTDs), remote wakeup, over-currents and restarting after a host system error were tried only against kernel/tests/usbtest.mjs's simulated controller; its chipset fixes, the lost interrupts workaround and transfers above 4 GiB never on the hardware that needs them; periodic bandwidth is spread over microframes but never refused, and the interrupt QHs of a level all fall in the same frames; no FSTNs, so a full speed interrupt endpoint's complete-splits end with the frame; a host system error in the last 20 ms of its start (its ports' power settling) is told and forgotten, so it stays halted
- [ ] Devices: a device tree's devices are only made when there's no ACPI
- [ ] Devices: no PCI hotplug (PCIe's, or ACPI's for a slot: a Notify for a device with only an `_ADR` is left alone), no power management (_PSx, D-states: acpi.js's `DevicePower`), no driver unbinding beyond `unbind()`; one PS/2 controller, and only if the namespace describes it (a PC without ACPI, or whose namespace lacks PNP0303, has no keyboard: the FADT's 8042 flag isn't used)
- [ ] Keyboard layouts: none is chosen for the machine, so the logon screen types with US's until somebody has logged on (then with the last session's); the keys only Japanese and Brazilian keyboards have (IntlRo, IntlYen, NumpadComma) type nothing; no editor for layouts (they're JSON files)
- [ ] PS/2 keyboard LEDs aren't set (command 0xED)
- [ ] PS/2: starting the mouse beside keys, a mouse firmware left reporting, one that resets and a mouse without a keyboard were tried only against kernel/tests/ps2test.mjs's simulated controller; a mouse whose packets are out of step stays so until it rests for 50 ms; a keyboard's web, mail, calculator, power and sleep keys, and Korean's two, are dropped
- [ ] The keyboard's repeat delay and rate are fixed (no setting)

## Storage

- [ ] Block layer, left: read-ahead is synchronous (the read that triggers it waits for the whole window) and its window fixed; a partition and its disk have caches of their own (only partition tables read whole disks, directly, so they never alias yet); the cache takes sectors up to 4 KiB; a removed disk's dirty pages are lost; no merging of different callers' requests or I/O priorities; powering down from an interrupt handler or a promise job runs a nested event loop (`waitFor`) to sync
- [ ] ATA/AHCI, left: no NCQ, hotplug (a device put into a port later isn't seen; one that's swapped for another only goes), port multipliers or power management; one PRD entry per command (128 KiB bounce buffer) rather than scatter-gather; the error and recovery paths, and what's done about controllers' errata, were tried only against kernel/tests/atatest.mjs's simulated controller, never on real ones; ports are numbered `ata<n>` across controllers in the order they're found
- [ ] Legacy IDE (skipped for now: AHCI covers the disks we need): PIIX bus-master DMA, PIO through `rep insw/outsw` intrinsics, compatibility and native modes, IRQ 14/15. `make test` gets a second image on `-device piix3-ide`
- [ ] FAT, left: no backup boot sector when sector 0 is bad (FAT32's at 6 is only written by mkfs); no symlinks or hard links (EPERM), chown is kept in memory only (the mount's owner is what's written); directories' vnodes, and what's in them, are kept as long as it's mounted; the power going in a sync can leave two entries of a name for a while, where one was renamed and another took its name; disks' sizes over 2^53 bytes, and sectors over 4 KiB, aren't handled; a volume of more than 16M clusters (a FAT32 over 1 TiB, or a smaller one with small clusters) is refused
- [ ] A check and repair at the start of FAT and ext2 filesystems that weren't unmounted (the root's too, after a power cut), as Windows' ScanDisk did: until then they're warned about, and mounted for writing as they are
- [ ] ext2, left: no journal (ext3's that needs replaying is refused), extents or other things of ext4's; extended attributes are kept and not understood; a directory's index is dropped when it's changed; the flags that make a file immutable or append-only are kept and not honoured (nothing here could clear them); new blocks are the first free ones after the file's last (nothing is set aside for files that grow together); the power going in a sync can leave a file that was moved under both names, one that was deleted without any, or room that nobody has, until e2fsck puts that right
- [ ] Next: ISO 9660 for sr0; Doom saves, and Minesweeper's best times
- [ ] TRIM
- [ ] virtio-blk has no driver, so a root there isn't found (`virt` machines boot from a USB stick)
- [ ] NVMe, left: one I/O queue pair and one vector (per-CPU queues with SMP); no APST or other power states; namespaces with metadata in each sector (extended LBAs) that isn't only protection information aren't driven, nor zoned ones or other command sets, and protection information with a 64-bit guard (2.0's formats) goes through the metadata buffer, unchecked; the reservation, sanitize, format and firmware commands aren't used; no hotplug; no quirks but the pause some controllers need once they're disabled, and never run on real hardware, only QEMU's. What a timeout does (Abort, a reset) was tried only on the host, against a simulated controller that's no test of the repository's yet (QEMU's commands don't hang); namespace changes and health events were tried only by hand, against QEMU (attaching and detaching a subsystem's namespace, lowering the temperature threshold)
- [ ] Discard: filesystems never say what they free, and the block layer has no discard request, so neither ATA's TRIM nor NVMe's Dataset Management is used
- [ ] USB storage, left: the quirks table has 201 devices, and many more need quirks, some of kinds there aren't yet (one LUN, at most 32 KiB a command, no READ CAPACITY(16), ...), so no device has a smaller limit on what a command moves than its speed's; devices that switch modes by a vendor command (3G modems' storage modes) aren't switched, only a CD in a first configuration of several and those the eject quirk names; UAS has at most 32 commands under way; UAS's task management (ABORT TASK, LOGICAL UNIT RESET) was tried only against kernel/tests/usbtest.mjs's simulated disks (QEMU's commands don't hang); CBI, CB, UFI floppy drives, RBC and ATAPI devices, the quirks, units that have to be started, and what goes wrong on Bulk-Only (stalls, phase errors, hangs, port resets, residues) were tried only against kernel/tests/usbtest.mjs's simulated devices, never on real ones; a card swapped in the few ms between READ CAPACITY and the disk's being added (its unit attention comes in answer to MODE SENSE) is taken for the one before; ejecting and spinning down aren't tried again after a unit attention or a deferred error
- [ ] Drives on the desktop: no Eject or Format; one that's pulled out while something of it is open stays mounted until that's closed; nothing is said while one is being mounted

## Filesystem

- [ ] What's written into a page where it's mapped moves the file's mtime only the first time, not after a sync (the POSIX kernel would have to take the right to write away again)
- [ ] Quotas; files' holes (`SEEK_DATA`, `SEEK_HOLE`); noexec
- [ ] A watch tells that something changed, not what
- [ ] Reclaiming: a disk's pages that are mapped stay in memory, as do those the POSIX kernel remembers of up to 256 files nobody has open (an eighth of the memory for files, at the most); a running program's are never given up
- [ ] What can't be written to a disk that fails is tried again by each sync, until memory for files is short or it's unmounted; then it's lost, and whoever syncs that filesystem next hears of it, and nobody else
- [ ] The POSIX kernel's `fsync`, `fdatasync` and `msync` sync every filesystem (`sync`), so they fail if another one's disk does, and wait for it: the filesystem has a call for one alone (`fsync`). Its `posix_fallocate` says only where the range ends, so a hole in what a file has already isn't filled
- [ ] A bad sector fails the writing of all pages that are written along with it (up to 256): `fsync` says so and they're tried again, but the good ones among them aren't written by themselves
- [ ] A sync flushes the disk after each of its steps (ext2: up to three in a round, up to four rounds where something was deleted or moved; FAT: up to five), where it was once: how long that takes programs that `fsync` a great deal, on a slow disk or a USB stick, isn't measured
- [ ] Tried on the host only, not in the kernel with a real disk: pulling out a mounted stick, Terminal's `mkfs`, an unmount that asks the POSIX kernel to let go of files, the sync every 30 s of what's mapped, and the 20 s a disk that doesn't answer has as the system ends
- [ ] What was mounted from a disk that's pulled out stays mounted, if it wasn't the desktop that mounted it, until somebody unmounts it; it isn't written any more
- [ ] What a system call writes to a program (into pages of a file it has mapped privately, which aren't there yet) is waited for by all programs; a write to a page that has no place on a full disk is a SIGBUS
- [ ] A call by messages takes some 40 microseconds (most of it making and reading the messages), which programs that stat a great deal notice
- [ ] The memory for files and programs is taken whole at boot (45% of the machine's, at most 1.5 GiB; without a userland as it's needed, up to a quarter) and never given back

## Networking

- [ ] DNS: DHCP's servers are kept on the interface, unused (`/etc/resolv.conf`'s are asked); A records only (no AAAA, MX, ...); no search domains; no `localhost`, as the desktop's stack has no loopback interface; a lookup can't be cancelled (Ctrl+C in curl waits for it no more, but its queries go on)
- [ ] HTTPS (certificates aren't checked, so https: needs `insecure`: curl's `-k`; `play`, `aplay` and the Video Player don't pass it, and fail; Internet Explorer and the Audio Player do):
  - [ ] Runtime: the RTC as UTC (see Date)
  - [ ] Randomness, left: no virtio-rng; no reseeding after the first seed (forward secrecy is from the key erasure only); jitter is the only source without RDRAND/RNDR and isn't health-tested; RNDR is untried; no `DOMException` class; `crypto.subtle` doesn't exist
  - [ ] Primitives, left: no test that keeps checking the npm primitives (`tests/cases/` can't import npm packages: a case that is bundled first, or a known-answer self-test in the kernel's `make test`)
  - [ ] TLS, left: no lasting test (the recorded sessions are in the session's scratchpad: a `tests/` kind that is bundled by esbuild first would hold them, and the npm primitives' vectors); no TLS 1.2; no client certificates; no resumption/0-RTT; no record_size_limit or max_fragment_length; an EOF without close_notify reads as an EOF (HTTP's framing catches truncation)
  - [ ] Certificates: DER/ASN.1 and X.509 parsing, chain building from the server's certificates to a root, signatures, validity dates, hostname match (SAN DNS names with wildcards, IP addresses), basicConstraints, keyUsage/extendedKeyUsage. No revocation checking (OCSP/CRL) at first
  - [ ] Trust store: root CAs (Mozilla's, ~150 roots); where they're kept and how they get updated is open
  - [ ] Speed: integer-heavy code runs ~8x slower than V8 here (see bad-apple), so the handshake (curve math, RSA checks over the chain) and bulk AES-GCM need measuring; they may belong in a worker so the desktop doesn't stall
  - [ ] Tests: RFC 8448's TLS 1.3 trace and the primitives' test vectors through the host runtime; a local HTTPS server (`make serve-media`'s, with a test CA) for the guest, since `make test` has no networking
- [ ] HTTP: https: only with -k (see HTTPS), one request per connection (Connection: close, no keep-alive or pooling), no compression, no cookies, no proxy, no `fetch()` global for npm packages yet; curl prints the body (no `-o`), refuses binary bodies
- [ ] ftp: logging in was tried (test.rebex.net), transfers never were: they're active (PORT), as ftp.exe's, so no server outside reaches back through QEMU's user networking and NAT (a server on the LAN, with bridged networking, would); nothing of it is in `make test`; `!` alone starts no shell (Windows' started a command prompt); transfers are held in memory whole; `trace` is only a toggle; what connect errors and a zero-time transfer's rate say is from memory of Windows', not checked against it
- [ ] TCP: no simultaneous open, no SYN cookies, no urgent data; no window scaling, SACK, timestamps or ECN (a 64 KiB window caps throughput at 64 KiB per RTT); every data segment is acknowledged at once (no delayed ACKs); no keepalives; ISNs are random, not RFC 6528's hash; ICMP errors only end connections still opening; no Path MTU discovery over IPv4, and none without ICMP over IPv6 (RFC 4821)
- [ ] No IP fragment reassembly (fragments are dropped, IPv6's too) or sending of fragments (over the MTU is an error); no IP options sent; no multicast for programs (the stack's own groups are IPv6's alone) or promiscuous mode
- [ ] IPv6: no DHCPv6 (a network that gives its addresses that way alone gives us none), and what a router advertises of name servers and search domains (RDNSS, DNSSL) isn't read; no redirects are followed; no ICMPv6 errors are sent (nothing answers a port nobody has, or an extension header we don't know); no addresses or routes by hand, no loopback (::1) in the native stack; `getifaddrs` with IPv6 addresses (glibc's port, revision 10) was tried only on the host, with the calls mocked; a card's filter that takes no list takes every multicast. Open: interface identifiers are of the MAC (EUI-64), so a computer is recognized on every network it's on; the alternatives are stable ones that differ by network (RFC 7217) and temporary ones (RFC 8981)
- [ ] ARP: no probe or announcement for a DHCP address (RFC 5227: a conflict goes unnoticed), no DHCPDECLINE; sends wait for resolution rather than queuing (a burst to an unresolved host makes one request each 3 tries)
- [ ] e1000: the 82574's ASPM is turned off at its own end only (the port above it is agent 0's, whose L0s stays as the firmware set it); the 8254x whose INTx line another agent's device has get MSI, which an erratum says may corrupt their other writes (`route()` refuses such lines); no MSI-X (the 82574's needs its IVAR routing), no checksum or segmentation offload, no jumbo frames (a frame over 2 KiB is dropped), no VLANs; one receive and one transmit queue; frames are copied out of and into the DMA buffers; the transmit ring is not reclaimed by interrupt (a slot is checked when reused); the 82543/82544 (no EERD) and the 82571/82572/I217/I219 (other PHY handling) aren't matched; frames a restart throws away stay counted as sent. A card that stops sending, its errata, the reset by its I/O ports and one that's taken away as it starts were tried only against kernel/tests/e1000test.mjs's simulated card, never on a real one
- [ ] virtio-net: TSO and receive coalescing are TCP's only (no UFO), one queue pair (no multiqueue); no VLAN filtering (the stack has no VLANs); frames are copied out of and into the DMA buffers. Virtio devices with only the legacy interface are driven on x86-64 alone (their I/O BAR is a host bridge's window elsewhere, which drivers' agents aren't given); virtio-mmio from ACPI (LNRO0005, edk2 on virt) was never tried, only from the device tree. QEMU's `-nic model=virtio-net-pci` gives the device no MSI-X vectors, so it's on INTx; `-device virtio-net-pci` has them; control commands that take long, and a legacy device that wants each part of one in a descriptor of its own, were tried only against kernel/tests/nettest.mjs's simulated device
- [ ] USB network adapters (CDC ECM, CDC NCM, RNDIS): no multicast filters (SET_ETHERNET_MULTICAST_FILTERS, OID_802_3_MULTICAST_LIST: they take every multicast), NTB-16 only going out, no NCM CRC mode, no wake on LAN or power management; vendors' adapters (ASIX's, Realtek's RTL8152/8153, SMSC's) have no drivers; ECM and RNDIS were tried on QEMU's usb-net, NCM and the quirks only against kernel/tests/usbtest.mjs's simulated adapters, and the quirks' adapters never
- [ ] QEMU's user networking (slirp) delivers replies from outside (8.8.8.8, not the gateway) up to a second late with the `e1000e` model and on time with `e1000` (a `filter-dump` capture shows our request going out at once and slirp's reply coming late, so it's QEMU's main loop, not the guest); `-nic user,model=e1000` for quick pings
- [ ] SMB, left: no passwords (Windows 95's share-level ones, read-only and full); Windows 95's side (DOS errors, OPEN_ANDX, the LANMAN find levels 1 and 2 on our server; the LANMAN fallbacks of the client for servers without CAP_NT_SMBS) is written but untried: the Win95 VM's PCnet card doesn't work yet (no PCI enumeration; try an ISA NE2000), and still to check against its captures are READ_ANDX/WRITE_ANDX's word counts, whether it uses core READ/WRITE/SEARCH, the negotiation, share-level tree connects, and whether SMB_INFO_STANDARD's name length counts its NUL; OPEN_ANDX ignores the sharing mode and takes execute as read; nothing's tried against real Windows; no SMB2; no locks or oplocks (LOCKING_ANDX says yes and locks nothing); no signing; no NetServerEnum2 or master browser (other computers' Network Neighborhoods find us by our announcements only), no name registration or defence (two computers with one name go unnoticed); transactions in more than one request aren't taken; RPC pipes (srvsvc) aren't there (smbclient -L falls back to RAP). The first share of somebody whose `~/.config/tsos` isn't there yet isn't kept (`shares.ts` makes the directory as them, which only root may ask for: `net share` says shares.json isn't there), though it's shared until they log off.
- [ ] smbfs, left: what others change is seen when a directory's listing is old (2 s), no change notification; names differing only in case are other names here; no `net use /delete` nor Disconnect in Network Neighborhood (logging off unmounts); a read-only share is mounted writable (writes fail with EACCES); Network Neighborhood has the network card's icon, not its own (Windows 95's isn't in `icons/`)
- [ ] Dial-Up Networking (web): Tab goes past Save password in Connect To; Make New Connection's icon is the Internet Connection Wizard's (Windows 95's isn't in `icons/`); the modem is silent (no dialing or training noises); the ISP (`server/inf-eth0/`): a host that reaches a caller through NAT64 is seen as an address of 100.64.0.0/10, not its own; a caller's own IPv6 address is of its call's MAC, so it's another each call (there's none to give an account), and callers on a VLAN have one only if their subinterface has a /64, which a server with one /64 has none left for; NAT64 drops IPv6's extension headers and fragments, IPv4's fragments and options, and doesn't fragment what's too big for IPv6 (a caller's TCP MSS is clamped, and DF gets fragmentation needed); its forwarded ports were tried only against a simulated server, and NAT64 on the deployed one only with pings
- [ ] The ISP's rack (`server/inf-eth0/`): nothing fragments, NAT translates no ALGs (FTP's PORT), IPv6 has no access lists, no `eui-64` addresses, redirects, DHCPv6 or Telnet, and advertisements can't be tuned or suppressed (`ipv6 nd`), devices' TCP only listens (a terminal server's exec connects only to its own lines), devices have no password recovery (a console's break, the configuration register), `inf-eth0d.py rack port` is undone by a device's configuration when it boots, and a change to the rack from the command line takes a SIGHUP. The modems don't model V.42bis (what's carried goes at the line's rate, compressible or not), callers' calls land on Dialer0 rather than a Group-Async interface (no `show line`, no `interface Group-Async1`), and Dial-Up Networking's modem is always V.90's (no other to choose). Switches have no VTP (they're transparent), no VLAN pruning, port security, voice VLANs or EtherChannel, and their spanning tree has no timers (a port forwards or blocks as soon as its link is up; no PortFast or BPDU guard); routers' subinterfaces are 802.1Q's only (no ISL), and routers serve no DHCP (only the access server does, to callers). Console ports have a speed but no data bits, parity, stop bits or flow control, aux ports do nothing, a device with no configuration doesn't offer IOS's setup dialog, and the Terminal's `telnet` is a line at a time, so what's typed on a console (which echoes it itself) isn't seen until Enter. The rack's page doesn't rename devices or racks, or resize a rack, and doesn't set ports' speed and duplex (`rack port`).
- [ ] Only one stack-wide UDP port table (no per-interface binding); DHCP's lease isn't released at shutdown

## Accounts, logon

- [ ] Passwords kept in other ways (yescrypt, MD5, DES) can't be logged on with here; no password ageing but the account's expiry; /etc/gshadow, subordinate ids and /etc/login.defs aren't read; no limit of tries but a second and a half after each
- [ ] Programs aren't asked whether a session may end (unsaved documents are lost); no session is locked (the screen saver has no password); sound, display mode and the network are the system's, not somebody's
- [ ] A program that's started stays somebody's whose account was changed or removed meanwhile

## Userland (POSIX)

- [ ] All programs run on one CPU, the POSIX agent's, a thread at a time: more need the POSIX kernel to run on several CPUs at once, or programs to run elsewhere than it does. Every call, fault and time slice goes through it; there's no page shared with programs (`clock_gettime` is a call), no PCIDs (x86-64 has nothing in its TLB after another address space), no huge pages
- [ ] A read or write of a file asks the filesystem's agent, whatever's in memory already (about 40 µs; a page fault of a page that's known takes about 1 µs): it could be done where the pages are known, with the size and the version where both see them. `fork` and `exec` of a small program take about 1.5 ms
- [ ] Not offered to programs: SVE and SME, pointer authentication and BTI, CET, memory protection keys, memory tagging; `AT_HWCAP` (so on aarch64 the C library takes the CPU for a baseline one: no LSE atomics)
- [ ] glibc lacks what's new in POSIX.1-2024: `tcgetwinsize`, `tcsetwinsize`, `posix_getdents`, `sig2str` and `str2sig`. Of TypeScriptOS's own part: no clocks of other processes' and threads' time, thread names, `getcontext` and the like, priority inheritance and ceilings, `ITIMER_VIRTUAL` and `ITIMER_PROF`, `mlock`, `sched_setaffinity`, `libthread_db`
- [ ] Ports not there: ps, top, uptime, rev, man, perl, sudo. No utmp (who, logname find nothing)
- [ ] No repository to download packages from: systems have the one their image brought (`/usr/share/tsos/repository`). The kernel's package (`tsos-kernel`) is version 0.0git whatever kernel it has, so XBPS takes no other for newer
- [ ] The installer makes no partitions on a disk it doesn't erase whole, nor resizes any: a partition is taken as it is, with its disk's EFI system partition as `/boot`. Nothing for BIOS on a GPT disk (a BIOS boot partition). It installs what the running system has, and the accounts are root and user
- [ ] On the web, programs' OpenGL by the GPU (`posix/drm.ts`, `platform/web/virgl/`) is opt-in (`LIBGL_ALWAYS_SOFTWARE=0`) until it has what llvmpipe has. Missing: queries, transform feedback, geometry and compute shaders, storage buffers and images, multisampling, buffer textures, compressed textures, borders' colors, points bigger than a pixel, wide lines, polygon modes, clip planes, blending with two sources, flat shading by the last vertex, reading depth of 24 bits, scaled blits of depth and 3D textures. Frames are read back whole, whatever changed; shaders are compiled when they're first drawn with. It hasn't all of OpenGL 3.3 and doesn't say so, so what asks for that without needing all of it (Taisei) only runs with `MESA_GL_VERSION_OVERRIDE=3.3 MESA_GLSL_VERSION_OVERRIDE=330`. Vulkan is the CPU's
- [ ] Natively only virtio's GPUs have a DRM driver (`posix/gpu.ts`): no blobs, so no persistent mappings (OpenGL 4.3, and llvmpipe has 4.5); no fences that are files; frames are read back whole, whatever changed, and then copied six times on their way to the screen (an opaque surface could go straight to the desktop's shared buffer); libdrm says it's on no bus that's known, though it's on PCI, and fastfetch knows it only as `virtio_gpu`
- [ ] Programs' Vulkan is drawn by the CPU, the one CPU programs have (lavapipe): no Venus. Nothing loads lavapipe (no Vulkan loader)
- [ ] Wine: no Vulkan (no loader), no GnuTLS (Schannel, bcrypt's ciphers), no Mono or Gecko (.NET programs, the HTML control: Wine offers to download them); no ptrace, so no debuggers and no reading other processes' memory; no thread names, and `GetLogicalProcessorInformation` fails. A new prefix takes minutes (wineboot's programs, one at a time on the one CPU). Only tried: console programs, threads, exceptions, message boxes, Notepad and winecfg, 64-bit and 32-bit
- [ ] QEMU emulates with TCG alone: no accelerator, for now. No host serial ports for it: its patch leaves its serial chardev out, from when there were no modem lines' ioctls
- [ ] git is without what's in Perl, Tcl or Rust (git-send-email, git-svn, gitk), Python without Tk (tkinter, IDLE) and pip
- [ ] os-test: basic 1040 of 1190 (most of the rest are glibc's mathematics, off in the last digit or without errno, and what's optional), limits 102 of 126 (the rest of those is optional), signal 31 of 32 (one has no expected result)
- [ ] Users: one session at a time (no switching between several); nothing is kept between users who aren't root (one can use all that isn't root's); no `sudo`, PAM or utmp; supplementary groups up to 64; the network knows no users
- [ ] Not there: limits by user other than root's part; `RLIMIT_AS`, `_DATA` and `_FSIZE` (kept, not enforced); POSIX message queues, System V IPC, process CPU-time timers. Memory for code and contexts the POSIX agent had isn't given back if it fails
- [ ] Sockets: no raw or ICMP sockets (so no ping), multicast; IPV6_TCLASS and IP_TOS are kept but not sent, and of IPv6's other options (RFC 3542's ancillary data) there are none; MSG_OOB only within the machine; SO_REUSEPORT doesn't share a TCP port; buffers have one size whatever SO_SNDBUF and SO_RCVBUF say; connecting to a full backlog within the machine waits for as long as that takes; SIGURG isn't sent. The desktop's own programs can't reach POSIX servers (their stack has no loopback), and interfaces and routes can't be configured from userland
- [ ] `MAP_SHARED` writes don't update a file's times except at the first write; no deadlock detection for file locks; reading a file when there's no memory left fails with ENOSPC (ENOMEM is what it is)
- [ ] Devices: CDs aren't ejected (no ioctl for it); what's mapped of a disk isn't read again when somebody else has written it. `/dev/dsp` is for playing only, isn't mapped (`SNDCTL_DSP_MAPOUTBUF`), and has no `/dev/sndstat`; `ossplay` plays no Ogg Vorbis (libvorbis isn't ported)
- [ ] Bash window: no selection or copy and paste (and so no bracketed paste), no mouse reporting; no bell; CJK and emoji are boxes (no font has them); 2000 lines of scrollback, not rewrapped when the window's width changes

## Wayland

- [ ] Not there: wl_touch and tablets, text-input and input methods, relative pointer and pointer constraints, fractional scale, output scale other than 1, layer-shell, foreign-toplevel, screencopy, xdg-toplevel-drag, session lock, idle inhibit. libxkbcommon has no Compose tables, so dead keys don't compose
- [ ] A client can look like anything else (a frameless window, its title and icon are its own to choose)
- [ ] The clipboard is the programs' own: the desktop's apps (Notepad, Terminal) don't share it
- [ ] Subsurfaces are clipped to their window's bounds; cursors to 32 by 32. xdg-shell's `wm_base.ping` is never sent, so a hung program isn't shown as Not Responding
- [ ] A surface's damage is kept as one rectangle: two changes far apart copy and redraw all that's between
- [ ] GTK: no D-Bus daemon (so no portals and no accessibility), no file monitors in GLib, no printing, no `GtkGLArea`, no cached icon theme
- [ ] On aarch64 only gtk3-demo was tried

## Audio

- [ ] Audio files: no MP3, FLAC or Opus; no ADPCM or A-law/µ-law WAVs; `aplay` plays only WAVs, and has no pause, seek or progress
- [ ] AAC (`media/aac.ts`): LC only. No SBR or PS (HE-AAC plays its core, at half the rate, without the high band), no Main prediction, LTP, SSR or coupling channels; only ADTS (no LATM/LOAS, no MP4/M4A); pulses never tried (ffmpeg's encoder doesn't make them); no test kept (checked against ffmpeg on the host: the sessions are in the session's scratchpad)
- [ ] Audio Player: seeks only in files (not over HTTP: no Range requests; not HLS's segments), by bytes (times are estimated but for WAV); plays a playlist's first entry only; HLS without AES-128 encryption, fMP4 segments or alternate audio renditions, and segments come one at a time (no reading ahead in parallel); MPEG-TS with MP3 or AC-3 in it isn't played; a station that stops sending makes it wait (no timeout once connected); a station's title (SHOUTcast's, HLS's ID3) shows when what follows it is decoded, up to 3 s before it's heard; a live stream follows its source's clock by playing up to 0.4% faster or slower (`MixerStream.speed`, linear interpolation like any resampling): a source further off than that still runs dry now and then; no test of the speed's control is kept (it was simulated, and tried against a fake station 0.3% slow); no cover art; Ogg Opus and FLAC are refused
- [ ] Nothing plays in the scripted session (`make test`): it runs on the virtual clock with no Host, so interrupts aren't dispatched after boot (networking is the same); only the idle output is checked there
- [ ] HDA: playback only (no capture, no ADCs/input pins); one output per controller (the first codec with an analog output: no second DAC for headphones, no surround, no HDMI/DisplayPort or S/PDIF codecs); no jack sensing (unsolicited responses are skipped: speaker and headphone both play, nothing mutes the speaker when headphones go in); no codec quirks or vendor fixups (Realtek's coefficients, EAPD on other widgets, GPIO-switched amplifiers on laptops), no beep widget; no single-command (immediate) fallback when the CORB doesn't answer; no DMA position buffer (some chipsets' LPIB is off by a FIFO's worth); no snoop settings for AMD/NVIDIA/older ATI controllers; no runtime power management (codecs stay in D0); verbs are synchronous (each one spins until it's answered, up to 20 ms); no test of the repository's covers it or the mixer; Realtek's and the ALC260's layouts, controllers with 32-bit addresses and mono DACs were tried only on a simulated controller
- [ ] Audio stack: one format at a time per output (16-bit only, at 48 or 44.1 kHz), linear resampling (aliasing on downsampling: no filter), no capture or recording streams, no software volume curve (linear), no per-app routing beyond picking an output; DMA rings are never freed (the largest one is reused)
- [ ] Minesweeper's sound option does nothing, and Chromeball is silent. Volume Control has no balance, no Options menu (Properties: recording, other devices), no per-output columns; no logoff sound on shutdown. Windows 7's Volume Mixer (the aero look) has no meters: the mixer doesn't say how loud a session or the output is

## Display

- [ ] Display Properties saves the mode with the scale, so whoever changed only the scale is put in that mode at their next logon, and the display doesn't follow the host's window any more
- [ ] Display Properties: the monitor bitmap is drawn from memory, and the appearance schemes' colors besides Windows Standard are approximations; schemes set only the desktop and active title bar colors (the chrome's other colors, sizes and fonts aren't themeable yet)
- [ ] Pictures and the UI are dithered at present time, not as Windows did (its GDI dithered only brushes; DIBs were mapped by StretchBlt's mode); no 8-bit DAC (VBE_DISPI_8BIT_DAC), no palette apps can change (Doom's PLAYPAL is dithered like any picture)
- [ ] A machine whose memory is in two parts (QEMU's q35 with 4 GB) has only the bigger one for its heap (`platform/boot.c`), but the filesystem and others take their share of all of it (`machineInfo().memory`), which leaves none: no app starts, for want of memory
- [ ] The aero look's apps in agents of their own (Programs and Features, Fonts) have no address bar on glass, as their agents can't draw on the frame's; text can't be centered line by line; the Device Manager's look wasn't checked against a picture of Windows 7's
- [ ] Task Manager calls every app's user root, whoever is logged on
- [ ] DOOM (RT) doesn't start in Firefox (nor did it before the HAL was common to both): its WGSL validator wants a `return` after the endless loop of `trace` (`gfx/hal-triangles.ts`)
- [ ] GPUs natively (`src/gpu/`), open: a fence the host never signals, while it still answers for the screen, is waited for for ever (should 3D alone be given up on after a time?); when a GPU's driver's agent dies, its clients find out only when they next say something, and agent 0 goes on listing it; a virtio device that won't reset makes `stop()` throw before anybody's told
- [ ] virtio-gpu: scanout 0 only (no second monitor); while the host compiles a big shader or draws for long, the screen waits too (one queue, one thread of QEMU's); memory for apps' drawing is never given back to the system, only kept for the next app; where the bootloader's framebuffer is another adapter's, it's left alone, a second display unused; `make run-image` still has bochs-display. Untried: in a virtio-mmio slot (`virtio-gpu-device`); a second virtio GPU is left alone too, and isn't looked at again when the first goes; one in such a slot that doesn't reset as it's removed could still write to memory that's others' by then (a PCI one is kept off the bus)
- [ ] Display Properties, not there: Windows 95's wallpaper bitmaps, Browse..., Custom... font size, screen saver passwords, monitor power saving, a real GPU's modes
- [ ] Scaling enlarges pixels: text, icons and pictures are as blocky as at 96 dpi, not drawn sharp at the screen's resolution (that needs react-fb and fb.ts to draw at device pixels: text rasterized at size times the scale, 32x32 icons for 16x16 ones at 200%, apps' own surfaces enlarged). The panic screen goes back to 100%
- [ ] The automatic scale can't know the dpi: a landscape tablet or laptop with a dense panel stays at 100%. The Qualcomm device trees give the panel's size in mm (`qcom,mdss-pan-physical-width-dimension`), and EDID gives a monitor's; neither is read. On aarch64 `bootOption` reads only fw_cfg, so a phone can't be given `scale=` on its command line
- [ ] On a small logical desktop (512x320 at 250% of 1280x800) the icons past the grid's last cell pile up in it, overlapping
- [ ] Pointer movement isn't scaled: a mouse moves the same logical pixels a count, so it covers more of the glass at higher scales
- [ ] `fbPresent` copies without waiting for vblank (tearing is possible); the back buffer is never freed
- [ ] No pixel test against reference images: `make test` checks serial, and that every commit's incremental repaint matches a full repaint (react-fb's `verify`), not what the screen looks like

## Accelerated graphics (`@/gfx`)

- [ ] Textures are only a video's (I420, BT.601); no text, render targets or shaders of apps' own; one directional light, colors shaded from the vertices; every frame's constants and flat vertices are uploaded anew
- [ ] A frame the GPU drew is read back to be composited, which costs more than drawing it (2 ms at 320x240 on an Arc B580, and more with size). The page could draw it itself, from an `ImageBitmap`, where nothing covers the window
- [ ] The HEL draws in the app's agent alone, one triangle at a time (8 ms for 5700 triangles at 320x240, natively); its edges aren't smoothed
- [ ] Natively the HAL is virtio's GPUs' only (virgl): there are no drivers for real GPUs' engines
- [ ] GPUInfo: makers' badges only for Intel's Arc and Iris Xe (trademarks, as the icons are Microsoft's artwork); the rest get a card's icon. Not run in the scripted session. On the web nothing tells a GPU's memory, clocks, load or temperature, nor its bus; natively only what PCI says is known (no VRAM size, no VBIOS version)
- [ ] Ray tracing: capsules (rods and balls) and one floor only, not meshes; hard shadows; the shader (`gfx/hal-rays.ts`) and the HEL's (`gfx/hel-rays.ts`) are kept the same by hand. WebGPU has nothing for GPUs' ray tracing units
- [ ] Known bug: 3D Pipes (RT) without a GPU holds up agent 0, whose the screen saver is: the HEL traces its frames there, one after another at the size of the screen, so the screen stays as it was, or black, and no key or mouse ends it (seen with QEMU's virtio-vga)
- [ ] Doom still draws by itself
- [ ] Known bug: in the scripted session (`make test`, 1 GB) apps run out of memory since `@/gfx` and GPUInfo: Chess and the Image Viewers don't start, and About and Fonts & Scripts end ("GC bookkeeping"), so its log isn't the expected one. Why: an agent's thread-local block is 14 MB before it does anything, 12 of them compiled code's 239,000 inline caches, two thirds of which are code's that isn't hot. That code could share a small table of caches, each tagged with its key
- [ ] Chromeball's best score is the session's only
- [ ] Small pictures are ready sooner from the HEL than from the GPU (a 480x360 video frame: 0.8 ms against 2.5, but those 0.8 are the CPU's): the Video Player doesn't choose by size

## react-fb and text

- [ ] Damage rectangles merge when they touch, so two small changes at opposite corners of the screen still repaint separately, but a change next to a large one repaints their bounding box
- [ ] react-fb: scrolling is the shell's ScrollView (an absolutely positioned child moved up); `overflow` only affects layout (painting always clips children to their parent), no `zIndex`, borderRadius doesn't clip children (gradients do get rounded corners)
- [ ] Padding is pixels only in react-fb (the flexbox engine takes percentages, but painting text needs the inset)
- [ ] src/flexbox takes about 3-4 times as long as the C++ engine it replaced did to lay a tree out (frames with layout in `make perf` 2-12% slower); it was measured before the x86-64 baseline, not since
- [ ] Input between a commit and its frame hits boxes where the last frame put them (up to 17 ms old)
- [ ] Layers: the start menu could be one; a surface is kept at its box's size (a window resized pixel by pixel reallocates each time); at most 255 surfaces
- [ ] ScrollView on the flexbox engine's `overflow: scroll` (it works as it is: an absolutely positioned child moved up); resizing renders and relays out the window at every step, and reallocates its surface
- [ ] `shadow` assumes an opaque box: `fbShadow` skips the pixels the box covers, so a translucent box with a shadow shows a hole
- [ ] Text gaps: no CJK, emoji or other scripts beyond Latin/Greek/Cyrillic/Arabic/Hebrew/Devanagari/Thai (missing glyphs show as .notdef); fallback fonts have no italics; spans can't change `fontSize`; wrapping only breaks at spaces (Thai has none) and a word too long for a line is split by code points, not graphemes; bidi neutrals next to numbers can land on the wrong side (`19!` in an RTL line) and explicit embedding/isolate controls are ignored; no `textAlign`; widths are shaped again on every measure (no shaping cache); blending is in gamma-encoded sRGB; the glyph cache is emptied all at once when it fills

## The desktop and its looks

- [ ] Modern look: hover, pressed, inactive and maximized states use their captured patches and measured offsets, but weren't compared against a TypeScriptOS screendump yet (HMP's `mouse_move` is relative: boot with `-M q35,vmport=off` and no usb-tablet to drive the pointer)
- [ ] Modern look: title text sits where Windows puts it (same baseline and advances) but isn't hinted: src/font has no hinter, so stems are softer than DirectWrite's, even with Segoe UI's 0.6 coverage gamma
- [ ] Modern look: only the decorations are Windows 11's: the taskbar, start menu, desktop icons and controls are the original look's shapes in Windows' dark colors; the shadow is react-fb's, not DWM's; no light mode; measured at 96 dpi only
- [ ] Menus: pressing on a menu's name and releasing on an item does nothing (the press is captured by the window it began in)
- [ ] Desktop folder: no Delete/Rename/drag-out on the desktop's file icons, sounds open their folder instead of playing, an icon's saved place is by file name (a renamed file starts over)
- [ ] Desktop icons, left: always lined up on a grid (Windows 95 drops them where they land unless Line Up Icons/Auto Arrange); no ghosted outline left at the old place while dragging, no drag onto apps (or from Files to the desktop or the Recycle Bin), no keyboard (arrows, Enter, Ctrl+A), no renaming; the selection doesn't turn gray when the desktop loses the focus; Shift ranges go by the icons' order, not their places; a drag in the scripted session would hang the disk's later calls (no interrupts there, so a read of the disk never finishes)
- [ ] Icons' right-click menus have only Open, Cut, Copy and Delete (files), Open and Empty Recycle Bin, Open (apps), and the drives': no Rename, Properties, Send To or Create Shortcut. Paste on the desktop gives a file another name where one's taken, without asking. The Recycle Bin has no Properties (no size limit), doesn't keep the spec's `directorysizes`, and what's in it can't be dragged out (only restored)
- [ ] The desktop's right-click menu isn't exercised by the script (`desk-menu`, `desk-arrange`, `desk-properties`, ...)
- [ ] Arrange Icons has no "by Size" or "by Date"; Line up Icons does nothing visible since icons always sit on the grid
- [ ] Right-click menu: Paste and Paste Shortcut are never enabled (Files has a clipboard of files), New Folder and New Shortcut are grayed (the Desktop folder would be where they go)
- [ ] No right-click menu on an icon but a drive's (Open, Delete, Rename, Properties), the taskbar or windows' title bars; the menu is Win95's whatever the look; no keyboard navigation inside it; it opens on the press, not the release
- [ ] Keys a window stops (`stopPropagation`) still count as input for the screen saver, since the idle clock is `input.ts`'s `lastInput()`
- [ ] 3D Pipes: not imitated: the teapot easter egg at joints (needs the Utah teapot's patches), the settings dialog (single/multiple pipes, joint types, flexible pipes, textures), the exact grid size, speed and colors of the original
- [ ] Files: no drag and drop, rubber band, undo, wastebasket, search, thumbnails, or columns to resize
- [ ] Task Manager: no per-app CPU or memory (apps show CPU 00 and "shared" memory), no kernel/user split for the CPU graph's red line, "PF Usage" etc. relabeled to the GC heap; the history graphs are built from 1-pixel boxes (an `fbLine` intrinsic would be cheaper); the menu bar underlines its access keys but Alt+letter does nothing yet, and drop-down items have no mnemonics; the Extension menu (between File and Options) is a placeholder until there is something to put in it
- [ ] Known bug: in the original look, System Monitor's and About's content sticks out of their windows (16 and 5 px; react-fb's `render:` lines) when the CPU's name is long enough to wrap (48 characters does). `make test` gives QEMU a short one, `TypeScriptOS test CPU`, so its output doesn't depend on the host; the default window sizes fit the classic look only

## Error screen

- [ ] Not looked at on screen yet. It's 640 px of Fixedsys centered on the screen, not text mode's 80x25 scaled up.
- [ ] Only JS exceptions: a CPU fault or a panic in the C platform has the platform's own report, and stops
- [ ] The error line is the exception's message, not a VxD-style `0E : 016F : BFF9B3D4` address.

## Doom

- [ ] Not tried in QEMU yet (written without a build). Speed of the renderer under jsosc unknown; the first open parses the whole IWAD synchronously (the app stalls meanwhile)
- [ ] The renderer of 1993 doesn't change the look of switches that were pressed or of floors that change theirs (DOOM (RT) does), nor animate walls
- [ ] The line specials that change a room's light do nothing (stubs upstream)
- [ ] DOOM (RT): invulnerability doesn't turn the colors around; the slime's waves and the light things give each other are the GPU's only
- [ ] The IWAD is in the kernel's .rodata: if anything in the engine writes into a lump it faults (nothing should)
- [ ] No sound or music (there's an audio stack now, `aud/stream.ts`, but upstream's mixer and OPL music driver, `launcher/win32Audio.ts`, `oplMusicDriver.ts`, weren't ported to it)
- [ ] Missing from upstream's host or not wired: demos on the title screen, save/load, the options menu's sliders and toggles (drawn, do nothing), screen size/detail, messages on the HUD ("Picked up a clip"), cheats, mouse turning (no pointer lock), the death view turning to the killer, the automap's zoom/follow keys
- [ ] `Object.freeze` is an identity function in the engine's `jsos.ts`, and `Math.tan` a constant: the runtime has both now. Private `#names` are renamed (`_x`), though jsosc has them now
- [ ] Freedoom (BSD) would be a freer IWAD; untried: the engine targets DOOM1.WAD, and its renderer keeps vanilla's limits, which some Freedoom levels may exceed
- [ ] Held keys are cleared only by key-up: if the window loses focus with a key down, it stays down until pressed again

## System Properties (Device Manager)

- [ ] Not checked on screen yet (written without a build): layout against Windows 95's dialog, the tree's lines and scrolling, the property sheets
- [ ] What the old Devices app showed and this doesn't: PCI capabilities and BARs (`lspci -v`), live interrupt counts (Task Manager's Performance tab has the totals), interrupt controllers and ACPI tables (`acpi`)
- [ ] Monitors: on a firmware's framebuffer alone, only the EDID the bootloader got at boot (Limine's; none by the Linux boot protocol), and only the first monitor; EDID's extension blocks other than CTA-861's (DisplayID) aren't read, nor CTA-861's other data blocks; no drivers for modems, printers or PCMCIA, so nothing lands there, though their icons are in; Print has no printer; Hardware Profiles and Performance are mostly static (one configuration, no virtual memory); Reserve Resources does nothing; the property pages' controls are shown, not working (Use automatic settings, Change Setting/Driver)
- [ ] Removing a device whose driver has no `remove()` (bochs-display, PCI hosts) frees its interrupts but leaves the hardware running; Refresh probes it again from scratch

## Notepad and Paint

- [ ] Notepad: menus open by mouse and Alt+letter only: no arrow keys or access keys inside an open menu (Paint's too)
- [ ] Paint's `TextField` reads its value from props, so keys that arrive before a render (the script typing a word in one step) see a stale value; the script types into the Find field a key per step
- [ ] Notepad: not imitated: the 64K text limit, Help Topics is a message box rather than WinHelp
- [ ] Paint: no printing (Print, Print Preview, Page Setup say there is no printer), no Send, Copy To/Paste From, Get/Save Colors
- [ ] Paint: the airbrush samples a square, and skew has a series of its own for tan (`raster.ts`), from when Math had no sin, cos, tan or hypot
- [ ] Paint: text is drawn with antialiased DejaVu at sizes the pixel fonts lack (Windows 95 had no font smoothing); no caret in the text box
- [ ] Paint: View Bitmap fills the Paint window, not the screen
- [ ] Paint: the floating thumbnail and Fonts toolbar draw their own little title bars inside its window (they could be owned tool windows)

## Images and Image Viewer

- [ ] ts-webp decodes lossless WebP wrong unless the file was encoded with method 0 (cwebp's `-m 0`): ImageMagick's lossless files at methods 3 and 6 (its default is 4) come out garbled (a transform, presumably; not looked into). image-in-browser (MIT, pure TS) gets them right but bundles ~340 KB (its whole MemoryImage, color, EXIF and drawing code); a fix upstream, or our own VP8L decoder, are the other ways
- [ ] Animated WebP (ANMF frames): `decodeImage` throws on them; ts-webp has `decodeAnimation` (frames with offsets, blend and dispose) for `loadAnimation` to compose like a GIF
- [ ] No test step opens `mintsuki.webp` in `shell/script.ts` yet (its expected lines need a run)
- [ ] Nothing opens images from HTTP yet (like `aplay`)
- [ ] tRNS color keys of gray/RGB PNGs are ignored (indexed ones work); APNG shows only its default image; gamma/ICC ignored
- [ ] JPEG: progressive ones untested, EXIF orientation ignored; GIF: all frames are kept decoded, it always loops, and the thumbnail is the first frame; BMP: no RLE
- [ ] tsconfig has `skipLibCheck`, as @stacksjs/ts-webp's `index.d.ts` doesn't compile
- [ ] Viewer: no zoom, pan, next/previous, or checkerboard behind transparency; the box filter reruns on every resize step; desktop thumbnails are decoded on agent 0 when the folder is read (cached by path, size and mtime), so a big picture dropped there stalls the desktop a moment
- [ ] The Image Viewer uses the Paint icon (no Windows 95 image-viewer icon in `kernel/icons/` yet)

## Internet Explorer

- [ ] An error thrown while a window of agent 0's (Internet Explorer's, say) is drawn takes the whole desktop with it: there's one error boundary (`crash.tsx`), around everything, not one for each window. The desktop was seen to die so on the web, for a reason not found yet
- [ ] The event loop is held up for 0.3 to 0.6 s at a time while Cloudflare's check is loaded and shown; not looked into
- [ ] The pages (`ie/html/`):
  - [ ] `hsl()` colors aren't drawn: `colorOf` (`style.ts`) asks color-string for rgb's only
  - [ ] CSS not done: grid's `grid-auto-flow: column` and `dense`, named lines (only areas' names), and `justify-content`/`align-content` of its tracks (they're at the start), flexbox's `align-content`, baseline alignment (as the start) and a column's items shrinking below their content's height, padding and borders on inline elements, percentage heights (and relative positioning's percentage `top`/`bottom`), `z-index` (positioned boxes paint over the rest in the page's order), `:hover`/`:focus` (states are never on), `@font-face`, `background-attachment`, `opacity` other than 0 (drawn opaque), `mask-image` other than an icon's (the box's color through the picture; gradients, `mask-mode: luminance` and masked content aren't), `::first-line`/`::first-letter`, counters and pictures in `content`. Fixed boxes are absolute ones on the page (they scroll with it). `overflow: auto` and `scroll` clip but have no scroll bars. Gradients: radial ones are their first color, linear ones go the nearest of down, up, right and left, and transparent stops are left out (no alpha). `vertical-align` on inline elements other than pictures and inline blocks only moves them by `sub`, `super` and lengths. A block-level absolutely positioned box after text starts on its line, not under it. Check boxes and radio buttons are Windows's whatever CSS says; other controls' CSS padding is all or nothing (one side's 0 doesn't keep the control's own), and `border-radius` isn't drawn; a `<button>`'s content doesn't move when it's pressed. A background with several layers draws one of them (the first with a picture). `calc()` with a percentage in it isn't a width or height. `@supports` holds for the properties drawn. `transform` is only `translate()` (rotations, scales and the rest are left out), on blocks, and doesn't move inline boxes. SVG pictures (`svg.ts`) have no text, filters, masks, patterns, markers, dashes or `<image>`, their CSS is simple selectors only, they're drawn at their own size and scaled (not drawn again at the size shown), and inline `<svg>` in a page isn't drawn. A table's CSS border is as wide all round as its widest side, and a cell's CSS padding of 0 falls back to `cellpadding`. Style sheets are fetched one at a time per level of `@import`, all before the page shows; no caching between pages.
  - [ ] Laying out a large page with a large sheet (Wikipedia: 1,400 rules, 300 ms in Node with fake font metrics) may be slow compiled; not yet timed in the guest.
  - [ ] No JavaScript natively (it needs an interpreter), where `<noscript>` is shown. No `<frameset>`.
  - [ ] Pages' scripts, on the web (`ie/dom/`):
    - [ ] No WebRTC, custom elements, `:scope`, `:has`, unload events, CSS animations' and transitions' events, or style sheets as objects (`document.styleSheets` is empty)
    - [ ] Nothing blocks: `alert` holds the page's tasks until it's closed but its script goes on, `confirm` is false, `prompt` null, and a synchronous XMLHttpRequest throws, but in a worker of a page that's cross-origin isolated. Handlers of workers and message ports, which are the engine's, run while an alert is open
    - [ ] Modules: no import maps or import attributes; one that's in a ring of imports gets stand-ins for the others' functions and values until the ring has run
    - [ ] `<canvas>`: 2D only (no WebGL), and pictures of the page can't be drawn on one (`drawImage` and `createPattern` take canvases and bitmaps)
    - [ ] The mouse wheel, the right button and a drag that leaves the window aren't the page's: no `wheel` or `contextmenu` events, and `setPointerCapture` does nothing
    - [ ] Shared memory is for a window's own page: a frame's is never cross-origin isolated
    - [ ] No HTTP cache: a page's scripts and modules are fetched each time
    - [ ] Workers: `importScripts` of a network address only where the page is cross-origin isolated, no workers of their own, no `blob:` addresses fetched. Messages sent one whose script is still being fetched reach it as events that aren't trusted
    - [ ] An empty frame's window shares JavaScript's built-ins with its page (a worker has one set), its `eval` runs code as the page's, scripts put in it aren't run, and what's in it isn't drawn. `contentDocument` is null for frames with pages of their own site, too; no `blob:` or `data:` frames; no message ports between windows
    - [ ] What `document.write` adds is found by scripts only after the one that wrote it; frames are always painted over the page; selecting text in the window isn't told to scripts
  - [ ] Forms: no text selection, clipboard or undo in fields, text areas don't wrap or scroll by their bar, multi-line lists (`size`, `multiple`) are shown but can't be changed, `<label>` clicks do nothing, file fields are dead, no focus rectangle on buttons and boxes, forms sent as UTF-8 whatever the page's charset. No selection or Copy on the page; View > Source does nothing.
  - [ ] https: goes without certificate checks (`insecure`), and no lock in the status bar.
  - [ ] Pictures: GIFs show their first frame; no cache between windows; a large JPEG decodes on the UI thread.
- [ ] The Explorer Bar (Search, Favorites, History) is only its caption and an empty pane; Print, Mail, Discuss, Internet Options, Organize Favorites, Page Setup, Properties and the Help pages do nothing.
- [ ] No tooltips on the toolbar buttons; no progress bar in the status bar while loading; Text Size and Encoding are only check marks; Full Screen is missing.
- [ ] Text is MS Sans Serif (`pixel`), not Windows 2000's Tahoma; the error pages' Verdana is DejaVu Sans. Window colors are the desktop's Win95 gray (0xC0C0C0), not 2000's 0xD4D0C8.
- [ ] Dialog title bars have no icon (the About box's has IE's in Windows).
- [ ] Shortcuts: the page menus' items other than Back, Forward, Create Shortcut, Refresh, Open and Open in New Window do nothing (Copy Shortcut and Add to Favorites among them); a link dragged to the desktop is named after its address, not its text; the pointer while dragging is the arrow (over the desktop) or the no-entry sign, without Windows' shortcut badge; only the desktop takes a drop (not a Files window or a folder); a shortcut shows IE's icon, never the site's own.
- [ ] The Messenger button (an MSN Messenger add-on in the reference screenshot) isn't there: its picture isn't IE's.

## mIRC

- [ ] No DCC: Send, Chat and Get (the menu, toolbar and `/dcc`) only say it isn't there
- [ ] No address book (Tools > Address Book is grayed out; its toolbar button says it isn't there)
- [ ] Remote scripts are one line each (`on 1:TEXT:...:/cmd`): no `{ }` blocks, no `if`/`elseif`/`while`, no `alias` sections in the remote file

## Video Player

- [ ] A/V offset not measured. If the sound runs dry (download behind) the video goes on by the timer and is pulled back when it resumes
- [ ] bad-apple.webm (480x360 VP8 at 30 fps, 48 kHz stereo Vorbis) not yet tried in the guest since decoding got faster. On the host (2026-11-30, the same as the guest was before) a frame now takes 14.7 ms to decode and 2.2 ms to convert (`yuvRow`, now `gfx/hel.ts`'s), against 33 ms and 10 ms before and 4.2 ms and 1 ms under V8. Left in the profile: the loop filter (`filter_mb_edge`, `normal_threshold`: element values are doubles, as an element out of range is undefined, so never integers), `dc_only_add`, the bool decoder. It all still runs on agent 0 with the desktop, one frame per timer callback; the mixer's fills are dispatched from the same event loop, so a slow frame can still starve the sound. To weigh: decode (video, and sound) in a worker; a bigger `AHEAD_MS` while a stream wants it. The 24 MB download and demux arriving in a burst stalled the event loop for 1.26 s once
- [ ] Floor 0 isn't decoded (no encoder has used it since 2002); Opus isn't decoded (needs SILK and CELT); the last packet's padding isn't trimmed (a few ms more than ffmpeg gives: no DiscardPadding or end granule read); Ogg Vorbis is the Audio Player's (`media/ogg.ts`)
- [ ] Seeking, a progress bar and a volume are the aero look's only, and it seeks only as far as is loaded (no Cues read; the file is read front to back); every packet is kept in memory for Restart (long videos grow without bound)
- [ ] VP9 and AV1 aren't decoded; Matroska's ContentEncodings (compressed or encrypted frames) are rejected
- [ ] Nearest-pixel scaling (blocky when enlarged); the color space bit and clamping type in VP8's header are ignored (always BT.601 studio range)
- [ ] The app uses the CD-ROM device icon (no media player icon in `kernel/icons/`)
- [ ] WebM: lacing untested (ffmpeg doesn't lace; mkvmerge does)

## Minesweeper and Chess

- [ ] Minesweeper: bitmaps come from 98.js's sprite sheet (winmine's, captured at 16 bits; colors snapped back); the frame is drawn from winmine's layout as remembered (3-pixel raised edge, 12-pixel margins, field at 12,55): compare with a real screenshot. Color off maps the bitmaps to black and white by rule, not from winmine's monochrome ones
- [ ] Minesweeper: sound is a check mark only (nothing plays through `aud/stream.ts` yet); no xyzzy cheat; Help is message boxes (no WinHelp); the name-entry dialog has a "Congratulations" title bar (winmine's has no caption)
- [ ] Minesweeper: preferences and best times last as long as its window (each is an agent of its own), and the window's position isn't remembered; its clock runs on while the window is minimized (winmine's stops)
- [ ] Chess: not tried interactively since its engine moved to a worker (about 2 s a move at Hard, level 3, about 3.5x slower than under node). You always play white, pawns always become queens (the engine's rule), and the window borrows the `programs` icon (there is no chess icon among the Windows 95 ones)

## The web

- [ ] A server that can't send the cross-origin isolation headers can't serve it (a service worker could add them)
- [ ] A SharedArrayBuffer that comes while the agent waits inside a task (`waitFor`, a call to a peer) isn't there until that task ends: a message that passes one, there, waits that long
- [ ] Firefox has no `Atomics.waitAsync`, and Pale Moon's (35.1) freezes the page, so it isn't used there: an idle agent polls its bell every 4 ms in both
- [ ] Pale Moon: the browser keeps no disk (no private file system), so nothing stays; Dial-Up and pages in Internet Explorer not tried there, and pages have no `<canvas>` (no `OffscreenCanvas`)
- [ ] The screen is the window's size at boot; resizing the window doesn't resize it
- [ ] The logon screen's sound isn't heard (browsers play nothing before a click or a key); Doom's WAD and the Segoe fonts are fetched if they're there
- [ ] The userland (`packages/x86-64.js`, `packages/piecemeal.js`, `platform/web/machine.ts`):
  - [ ] llvmpipe's shaders are slow, and LLVM, which makes them, is mostly interpreted: Taisei draws a frame in 5 to 6 s, and shows its first after a minute and a half
  - [ ] Bash's loops, sorting, `printf` of floating point and 64-bit multiplications are still 15 to 100 times slower than native (control goes between many small compiled pieces; the x87 and 64-bit `mul`/`imul` whose flags are read are interpreted)
  - [ ] No MMX instructions, though CPUID says there are (glibc wants that); no LDT or 32-bit code, so no Wine; segment registers a program sets are ignored
  - [ ] What packages do when they're installed (`xbps-reconfigure -a`, by the image's first boot) isn't done, as it writes to `/usr`: GLib's compiled schemas and the icon and MIME caches are missing. GTK's programs start without them, but what needs them wasn't tried. It could be done before the archive is cut into pieces
  - [ ] GTK's programs take long to start (gtk3-widget-factory: more than 25 s on a busy machine, less than 55). Of Wayland's, only that and weston-flower were tried; OpenGL and Vulkan (llvmpipe makes code as it runs) weren't
  - [ ] `/usr` can't be written: no `xbps-install` (a layer for what's changed, on top of the streamed files, would let it)
  - [ ] A piece that can't be fetched is a read error (EIO), or SIGBUS, for the program: nothing says on the desktop that the server can't be reached
  - [ ] `make deploy`'s sending of the pieces (only those the server hasn't) wasn't tried yet, nor whether the server sends them as `immutable`
- [ ] The clock is the browser's local time, not UTC with the user's zone
- [ ] The disk the browser keeps (`platform/web/disk.ts`):
  - [ ] That there's none this time (a second page, a private window) is only said in the log, not on the desktop
  - [ ] The browser may throw it away when it's short of room (`navigator.storage.persist` isn't asked for, which Firefox asks the user about)
  - [ ] It's 256 MiB for good, and there's no way to begin anew but clearing the site's data in the browser
  - [ ] A page that's closed doesn't unmount it, so each boot says it should be checked, though its log keeps it whole

## DOM and CSS (planned)

- [ ] DOM (TS, `kernel/src/dom/`):
  - [ ] Node tree: `Document`, `Element`, `Text`, `Comment`, `DocumentFragment`; appendChild/insertBefore/removeChild/replaceChild, parentNode/childNodes/firstChild/nextSibling, `textContent`, `nodeValue`; `window.document`
  - [ ] Attributes, `id`, `className`/`classList`, `dataset`, `namespaceURI` (react-dom asks for it), `ownerDocument`
  - [ ] `element.style` as a `CSSStyleDeclaration` (setProperty/removeProperty, camelCase and custom properties)
  - [ ] Events: `EventTarget`, capture/target/bubble, `preventDefault`/`stopPropagation`, react-dom's delegation on the root container
  - [ ] Mutation marks layout/style dirty and feeds the existing damage-tracked repaint
- [ ] CSS:
  - [ ] Tokenizer and parser (CSS Syntax Level 3), `<style>` text and inline styles
  - [ ] Selectors: type, class, id, `*`, attribute, descendant/child/sibling combinators, `:hover`/`:focus`/`:first-child`/`:not()`; specificity
  - [ ] Cascade (origin, specificity, order, `!important`), inheritance, a user-agent stylesheet (`div` is block, `span` inline, ...)
  - [ ] Values: px, em, rem, %, vw/vh, `calc()`, colors (hex, rgb/hsl, named), custom properties (`var()`)
  - [ ] Layout: block and inline formatting contexts (normal flow, line boxes, inline text wrapping), margins (with collapsing), box-sizing, flexbox (src/flexbox), position relative/absolute/fixed, overflow clipping and scrolling, `display: none`
  - [ ] Paint: backgrounds, borders (per side), border-radius, text, opacity, z-index stacking contexts
  - [ ] Input: wire react-fb's pointer and key dispatch (interrupt-driven PS/2, see Hardware) to DOM events for `:hover`, clicks and keyboard events
