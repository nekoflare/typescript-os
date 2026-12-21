# Design

What's decided about how TypeScriptOS is made. Code, documents and `TODO.md` don't deviate from it. A decision changes only when that's asked for, explicitly; then this file changes in the same commit. What's still open is in `TODO.md`.

## Language and compiler

- The system is written in TypeScript: `tsc`, then esbuild, then `jsosc`, which compiles it ahead of time to C, which is built as the rest of the kernel's C is. The instructions TypeScript needs are its own inline assembly. C is for the runtime and for what TypeScript can't do (page tables, the interrupt entry); no C library is vendored.
- `jsosc` compiles JavaScript as it's specified (modules, strict mode), not a typed subset of it. npm packages that need nothing of Node's (freestanding ones) have to work unmodified.
- What V8 does is right, its error messages included. node is the oracle for `tests/cases`, each of which runs on the host and as a kernel of its own, with the same output; test262 is run besides.
- Errors the language raises are thrown, as real `Error` objects. Traps are for an exception nobody catches, features that aren't supported, and agent 0's running out of memory. A name that isn't bound is a ReferenceError when the code that uses it runs, not an error of the compiler's.
- `jsosc` is written in TypeScript, which node runs as it is (self-hosting is not a goal), parses with oxc's parser (`oxc-parser`, with its early errors), resolves names itself, and emits GNU C11 as text.
- Inline assembly is an intrinsic, `asm` from `jsos:intrinsics`, with GNU's extended asm's meaning: operands named in the template (`%[name]`), each with GNU's constraint and a C type, and clobbers; `asm.volatile`, `asm.goto` (which gives the label it went to) and `asm.global` (file-scope asm); a `{reg}` constraint is an explicit register variable. The outputs are what the call gives back, by name.
- The kernel is compiled a module at a time, each module's C as the rest of its C is, and linked with that.
- The kernel is built as Limine's C template builds its own: a top-level `GNUmakefile` makes the disk images and boots them, and `kernel/GNUmakefile` compiles and links the kernel, with the template's flags, output directories (`obj-ARCH/`, `bin-ARCH/`), checks of the toolchain and sources found with `find`. What it builds with besides (freestanding C headers, a compiler runtime, the Limine protocol's header, the makefiles' helper) is fetched by `kernel/get-deps`, at the template's commits. The toolchain is the user's, as the template has it: `kernel/GNUmakefile`'s default is GCC and GNU binutils (`cc`) without link-time optimisation, as the template's is, and Clang and LLVM's are `TOOLCHAIN=llvm`; the top-level `GNUmakefile`'s default is LLVM's with ThinLTO, which it gives `kernel/GNUmakefile`.
- The runtime is the kernel's (`kernel/runtime/`), and so are the tests that exercise only the kernel (`kernel/tests/`: the POSIX test kernel, the scripted session's expected log, the runtime's C tests, the host's tests of the kernel's code), which have a `GNUmakefile` of their own that `kernel/GNUmakefile` makes them, and the kernels of `tests/cases`, through. `tests/` has what exercises the compiler as much as the kernel (`tests/cases`, test262).
- Compiled code inlines its fast paths (operators, property and element access) where it's hot: in loops, and in the functions a profile of the scripted session lists (`kernel/hot.txt`, `make hot`). Elsewhere they're calls, so code that runs once stays small.
- Baselines: x86-64, ARMv8.0-A, LA64 (loongarch64, with double-precision FP and no LSX or LASX), rv64gc. Code for one architecture is behind a direct test of `__JSOS_ARCH__`, which esbuild folds.
- Everything is freestanding: the runtime and the kernel bring their own math and `mem*`, have freestanding C headers and a compiler runtime that `kernel/get-deps` fetches, and use no libc or libm. There is no C++.

## Runtime

- Values are NaN-boxed. Strings are UTF-16 code units, stored a byte each where all of them fit in Latin-1. Objects have shapes, and compiled code inline caches.
- The collector is a mark-sweep one that doesn't move anything: conservative over stacks and registers, precise over the heap. It's generational by sticky mark bits: what survives a collection stays marked, a write barrier (compiled code's and the runtime's alike) remembers old cells that a cell is stored into, and a minor collection traces only what's new and what was remembered. Coroutine frames, which compiled code writes, are scanned again instead.
- Every function, compiled or native, has the same calling convention.
- Exceptions are setjmp and longjmp, without unwind tables. A native that has state to restore when a callback throws uses `JSOS_TRY`.
- Async functions and generators are stackless coroutines: what lives across a suspension is in a frame on the heap, and a resumption goes back to where it was by a computed goto. Promise jobs are one queue, the runtime's, in V8's order.

## Agents

- An agent is one JavaScript world: its heap, built-ins, job queue and top-level bindings are its own (thread-local storage). Agents share nothing but `SharedArrayBuffer`s; messages are structured clones.
- Scheduling is preemptive. Agent 0 comes before drivers' agents, those before services, those before workers.
- Every driver runs in an agent of its own; drivers that need each other share one (xHCI and the USB class drivers, PS/2's keyboard and mouse, a GPIO controller and gpio-keys). Agent 0 keeps the buses (ACPI, the device tree, PCI's enumeration) and the interrupt, clock, regulator, power domain and reset controllers: it matches drivers, starts a driver's agent when a device first matches it, and routes the agent's interrupts to it. It has what's above the drivers: the network stack, sound, the block layer and the desktop. Intrinsics that keep JavaScript objects or drawing state are its alone.
- An app runs in an agent of its own, unless it needs agent 0's state. It draws into shared memory, and the desktop composites its windows. Apps that hang are shown as Not Responding, and End Task ends their agent wherever it is.
- Agents share the machine's memory, but an eighth of it is kept from apps' agents, and those they start. Any agent but agent 0 that runs out of memory ends there, as End Task would end it, and its parent hears of it as of an exception it didn't catch; an app's windows close, and the desktop says why. A worker there isn't memory for doesn't start: `new Worker` throws a RangeError.
- The scripted session (`make test`) runs on a virtual clock, and prints the same every time.

## Platform and drivers

- What's specific to an architecture is in `kernel/platform/ARCH/`; the rest of the platform is generic C. Whatever booted the kernel (Limine, the Linux boot protocol), the rest of it sees one structure, `jsos_boot`.
- Drivers are TypeScript (`kernel/src/hw/`), and so are the instructions they take (port I/O, MSRs, CPUID, barriers), as inline assembly. C does only what TypeScript can't: page tables, the interrupt entry.
- The AML interpreter is a package of its own, `acpi.js` (`packages/acpi.js/`), for npm: it knows no kernel, and gets the time, a log and the hardware its regions reach from a host the kernel implements (`kernel/src/hw/acpi/aml.ts`). Packages of the repository's own are in `packages/`, as they'd be published, and the kernel has them by `file:`.
- The scheduler's timer on x86-64 is the local APIC's, one-shot (no TSC deadlines).
- TypeScript never runs inside an interrupt, as the runtime isn't reentrant: the C entry records which it was, and handlers run from the event loop of the agent whose driver has the vector.
- There is one tree of devices, whatever described them (ACPI, a device tree, PCI, USB), and no platform bus. Drivers match ACPI IDs, compatible strings, PCI or USB IDs and classes.
- Each kind of device has a layer (`nic.ts`, `pcm.ts`, `disk.ts`, `hcd.ts`, `display.ts`, `serial.ts`) whose drivers know nothing of what's above it. In a driver's agent the layer passes what its drivers give it on to agent 0, by messages; memory both sides use as it changes (a sound ring) is shared.
- Serial ports are such a layer (`serial.ts`), whatever drives them (CDC ACM, USB converters): a port has its line (rate, data bits, parity, stop bits, RTS/CTS flow control), its modem lines (DTR and RTS out, CTS, DSR, DCD and RI in) and breaks, and data both ways. Whoever has it open is given no more than it has taken; what isn't read stays in the hardware.
- Drivers use no BigInt: 64-bit registers are read as halves; addresses, sizes and block numbers are doubles, exact below 2^53.

## Clocks, rails and power

- Clocks, rails (regulators), power domains and resets are one graph, agent 0's (`kernel/src/hw/pwr/`). Drivers' agents ask for what they need by messages.
- The graph's core knows no SoC and no vendor. Providers (the drivers of clock controllers, regulators, PMICs) describe their hardware with its few kinds of node, and say of each operation what it needs and what it does to what's downstream (a contract: inputs running, old and new running, or stopped; itself off; a clean switch, a stop, glitches or garbage), not with flags. Each provider is a file of its own.
- Users don't enable or disable: each says what it wants of each node it uses (running, a range of rates, a voltage window, a load, what it can take while things change), all at once, and that replaces what it wanted before. What's done is what everybody's wants come to: nothing a user wants running stops because another lets go of it. Wants are kept by user, by name, and refusals say whose they were.
- The system plans the change, a step a write, and checks every state between: no clock faster than both before and after, rails at what running clocks need first, supplies before what they supply, nothing anybody uses stopped or glitched unless they said they can take it. The order comes from that, not from drivers. A plan can be made without being carried out, and what can't be done is refused with why.
- A user that can stop using a clock or rail for a while (a display, a UART) says so, and is quiesced rather than refused: the plan asks it before its first step that stops, glitches or changes the rate or voltage of what it uses, and tells it after its last, with what changed. These are steps of the plan, not notifiers on each clock. A refusal, or no answer in time, gives the change up where it is (a safe state), and who was quiesced is told so.
- A device is probed once the providers it names (`clocks`, `*-supply`, `power-domains`, `resets`) are bound, where a driver matches them; what no driver provides is as firmware left it. Drivers ask by their node's names for things (`clock-names`, a supply's prefix).
- Qualcomm's clock, power domain and regulator descriptions are generated from Linux's sources, mainline's and the vendor's, for every SoC's controllers, by a tool that compiles them (not by hand). The device tree's indices are the table of the controller's compatible string, since mainline's and the vendor's differ. What's generated is JSON of our own form, committed, and MIT like the rest.

## Graphics and the desktop

- All drawing is TypeScript (`fb.ts`, `text.ts`), text included: the fonts are read, shaped (OpenType, bidi, the scripts' shapers) and rasterized by `src/font/`. C presents what was drawn and draws the pointer, unless the display has a cursor plane (virtio-gpu's), which is given the pointer's image and position instead, and the panic screen, whose text is glyphs `src/font/` rendered at build time; it keeps no drawing state.
- Everything above `fb.c` is in logical pixels: the screen's, divided by the UI scale.
- UIs are React, through `react-fb`: React Native's `View` and `Text`, laid out by `src/flexbox/` (in float32) with React Native's defaults (boxes don't shrink unless told to). Repaints are of what's damaged only, and each can be checked against a whole one (`verify`).
- The desktop (`kernel/src/shell/`) is React all the way. Windows are a reducer's; dialogs, menus and popups are windows owned by their app's; state that many share is a zustand store.
- There are three looks: classic (the default, Windows 95's), original and modern. Components take colors by role from the theme's context. Apps that imitate a program of Windows 95's keep its look whatever the desktop's.
- Ctrl+Alt+... and the Meta keys are the desktop's and never reach programs.
- Keyboard layouts are files of our own (JSON; `keyboard.ts` says what's in them): the stock ones, which the kernel brings and keeps in `/usr/share/tsos/keyboard/`, and anybody's own in `~/.config/tsos/keyboard/`. US's is built in. Who's logged on chooses theirs, and Meta+Space goes between them. The desktop turns keys into characters with the one in use, dead keys too; Wayland clients get it as an XKB keymap, again when it changes.
- The Recycle Bin is freedesktop.org's trash (the Trash specification): the home trash of who's logged on, `~/.local/share/Trash` (`files/`, and `info/*.trashinfo` with where each was and when it was deleted), which POSIX programs share. Only what's on the filesystem the home is on goes there; what's deleted from any other (a USB stick, another partition, a share) is deleted for good, after asking.
- Only windows have the keyboard: the desktop, the taskbar and the menus don't take it from the one in front. A window dragged to an edge of the screen fills that half of it, to a corner that quarter, to the top all of it; Meta and the arrow keys do halves and the whole.
- A sound plays in a session, and whose it is the system says, never the app. Every output has a mixer.

## The web

- The system runs in a browser too, as a platform of its own (`kernel/platform/web/`, `__JSOS_ARCH__` `"web"`): the kernel's TypeScript as it is, in the browser's engine, not compiled by `jsosc`. Vite serves it (`npm run dev` in `kernel/platform/web/`, which has a `package.json` of its own, so the kernel's packages stay the kernel's) and builds it (`npm run build`: a directory any server can serve, cross-origin isolated), with `jsos:intrinsics` the platform's own module. It has no hardware: no drivers, sound or userland; the root is a tmpfs. Its network is Dial-Up Networking's: a call, with a user name and password, by a WebSocket to `server/inf-eth0/`, the telephone company, which puts it through to an ISP (below) whose answer gives it a NIC, the Dial-Up Adapter, whose Ethernet frames go both ways over it. Callers have IPv4 and IPv6. Their IPv4 address is the ISP's own, and what reaches it is what the ISP translates (static forwards of the server's IPv4 ports, and NAT64 from an address in an IPv6 prefix of the server's). Their IPv6 address is a global one, in a /64 of the server's, and isn't translated. Every account reaches the Internet over both; what comes in over IPv6 unasked reaches only an account that's let. Never mail, either way.
- An agent is a Web Worker, and its module is named by its path in `kernel/` (`src/shell/app-agent.ts`, what the kernel's `new Worker(new URL(...))` is given): every worker is the same, and imports it from a table, so that agents' modules are chunks of one build. Mailboxes and the agents' table are SharedArrayBuffers every worker has; what a message passes of its own goes through the page by `postMessage`, and the message waits until it's there.
- Promise jobs are the platform's own queue, which the kernel drains, as the runtime's are: async functions and generators are lowered to generators that await through it.
- On the web an agent's event loop doesn't block when it has nothing to do: it gives the browser its turn, having said when it wants to run again (`agentNextTimer`), and runs again then or at a message. Waits inside a task block.

## The ISP (`server/inf-eth0/`)

- inf-eth0 is the telephone company, and stays as it is whatever's built behind it: it takes calls and puts each through, on a telephone line, to the demarc of a rack. What's in the rack is the ISP, which accounts with privilege 15 build; what answers the line is whatever is plugged into it, and where nothing is, the caller gets `NO CARRIER`. Beyond the rack is the uplink, a port that is the Internet (the server's own interface).
- The daemon models the rack as hardware: devices (modem banks, access servers, switches, routers, a terminal server, patch panels, PDUs) in rack units, their ports, the cables between them, and power. The network follows the model and nothing else: a frame goes where the cables, the devices' state and their configuration take it.
- The devices are look-alikes of real ones of the late nineties (an AS5300's modems, a Catalyst 2950, a 2600), with their names, port layouts, LEDs and boot, and each is configured as the real one is, from its console, of IOS's kind, with a startup configuration of its own. A rollover cable connects a console to the terminal server, and it's reached through that by Telnet (the Terminal's own client, while dialed in).
- A call is answered by a modem, which trains as a real one does (its LEDs, the time it takes, the rate it connects at) and gives the call to an async line of the access server; the call moves no faster than the rate it trained at, unless its account is one the access server lets off that (`username NAME full-speed`). The access server checks the caller's user name and password, with usernames of its own as a real one has; it, the routers and the switches give out addresses (DHCP, IPv6's router advertisements), route, NAT, NAT64 and forward ports as they're configured to. A caller has the one IPv6 address its call's MAC makes, and sends from no other.
- Cables are straight-through, crossover, rollover or telephone ones. A link comes up only where a cable of the right kind joins ports that agree, and negotiates speed and duplex as the ports are configured (a mismatch works as it would: badly). Power comes from the PDUs' outlets: a device powered off drops what it carries, and boots when it's powered on again. Nothing fails by itself: no faults, fans or temperatures.
- Callers are isolated from each other unless they share a VLAN: those on one are one segment, and see each other's broadcasts. An account that lets in what comes over IPv6 lets it in from other callers too, as from anywhere on the Internet.
- The rack is drawn, in 2D, by a page of the site: devices' fronts and backs as they look, the cables, and the lights as they are. Accounts with privilege 15 build it there: devices from a catalogue, racked, cabled and powered. Everyone else sees it live, with no caller's name or address. The page only shows the model and asks for changes; the daemon decides.
- The accounts that build the rack are inf-eth0's own (`inf-eth0d.py passwd NAME 15`), since a rack can be empty. What guards the real server is inf-eth0's too, outside the model, and holds whatever the rack is: `firewall.sh` (callers reach no private network, the server only as the ISP lets them, and send no mail), and the limits on calls and on guessing passwords.

## DOM and CSS (planned)

- Real, unmodified `react-dom`, on a DOM we implement; not `react-fb` host components that look like one.
- Flexbox is `src/flexbox/`'s; block and inline formatting are written in TypeScript too.

## Network

- One stack, in TypeScript, for every NIC and for native and POSIX programs alike. Wire formats are declared with restructure.
- What comes from the network isn't trusted: it's checked, and what it can make us keep is bounded.
- TLS is ours; its primitives are npm's (`@noble/*`, `micro-rsa-dsa-dh`).
- Files are shared between computers as Windows 95 shared them: SMB1 (NT LM 0.12) over NetBIOS's session service, and NetBIOS's name and datagram services as a B node (names, and Host Announcements for browsing; no WINS, no master browser). A computer's NetBIOS name is its host name in upper case; the workgroup is `WORKGROUP`. The server is agent 0's; the client is a filesystem driver, `smbfs`.
- Who's logged on shares folders of theirs (a folder's Sharing, or `net share`), read-only or with full access; their shares are kept in `~/.config/tsos/shares.json` and served, as them, while their session lasts. Whoever reaches a share from the network is a guest there, with no account or password; nothing outside a share is reached, through links or not.
- Network Neighborhood shows the computers that announce themselves and their shares; a share opened there (or with `net use`) is mounted, as theirs who's logged on, on `/net/COMPUTER/SHARE`, until they log off. No drive letters.

## Storage

- Storage is TypeScript throughout; host tools (`sgdisk`, `mtools`, `mke2fs`, `mkfs.fat`, `fsck.fat`, `e2fsck`) only make and check images.
- What's booted is a disk image, by BIOS (x86-64) and by UEFI, as Limine's own templates make them: a GPT, which sgdisk lays out on 1 MiB cylinders and converts to an MBR on x86-64, with a FAT partition with Limine and the kernel, and the root, an ext2 partition, which `root=` on the command line names by its filesystem's UUID. Its IDs are new each time it's made: its `limine.conf` is given the root's, and its `/etc/fstab` the boot partition's; it's made anew whenever what's in it changes. The system runs from it: no ISO, no initramfs.
- Disks and filesystems are named by what identifies them (in `root=`, `/etc/fstab`, wherever one is named): `UUID=` a UUID, a GPT partition's or a filesystem's alike (unique either way), `MBRID=SSSSSSSS-NN` an MBR's partition (the disk's signature and its number), `FATID=XXXX-XXXX` a FAT volume's ID, `LABEL=` a label. An ID that isn't a UUID is never called one.
- The installer (Install TypeScriptOS, a native app, root's) puts the system on a whole disk, or on a partition of a disk with an EFI system partition, to start as the running one was started, as it tells: by UEFI from a GPT, with Limine's EFI loader alone; by BIOS from an MBR, with Limine's BIOS side alone. A boot partition (FAT) is `/boot`, the root is ext2. It writes the tables itself; the filesystems are made by the ports' `mkfs.fat` and `mke2fs`, with IDs new each time, which the new system's `limine.conf` and `/etc/fstab` name its root and `/boot` by, and the packages the running system has are put there by `xbps-install`, from the image's repository.
- Disk drivers are their own agents'; the block layer (caches, partitions) is agent 0's, and reaches them by messages. Filesystems are the filesystem agent's, and reach disks by messages to agent 0, as block devices, and the network (a share of another computer's) through agent 0's stack, as the POSIX kernel does.
- Disks are `sda`, `sdb`, ..., optical drives `sr0`, NVMe namespaces `nvme0n1`, partitions `sda1` and `nvme0n1p1`; to come, `vda`.
- The root is mounted by itself, and then what `/etc/fstab` says (by default the boot partition, with Limine and the kernel, on `/boot`). What else there is on the disks shows on the desktop of who's logged on: a double click mounts it, with their permissions.

## Filesystem

- The filesystem (`kernel/src/fs/`) is native code, generic, and nobody's subsystem's. It runs in an agent of its own. Native apps and the POSIX kernel are equals: clients that ask it by messages, and see the same files.
- Everything is as POSIX has it, for native code too: one tree from `/`, mount points, vnodes, owners, permissions, links. No drive letters, no backslashes, nothing like them. The native Terminal shows and takes the same paths, of the same VFS.
- Filesystem drivers are separate from all that, and adding one has to stay clean and easy: a file that extends `vnode.ts`'s classes and registers itself (`driver.ts`, `drivers.ts`). Paths, permissions, mounts, the page cache, mapping and watching are common code and never a driver's.
- A driver is synchronous code: it reads all it needs before it changes anything, and throws a `Wait` for what isn't in memory; the call is made again then. One for disks says where files' bytes are there (`block.ts`); reading them, reading ahead, writing them back and giving their memory up is common code.
- A file's pages in memory are what reads, writes and mappings use, natively and in POSIX programs: the same frames.
- `/dev` is a filesystem of its own (devfs), where disks, partitions and CD drives are block devices, as they come and go. One isn't written through that while a filesystem on it is mounted.
- Agent 0 and the POSIX kernel say whom they ask for; other agents always ask for who's logged on.
- It's there with or without a userland. The root filesystem is ext2, on a disk: what's changed stays. On a machine without one it's a tmpfs.

## Accounts and configuration

- Native code and POSIX programs use the same configuration files: `/etc/passwd`, `/etc/shadow`, `/etc/group`, `/etc/hostname`, `/etc/hosts`, `/etc/resolv.conf`. Neither has a copy of its own: an account made with `useradd` is there natively at once, and the other way round. Both use the same lock files, put a new file in place of the old, and hash passwords alike (SHA-crypt).
- There is a native app for users and groups (Users), and a native file manager (Files).
- A logon screen asks who it is: `root`, or anyone else there's an account of. The accounts there are at first are `root` and `user` (uid 1000), neither with a password.
- While root has no password, whoever sits at the machine can be root, "Bash (Administrator)" included, without being asked; programs can't (`su` refuses). Once it has one (from Users or `passwd`), it's asked for everywhere.
- What somebody starts runs as them; their session's end ends it, and the system's end ends their session first. What their desktop looks like is kept in their home (`~/.config/tsos/`), what's on it is `~/Desktop`, and `/run/user/UID` is theirs alone.

## POSIX userland

- POSIX programs are native ELF executables, for x86-64 and ARMv8.0-A (not loongarch64 or riscv64: no userland there), and run in user mode (ring 3, EL0). Nothing is emulated. No WebAssembly. What they ask for, their faults, whose turn it is and their address spaces, page tables included, are TypeScript's; C enters user mode, and says what came back from there.
- On x86-64 programs have every extension the CPU has whose state XSAVE keeps (AVX, AVX-512, AMX, APX and those to come), as CPUID tells, with nothing hardcoded of them; MPX alone stays off. Their state is saved whole, its size the CPU's, and so are signal frames (`__fpregs` points to it; `AT_MINSIGSTKSZ` says what a frame takes). A CPU without XSAVE has FXSAVE. Agents, compiled for the baseline, keep x87 and SSE only.
- On x86-64 a program may run 32-bit code besides its 64-bit code, as Wine runs Windows' programs: in compatibility mode, in the GDT's 32-bit code segment or one of its process's LDT, which it sets, with FS's and GS's bases, as the BSDs' `sysarch` does (FSGSBASE's instructions are programs', too, where the CPU has them). Nothing in an LDT but programs' code and data (no gates); selectors, bases and descriptors are checked before they're loaded, and what can't be is the program's exception. Calls are made from 64-bit code. There are no 32-bit programs.
- The kernel doesn't use addresses of programs' (SMEP, SMAP and UMIP, PXN and PAN are on where the CPU has them): it reaches their memory by frames.
- Calls are made with `sysenter` on x86-64, which isn't there on AMD's CPUs: the kernel takes the invalid instruction (#UD) for the call. On aarch64 they're `svc`. The result is in `rax` or `x0`, the error's number (0: none) in `r10` or `x1`. What a call that failed returns is what POSIX has the function return then.
- The interface is POSIX's (POSIX.1-2024), not Linux's: no Linux interfaces, so no brk, clone, epoll, inotify, netlink, `/proc` or `/sys`. What POSIX has no function for isn't there unless something needs it; then it's what other POSIX systems commonly have (`ioctl`, `mount`: as the BSDs), or else ours (`tsos/*.h`). Threads wait on memory as JavaScript's `Atomics` do (`atomic_wait`, `atomic_notify`), and pthreads are made of that. Flags that aren't known are errors.
- Numbers and structures are our own, the same on both architectures but for what registers there are. What's usual is followed as far as programs would otherwise break, or need patching, though POSIX allows it (the values of `SEEK_SET` and the like), and no further. All of it is in `kernel/src/posix/abi.ts`, which `ports/abi/` is made from (`node tools/abi.mjs`). `ports/ABI.md` describes them.
- The POSIX kernel runs in an agent of its own, and needs of the machine only `Host`, so that it runs alone too, in a kernel with nothing else in it (`kernel/tests/posix/`). Files are the filesystem's, IP sockets the network stack's. What takes a disk is waited for by the thread it's for, and nobody else. Process 1 is the kernel's own.
- Programs play sound through OSS 4's `/dev/dsp`, a device for each output. There are no mixer devices: mixing and volumes are the desktop's, where each program is a session.
- Serial ports are terminals: `/dev/ttyACMn` for CDC ACM's, `/dev/ttyUSBn` for converters'. termios sets their line; their modem lines and breaks are the BSDs' ioctls (`TIOCMGET` and the like, `TIOCSBRK` and `TIOCCBRK`).
- What comes from programs is checked before anything counts on it, everything they can make us keep is limited, and a part of it is kept for root (an eighth; a sixteenth of memory). A call the kernel fails at ends the process, not the kernel.
- Where a program's things are is another place each time one starts. Writing to a file takes its set-ID bits; set-ID programs get `AT_SECURE`, and `/dev/null` for standard descriptors that aren't open.
- For now: no mitigations against Spectre and its like.

## Ports

- The C library is glibc, its latest release's tarball, patched here with system dependent code of our own (`sysdeps/unix/sysv/tsos`).
- The targets are `x86_64-tsos-gnu` and `aarch64-tsos-gnu`; the OS is `tsos` in names like that. The compiler is GCC; ports are built for the kernel's baselines.
- Ports are in this repository (`ports/`), built with Jinx, which makes XBPS packages. Each package has a recipe (`recipes/`; the cross toolchain's are in `host-recipes/`): its version and revision, its release's tarball and that one's checksum, what it needs, and how it's prepared, configured, built and installed. What recipes have in common is functions in `Jinxfile` (`autotools_configure`, `meson_configure`, `cmake_configure`, `post_package_strip` and so on), and the metapackages `base` and `core-libs`.
- Sources are used as released: what has to change in them is a patch next to the recipe. Packages aren't autoreconfed where that can be avoided, but patched: `autotools_recursive_regen` puts in current `config.sub` and `config.guess`, and teaches the libtool scripts that are there about `tsos`.
- Libraries are shared ones, but for those of the C library and the compiler. All programs are in `/usr/bin` and all libraries in `/usr/lib`; `/bin`, `/sbin`, `/usr/sbin`, `/lib` and `/lib64` are links to them.
- Limine is a port: `limine` for the userland, and `host:limine`, with every architecture's Limine, which the kernel's images are made with (the top-level `GNUmakefile` has Jinx build it when it isn't there).
- The kernel is a package too, `tsos-kernel`, of the ELF `kernel/GNUmakefile` builds and installs (not built by Jinx), which puts it on `/boot`. `base` has it, Limine and XBPS.
- The userland is optional, built on its own, and what the image's root is made of. The same packages give the same archive, byte for byte. `README.md` says how to build it.
- The image has every package built, as the repository the system installs from (`/usr/share/tsos/repository`): there's no other yet. XBPS knows the image's packages, and its first boot does what they do when they're installed (`xbps-reconfigure -a`, by `tsos-first-boot`, which the kernel runs as root until it's done).
- The default image has GCC, and Wine.
- Windows' programs run under Wine, a port: 64-bit ones, and 32-bit ones as 32-bit code in 64-bit processes (its WoW64). What's Windows' of it is built by MinGW, without debugging information. Its windows are Wayland's toplevels, which draw their own frames; its sound is OSS's, where `/dev/dsp` tells what OSS 4's mixer device would.

## Wayland

- Programs of the userland show windows through Wayland. The server and compositor are ours, in TypeScript (`kernel/src/wayland/`), in the POSIX agent, where the programs' memory is: no libwayland or wlroots on that side, no compositor process. Programs use libwayland-client and so on as ordinary ports.
- A toplevel is a window of the desktop's like any other, and has its decorations unless it asks otherwise. Buffers are read where they lie.
- Programs' OpenGL, OpenGL ES and Vulkan are Mesa's, drawn by the CPU: llvmpipe, whose shaders LLVM compiles, and lavapipe. EGL is on Wayland, behind libglvnd, and frames are shared memory buffers.
- Clients have limits, too. Only who has the keyboard sets a selection or takes the whole screen.
