# Builds the kernel: TypeScript --tsc--> JS --esbuild--> one JS file with the
# npm packages it imports --jsosc--> LLVM IR --clang--> ELF, then a Limine ISO
# bootable from BIOS and UEFI.
#
#   make          build/jsos.iso
#   make run      boot it in QEMU, serial on stdio: the desktop, with keyboard and mouse
#   make test     boot it headless and compare the serial output with test.expected
#   make cases    build each ../tests/cases/*.js as a kernel of its own and boot it:
#                 build/cases/NAME.serial gets its serial output, NAME.status QEMU's
#                 exit status (compiler/tests/boot.rs compares them with the host's)
#
# Needs clang, ld.lld, llvm-split, xorriso, qemu-system-x86_64 with KVM, curl,
# the host's libstdc++ headers (for the C++: Yoga) and `npm install` here for
# tsc and esbuild. Limine comes from its binary release, downloaded into build/.

CLANG ?= clang
CLANGXX ?= clang++
LINKER ?= ld.lld

RUNTIME := ops jsstring object function builtins map exception symbol math regexp iterator number numparse jsmath global typedarray json gc
PLATFORM := boot libc fb font machine hw irq
PLATFORM_CXX := layout cxx
YOGA_DIR := platform/third_party/yoga
YOGA := $(patsubst $(YOGA_DIR)/yoga/%.cpp,%,$(shell find $(YOGA_DIR)/yoga -name '*.cpp'))

# Frame pointers everywhere (jsosc's code too): make perf's profiler walks them.
CPU := x86-64-v3
CFLAGS := --target=x86_64-unknown-none-elf -march=$(CPU) -O2 -g \
	-ffreestanding -fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-mno-red-zone -mcmodel=kernel -fno-omit-frame-pointer -Wall -Wextra -Wno-override-module
# C++ (Yoga and its glue): the host's libstdc++ headers, so a Linux target
# (the same ABI), and none of what needs a C++ runtime: exceptions, RTTI,
# thread-safe statics (platform/cxx.cpp has the rest). No static constructors
# run, and Yoga needs none. _FORTIFY_SOURCE=0: hosts that turn it on by default
# (Gentoo's clang, through a force-included header that only defines it when
# it isn't defined yet) get glibc's inline stdio wrappers, which call __*_chk
# functions the kernel doesn't have and clash with platform/cxx.cpp's vfprintf.
CXXFLAGS := --target=x86_64-unknown-linux-gnu -std=c++20 -march=x86-64-v3 -O2 -g -DNDEBUG -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=0 \
	-fno-exceptions -fno-rtti -fno-threadsafe-statics -fno-asynchronous-unwind-tables \
	-fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-mno-red-zone -mcmodel=kernel -fno-omit-frame-pointer -Wall -Wextra -I $(YOGA_DIR)
LDFLAGS := -nostdlib -static --no-pie -z max-page-size=0x1000 -T linker.ld

# KVM only (the host CPU must have x86-64-v3); no TCG.
# isa-debug-exit lets the kernel end QEMU (tests); `make run` leaves it out so
# the window stays up with what the kernel drew.
QEMU_CPU := host
QEMU_VM = qemu-system-x86_64 -M q35 -m 512M -enable-kvm -cpu '$(QEMU_CPU)' -no-reboot
QEMU_BASE = $(QEMU_VM) -device isa-debug-exit,iobase=0xf4,iosize=0x04
QEMU = $(QEMU_BASE) -cdrom build/jsos.iso

# `cargo test` (compiler/tests/boot.rs) passes its own jsosc and no-op BUILD_JSOSC.
JSOSC ?= ../compiler/target/debug/jsosc
BUILD_JSOSC ?= cargo build --quiet --manifest-path ../compiler/Cargo.toml
RUNTIME_OBJS := $(RUNTIME:%=build/runtime/%.o) $(PLATFORM:%=build/platform/%.o)
OBJS := $(RUNTIME_OBJS) $(PLATFORM_CXX:%=build/platform/%.o) $(YOGA:%=build/yoga/%.o) build/main.o

CASES_DIR := ../tests/cases
CASES := $(patsubst $(CASES_DIR)/%.js,%,$(wildcard $(CASES_DIR)/*.js))

.PHONY: all run test perf cases clean FORCE
# Keep the intermediate files of the pattern rules (.ll, .o, .elf, .iso).
.SECONDARY:
all: build/jsos.iso

# From scratch: a deleted source's old .js would otherwise stay and still be
# bundled (apps/minesweeper.js shadowed apps/minesweeper/index.js).
build/js/main.js: $(shell find src -name '*.ts' -o -name '*.tsx') tsconfig.json
	rm -rf build/js
	node_modules/.bin/tsc -p .

# Cargo knows when jsosc is out of date.
$(JSOSC): FORCE
	$(BUILD_JSOSC)

# jsosc compiles a single module, so esbuild bundles the imported packages in.
# `platform=neutral`: no Node built-ins, which the kernel doesn't have.
# `--inject`: the globals npm packages expect (setTimeout, console, ...) come
# from src/globals.ts. Packages get their production builds.
# __JSOS_PACKAGES__ is the list of npm packages in the kernel (the Packages
# app): a first bundle's metafile says what went in (tools/packages.mjs).
# __JSOS_ARCH__ is the architecture (src/arch.d.ts), and jsosc's --arch: x86-64
# is the only one yet.
ARCH := x86_64
ESBUILD := node_modules/.bin/esbuild build/js/main.js --bundle --format=esm --platform=neutral \
	--external:jsos:intrinsics --inject:build/js/globals.js --define:__JSOS_ARCH__='"$(ARCH)"' \
	--define:process.env.NODE_ENV='"production"' --main-fields=module,main --log-level=warning

build/meta.json: build/js/main.js package-lock.json
	$(ESBUILD) --define:__JSOS_PACKAGES__=null --metafile=$@ --outfile=build/bundle-probe.js

build/packages.json: build/meta.json tools/packages.mjs package-lock.json
	node tools/packages.mjs $< > $@

build/bundle.js: build/js/main.js package-lock.json build/packages.json
	$(ESBUILD) --define:__JSOS_PACKAGES__="$$(cat build/packages.json)" --outfile=$@

build/main.ll: build/bundle.js $(JSOSC)
	$(JSOSC) --arch $(ARCH) $< -o $@

# main.ll is the whole kernel in one module (~60 MB of IR), which clang -O2
# takes ~50 s over on one core. So llvm-split cuts it into MAIN_SPLIT modules,
# clang compiles them in parallel to ThinLTO bitcode, and ld -r's ThinLTO
# optimizes and generates code for them in parallel into main.o (~15 s), with
# functions imported across modules for inlining. Plain split modules lose
# that inlining (`make perf`'s session took 1040 ms instead of 700); with
# ThinLTO's default import limit (100 instructions) it's 735 ms, with 1000 the
# same as whole. MAIN_SPLIT=1 compiles it whole.
#
# ThinLTO's code generation sees none of clang's flags, so the CPU and code
# model go to it through -mllvm (jsosc's functions carry noredzone and the
# frame pointer themselves). build/main-split.cfg changes with MAIN_SPLIT, so
# main.o follows.
MAIN_SPLIT ?= 16
LLVM_SPLIT ?= llvm-split
MAIN_SPLIT_DIR := build/main-split
THINLTO_FLAGS := -mllvm -mcpu=$(CPU) -mllvm -code-model=kernel -mllvm -import-instr-limit=1000

build/main-split.cfg: FORCE
	@mkdir -p $(@D)
	@echo '$(MAIN_SPLIT)' | cmp -s - $@ || echo '$(MAIN_SPLIT)' > $@

build/main.o: build/main.ll build/main-split.cfg
ifeq ($(MAIN_SPLIT),1)
	$(CLANG) $(CFLAGS) -c $< -o $@
else
	rm -rf $(MAIN_SPLIT_DIR)
	mkdir -p $(MAIN_SPLIT_DIR)
	$(LLVM_SPLIT) -j $(MAIN_SPLIT) $< -o $(MAIN_SPLIT_DIR)/part
	ls $(MAIN_SPLIT_DIR)/part* | xargs -P $(MAIN_SPLIT) -I{} $(CLANG) $(CFLAGS) -flto=thin -c -x ir {} -o {}.o
	$(LINKER) -r $(THINLTO_FLAGS) $(MAIN_SPLIT_DIR)/part*.o -o $@
	rm -rf $(MAIN_SPLIT_DIR)
endif

build/runtime/%.o: ../runtime/src/%.c $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

build/platform/%.o: platform/%.c $(wildcard platform/*.h platform/third_party/*.h fonts/*.ttf icons/*.ico) $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

build/platform/%.o: platform/%.cpp $(wildcard platform/*.h) $(wildcard ../runtime/src/*.h) $(shell find $(YOGA_DIR) -name '*.h')
	@mkdir -p $(@D)
	$(CLANGXX) $(CXXFLAGS) -c $< -o $@

# Yoga's own code, as it is upstream.
build/yoga/%.o: CXXFLAGS += -Wno-unused-parameter
build/yoga/%.o: $(YOGA_DIR)/yoga/%.cpp $(shell find $(YOGA_DIR) -name '*.h')
	@mkdir -p $(@D)
	$(CLANGXX) $(CXXFLAGS) -c $< -o $@

# Interrupt entry may land anywhere in compiled TypeScript, which keeps
# doubles in XMM registers: irq.c mustn't touch them.
build/platform/irq.o: CFLAGS += -mgeneral-regs-only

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

build/jsos.elf: $(OBJS) linker.ld
	$(LINKER) $(LDFLAGS) $(OBJS) -o $@

# $(call make_iso,ELF,STAGING_DIR,ISO)
define make_iso
	rm -rf $(2)
	mkdir -p $(2)/boot/limine $(2)/EFI/BOOT
	cp $(1) $(2)/boot/jsos.elf
	cp limine.conf $(LIMINE_DIR)/limine-bios.sys $(LIMINE_DIR)/limine-bios-cd.bin \
		$(LIMINE_DIR)/limine-uefi-cd.bin $(2)/boot/limine/
	cp $(LIMINE_DIR)/BOOTX64.EFI $(2)/EFI/BOOT/
	xorriso -as mkisofs -quiet -R -r -J -b boot/limine/limine-bios-cd.bin \
		-no-emul-boot -boot-load-size 4 -boot-info-table -hfsplus \
		-apm-block-size 2048 --efi-boot boot/limine/limine-uefi-cd.bin \
		-efi-boot-part --efi-boot-image --protective-msdos-label \
		$(2) -o $(3)
	$(LIMINE) bios-install $(3) 2>/dev/null
	rm -rf $(2)
endef

build/jsos.iso: build/jsos.elf limine.conf $(LIMINE)
	$(call make_iso,build/jsos.elf,build/iso,$@)

# The RTC keeps local time so the taskbar clock shows it.
run: build/jsos.iso
	$(QEMU_VM) -cdrom build/jsos.iso -serial stdio -rtc base=localtime

# opt/jsos/script: the desktop runs its scripted session and returns. The
# windows show the CPU's name, so the session gets the same one on every host
# (a long one wraps, and the windows' content sticks out: see TODO.md).
test perf: QEMU_CPU := host,model-id=jsOS test CPU
QEMU_TEST = $(QEMU) -fw_cfg name=opt/jsos/script,string=1

# isa-debug-exit makes QEMU exit with 1 when jsos_main returns, 3 on a trap.
test: build/jsos.iso
	timeout 120 $(QEMU_TEST) -display none -serial file:build/serial.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat build/serial.txt; exit 1; }
	diff -u test.expected build/serial.txt

# The scripted session without the repaint checks, and where its time went.
perf: build/jsos.iso
	timeout 120 $(QEMU_TEST) -fw_cfg name=opt/jsos/perf,string=1 -display none -serial file:build/perf.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat build/perf.txt; exit 1; }
	grep '^perf:' build/perf.txt

# Test cases: each is a whole program importing only jsos:intrinsics, so it
# skips tsc and esbuild. A timeout writes no status, so it is retried.
cases: $(CASES:%=build/cases/%.status)

build/cases/%.ll: $(CASES_DIR)/%.js $(JSOSC)
	@mkdir -p $(@D)
	$(JSOSC) --arch $(ARCH) $< -o $@

build/cases/%.o: build/cases/%.ll
	$(CLANG) $(CFLAGS) -c $< -o $@

build/cases/%.elf: build/cases/%.o $(RUNTIME_OBJS) linker.ld
	$(LINKER) $(LDFLAGS) $(RUNTIME_OBJS) $< -o $@

build/cases/%.iso: build/cases/%.elf limine.conf $(LIMINE)
	$(call make_iso,$<,build/cases/$*.isodir,$@)

build/cases/%.status: build/cases/%.iso
	timeout 60 $(QEMU_BASE) -cdrom $< -display none -serial file:build/cases/$*.serial; \
		status=$$?; [ $$status -ne 124 ] || { echo "$*: QEMU timed out"; exit 1; }; echo $$status > $@

clean:
	rm -rf build
