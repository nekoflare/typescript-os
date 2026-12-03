# Builds the kernel: TypeScript --tsc--> JS --esbuild--> the kernel's modules
# and the npm packages they import, a JS file each --jsosc--> LLVM IR each
# --clang, ThinLTO--> ELF, then a disk image Limine boots it from, with BIOS
# and UEFI: an MBR, a FAT partition with Limine and the kernel, and the root,
# an ext2 one (with the userland, if ports/ has built it).
#
# ARCH=x86_64 (the default) builds into build/. ARCH=aarch64, loongarch64 or
# riscv64 build into build/ARCH/, an image for UEFI only, which `make run`
# boots in QEMU's virt machine (TCG) with edk2 firmware, and a Linux boot
# protocol Image too. riscv64 doesn't build yet (the platform layer's
# #errors say what it needs).
#
#   make          the disk image, build/jsos-rootfs.img (build/jsos.img without a userland)
#   make elf      the kernel alone, build/jsos.elf (ELF=...: and a copy there)
#   make run      boot it in QEMU, serial on stdio: the desktop, with keyboard and mouse
#                 (what's done in it stays: only the kernel in it is replaced; make new-image for another)
#   make run-profile  the same, with the live profiler in the browser (tools/kprof)
#   make image    aarch64, loongarch64, riscv64: build/ARCH/Image, for the Linux boot protocol
#                 (a bootloader, or QEMU's -kernel, loads it and jumps to its start)
#   make run-image  boot that Image in QEMU, by QEMU's own loader
#   make test-image boot it to its end without a display (semihosting exit; loongarch64: power off)
#
# QEMU runs as $(QEMU) $(QEMUFLAGS) and a boot medium: QEMUFLAGS is the
# machine and its devices (make QEMUFLAGS=... to change them), the medium the
# firmware and the disk, or the Image. UEFI=yes has x86-64 boot by OVMF, and
# DISKS=usb from a USB stick.
#   make test     boot it headless and compare the serial output with test.expected
#                 (and check that the sources are as Prettier formats them)
#   make format   format the sources with Prettier (.prettierrc.json, .prettierignore)
#   make posix    tests/posix: a kernel that runs programs, and what they print in build/posix/serial
#   make posix-amd  the same on an x86-64 CPU that has no sysenter (build/posix/serial-amd)
#   make usbtest  the USB core, hubs, HID and storage on the host, against simulated devices
#   make pwrtest  the planner of clocks, rails, power domains and resets on the host, against a simulated SoC
#   make cases    build each ../tests/cases/*.js as a kernel of its own and boot it:
#                 build/cases/NAME.serial gets its serial output, NAME.status QEMU's
#                 exit status (compiler/tests/all/boot.rs compares them with the host's)
#   make hot      make perf, then hot.txt from where its session spent its time:
#                 the functions jsosc inlines its fast paths in throughout
#
# Needs clang, ld.lld, llvm-objcopy, sfdisk, mtools and mke2fs (the disk
# image: util-linux, mtools, e2fsprogs 1.47.1 or later, with libarchive),
# mkfs.fat, fsck.fat and e2fsck (make test: dosfstools, e2fsprogs),
# qemu-system-x86_64 with KVM (qemu-system-ARCH and its edk2 elsewhere), curl,
# and `npm install` here for tsc, esbuild and Prettier. Limine is the ports' (host:limine),
# which Jinx builds the first time: what Jinx needs, too (ports/README.md).

CLANG ?= clang
CLANGXX ?= clang++
LINKER ?= ld.lld
OBJCOPY ?= llvm-objcopy

comma := ,

RUNTIME := ops jsstring object function builtins map exception symbol math regexp iterator number numparse jsmath global typedarray json promise async generator asyncgen gc tls bigint date random encoding
# The platform layer: what any architecture builds, and platform/ARCH/'s
# own part (arch.h, cpu.h): on aarch64 its exceptions, MMU and the devices
# the platform's C drives itself (the GIC, the RTC), found in the device
# tree, as the console's UART and fw_cfg are (PLATFORM_FDT, generic C);
# loongarch64's the same, with the EIOINTC instead of the GIC.
PLATFORM := boot bootinfo limine_boot fdt fdt_memmap libc fb font machine hw user agent workers wad images sounds
PLATFORM_FDT := serial uart_8250 uart_pl011 fw_cfg
PLATFORM_x86_64 := x86_64/boot x86_64/fpu x86_64/irq x86_64/hw x86_64/machine x86_64/user x86_64/user_entry
PLATFORM_aarch64 := $(PLATFORM_FDT) aarch64/exceptions aarch64/vectors aarch64/hw aarch64/machine aarch64/mmu aarch64/limine aarch64/user aarch64/user_entry \
	aarch64/gic aarch64/gicv2 aarch64/gicv3 aarch64/rtc
PLATFORM_loongarch64 := $(PLATFORM_FDT) loongarch64/exceptions loongarch64/vectors loongarch64/hw loongarch64/machine \
	loongarch64/mmu loongarch64/limine loongarch64/user loongarch64/eiointc
PLATFORM_riscv64 :=
PLATFORM_CXX := layout cxx
YOGA_DIR := platform/third_party/yoga
YOGA := $(patsubst $(YOGA_DIR)/yoga/%.cpp,%,$(shell find $(YOGA_DIR)/yoga -name '*.cpp'))

ARCH ?= x86_64
# The Limine ELF's linker script, and objects it needs beyond OBJS (aarch64:
# the entries, which share their EL2 setup and page tables with the Image's;
# loongarch64: the entries, which share the boot area with it).
KERNEL_LD := linker.ld
KERNEL_EXTRA_OBJS :=
ifeq ($(ARCH),x86_64)
B := build
# The kernel is linked in the top 2 GiB (Limine's higher half): the kernel
# code model. No red zone: interrupts land on the kernel's stack. x86-64's
# baseline: programs have every extension the CPU has (x86_64/fpu.c).
CPU := x86-64
ARCH_FLAGS := -march=$(CPU) -mno-red-zone -mcmodel=kernel
# What programs are built for.
POSIX_FLAGS := -march=$(CPU)
THINLTO_ARCH := -mllvm -mcpu=$(CPU) -mllvm -code-model=kernel
EFI_LOADER := BOOTX64.EFI
QEMU ?= qemu-system-x86_64
# KVM, with the host's CPU.
QEMU_CPU := host
QEMUFLAGS ?= -M q35 -m 768M -enable-kvm -cpu '$(QEMU_CPU)' -no-reboot
# SeaBIOS, QEMU's default, boots the disk's BIOS side; OVMF its UEFI one.
OVMF ?= $(firstword $(wildcard /usr/share/edk2/x64/OVMF.4m.fd /usr/share/ovmf/OVMF.fd /usr/share/OVMF/OVMF.fd /usr/share/edk2/ovmf/OVMF.fd))
QEMU_FIRMWARE := $(if $(filter yes,$(UEFI)),-bios $(OVMF))
# q35 has an AHCI controller; DISKS=usb has USB sticks instead.
DISKS ?= ahci
# isa-debug-exit lets the kernel end QEMU (tests); `make run` leaves it out so
# the window stays up with what the kernel drew.
QEMU_TEST_DEVICES := -device isa-debug-exit,iobase=0xf4,iosize=0x04
else ifeq ($(ARCH),aarch64)
B := build/$(ARCH)
KERNEL_LD := linker-limine.ld
ENTRY_OBJS := $(B)/platform/aarch64/entry.o $(B)/platform/aarch64/linux_boot.o $(B)/platform/aarch64/qcom_fb.o
KERNEL_EXTRA_OBJS := $(ENTRY_OBJS)
# The small code model is PC-relative (±4 GiB), so it works in the higher
# half too; AAPCS64 has no red zone.
ARCH_FLAGS := -march=armv8-a
POSIX_FLAGS := -march=armv8-a
THINLTO_ARCH := -mllvm -mcpu=generic
EFI_LOADER := BOOTAA64.EFI
QEMU ?= qemu-system-aarch64
# The NIC is virt's own, virtio-net, added with -device: -nic gives it no
# MSI-X vectors. The display device goes with the boot medium (below).
QEMUFLAGS ?= -M virt -cpu max -m 768M -no-reboot -netdev user,id=net0 -device virtio-net-pci,netdev=net0
# The display backend: QEMU's default when empty.
QEMU_DISPLAY ?=
# QEMU's own edk2, or the distribution's.
EDK2_AARCH64 ?= $(firstword $(wildcard $(addsuffix /edk2-aarch64-code.fd,$(shell $(QEMU) -L help 2>/dev/null)) /usr/share/edk2/aarch64/QEMU_EFI.fd /usr/share/qemu-efi-aarch64/QEMU_EFI.fd))
QEMU_FIRMWARE = -bios $(EDK2_AARCH64)
else ifeq ($(ARCH),loongarch64)
B := build/$(ARCH)
KERNEL_LD := linker-limine.ld
ENTRY_OBJS := $(B)/platform/loongarch64/entry.o $(B)/platform/loongarch64/linux_boot.o
KERNEL_EXTRA_OBJS := $(ENTRY_OBJS)
# LA64 with double-precision FP and no vector extensions (LSX, LASX). The
# normal code model is PC-relative (±2 GiB), so it works in the higher half
# too; with direct extern access, symbols are reached PC-relatively rather
# than through a GOT (whose addresses are the link's: entry.S's mmu.c runs
# before paging).
ARCH_FLAGS := -march=loongarch64 -mabi=lp64d -fdirect-access-external-data
THINLTO_ARCH := -mllvm -mattr=+64bit,+f,+d,+ual,-lsx,-lasx
EFI_LOADER := BOOTLOONGARCH64.EFI
QEMU ?= qemu-system-loongarch64
# As aarch64's: the NIC by -device, the display with the boot medium (below).
QEMUFLAGS ?= -M virt -cpu la464 -m 768M -no-reboot -netdev user,id=net0 -device virtio-net-pci,netdev=net0
QEMU_DISPLAY ?=
# edk2 for LoongArch: neither QEMU nor most distributions have it (Debian's
# qemu-efi-loongarch64 does; edk2-ovmf-nightly's ovmf-code-loongarch64.fd
# will do, make EDK2_LOONGARCH64=...). From pflash, with a copy of its
# variables (EDK2_LOONGARCH64_VARS, if any) beside the disk.
EDK2_LOONGARCH64 ?= $(firstword $(wildcard $(addsuffix /edk2-loongarch64-code.fd,$(shell $(QEMU) -L help 2>/dev/null)) \
	/usr/share/qemu-efi-loongarch64/QEMU_EFI.fd /usr/share/edk2/loongarch64/QEMU_EFI.fd))
EDK2_LOONGARCH64_VARS ?= $(firstword $(wildcard $(dir $(EDK2_LOONGARCH64))ovmf-vars-loongarch64.fd \
	$(dir $(EDK2_LOONGARCH64))QEMU_VARS.fd $(dir $(EDK2_LOONGARCH64))edk2-loongarch64-vars.fd))
QEMU_FIRMWARE = -drive if=pflash,format=raw,unit=0,readonly=on,file=$(B)/edk2-code.fd \
	-drive if=pflash,format=raw,unit=1,file=$(B)/edk2-vars.fd
QEMU_FIRMWARE_FILES := $(B)/edk2-code.fd $(B)/edk2-vars.fd
else ifeq ($(ARCH),riscv64)
B := build/$(ARCH)
# medany: PC-relative within ±2 GiB, wherever the kernel is.
ARCH_FLAGS := -march=rv64gc -mabi=lp64d -mcmodel=medany
THINLTO_ARCH := -mllvm -mattr=+m,+a,+f,+d,+c
EFI_LOADER := BOOTRISCV64.EFI
QEMU ?= qemu-system-riscv64
QEMUFLAGS ?= -M virt -cpu rv64 -m 512M -no-reboot -device ramfb
# edk2 runs from pflash on top of OpenSBI (QEMU's default -bios). A pflash
# drive takes a path, not a name QEMU looks up: the first of QEMU's firmware
# directories that has it (make EDK2_RISCV=... for another).
EDK2_RISCV ?= $(firstword $(wildcard $(addsuffix /edk2-riscv-code.fd,$(shell $(QEMU) -L help 2>/dev/null))))
QEMU_FIRMWARE = -drive if=pflash,format=raw,unit=0,readonly=on,file=$(B)/edk2-riscv-code.fd
QEMU_FIRMWARE_FILES := $(B)/edk2-riscv-code.fd
else
$(error ARCH=$(ARCH): x86_64, aarch64, loongarch64 or riscv64)
endif
ifneq ($(ARCH),x86_64)
# The virt machines have no disk controller, and edk2 there no AHCI driver.
DISKS ?= usb
# No isa-debug-exit: nothing ends QEMU yet (TODO.md).
QEMU_TEST_DEVICES :=
endif
ifeq ($(DISKS),usb)
QEMU_DISKS := -device qemu-xhci,id=disks
qemu_disk_device = usb-storage,bus=disks.0
else
QEMU_DISKS :=
qemu_disk_device = ide-hd,bus=ide.$(1)
endif
# $(call qemu_disk,N,FILE,MORE): disk N (0: the one that's booted), a file.
qemu_disk = -drive if=none,id=disk$(1),format=raw,file=$(2) -device $(qemu_disk_device),drive=disk$(1),bootindex=$(1)$(3)
# The boot media: the firmware and the disk, or the Linux-protocol Image
# (QEMU's loader puts it in RAM and jumps to it: no firmware).
# QEMU_DISK_DEVICES go with what Limine boots from a disk.
QEMU_DISK_DEVICES :=
QEMU_IMAGE = -kernel $(B)/Image -append 'root=$(ROOT)'
ifneq ($(filter aarch64 loongarch64,$(ARCH)),)
# The display: ramfb for edk2 to hand Limine (UEFI GOP); for the Image,
# bochs-display (src/hw/display/bochs.ts), whose dirty-page tracking lets QEMU
# redraw only what changed (ramfb's every refresh is the whole screen,
# which under TCG starves the guest: TODO.md).
QEMU_DISK_DEVICES += -device ramfb
# edk2 hands over a device tree only without ACPI tables, and the platform
# C (the GIC or the EIOINTC, the UART) knows only the device tree (TODO.md).
QEMU_DISK_DEVICES += -machine acpi=off
QEMU_IMAGE += -device bochs-display
endif
# The root: the image's second partition (limine.conf says so, too).
DISK_ID := 54534f53
ROOT := PARTUUID=$(DISK_ID)-02
# What `make test` boots with (below).
TEST_DISKS := $(B)/test.img $(B)/test-disk.img $(B)/test.iso

# Frame pointers everywhere (jsosc's code too): make perf's profiler walks them.
CFLAGS := --target=$(ARCH)-unknown-none-elf $(ARCH_FLAGS) -O2 -g \
	-ffreestanding -fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-fno-omit-frame-pointer -ffunction-sections -fdata-sections -Wall -Wextra -Wno-override-module $(JSOS_CFLAGS)
# JSOS_CFLAGS adds to them, e.g. "-DJSOS_GC_STRESS -DJSOS_GC_VERIFY" to collect
# every few allocations and check the write barrier (make clean first: the
# objects don't depend on the flags).
# C++ (Yoga and its glue): freestanding, against the kernel's own C++ headers
# (platform/std/) and clang's C ones only, and none of what needs a C++
# runtime: exceptions, RTTI, thread-safe statics (platform/cxx.cpp has the
# rest). No static constructors run, and Yoga needs none.
CXXFLAGS := --target=$(ARCH)-unknown-none-elf -std=c++20 $(ARCH_FLAGS) -O2 -g -DNDEBUG \
	-ffreestanding -nostdinc++ -nostdlibinc -isystem platform/std \
	-fno-exceptions -fno-rtti -fno-threadsafe-statics -fno-asynchronous-unwind-tables \
	-fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-fno-omit-frame-pointer -ffunction-sections -fdata-sections -Wall -Wextra -I $(YOGA_DIR)
# Each function and object in a section of its own (each embedded file too:
# platform/fontdata.c, images.c, sounds.c, wad.c), and what nothing refers to
# left out: a test case's kernel then has no fonts, images or sounds it
# doesn't use. (ThinLTO's code comes in sections of their own anyway.)
LDFLAGS := -nostdlib -static --no-pie -z max-page-size=0x1000 --gc-sections

# `cargo test` (compiler/tests/all/main.rs) passes its own jsosc and no-op BUILD_JSOSC.
JSOSC ?= ../compiler/target/debug/jsosc
BUILD_JSOSC ?= cargo build --quiet --manifest-path ../compiler/Cargo.toml
RUNTIME_OBJS := $(RUNTIME:%=$(B)/runtime/%.o) $(PLATFORM:%=$(B)/platform/%.o) $(PLATFORM_$(ARCH):%=$(B)/platform/%.o)
# The fonts' data (platform/fontdata.c) and the panic screen's glyphs
# (panicfont.c, below) are the kernel proper's only: test cases' kernels
# draw no text.
OBJS := $(RUNTIME_OBJS) $(B)/platform/fontdata.o $(B)/panicfont.o $(PLATFORM_CXX:%=$(B)/platform/%.o) $(YOGA:%=$(B)/yoga/%.o) $(B)/main.o

CASES_DIR := ../tests/cases
CASES := $(patsubst $(CASES_DIR)/%.js,%,$(wildcard $(CASES_DIR)/*.js))

.PHONY: all run new-image serve-media serve-ftp start-ircserver tap untap image run-image test-image hot test format test-format test-session test-fs test-usb test-pwr test-font perf cases posix posix-amd clean fstest usbtest pwrtest FORCE
# Keep the intermediate files of the pattern rules (.ll, .o, .elf, .img).
.SECONDARY:
all: run-disk

# This repository's own npm packages (../packages/), which package.json has
# by file: (node_modules links to them), each built into its dist/ with the
# kernel's tsc, as npm would have it published.
PACKAGES_BUILT := ../packages/acpi.js/dist/index.js
../packages/acpi.js/dist/index.js: $(shell find ../packages/acpi.js/src -name '*.ts') ../packages/acpi.js/tsconfig.json
	node_modules/.bin/tsc -p ../packages/acpi.js

# From scratch: a deleted source's old .js would otherwise stay and still be
# bundled (apps/minesweeper.js shadowed apps/minesweeper/index.js).
build/js/main.js: $(shell find src -name '*.ts' -o -name '*.tsx') tsconfig.json $(PACKAGES_BUILT)
	rm -rf build/js
	node_modules/.bin/tsc -p .

# Cargo knows when jsosc is out of date.
$(JSOSC): FORCE
	$(BUILD_JSOSC)

# esbuild resolves the imports, npm packages included, for jsosc, which
# sees only ES modules importing each other by relative paths (the options
# here and in tools/modules.mjs are the same).
# `platform=neutral`: no Node built-ins, which the kernel doesn't have.
# `--inject`: the globals npm packages expect (setTimeout, console, ...) come
# from src/globals.ts. Packages get their production builds.
# __JSOS_PACKAGES__ is the list of npm packages in the kernel (the Packages
# app): a first bundle's metafile says what went in (tools/packages.mjs).
# __JSOS_ARCH__ is the architecture (src/arch.d.ts), and jsosc's --arch.
# `--preserve-symlinks`: the packages of ../packages/ are links in
# node_modules, and npm packages there like any other (tools/packages.mjs).
# `--alias:@=./build/js`: the kernel's "@/x" imports (tsconfig.json's paths,
# which tsc leaves as they are) are of what tsc made of src/x.
ESBUILD := node_modules/.bin/esbuild build/js/main.js --bundle --format=esm --platform=neutral --preserve-symlinks --alias:@=./build/js \
	--external:jsos:intrinsics --inject:build/js/globals.js --define:__JSOS_ARCH__='"$(ARCH)"' \
	--define:process.env.NODE_ENV='"production"' --main-fields=module,main --log-level=warning

$(B)/meta.json: build/js/main.js package-lock.json
	$(ESBUILD) --define:__JSOS_PACKAGES__=null --metafile=$@ --outfile=$(B)/bundle-probe.js

$(B)/packages.json: $(B)/meta.json tools/packages.mjs package-lock.json
	node tools/packages.mjs $< > $@

# The kernel's modules, compiled one at a time (make -j runs them in
# parallel, and an edit recompiles only the modules whose code changed):
# tools/modules.mjs cuts the bundle into $(B)/mods/ID.js, one per module
# (an import cycle's modules share one), and lists them in $(B)/mods.mk;
# jsosc compiles each to IR (`--module-id`; main is the `--entry`), clang
# each to ThinLTO bitcode, and ld -r's ThinLTO optimizes and generates code
# for them in parallel into main.o, with functions imported across modules
# for inlining (an import limit of 1000 instructions: with the default 100,
# `make perf`'s session took 5% longer). Its cache keeps the code of
# modules that didn't change, 1 GiB of it at most (a few builds' worth),
# the oldest going first; it's pruned on every link.
#
# ThinLTO's code generation sees none of clang's flags, so the CPU and code
# model go to it through -mllvm (jsosc's functions carry noredzone and the
# frame pointer themselves).
THINLTO_FLAGS := $(THINLTO_ARCH) -mllvm -import-instr-limit=1000 --thinlto-cache-dir=$(B)/thinlto-cache \
	--thinlto-cache-policy=cache_size_bytes=1g:prune_interval=0s

# Rewritten whenever the bundle's inputs change; mods.mk only when the list
# of modules does (and each ID.js only when its code does).
$(B)/mods.mk: build/js/main.js package-lock.json $(B)/packages.json tools/modules.mjs
	@mkdir -p $(B)/mods
	node tools/modules.mjs $(B)/mods $(ARCH) $(B)/packages.json
	@touch $@
ifeq ($(filter serve-media serve-ftp start-ircserver,$(MAKECMDGOALS)),)
-include $(B)/mods.mk
endif
MOD_OBJS := $(MODULES:%=$(B)/mods/%.o)

$(B)/mods/%.js: $(B)/mods.mk ;
$(B)/mods/%.js.map: $(B)/mods.mk ;

# Debug information for the JavaScript too (compiler/src/debug.rs): each
# function named as in the source (`Mixer.fill`) and its lines, the
# TypeScript's through the modules' source maps (tools/modules.mjs), for
# kprof, objdump -S and llvm-symbolizer, in jsos.debug (link, below).
# JSOSC_DEBUG= leaves it out.
JSOSC_DEBUG ?= -g

# Calls to another module's functions are direct where its interface says
# they can be (compiler/src/interface.rs): jsosc writes each module's
# interface to ID.jsi, only when it changes, and a depfile making the
# module's IR depend on the interfaces of the modules it imports, so
# editing a function's body recompiles only its own module.
# jsosc inlines its fast paths in loops, and throughout the functions hot.txt
# names (the ones make perf's session spends its time in: make hot); the
# rest of the code calls them, so that what runs once stays small.
$(B)/mods/%.ll: $(B)/mods/%.js $(B)/mods/%.js.map $(JSOSC) hot.txt
	$(JSOSC) --arch $(ARCH) $(JSOSC_DEBUG) --hot hot.txt --module-id $* $(if $(filter main,$*),--entry) \
		--interface $(@:.ll=.jsi) -MF $(@:.ll=.d) $< -o $@

$(B)/mods/%.jsi: $(B)/mods/%.ll ;
# (Before its module is compiled, a depfile is just missing: not something
# to make through the implicit rules, which mods/%.js would match.)
$(B)/mods/%.d: ;
-include $(MODULES:%=$(B)/mods/%.d)

$(B)/mods/%.o: $(B)/mods/%.ll
	$(CLANG) $(CFLAGS) -flto=thin -c -x ir $< -o $@

$(B)/main.o: $(MOD_OBJS)
	$(LINKER) -r $(THINLTO_FLAGS) $(MOD_OBJS) -o $@

$(B)/runtime/%.o: ../runtime/src/%.c $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

# Segoe UI, the modern look's font, is Microsoft's: it comes from a Windows
# installation (WSL sees one at /mnt/c) and stays out of git. Without one
# the files are empty and src/font draws DejaVu Sans instead.
WINFONTS ?= /mnt/c/Windows/Fonts
SEGOE_FILES := $(patsubst %,fonts/windows/%.ttf,segoeui seguisb segoeuii seguisbi)
fonts/windows/%.ttf: FORCE
	@mkdir -p $(@D)
	@if [ -f "$(WINFONTS)/$*.ttf" ]; then cmp -s "$(WINFONTS)/$*.ttf" $@ || install -m 644 "$(WINFONTS)/$*.ttf" $@; \
	elif [ ! -f $@ ]; then echo "$(WINFONTS)/$*.ttf not found: the modern look uses DejaVu Sans"; : > $@; fi
.PHONY: FORCE
FORCE:
$(B)/platform/fontdata.o: $(SEGOE_FILES)

# The panic screen's glyphs, rendered by src/font (tools/panicfont.mjs).
$(B)/panicfont.c: tools/panicfont.mjs tools/fontmodules.mjs platform/fonts.h $(wildcard src/font/*.ts fonts/*.ttf) package-lock.json
	@mkdir -p $(@D)
	node tools/panicfont.mjs $@
$(B)/panicfont.o: $(B)/panicfont.c platform/fb.h
	$(CLANG) $(CFLAGS) -I platform -c $< -o $@

$(B)/platform/%.o: platform/%.c $(wildcard platform/*.h platform/$(ARCH)/*.h platform/third_party/*.h fonts/*.ttf icons/*.ico wads/*.wad images/* images/ie/* sounds/*.wav) $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

$(B)/platform/%.o: platform/%.S $(wildcard platform/*.h platform/$(ARCH)/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

$(B)/platform/%.o: platform/%.cpp $(wildcard platform/*.h platform/std/*) $(wildcard ../runtime/src/*.h) $(shell find $(YOGA_DIR) -name '*.h')
	@mkdir -p $(@D)
	$(CLANGXX) $(CXXFLAGS) -c $< -o $@

# Yoga's own code, as it is upstream.
$(B)/yoga/%.o: CXXFLAGS += -Wno-unused-parameter
$(B)/yoga/%.o: $(YOGA_DIR)/yoga/%.cpp $(shell find $(YOGA_DIR) -name '*.h') $(wildcard platform/std/*)
	@mkdir -p $(@D)
	$(CLANGXX) $(CXXFLAGS) -c $< -o $@

# Interrupt entry may land anywhere in compiled TypeScript, which keeps
# doubles in FP/SIMD registers the entry doesn't save: the C it runs mustn't
# touch them.
# (loongarch64's entry saves them: there's no such flag for its LP64D ABI.)
ifneq ($(ARCH),loongarch64)
$(B)/platform/x86_64/irq.o $(B)/platform/x86_64/user.o $(B)/platform/aarch64/exceptions.o $(B)/platform/aarch64/user.o $(B)/platform/agent.o: CFLAGS += -mgeneral-regs-only
endif

# Limine is the ports' (ports/recipes/limine, ports/host-recipes/limine): its
# host package, which Jinx builds when the recipes are newer, unpacked here. The
# `limine` tool does bios-install.
LIMINE_PKG := build/limine
LIMINE_DIR := $(LIMINE_PKG)/usr/local/share/limine
LIMINE := $(LIMINE_PKG)/usr/local/bin/limine

$(LIMINE): ../ports/recipes/limine/recipe ../ports/host-recipes/limine/recipe
	sh tools/limine.sh $(LIMINE_PKG)

# QEMU's loongarch64 virt machine takes edk2 from pflash, 16 MiB each.
$(B)/edk2-code.fd: $(EDK2_LOONGARCH64)
	@[ -n '$<' ] || { echo "no edk2 for loongarch64: make EDK2_LOONGARCH64=.../ovmf-code-loongarch64.fd (Makefile)"; exit 1; }
	@mkdir -p $(@D)
	cp $< $@ && truncate -s 16M $@
$(B)/edk2-vars.fd:
	@mkdir -p $(@D)
	$(if $(EDK2_LOONGARCH64_VARS),cp $(EDK2_LOONGARCH64_VARS) $@,: > $@) && truncate -s 16M $@

# QEMU's riscv64 virt machine takes edk2 as a 32 MiB pflash image.
$(B)/edk2-riscv-code.fd: $(EDK2_RISCV)
	@[ -n '$<' ] || { echo "no edk2-riscv-code.fd in QEMU's firmware directories: make EDK2_RISCV=..."; exit 1; }
	@mkdir -p $(@D)
	cp $< $@ && truncate -s 32M $@

# linker.ld (linker-limine.ld) and linker-image.ld lay out the same
# sections (sections.ld); aarch64's and loongarch64's two share their boot
# area (boot-area.ld).
LDS := $(KERNEL_LD) linker-image.ld sections.ld boot-area.ld
# $(call link,ARGS): links $@, the kernel that's booted, without its debug
# information, which goes to $(@:.elf=.debug) (its symbols and DWARF, none
# of its code or data): $@ only says where that is (.gnu_debuglink), and
# gdb, llvm-symbolizer, llvm-addr2line and objdump -l/-S find it there. So
# nothing is kept twice.
define link
$(LINKER) $(LDFLAGS) $(1) -o $@.full
$(OBJCOPY) --only-keep-debug $@.full $(@:.elf=.debug)
$(OBJCOPY) --strip-debug --add-gnu-debuglink=$(@:.elf=.debug) $@.full $@
rm $@.full
endef

$(B)/jsos.elf: $(OBJS) $(KERNEL_EXTRA_OBJS) $(LDS)
	@mkdir -p $(@D)
	$(call link,-T $(KERNEL_LD) $(KERNEL_EXTRA_OBJS) $(OBJS))

# The Linux boot protocol's Image (aarch64, loongarch64, riscv64): the kernel
# as a flat file, starting with the header the protocol defines
# (platform/ARCH/image.S), which branches to (loongarch64: says where)
# jsos_linux_entry: with the MMU off and the device tree's address in a
# register (aarch64: platform/aarch64/entry.S; loongarch64: an EFI system
# table's, platform/loongarch64/entry.S; riscv64: the port's to write,
# TODO.md).
ifeq ($(ARCH),x86_64)
image run-image test-image:
	@echo "make $@: the Linux boot protocol route is aarch64's, loongarch64's and riscv64's (ARCH=aarch64)"; exit 1
else
# The header, and on aarch64 the entry (entry.S, mmu.c), which runs where
# the bootloader put the Image with the MMU off: tools/check-mmu-off.sh
# checks that it only refers to things PC-relatively (no load address in
# it) and calls nothing outside it; -mstrict-align, because with the MMU off
# memory is Device memory, where unaligned accesses fault.
IMAGE_OBJS := $(B)/platform/image.o
ifeq ($(ARCH),aarch64)
IMAGE_OBJS += $(ENTRY_OBJS)
READELF ?= llvm-readelf
NM ?= llvm-nm
MMU_OFF_SYMBOLS := __boot_tables __boot_tables_end __image_start __rodata_start __data_start __boot_end \
	jsos_idmap_start jsos_idmap_end kernel_stack
endif

$(B)/platform/image.o: platform/$(ARCH)/image.S
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

$(B)/platform/aarch64/entry.o: platform/aarch64/entry.S platform/stack.h tools/check-mmu-off.sh
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@.tmp
	sh tools/check-mmu-off.sh $(READELF) $(NM) $@.tmp - .text.boot
	mv $@.tmp $@

$(B)/platform/aarch64/mmu.o: platform/aarch64/mmu.c platform/aarch64/mmu.h platform/bootinfo.h tools/check-mmu-off.sh
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -mstrict-align -mgeneral-regs-only -fno-builtin -c $< -o $@.tmp
	sh tools/check-mmu-off.sh $(READELF) $(NM) $@.tmp "$(MMU_OFF_SYMBOLS)"
	mv $@.tmp $@

$(B)/platform/aarch64/linux_boot.o $(B)/platform/aarch64/qcom_fb.o: $(B)/platform/aarch64/%.o: platform/aarch64/%.c platform/aarch64/mmu.h platform/fdt.h platform/bootinfo.h
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

ifeq ($(ARCH),loongarch64)
# mmu.c runs before paging is on too, where QEMU loaded the Image
# (entry.S); without builtins, so that no loop becomes a call to memset.
IMAGE_OBJS += $(ENTRY_OBJS)
READELF ?= llvm-readelf
NM ?= llvm-nm
$(B)/platform/loongarch64/mmu.o: platform/loongarch64/mmu.c platform/loongarch64/mmu.h platform/loongarch64/loongarch64.h tools/check-mmu-off.sh
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -fno-builtin -c $< -o $@.tmp
	sh tools/check-mmu-off.sh $(READELF) $(NM) $@.tmp "__image_start __text_start __rodata_start __data_start __boot_end __boot_tables __boot_tables_end jsos_tlb_refill jsos_machine_error"
	mv $@.tmp $@
$(B)/platform/loongarch64/linux_boot.o: platform/loongarch64/linux_boot.c platform/loongarch64/mmu.h platform/fdt.h platform/bootinfo.h
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@
endif

$(B)/jsos-image.elf: $(OBJS) $(IMAGE_OBJS) $(LDS)
	@mkdir -p $(@D)
	$(call link,-T linker-image.ld $(IMAGE_OBJS) $(OBJS))

$(B)/Image: $(B)/jsos-image.elf
	$(OBJCOPY) -O binary $< $@

image: $(B)/Image

run-image: $(B)/Image run-disk
	$(QEMU) $(QEMUFLAGS) -m $(MEMORY) $(QEMU_DISPLAY) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_IMAGE) $(QEMU_DISKS) $(call qemu_disk,0,$(RUN_DISK)) $(QEMU_MORE_DISKS) -serial stdio

# The Image's boot without a display, through the scripted desktop session
# (ramfb gives it a screen) to its end: virt has no isa-debug-exit, so the
# kernel ends QEMU by semihosting (opt/jsos/exit), with status 1 when
# jsos_main returns, as on x86-64. No expected log of its own yet (the
# hardware lines differ from test.expected's): it prints what it said. TCG
# takes about 90 s (loongarch64's, longer).
# loongarch64's has neither: the kernel powers the machine off (the device
# tree's syscon-poweroff), and QEMU exits with 0, a trap's too.
ifeq ($(ARCH),loongarch64)
IMAGE_EXIT := -fw_cfg name=opt/jsos/exit,string=poweroff
IMAGE_EXIT_STATUS := 0
else
IMAGE_EXIT := -semihosting -fw_cfg name=opt/jsos/exit,string=semihosting
IMAGE_EXIT_STATUS := 1
endif
test-image: AUDIODEV = none
test-image: $(B)/Image $(TEST_DISKS)
	timeout 600 $(QEMU) $(QEMUFLAGS) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_IMAGE) $(QEMU_TEST_DISKS) -display none $(IMAGE_EXIT) \
		-fw_cfg name=opt/jsos/script,string=1 -serial file:$(B)/serial-image.txt; \
		status=$$?; cat $(B)/serial-image.txt; [ $$status -eq $(IMAGE_EXIT_STATUS) ] || { echo "QEMU exited with $$status"; exit 1; }
	@# (QEMU exits with 1 when it couldn't start, too.)
	grep -qx "shell: script done" $(B)/serial-image.txt
	! grep -q "^jsos trap: " $(B)/serial-image.txt
endif

# $(call make_boot,IMAGE,ELF,MIB,MORE): a disk image with an MBR and a FAT32
# partition of so many MiB, from the first on, which has Limine and the kernel:
# EFI's system partition, and where Limine's BIOS side (which `bios-install` puts
# between the MBR and it) looks, too. MORE is how many MiB there are after it: the
# second partition, if any.
define make_boot
	@mkdir -p $(dir $(1))
	rm -f $(1) && truncate -s $$((1 + $(3) + $(or $(4),0)))M $(1)
	printf '%s\n' 'label: dos' 'label-id: 0x$(DISK_ID)' "start=2048, size=$$(($(3) * 2048)), type=ef, bootable" \
		$(if $(4),"start=$$(((1 + $(3)) * 2048))$(comma) size=$$(($(4) * 2048))$(comma) type=83") | sfdisk -q $(1)
	mformat -i $(1)@@1M -F -T $$(($(3) * 2048)) -h 255 -s 63 -H 2048 -v TSOS_BOOT -N $(DISK_ID) ::
	mmd -i $(1)@@1M ::/EFI ::/EFI/BOOT ::/limine
	mcopy -i $(1)@@1M $(2) ::/jsos.elf
	mcopy -i $(1)@@1M limine.conf ::/limine/limine.conf
	mcopy -i $(1)@@1M $(LIMINE_DIR)/$(EFI_LOADER) ::/EFI/BOOT/$(EFI_LOADER)
$(if $(filter x86_64,$(ARCH)),$(call make_boot_bios,$(1)))
endef
define make_boot_bios
	mcopy -i $(1)@@1M $(LIMINE_DIR)/limine-bios.sys ::/limine/limine-bios.sys
	$(LIMINE) bios-install --quiet $(1)
endef

# $(call make_disk_image,IMAGE,ELF,ROOTFS,MIB): that, and the root, an ext2
# partition of so many MiB with what's in an archive (none: empty; the kernel
# makes what every system has). What it's made of says what it is, down to the
# times and the IDs.
BOOT_MIB := 256
ROOT_OFFSET := $(shell echo $$(((1 + $(BOOT_MIB)) << 20)))
define make_disk_image
$(call make_boot,$(1),$(2),$(BOOT_MIB),$(4))
	SOURCE_DATE_EPOCH=0 mke2fs -q -F -t ext2 -b 4096 -I 256 -m 1 -L TSOS -U $(DISK_ID)-0000-4000-8000-000000000001 \
		-E offset=$(ROOT_OFFSET),hash_seed=$(DISK_ID)-0000-4000-8000-000000000002,root_owner=0:0 \
		$(if $(3),-d $(3)) $(1) $(4)M
endef

# Userland (ports/): what its build makes, when it was built, in an image of
# its own that `make run` boots, with more memory. The tests boot without, so
# what they print doesn't depend on it. ROOTFS= for none.
ROOTFS ?= $(wildcard ../ports/build-$(ARCH)/rootfs.tar)
# (One image per archive.)
RUN_DISK := $(B)/jsos$(if $(ROOTFS),-$(basename $(notdir $(ROOTFS)))).img
ifneq ($(ROOTFS),)
MEMORY ?= 2048M
ROOT_MIB ?= 3072
else
MEMORY ?= 768M
ROOT_MIB ?= 256
endif

# What's done in it stays, until the archive it was made of is another: then
# it's made anew, and the old one is kept beside it.
$(RUN_DISK): $(ROOTFS) | $(LIMINE) $(B)/jsos.elf
	@if [ -e $@ ]; then echo "$@ is made anew; the old one is $@.old"; mv -f $@ $@.old; fi
	$(call make_disk_image,$@.new,$(B)/jsos.elf,$(ROOTFS),$(ROOT_MIB))
	mv $@.new $@
# The kernel and Limine in it are the newest there are.
%.img.kernel: %.img $(B)/jsos.elf limine.conf $(LIMINE)
	@# (Images made before /limine was: mmd would ask what to do if it's there.)
	mdir -i $<@@1M ::/limine > /dev/null 2>&1 || mmd -i $<@@1M ::/limine < /dev/null
	mcopy -o -i $<@@1M $(B)/jsos.elf ::/jsos.elf
	mcopy -o -i $<@@1M limine.conf ::/limine/limine.conf
	mcopy -o -i $<@@1M $(LIMINE_DIR)/$(EFI_LOADER) ::/EFI/BOOT/$(EFI_LOADER)
	$(if $(filter x86_64,$(ARCH)),mcopy -o -i $<@@1M $(LIMINE_DIR)/limine-bios.sys ::/limine/limine-bios.sys)
	$(if $(filter x86_64,$(ARCH)),$(LIMINE) bios-install --quiet $<)
	@touch $@
.PHONY: run-disk
run-disk: $(RUN_DISK).kernel
# The kernel alone, which the ports package (ports/recipes/tsos-kernel): ELF= is
# where mkrootfs.sh wants it.
.PHONY: elf
elf: $(B)/jsos.elf
	$(if $(ELF),cp $(B)/jsos.elf $(ELF))
new-image:
	rm -f $(RUN_DISK) $(RUN_DISK).kernel
	$(MAKE) run-disk

# VM=N (1-9): another machine, with a disk of its own (a copy of the run
# disk, made once, named vmN), and its own MAC and tap (NET=tap: tapN), so
# that two can run at once and reach each other (make tap).
VM ?= 0
ifeq ($(VM),0)
VM_DISK := $(RUN_DISK)
else
VM_DISK := $(RUN_DISK:.img=-vm$(VM).img)
$(VM_DISK): | $(RUN_DISK).kernel
	cp --reflink=auto --sparse=always $(RUN_DISK) $@.new
	printf 'vm%s\n' $(VM) > $@.hostname
	debugfs -w -R 'rm /etc/hostname' '$@.new?offset=$(ROOT_OFFSET)' >/dev/null 2>&1 || true
	printf '%s\n' 'write $@.hostname /etc/hostname' 'sif /etc/hostname uid 0' 'sif /etc/hostname gid 0' 'sif /etc/hostname mode 0100644' | \
	  debugfs -w -f - '$@.new?offset=$(ROOT_OFFSET)' >/dev/null
	rm -f $@.hostname
	mv $@.new $@
endif

# An xHCI controller with a keyboard and a tablet on it, and a (full speed)
# hub with a mouse on it (not on riscv64: no interrupts there yet), in
# `make run`, `make test` and the run-image and test-image of aarch64 and loongarch64. QEMU sends input to
# the newest keyboard and absolute pointer, so these get it rather than
# PS/2 and vmmouse: USB=none leaves them out (for PS/2). qemu-xhci has
# MSI-X; XHCI=qemu-xhci,msix=off,msi=on tries MSI, XHCI=qemu-xhci,msix=off INTx.
XHCI ?= qemu-xhci
USB ?= yes
ifeq ($(USB)$(filter riscv64,$(ARCH)),yes)
QEMU_USB = -device $(XHCI),id=xhci -device usb-kbd,bus=xhci.0 -device usb-tablet,bus=xhci.0 \
	-device usb-hub,bus=xhci.0,port=3 -device usb-mouse,bus=xhci.0,port=3.1
endif

# An HDA controller with a line-out codec (not on riscv64: no interrupts
# there yet). `make run` plays through PipeWire where its daemon runs, else
# PulseAudio (WSLg serves one; PipeWire hosts usually do too), or AUDIODEV=alsa,
# sdl, ...; `make test` through none (nothing is heard, but the controller
# plays), or AUDIODEV=wav,path=build/audio.wav to record what it played.
AUDIO ?= yes
AUDIODEV ?= $(if $(wildcard $(XDG_RUNTIME_DIR)/pipewire-0),pipewire,pa)
ifeq ($(AUDIO)$(filter riscv64,$(ARCH)),yes)
QEMU_AUDIO = -device ich9-intel-hda -device hda-output,audiodev=snd0 -audiodev $(AUDIODEV),id=snd0
endif

# `make test`'s disks, made anew each time: one to boot from, whose root is
# empty (so that the kernel makes what every system has), and another, 64 MiB,
# an MBR with one FAT32 partition from 1 MiB to 1 MiB before the end. Its serial
# (JSOS-SCRATCH) lets the boot self-test write to its last, unpartitioned MiB.
# And a disc in a CD drive: all it has is a volume descriptor.
# `make run` has DISK=file besides its own, if it's given.
DISK ?=
QEMU_MORE_DISKS = $(if $(DISK),$(call qemu_disk,1,$(DISK)))
TEST_ROOT_MIB := 64
$(B)/test.img: FORCE $(B)/jsos.elf limine.conf $(LIMINE)
	$(call make_disk_image,$@,$(B)/jsos.elf,,$(TEST_ROOT_MIB))
$(B)/test-disk.img: FORCE
	@mkdir -p $(dir $@)
	rm -f $@ && truncate -s 64M $@
	printf 'label: dos\nlabel-id: 0x4a534f53\nstart=2048, size=126976, type=c\n' | sfdisk -q $@
	mkfs.fat -F 32 -s 1 -n JSOS --invariant --offset 2048 $@ 63488 >/dev/null 2>&1
$(B)/test.iso: Makefile
	@mkdir -p $(dir $@)
	printf '\001CD001\001' | dd of=$@ bs=2048 seek=16 status=none
	truncate -s 1M $@
QEMU_TEST_DISKS = $(QEMU_DISKS) $(call qemu_disk,0,$(B)/test.img) $(QEMU_TEST_SCRATCH) $(QEMU_TEST_CD)
QEMU_TEST_SCRATCH = $(call qemu_disk,1,$(B)/test-disk.img,$(comma)serial=JSOS-SCRATCH)
ifeq ($(ARCH),x86_64)
# On x86-64 the scratch disk is an NVMe controller's namespace (its serial is the controller's).
ifeq ($(DISKS),ahci)
QEMU_TEST_SCRATCH = -drive if=none,id=disk1,format=raw,file=$(B)/test-disk.img -device nvme,serial=JSOS-SCRATCH,drive=disk1
endif
QEMU_TEST_CD = -drive if=none,id=cd,format=raw,media=cdrom,readonly=on,file=$(B)/test.iso -device ide-cd,bus=ide.2,drive=cd
endif

# The USB core, hubs, HID and storage on the host, against simulated devices
# (hubs of every speed, digitizers, floppies on CBI, sticks that misbehave): -v prints all.
usbtest:
	node tools/usbtest.mjs $(if $(V),-v)

# The filesystem drivers on the host: random operations against a model on FAT12,
# 16 and 32 and ext2 images, fsck.fat or e2fsck after each (SEED=n OPS=n; needs mtools too).
fstest:
	node tools/fstest.mjs $(or $(SEED),1) $(or $(OPS),1500)

# The power graph's planner (clocks, rails, domains, resets) on the host,
# against a simulated SoC that checks every step (SEED=n ROUNDS=n).
pwrtest:
	node tools/pwrtest.mjs $(or $(SEED),1) $(or $(ROUNDS),2000)

# Serves ../media/ (your own sound files: not in git) over HTTP to the
# guest, which reaches the host at 10.0.2.2: aplay http://10.0.2.2:8642/x.wav
MEDIA_PORT ?= 8642
serve-media:
	python3 -m http.server -d ../media $(MEDIA_PORT)

# Serves ../ftp/ over FTP, as anonymous (any password), on port 21 (so sudo).
# What's served is a copy, in build/ftp/, with 256 KiB of random bytes besides
# (pub/random.bin): what's put there stays from one run to the next. The
# client's transfers are active (PORT): the server connects to the guest,
# which QEMU's user networking doesn't let it, so the guest has to be on
# the tap network (make tap, then make run NET=tap) and reach this at 10.0.3.1:
# ftp 10.0.3.1. Needs pyftpdlib (pacman -S python-pyftpdlib).
FTP_ROOT := build/ftp
serve-ftp:
	mkdir -p $(FTP_ROOT)/incoming
	cp -r ../ftp/. $(FTP_ROOT)/
	head -c 262144 /dev/urandom > $(FTP_ROOT)/pub/random.bin
	sudo python3 -m pyftpdlib -p 21 -w -d $(FTP_ROOT)

# An IRC server with things to try mIRC on (tools/ircserver.py says what:
# bots, ServBot's !help, channels with keys, invites, limits and bans, a
# crowd, 40 more for List Channels). The guest reaches it at 10.0.2.2, which
# is mIRC's "Random Local Server" (or /server 10.0.2.2); a client on the host
# can join at 127.0.0.1. IRC_HOST=10.0.3.1 for a guest on the tap network (make run
# NET=tap); IRC_QUIET=1 for no chatter.
IRC_HOST ?= 127.0.0.1
IRC_PORT ?= 6667
start-ircserver:
	python3 tools/ircserver.py --host $(IRC_HOST) --port $(IRC_PORT) $(if $(IRC_QUIET),--quiet)

# A LAN of the host's and the guests' alone: tap0, tap1, ... (TAPS of them)
# on a bridge, br-jsos (10.0.3.0/24, the host 10.0.3.1, the guests' addresses
# by DHCP from dnsmasq), where the guests reach each other and the host
# reaches them. No routing beyond it, and no DNS. ufw, if it's on, lets in
# what comes on the bridge (DHCP, FTP); the bridge's frames are forwarded
# should br_netfilter put them through iptables (Docker's FORWARD drops).
# make untap takes all that away.
TAP_DNSMASQ_PID := /run/jsos-tap-dnsmasq.pid
TAP_BRIDGE := br-jsos
TAPS ?= 2
TAP_NAMES = $(addprefix tap,$(shell seq 0 $$(($(TAPS) - 1))))
ufw_active = sudo ufw status 2>/dev/null | grep -q "Status: active"
tap:
	ip link show $(TAP_BRIDGE) >/dev/null 2>&1 || sudo ip link add $(TAP_BRIDGE) type bridge
	for t in $(TAP_NAMES); do \
	  ip link show $$t >/dev/null 2>&1 || sudo ip tuntap add dev $$t mode tap user $(USER) || exit 1; \
	  sudo ip addr flush dev $$t && sudo ip link set $$t master $(TAP_BRIDGE) up || exit 1; \
	done
	sudo ip addr replace 10.0.3.1/24 dev $(TAP_BRIDGE)
	sudo ip link set $(TAP_BRIDGE) up
	! $(ufw_active) || sudo ufw allow in on $(TAP_BRIDGE)
	sudo iptables -C FORWARD -i $(TAP_BRIDGE) -o $(TAP_BRIDGE) -j ACCEPT 2>/dev/null || \
	  sudo iptables -I FORWARD -i $(TAP_BRIDGE) -o $(TAP_BRIDGE) -j ACCEPT
	! { [ -f $(TAP_DNSMASQ_PID) ] && sudo kill -0 $$(cat $(TAP_DNSMASQ_PID)) 2>/dev/null; } || \
	  grep -qa -- "--interface=$(TAP_BRIDGE)" /proc/$$(cat $(TAP_DNSMASQ_PID))/cmdline || \
	  { sudo kill $$(cat $(TAP_DNSMASQ_PID)); sleep 0.2; }
	[ -f $(TAP_DNSMASQ_PID) ] && sudo kill -0 $$(cat $(TAP_DNSMASQ_PID)) 2>/dev/null || \
	  sudo dnsmasq --interface=$(TAP_BRIDGE) --bind-interfaces --except-interface=lo --port=0 \
	    --dhcp-range=10.0.3.10,10.0.3.50,12h --dhcp-option=3 --dhcp-option=6 --pid-file=$(TAP_DNSMASQ_PID)
untap:
	-[ -f $(TAP_DNSMASQ_PID) ] && sudo kill $$(cat $(TAP_DNSMASQ_PID)) && sudo rm -f $(TAP_DNSMASQ_PID)
	-for t in $(TAP_NAMES); do sudo ip link del $$t; done
	-sudo ip link del $(TAP_BRIDGE)
	-sudo iptables -D FORWARD -i $(TAP_BRIDGE) -o $(TAP_BRIDGE) -j ACCEPT
	-! $(ufw_active) || sudo ufw delete allow in on $(TAP_BRIDGE)

# NET=tap: make run's guest is on tapN (VM=N) instead of QEMU's user networking.
ifeq ($(NET),tap)
QEMU_NET := -nic tap,ifname=tap$(VM),script=no,downscript=no,model=e1000e$(if $(filter-out 0,$(VM)),$(comma)mac=52:54:00:12:35:0$(VM))
endif

# The RTC keeps local time so the taskbar clock shows it.
QEMU_RUN = $(QEMU) $(QEMUFLAGS) -m $(MEMORY) $(QEMU_DISPLAY) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_FIRMWARE) $(QEMU_DISKS) $(call qemu_disk,0,$(VM_DISK)) $(QEMU_MORE_DISKS) $(QEMU_DISK_DEVICES) $(QEMU_NET) -serial stdio -rtc base=localtime
run: $(VM_DISK).kernel $(QEMU_FIRMWARE_FILES)
	$(QEMU_RUN)

# make run with the live profiler (tools/kprof): host perf events sample the
# vCPUs and a web app at PROFILE_PORT, opened in the browser, shows where the
# guest's time goes, by jsos.elf's functions (named, and their lines found,
# by its debug information: JSOSC_DEBUG), as it runs. Needs KVM and
# kernel.perf_event_paranoid <= 0. PROFILE_PERIOD is guest cycles a sample
# (1000000: ~4 kHz a busy vCPU); PROFILE_BROWSER=0 opens no browser. Profiles
# are saved in build/profiles; make profile-view PROFILE=FILE shows one again.
PROFILE_PORT ?= 8765
PROFILE_PERIOD ?= 1000000
PROFILE_BROWSER ?= 1
PROFILE_DIR ?= $(B)/profiles
KPROF = python3 tools/kprof/kprof.py --port $(PROFILE_PORT) --browser $(PROFILE_BROWSER) --elf $(B)/jsos.elf --out $(PROFILE_DIR)
.PHONY: run-profile profile-view
run-profile: $(VM_DISK).kernel $(QEMU_FIRMWARE_FILES)
	@echo "Profiler: http://127.0.0.1:$(PROFILE_PORT)/ (log: $(PROFILE_DIR)/kprof.log)"
	$(KPROF) --period $(PROFILE_PERIOD) -- $(QEMU_RUN)
profile-view:
	@test -n "$(PROFILE)" || { echo "Set PROFILE to a saved kprof-*.json.gz (see $(PROFILE_DIR))."; exit 1; }
	$(KPROF) --load "$(PROFILE)"

# opt/jsos/script: the desktop runs its scripted session and returns. The
# windows show the CPU's name, so the session gets the same one on every host
# (a long one wraps, and the windows' content sticks out: see TODO.md).
test test-session perf: QEMU_CPU := host,model-id=TypeScriptOS test CPU
test test-session perf: AUDIODEV = none
# 1 GiB: three Image Viewers' agents on a 171-frame GIF, besides every driver's agent.
QEMU_TEST = $(QEMU) $(QEMUFLAGS) -m 1G $(QEMU_TEST_DEVICES) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_FIRMWARE) $(QEMU_TEST_DISKS) $(QEMU_DISK_DEVICES) -fw_cfg name=opt/jsos/script,string=1

# isa-debug-exit makes QEMU exit with 1 when jsos_main returns, 3 on a trap.
# The scripted session, and beside it (make -j) the host's tests of the
# filesystem drivers, the power graph and text, then the USB core's.
# test.passed says it all passed, for cargo test, whose one make does other
# things besides (compiler/tests/all/main.rs).
test: test-format test-session test-fs test-pwr test-font
	@# After the session: tools/usbtest.mjs runs on real time (ten times
	@# fast), which the busiest part of cargo test, at the start, can
	@# make miss (TODO.md).
	$(MAKE) --no-print-directory test-usb
	@touch $(B)/test.passed
test-session: $(TEST_DISKS) $(QEMU_FIRMWARE_FILES)
	timeout 120 $(QEMU_TEST) -display none -serial file:$(B)/serial.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat $(B)/serial.txt; exit 1; }
	diff -u test.expected $(B)/serial.txt
	@# What the session wrote: clean filesystems, both, and what's on the FAT one read back by mtools.
	e2fsck -fn "$(B)/test.img?offset=$(ROOT_OFFSET)" > $(B)/fsck.txt 2>&1 || { cat $(B)/fsck.txt; exit 1; }
	debugfs -R "cat /home/user/note.txt" "$(B)/test.img?offset=$(ROOT_OFFSET)" 2>/dev/null | grep -qx "kept on the root"
	dd if=$(B)/test-disk.img of=$(B)/test-part.img bs=512 skip=2048 count=126976 status=none
	fsck.fat -n $(B)/test-part.img > $(B)/fsck.txt || { cat $(B)/fsck.txt; exit 1; }
	MTOOLS_SKIP_CHECK=1 mtype -i $(B)/test-part.img "::/My Documents/A long file name.txt" | grep -qx "written by JSOS"
	MTOOLS_SKIP_CHECK=1 mtype -i $(B)/test-part.img "::/My Documents/Read Me.txt" | grep -qx "short"
# The sources as Prettier formats them (make format to make them so).
test-format:
	node_modules/.bin/prettier --check . --log-level warn
format:
	node_modules/.bin/prettier --write . --log-level warn
# The filesystem drivers on the host, briefly (make fstest for more).
test-fs:
	@mkdir -p $(B)
	node tools/fstest.mjs 1 500 > $(B)/fstest.txt || { cat $(B)/fstest.txt; exit 1; }
# The USB core and class drivers on the host, against simulated devices.
test-usb:
	@mkdir -p $(B)
	node tools/usbtest.mjs > $(B)/usbtest.txt || { cat $(B)/usbtest.txt; exit 1; }
# The power graph's planner on the host, against a simulated SoC.
test-pwr:
	@mkdir -p $(B)
	node tools/pwrtest.mjs 1 2000 > $(B)/pwrtest.txt || { cat $(B)/pwrtest.txt; exit 1; }
# Text (src/font) on the host: metrics, shaping and glyphs against recorded ones.
test-font:
	@mkdir -p $(B)
	node tools/fonttest.mjs > $(B)/fonttest.txt || { cat $(B)/fonttest.txt; exit 1; }

# The scripted session without the repaint checks, and where its time went.
# hot.txt from a make perf session's profile (tools/hot.py): run when the
# kernel's hot code has changed a lot, and commit it.
hot: perf
	python3 tools/hot.py $(B)/profile.txt $(B)/jsos.elf > hot.txt

perf: $(TEST_DISKS) $(QEMU_FIRMWARE_FILES)
	timeout 120 $(QEMU_TEST) -fw_cfg name=opt/jsos/perf,string=1 -display none -serial file:$(B)/perf.txt -debugcon file:$(B)/profile.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat $(B)/perf.txt; exit 1; }
	grep '^perf:' $(B)/perf.txt

# Test cases: each is a whole program importing only jsos:intrinsics, so it
# skips tsc and esbuild. A timeout writes no status, so it is retried.
cases: $(CASES:%=$(B)/cases/%.status)

$(B)/cases/%.ll: $(CASES_DIR)/%.js $(JSOSC)
	@mkdir -p $(@D)
	$(JSOSC) --arch $(ARCH) $< -o $@

$(B)/cases/%.o: $(B)/cases/%.ll
	$(CLANG) $(CFLAGS) -c $< -o $@

$(B)/cases/%.elf: $(B)/cases/%.o $(RUNTIME_OBJS) $(KERNEL_EXTRA_OBJS) $(LDS)
	$(call link,-T $(KERNEL_LD) $(KERNEL_EXTRA_OBJS) $(RUNTIME_OBJS) $<)

$(B)/cases/%.img: $(B)/cases/%.elf limine.conf $(LIMINE)
	$(call make_boot,$@,$<,48)

$(B)/cases/%.status: $(B)/cases/%.img $(QEMU_FIRMWARE_FILES)
	timeout 60 $(QEMU) $(QEMUFLAGS) $(QEMU_TEST_DEVICES) $(QEMU_FIRMWARE) $(QEMU_DISKS) $(call qemu_disk,0,$<) -display none -serial file:$(B)/cases/$*.serial; \
		status=$$?; [ $$status -ne 124 ] || { echo "$*: QEMU timed out"; exit 1; }; echo $$status > $@

# tests/posix: its programs, for programs' half of the CPU, and main.ts, which has them in it.
POSIX_DIR := ../tests/posix
POSIX_PROGRAMS := $(patsubst $(POSIX_DIR)/programs/%.c,%,$(wildcard $(POSIX_DIR)/programs/*.c))
$(B)/posix/%.bin: $(POSIX_DIR)/programs/%.c $(POSIX_DIR)/sys.h $(wildcard ../ports/abi/tsos/*.h ../ports/abi/sys/*.h)
	@mkdir -p $(@D)
	$(CLANG) --target=$(ARCH)-unknown-none-elf $(POSIX_FLAGS) -O2 -ffreestanding -fno-stack-protector -fno-pic -nostdlib -static -fuse-ld=lld \
		-Wall -Wno-unused-function -o $@ $<
$(B)/posix/programs.ts: $(POSIX_PROGRAMS:%=$(B)/posix/%.bin)
	{ $(foreach p,$(POSIX_PROGRAMS),echo 'import $(p) from "./$(p).bin";';) echo 'export const programs: Record<string, Uint8Array> = { $(POSIX_PROGRAMS:%=%$(comma)) };'; } > $@
$(B)/posix/main.js: $(B)/posix/programs.ts $(wildcard $(POSIX_DIR)/*.ts) $(shell find src -name '*.ts') package-lock.json
	node_modules/.bin/esbuild $(POSIX_DIR)/main.ts --bundle --format=esm --platform=neutral --external:jsos:intrinsics --target=es2022 --loader:.bin=binary \
		--alias:programs=./$(B)/posix/programs.ts --define:__JSOS_ARCH__='"$(ARCH)"' --main-fields=module,main --log-level=warning --outfile=$@
$(B)/posix/main.ll: $(B)/posix/main.js $(JSOSC)
	$(JSOSC) --arch $(ARCH) $< -o $@
$(B)/posix/main.o: $(B)/posix/main.ll
	$(CLANG) $(CFLAGS) -c $< -o $@
$(B)/posix/main.elf: $(B)/posix/main.o $(RUNTIME_OBJS) $(KERNEL_EXTRA_OBJS) $(LDS)
	$(call link,-T $(KERNEL_LD) $(KERNEL_EXTRA_OBJS) $(RUNTIME_OBJS) $<)
ifeq ($(ARCH),x86_64)
$(B)/posix/main.img: $(B)/posix/main.elf limine.conf $(LIMINE)
	$(call make_boot,$@,$<,48)
POSIX_MEDIUM := $(B)/posix/main.img
POSIX_BOOT = $(QEMU_TEST_DEVICES) $(QEMU_DISKS) $(call qemu_disk,0,$(POSIX_MEDIUM)) -snapshot
else
$(B)/posix/main-image.elf: $(B)/posix/main.o $(RUNTIME_OBJS) $(IMAGE_OBJS) $(LDS)
	$(call link,-T linker-image.ld $(IMAGE_OBJS) $(RUNTIME_OBJS) $<)
$(B)/posix/Image: $(B)/posix/main-image.elf
	$(OBJCOPY) -O binary $< $@
POSIX_MEDIUM := $(B)/posix/Image
POSIX_BOOT = -kernel $(POSIX_MEDIUM) -semihosting -fw_cfg name=opt/jsos/exit,string=semihosting
endif
# $(call run_posix,SERIAL,FLAGS)
define run_posix
	rm -f $(1)
	timeout 300 $(QEMU) $(2) $(POSIX_BOOT) -display none -serial file:$(1); \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; tail -n 40 $(1); exit 1; }
	@# (QEMU exits with 1 when it couldn't start, too.)
	[ -s $(1) ]
endef
posix: $(POSIX_MEDIUM)
	$(call run_posix,$(B)/posix/serial,$(QEMUFLAGS))
posix-amd: $(POSIX_MEDIUM)
	$(call run_posix,$(B)/posix/serial-amd,-M q35 -m 768M -accel tcg -cpu max$(comma)vendor=AuthenticAMD -no-reboot)

clean:
	rm -rf $(B)
