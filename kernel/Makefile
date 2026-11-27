# Builds the kernel: TypeScript --tsc--> JS --esbuild--> one JS file with the
# npm packages it imports --jsosc--> LLVM IR --clang--> ELF, then a Limine ISO
# bootable from BIOS and UEFI.
#
#   make          build/jsos.iso
#   make run      boot it in QEMU, serial on stdio
#   make test     boot it headless and compare the serial output with test.expected
#
# Needs clang, ld.lld, xorriso, qemu-system-x86_64 with KVM, Limine (LIMINE_DIR holds
# its binaries; `limine` must be on PATH) and `npm install` here for tsc and esbuild.

LIMINE_DIR ?= /usr/share/limine
CLANG ?= clang
LINKER ?= ld.lld

RUNTIME := ops jsstring object function builtins map number numparse jsmath gc
PLATFORM := boot libc

CFLAGS := --target=x86_64-unknown-none-elf -march=x86-64-v3 -O2 -g \
	-ffreestanding -fno-math-errno -fno-stack-protector -fno-stack-check -fno-pic -fno-pie \
	-mno-red-zone -mcmodel=kernel -Wall -Wextra -Wno-override-module
LDFLAGS := -nostdlib -static --no-pie -z max-page-size=0x1000 -T linker.ld

# KVM only (the host CPU must have x86-64-v3); no TCG.
QEMU := qemu-system-x86_64 -M q35 -m 512M -enable-kvm -cpu host -cdrom build/jsos.iso \
	-no-reboot -device isa-debug-exit,iobase=0xf4,iosize=0x04

# `cargo test` (compiler/tests/boot.rs) passes its own jsosc and no-op BUILD_JSOSC.
JSOSC ?= ../compiler/target/debug/jsosc
BUILD_JSOSC ?= cargo build --quiet --manifest-path ../compiler/Cargo.toml
OBJS := $(RUNTIME:%=build/runtime/%.o) $(PLATFORM:%=build/platform/%.o) build/main.o

.PHONY: all run test clean FORCE
all: build/jsos.iso

build/js/main.js: $(wildcard src/*.ts) tsconfig.json
	node_modules/.bin/tsc -p .

# Cargo knows when jsosc is out of date.
$(JSOSC): FORCE
	$(BUILD_JSOSC)

# jsosc compiles a single module, so esbuild bundles the imported packages in.
# `platform=neutral`: no Node built-ins, which the kernel doesn't have.
build/bundle.js: build/js/main.js package-lock.json
	node_modules/.bin/esbuild $< --bundle --format=esm --platform=neutral \
		--external:jsos:intrinsics --log-level=warning --outfile=$@

build/main.ll: build/bundle.js $(JSOSC)
	$(JSOSC) $< -o $@

build/main.o: build/main.ll
	$(CLANG) $(CFLAGS) -c $< -o $@

build/runtime/%.o: ../runtime/src/%.c $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

build/platform/%.o: platform/%.c platform/limine.h $(wildcard ../runtime/src/*.h)
	@mkdir -p $(@D)
	$(CLANG) $(CFLAGS) -c $< -o $@

build/jsos.elf: $(OBJS) linker.ld
	$(LINKER) $(LDFLAGS) $(OBJS) -o $@

build/jsos.iso: build/jsos.elf limine.conf
	rm -rf build/iso
	mkdir -p build/iso/boot/limine build/iso/EFI/BOOT
	cp build/jsos.elf build/iso/boot/
	cp limine.conf $(LIMINE_DIR)/limine-bios.sys $(LIMINE_DIR)/limine-bios-cd.bin \
		$(LIMINE_DIR)/limine-uefi-cd.bin build/iso/boot/limine/
	cp $(LIMINE_DIR)/BOOTX64.EFI build/iso/EFI/BOOT/
	xorriso -as mkisofs -quiet -R -r -J -b boot/limine/limine-bios-cd.bin \
		-no-emul-boot -boot-load-size 4 -boot-info-table -hfsplus \
		-apm-block-size 2048 --efi-boot boot/limine/limine-uefi-cd.bin \
		-efi-boot-part --efi-boot-image --protective-msdos-label \
		build/iso -o $@
	limine bios-install $@ 2>/dev/null

run: build/jsos.iso
	$(QEMU) -serial stdio

# isa-debug-exit makes QEMU exit with 1 when jsos_main returns, 3 on a trap.
test: build/jsos.iso
	timeout 60 $(QEMU) -display none -serial file:build/serial.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat build/serial.txt; exit 1; }
	diff -u test.expected build/serial.txt

clean:
	rm -rf build
