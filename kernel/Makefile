# Builds the kernel: TypeScript --tsc--> JS --esbuild--> the kernel's modules
# and the npm packages they import, a JS file each --jsosc--> LLVM IR each
# --clang, ThinLTO--> ELF, then a Limine ISO bootable from BIOS and UEFI.
#
# ARCH=x86_64 (the default) builds into build/. ARCH=aarch64 or riscv64 build
# into build/ARCH/, an ISO for UEFI only, which `make run` boots in QEMU's
# virt machine (TCG) with QEMU's edk2 firmware, and a Linux boot protocol
# Image too. riscv64 doesn't build yet (the platform layer's #errors say
# what it needs).
#
#   make          build/jsos.iso (build/ARCH/jsos.iso)
#   make run      boot it in QEMU, serial on stdio: the desktop, with keyboard and mouse
#   make image    aarch64, riscv64: build/ARCH/Image, for the Linux boot protocol
#                 (a bootloader, or QEMU's -kernel, loads it and jumps to its start)
#   make run-image  boot that Image in QEMU, by QEMU's own loader
#   make test-image boot it to its end without a display (semihosting exit)
#
# QEMU runs as $(QEMU) $(QEMUFLAGS) and a boot medium: QEMUFLAGS is the
# machine and its devices (make QEMUFLAGS=... to change them), the medium the
# firmware and the ISO, or the Image.
#   make test     boot it headless and compare the serial output with test.expected
#   make cases    build each ../tests/cases/*.js as a kernel of its own and boot it:
#                 build/cases/NAME.serial gets its serial output, NAME.status QEMU's
#                 exit status (compiler/tests/boot.rs compares them with the host's)
#
# Needs clang, ld.lld, llvm-objcopy (the Image), xorriso, sfdisk, mkfs.fat
# and fsck.fat (the disk images: util-linux, dosfstools), mtools (make test),
# qemu-system-x86_64 with KVM (qemu-system-ARCH and its edk2 elsewhere), curl,
# and `npm install` here for tsc and esbuild. Limine comes from its binary
# release, downloaded into build/.

CLANG ?= clang
CLANGXX ?= clang++
LINKER ?= ld.lld
OBJCOPY ?= llvm-objcopy

RUNTIME := ops jsstring object function builtins map exception symbol math regexp iterator number numparse jsmath global typedarray json promise async generator asyncgen gc tls bigint date random encoding
# The platform layer: what any architecture builds, and platform/ARCH/'s
# own part (arch.h, cpu.h): on aarch64 its exceptions, MMU and the devices
# the platform's C drives itself (the console's UART, the GIC, the RTC,
# fw_cfg), found in the device tree.
PLATFORM := boot bootinfo limine_boot fdt fdt_memmap libc fb font machine hw exec agent workers wad images sounds
PLATFORM_x86_64 := x86_64/boot x86_64/irq x86_64/hw x86_64/machine
PLATFORM_aarch64 := aarch64/exceptions aarch64/vectors aarch64/hw aarch64/machine aarch64/mmu aarch64/limine \
	aarch64/serial aarch64/uart_pl011 aarch64/uart_8250 aarch64/gic aarch64/gicv2 aarch64/gicv3 aarch64/rtc aarch64/fw_cfg
PLATFORM_riscv64 :=
PLATFORM_CXX := layout cxx
YOGA_DIR := platform/third_party/yoga
YOGA := $(patsubst $(YOGA_DIR)/yoga/%.cpp,%,$(shell find $(YOGA_DIR)/yoga -name '*.cpp'))

ARCH ?= x86_64
# The Limine ELF's linker script, and objects it needs beyond OBJS (aarch64:
# the entries, which share their EL2 setup and page tables with the Image's).
KERNEL_LD := linker.ld
KERNEL_EXTRA_OBJS :=
ifeq ($(ARCH),x86_64)
B := build
# The kernel is linked in the top 2 GiB (Limine's higher half): the kernel
# code model. No red zone: interrupts land on the kernel's stack.
CPU := x86-64-v3
ARCH_FLAGS := -march=$(CPU) -mno-red-zone -mcmodel=kernel
THINLTO_ARCH := -mllvm -mcpu=$(CPU) -mllvm -code-model=kernel
EFI_LOADER := BOOTX64.EFI
QEMU ?= qemu-system-x86_64
# KVM only (the host CPU must have x86-64-v3); no TCG.
QEMU_CPU := host
QEMUFLAGS ?= -M q35 -m 768M -enable-kvm -cpu '$(QEMU_CPU)' -no-reboot
# SeaBIOS, QEMU's default, boots the ISO's BIOS side.
QEMU_FIRMWARE :=
qemu_cdrom = -cdrom $(1)
# isa-debug-exit lets the kernel end QEMU (tests); `make run` leaves it out so
# the window stays up with what the kernel drew.
QEMU_TEST_DEVICES := -device isa-debug-exit,iobase=0xf4,iosize=0x04
else ifeq ($(ARCH),aarch64)
B := build/$(ARCH)
KERNEL_LD := linker-aarch64.ld
ENTRY_OBJS := $(B)/platform/aarch64/entry.o $(B)/platform/aarch64/linux_boot.o $(B)/platform/aarch64/qcom_fb.o
KERNEL_EXTRA_OBJS := $(ENTRY_OBJS)
# The small code model is PC-relative (±4 GiB), so it works in the higher
# half too; AAPCS64 has no red zone.
ARCH_FLAGS := -march=armv8-a
THINLTO_ARCH := -mllvm -mcpu=generic
EFI_LOADER := BOOTAA64.EFI
QEMU ?= qemu-system-aarch64
# The NIC is an e1000e, as on q35 (virt's default, virtio-net, has no
# driver yet). The display device goes with the boot medium (below).
QEMUFLAGS ?= -M virt -cpu max -m 768M -no-reboot -nic user,model=e1000e
# The display backend: QEMU's default when empty.
QEMU_DISPLAY ?=
# QEMU finds -bios files in its own firmware directories.
QEMU_FIRMWARE := -bios edk2-aarch64-code.fd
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
$(error ARCH=$(ARCH): x86_64, aarch64 or riscv64)
endif
ifneq ($(ARCH),x86_64)
# The virt machines have no IDE: the ISO is a SCSI CD-ROM.
qemu_cdrom = -drive if=none,id=boot,format=raw,media=cdrom,readonly=on,file=$(1) \
	-device virtio-scsi-pci -device scsi-cd,drive=boot
# No isa-debug-exit: nothing ends QEMU yet (TODO.md).
QEMU_TEST_DEVICES :=
endif
# The boot media: the firmware and the Limine ISO, or the Linux-protocol Image
# (QEMU's loader puts it in RAM and jumps to it: no firmware).
# QEMU_ISO_DEVICES go with any ISO (`make run`'s too).
QEMU_ISO_DEVICES :=
QEMU_IMAGE = -kernel $(B)/Image
ifeq ($(ARCH),aarch64)
# The display: ramfb for edk2 to hand Limine (UEFI GOP); for the Image,
# bochs-display (src/hw/bochs.ts), whose dirty-page tracking lets QEMU
# redraw only what changed (ramfb's every refresh is the whole screen,
# which under TCG starves the guest: TODO.md).
QEMU_ISO_DEVICES += -device ramfb
# edk2 hands over a device tree only without ACPI tables, and aarch64's
# platform C (the GIC, the UART) knows only the device tree (TODO.md).
QEMU_ISO_DEVICES += -machine acpi=off
QEMU_IMAGE += -device bochs-display
endif
QEMU_ISO = $(QEMU_FIRMWARE) $(call qemu_cdrom,$(B)/jsos.iso) $(QEMU_ISO_DEVICES)

# Frame pointers everywhere (jsosc's code too): make perf's profiler walks them.
CFLAGS := --target=$(ARCH)-unknown-none-elf $(ARCH_FLAGS) -O2 -g \
	-ffreestanding -fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-fno-omit-frame-pointer -Wall -Wextra -Wno-override-module
# C++ (Yoga and its glue): freestanding, against the kernel's own C++ headers
# (platform/std/) and clang's C ones only, and none of what needs a C++
# runtime: exceptions, RTTI, thread-safe statics (platform/cxx.cpp has the
# rest). No static constructors run, and Yoga needs none.
CXXFLAGS := --target=$(ARCH)-unknown-none-elf -std=c++20 $(ARCH_FLAGS) -O2 -g -DNDEBUG \
	-ffreestanding -nostdinc++ -nostdlibinc -isystem platform/std \
	-fno-exceptions -fno-rtti -fno-threadsafe-statics -fno-asynchronous-unwind-tables \
	-fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-fno-omit-frame-pointer -Wall -Wextra -I $(YOGA_DIR)
LDFLAGS := -nostdlib -static --no-pie -z max-page-size=0x1000

# `cargo test` (compiler/tests/boot.rs) passes its own jsosc and no-op BUILD_JSOSC.
JSOSC ?= ../compiler/target/debug/jsosc
BUILD_JSOSC ?= cargo build --quiet --manifest-path ../compiler/Cargo.toml
RUNTIME_OBJS := $(RUNTIME:%=$(B)/runtime/%.o) $(PLATFORM:%=$(B)/platform/%.o) $(PLATFORM_$(ARCH):%=$(B)/platform/%.o)
OBJS := $(RUNTIME_OBJS) $(PLATFORM_CXX:%=$(B)/platform/%.o) $(YOGA:%=$(B)/yoga/%.o) $(B)/main.o

CASES_DIR := ../tests/cases
CASES := $(patsubst $(CASES_DIR)/%.js,%,$(wildcard $(CASES_DIR)/*.js))

.PHONY: all run serve-media image run-image test-image test perf cases clean fstest FORCE
# Keep the intermediate files of the pattern rules (.ll, .o, .elf, .iso).
.SECONDARY:
all: $(B)/jsos.iso

# From scratch: a deleted source's old .js would otherwise stay and still be
# bundled (apps/minesweeper.js shadowed apps/minesweeper/index.js).
build/js/main.js: $(shell find src -name '*.ts' -o -name '*.tsx') tsconfig.json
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
ESBUILD := node_modules/.bin/esbuild build/js/main.js --bundle --format=esm --platform=neutral \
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
# modules that didn't change.
#
# ThinLTO's code generation sees none of clang's flags, so the CPU and code
# model go to it through -mllvm (jsosc's functions carry noredzone and the
# frame pointer themselves).
THINLTO_FLAGS := $(THINLTO_ARCH) -mllvm -import-instr-limit=1000 --thinlto-cache-dir=$(B)/thinlto-cache

# Rewritten whenever the bundle's inputs change; mods.mk only when the list
# of modules does (and each ID.js only when its code does).
$(B)/mods.mk: build/js/main.js package-lock.json $(B)/packages.json tools/modules.mjs
	@mkdir -p $(B)/mods
	node tools/modules.mjs $(B)/mods $(ARCH) $(B)/packages.json
	@touch $@
ifneq ($(MAKECMDGOALS),serve-media)
-include $(B)/mods.mk
endif
MOD_OBJS := $(MODULES:%=$(B)/mods/%.o)

$(B)/mods/%.js: $(B)/mods.mk ;

# Calls to another module's functions are direct where its interface says
# they can be (compiler/src/interface.rs): jsosc writes each module's
# interface to ID.jsi, only when it changes, and a depfile making the
# module's IR depend on the interfaces of the modules it imports, so
# editing a function's body recompiles only its own module.
$(B)/mods/%.ll: $(B)/mods/%.js $(JSOSC)
	$(JSOSC) --arch $(ARCH) --module-id $* $(if $(filter main,$*),--entry) \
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
# the files are empty and font.c draws DejaVu Sans instead.
WINFONTS ?= /mnt/c/Windows/Fonts
SEGOE_FILES := $(patsubst %,fonts/windows/%.ttf,segoeui seguisb segoeuii seguisbi)
fonts/windows/%.ttf: FORCE
	@mkdir -p $(@D)
	@if [ -f "$(WINFONTS)/$*.ttf" ]; then cmp -s "$(WINFONTS)/$*.ttf" $@ || install -m 644 "$(WINFONTS)/$*.ttf" $@; \
	elif [ ! -f $@ ]; then echo "$(WINFONTS)/$*.ttf not found: the modern look uses DejaVu Sans"; : > $@; fi
.PHONY: FORCE
FORCE:
$(B)/platform/font.o: $(SEGOE_FILES)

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
$(B)/platform/x86_64/irq.o $(B)/platform/aarch64/exceptions.o $(B)/platform/agent.o: CFLAGS += -mgeneral-regs-only

# Limine's binary release, pinned and checked; its `limine` tool (for
# bios-install) is built from the limine.c it ships.
LIMINE_VERSION := 12.9.6
LIMINE_SHA256 := 939f670e0831cc940453fd3a0ddfb2b324c0b4e3c5d0e741c190aa0d13df0103
LIMINE_DIR := build/limine-$(LIMINE_VERSION)
LIMINE := $(LIMINE_DIR)/limine

$(LIMINE):
	rm -rf $(LIMINE_DIR) $(LIMINE_DIR).tar.xz
	mkdir -p $(LIMINE_DIR)
	curl -fsSL -o $(LIMINE_DIR).tar.xz \
		https://github.com/limine-bootloader/limine/releases/download/v$(LIMINE_VERSION)/limine-binary.tar.xz
	echo '$(LIMINE_SHA256)  $(LIMINE_DIR).tar.xz' | sha256sum -c --quiet
	tar xJf $(LIMINE_DIR).tar.xz -C $(LIMINE_DIR) --strip-components=1
	rm $(LIMINE_DIR).tar.xz
	$(MAKE) -C $(LIMINE_DIR) CC='$(CLANG)' limine

# QEMU's riscv64 virt machine takes edk2 as a 32 MiB pflash image.
$(B)/edk2-riscv-code.fd: $(EDK2_RISCV)
	@[ -n '$<' ] || { echo "no edk2-riscv-code.fd in QEMU's firmware directories: make EDK2_RISCV=..."; exit 1; }
	@mkdir -p $(@D)
	cp $< $@ && truncate -s 32M $@

# linker.ld (linker-aarch64.ld) and linker-image.ld lay out the same
# sections (sections.ld); aarch64's two share their boot area (boot-area.ld).
LDS := $(KERNEL_LD) linker-image.ld sections.ld boot-area.ld
$(B)/jsos.elf: $(OBJS) $(KERNEL_EXTRA_OBJS) $(LDS)
	@mkdir -p $(@D)
	$(LINKER) $(LDFLAGS) -T $(KERNEL_LD) $(KERNEL_EXTRA_OBJS) $(OBJS) -o $@

# The Linux boot protocol's Image (aarch64, riscv64): the kernel as a flat
# file, starting with the header the protocol defines (platform/ARCH/image.S),
# which branches to jsos_linux_entry: with the MMU off and the device
# tree's address in a register (aarch64: platform/aarch64/entry.S; riscv64:
# the port's to write, TODO.md).
ifeq ($(ARCH),x86_64)
image run-image test-image:
	@echo "make $@: the Linux boot protocol route is aarch64's and riscv64's (ARCH=aarch64)"; exit 1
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

$(B)/jsos-image.elf: $(OBJS) $(IMAGE_OBJS) $(LDS)
	@mkdir -p $(@D)
	$(LINKER) $(LDFLAGS) -T linker-image.ld $(IMAGE_OBJS) $(OBJS) -o $@

$(B)/Image: $(B)/jsos-image.elf
	$(OBJCOPY) -O binary $< $@

image: $(B)/Image

run-image: $(B)/Image
	$(QEMU) $(QEMUFLAGS) -m $(MEMORY) $(QEMU_DISPLAY) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_RUN_IMAGE) -serial stdio

# The Image's boot without a display, through the scripted desktop session
# (ramfb gives it a screen) to its end: virt has no isa-debug-exit, so the
# kernel ends QEMU by semihosting (opt/jsos/exit), with status 1 when
# jsos_main returns, as on x86-64. No expected log of its own yet (the
# hardware lines differ from test.expected's): it prints what it said. TCG
# takes about 90 s.
test-image: AUDIODEV = none
test-image: $(B)/Image
	timeout 300 $(QEMU) $(QEMUFLAGS) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_IMAGE) -display none -semihosting \
		-fw_cfg name=opt/jsos/exit,string=semihosting -fw_cfg name=opt/jsos/script,string=1 \
		-serial file:$(B)/serial-image.txt; \
		status=$$?; cat $(B)/serial-image.txt; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; exit 1; }
endif

# $(call make_iso,ELF,STAGING_DIR,ISO,INITRAMFS): the initramfs, if any, is
# a module Limine loads.
define make_iso
	rm -rf $(2)
	mkdir -p $(2)/boot/limine $(2)/EFI/BOOT
	cp $(1) $(2)/boot/jsos.elf
	cp limine.conf $(2)/boot/limine/
$(if $(4),$(call make_iso_initramfs,$(2),$(4)))
	cp $(LIMINE_DIR)/limine-uefi-cd.bin $(2)/boot/limine/
	cp $(LIMINE_DIR)/$(EFI_LOADER) $(2)/EFI/BOOT/
$(if $(filter x86_64,$(ARCH)),$(make_iso_bios),$(make_iso_uefi))
	rm -rf $(2)
endef

define make_iso_initramfs
	cp $(2) $(1)/boot/initramfs.tar
	printf '    module_path: boot():/boot/initramfs.tar\n' >> $(1)/boot/limine/limine.conf
endef

# x86-64: BIOS (El Torito, then limine bios-install) and UEFI.
define make_iso_bios
	cp $(LIMINE_DIR)/limine-bios.sys $(LIMINE_DIR)/limine-bios-cd.bin $(2)/boot/limine/
	xorriso -as mkisofs -quiet -R -r -J -b boot/limine/limine-bios-cd.bin \
		-no-emul-boot -boot-load-size 4 -boot-info-table -hfsplus \
		-apm-block-size 2048 --efi-boot boot/limine/limine-uefi-cd.bin \
		-efi-boot-part --efi-boot-image --protective-msdos-label \
		$(2) -o $(3)
	$(LIMINE) bios-install $(3) 2>/dev/null
endef

# Elsewhere: UEFI only.
define make_iso_uefi
	xorriso -as mkisofs -quiet -R -r -J -hfsplus -apm-block-size 2048 \
		--efi-boot boot/limine/limine-uefi-cd.bin -efi-boot-part --efi-boot-image \
		--protective-msdos-label $(2) -o $(3)
endef

$(B)/jsos.iso: $(B)/jsos.elf limine.conf $(LIMINE)
	$(call make_iso,$(B)/jsos.elf,$(B)/iso,$@)

# Userland (ports/): the initramfs its build makes, when there is one, in an
# ISO of its own that `make run` boots, with more memory. The tests boot
# without, so what they print doesn't depend on it. INITRAMFS= for none.
INITRAMFS ?= $(wildcard ../ports/build-riscv64/initramfs.tar)
ifneq ($(INITRAMFS),)
# (One ISO per archive: another one, even if older, isn't in the other's.)
RUN_ISO := $(B)/jsos-$(basename $(notdir $(INITRAMFS))).iso
MEMORY ?= 2560M
$(RUN_ISO): $(B)/jsos.elf limine.conf $(LIMINE) $(INITRAMFS)
	$(call make_iso,$(B)/jsos.elf,$(B)/iso-userland,$@,$(INITRAMFS))
QEMU_RUN_IMAGE = $(QEMU_IMAGE) -initrd $(INITRAMFS)
else
RUN_ISO := $(B)/jsos.iso
MEMORY ?= 768M
QEMU_RUN_IMAGE = $(QEMU_IMAGE)
endif

# An xHCI controller with a keyboard and a tablet on it, and a (full speed)
# hub with a mouse on it (not on riscv64: no interrupts there yet), in
# `make run`, `make test` and aarch64's run-image and test-image. QEMU sends input to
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

# A disk on q35's AHCI, port 0 (the ISO is on port 2), x86_64 only (the
# virt machines have no AHCI): 64 MiB, an MBR with one FAT32 partition from
# 1 MiB to 1 MiB before the end. `make run`'s ($(DISK), made once) lasts;
# `make test`'s is made anew each time, and its serial (JSOS-SCRATCH) lets
# the boot self-test write to its last, unpartitioned MiB. DISK=none: no disk.
# The firmware boots the CD first (the disk has no boot code).
DISK ?= $(B)/disk.img
ifeq ($(ARCH),x86_64)
ifneq ($(DISK),none)
QEMU_RUN_DISK = -drive if=none,id=disk0,format=raw,file=$(DISK) -device ide-hd,drive=disk0,bus=ide.0 -boot order=d
RUN_DISK = $(DISK)
endif
QEMU_TEST_DISK = -drive if=none,id=disk0,format=raw,file=$(B)/test-disk.img -device ide-hd,drive=disk0,bus=ide.0,serial=JSOS-SCRATCH -boot order=d
TEST_DISK = $(B)/test-disk.img
endif
define make_disk
	@mkdir -p $(dir $(1))
	rm -f $(1) && truncate -s 64M $(1)
	printf 'label: dos\nlabel-id: 0x4a534f53\nstart=2048, size=126976, type=c\n' | sfdisk -q $(1)
	mkfs.fat -F 32 -s 1 -n JSOS --invariant --offset 2048 $(1) 63488 >/dev/null 2>&1
endef
# Both disks get a Desktop folder of the four pictures (mtools, at the partition's 1 MiB):
# the desktop's file icons are what's in it (shell/desktop-folder.ts). `make run` stages
# it on a disk made before there was one too: only when the folder is missing, so what's
# deleted from it in JSOS stays deleted (and a disk mtools can't read is left alone).
DESKTOP_FILES = $(addprefix images/,czapek.png qwinci.jpg catflare.gif mintsuki.webp)
define desktop_folder
	MTOOLS_SKIP_CHECK=1 mmd -i $(1)@@1M ::/Desktop
	MTOOLS_SKIP_CHECK=1 mcopy -i $(1)@@1M $(DESKTOP_FILES) ::/Desktop/
endef
define stage_desktop
	@if MTOOLS_SKIP_CHECK=1 mdir -i $(1)@@1M ::/ >/dev/null 2>&1 && \
	  ! MTOOLS_SKIP_CHECK=1 mdir -i $(1)@@1M ::/Desktop >/dev/null 2>&1; then \
	  echo "staging Desktop on $(1)"; \
	  MTOOLS_SKIP_CHECK=1 mmd -i $(1)@@1M ::/Desktop && \
	  MTOOLS_SKIP_CHECK=1 mcopy -i $(1)@@1M $(DESKTOP_FILES) ::/Desktop/; \
	fi
endef
$(B)/disk.img: $(DESKTOP_FILES)
	$(call make_disk,$@)
	$(call desktop_folder,$@)
$(B)/test-disk.img: FORCE $(DESKTOP_FILES)
	$(call make_disk,$@)
	$(call desktop_folder,$@)

# The filesystem drivers on the host: random operations against a model on FAT12,
# 16 and 32 and ext2 images, fsck.fat or e2fsck after each (SEED=n OPS=n; needs mtools too).
fstest:
	node tools/fstest.mjs $(or $(SEED),1) $(or $(OPS),1500)

# Serves ../media/ (your own sound files: not in git) over HTTP to the
# guest, which reaches the host at 10.0.2.2: aplay http://10.0.2.2:8642/x.wav
MEDIA_PORT ?= 8642
serve-media:
	python3 -m http.server -d ../media $(MEDIA_PORT)

# The RTC keeps local time so the taskbar clock shows it.
run: $(RUN_ISO) $(QEMU_FIRMWARE_FILES) $(RUN_DISK)
	$(if $(RUN_DISK),$(call stage_desktop,$(RUN_DISK)))
	$(QEMU) $(QEMUFLAGS) -m $(MEMORY) $(QEMU_DISPLAY) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_RUN_DISK) $(QEMU_FIRMWARE) $(call qemu_cdrom,$(RUN_ISO)) $(QEMU_ISO_DEVICES) -serial stdio -rtc base=localtime

# opt/jsos/script: the desktop runs its scripted session and returns. The
# windows show the CPU's name, so the session gets the same one on every host
# (a long one wraps, and the windows' content sticks out: see TODO.md).
test perf: QEMU_CPU := host,model-id=TypeScriptOS test CPU
test perf: AUDIODEV = none
QEMU_TEST = $(QEMU) $(QEMUFLAGS) $(QEMU_TEST_DEVICES) $(QEMU_USB) $(QEMU_AUDIO) $(QEMU_TEST_DISK) $(QEMU_ISO) -fw_cfg name=opt/jsos/script,string=1

# isa-debug-exit makes QEMU exit with 1 when jsos_main returns, 3 on a trap.
test: $(B)/jsos.iso $(QEMU_FIRMWARE_FILES) $(TEST_DISK)
	timeout 120 $(QEMU_TEST) -display none -serial file:$(B)/serial.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat $(B)/serial.txt; exit 1; }
	diff -u test.expected $(B)/serial.txt
ifneq ($(TEST_DISK),)
	@# What the session wrote to the FAT32 partition: a clean filesystem, read back by mtools.
	dd if=$(TEST_DISK) of=$(B)/test-part.img bs=512 skip=2048 count=126976 status=none
	fsck.fat -n $(B)/test-part.img > $(B)/fsck.txt || { cat $(B)/fsck.txt; exit 1; }
	MTOOLS_SKIP_CHECK=1 mtype -i $(B)/test-part.img "::/My Documents/A long file name.txt" | grep -qx "written by JSOS"
	MTOOLS_SKIP_CHECK=1 mtype -i $(B)/test-part.img "::/My Documents/Read Me.txt" | grep -qx "short"
endif
	@# The filesystem drivers on the host, briefly (make fstest for more).
	node tools/fstest.mjs 1 500 > $(B)/fstest.txt || { cat $(B)/fstest.txt; exit 1; }

# The scripted session without the repaint checks, and where its time went.
perf: $(B)/jsos.iso $(QEMU_FIRMWARE_FILES) $(TEST_DISK)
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
	$(LINKER) $(LDFLAGS) -T $(KERNEL_LD) $(KERNEL_EXTRA_OBJS) $(RUNTIME_OBJS) $< -o $@

$(B)/cases/%.iso: $(B)/cases/%.elf limine.conf $(LIMINE)
	$(call make_iso,$<,$(B)/cases/$*.isodir,$@,)

$(B)/cases/%.status: $(B)/cases/%.iso $(QEMU_FIRMWARE_FILES)
	timeout 60 $(QEMU) $(QEMUFLAGS) $(QEMU_TEST_DEVICES) $(QEMU_FIRMWARE) $(call qemu_cdrom,$<) -display none -serial file:$(B)/cases/$*.serial; \
		status=$$?; [ $$status -ne 124 ] || { echo "$*: QEMU timed out"; exit 1; }; echo $$status > $@

clean:
	rm -rf $(B)
