# Compiles and links the kernels: the kernel (bin-$(ARCH)/jsos), a kernel of
# each test case of ../tests/cases (bin-$(ARCH)/cases/NAME), and the POSIX
# test kernel of ../tests/posix (bin-$(ARCH)/posix/). The top-level
# GNUmakefile makes the disk images Limine boots them from, and boots them.
#
# The kernel: TypeScript --tsc--> JS --esbuild--> the kernel's modules and the
# npm packages they import, a JS file each --jsosc--> LLVM IR each --Clang,
# ThinLTO--> one object, linked with the C (the runtime, ../runtime/src, and
# the platform layer, platform/) into an ELF Limine boots.
#
#   make           the kernel, bin-$(ARCH)/jsos (its debug information in
#                  bin-$(ARCH)/jsos.debug, which it names)
#   make image     aarch64, loongarch64, riscv64: bin-$(ARCH)/Image, for the
#                  Linux boot protocol (a bootloader, or QEMU's -kernel, loads
#                  it and jumps to its start)
#   make cases     a kernel of each ../tests/cases/*.js, which imports only
#                  jsos:intrinsics (no tsc or esbuild)
#   make posix     ../tests/posix's kernel, with its programs in it:
#                  bin-x86_64/posix/jsos, elsewhere bin-$(ARCH)/posix/Image
#   make install   the kernel as $(DESTDIR)$(PREFIX)/share/jsos/jsos-$(ARCH)
#
# riscv64 doesn't build yet (the platform layer's #errors say what it needs).
#
# Needs Clang, LLD and LLVM's binary utilities, node and `npm install` here
# (tsc, esbuild), cargo (jsosc), and what ./get-deps fetches.

# Nuke built-in rules.
.SUFFIXES:

# Delete the target of a failed recipe.
.DELETE_ON_ERROR:

# GNU make before 3.81 takes this for an undefined variable.
ifeq ($(or yes),)
    $(error GNU make 3.81 or later is required)
endif

# This is the name that our final executable will have.
override OUTPUT := jsos

# Target architecture to build for. Default to x86_64.
ARCH := x86_64

# Install prefix; /usr/local is a good, standard default pick.
PREFIX := /usr/local

# Check if the architecture is supported, unless only running distclean,
# which does not use it.
ifneq ($(filter-out distclean,$(or $(value MAKECMDGOALS),all)),)
    ifeq ($(filter $(ARCH),aarch64 loongarch64 riscv64 x86_64),)
        $(error Architecture $(ARCH) not supported)
    endif
endif

# User controllable toolchain and toolchain prefix. Only Clang compiles the
# LLVM IR that jsosc writes, so the default is LLVM's.
TOOLCHAIN := llvm
TOOLCHAIN_PREFIX :=
ifneq ($(TOOLCHAIN),)
    ifeq ($(TOOLCHAIN_PREFIX),)
        TOOLCHAIN_PREFIX := $(TOOLCHAIN)-
    endif
endif

# User controllable C compiler command.
ifneq ($(TOOLCHAIN_PREFIX),)
    CC := $(TOOLCHAIN_PREFIX)gcc
else
    CC := cc
endif

# User controllable linker command, which links the modules together with
# ThinLTO, and binary utilities commands.
LD := $(TOOLCHAIN_PREFIX)ld
OBJCOPY := $(TOOLCHAIN_PREFIX)objcopy
NM := $(TOOLCHAIN_PREFIX)nm
READELF := $(TOOLCHAIN_PREFIX)readelf

# Defaults overrides for variables if using "llvm" as toolchain.
ifeq ($(TOOLCHAIN),llvm)
    CC := clang
    LD := ld.lld
endif

# User controllable C flags.
CFLAGS := -g -O2 -pipe

# User controllable C preprocessor flags. We set none by default.
CPPFLAGS :=

# User controllable linker flags. We set none by default.
LDFLAGS :=

# User controllable jsosc, and the command that builds it (cargo knows when
# it is out of date). `cargo test` (compiler/tests/all/main.rs) gives its own,
# and a command that does nothing.
JSOSC := ../compiler/target/debug/jsosc
BUILD_JSOSC := cargo build --quiet --manifest-path ../compiler/Cargo.toml

# User controllable jsosc flag for debug information for the JavaScript too
# (compiler/src/debug.rs): each function named as in the source
# (`Mixer.fill`) and its lines, the TypeScript's through the modules' source
# maps (tools/modules.mjs), for kprof, objdump -S and llvm-symbolizer, in
# jsos.debug. Empty for none.
JSOSC_DEBUG := -g

# User controllable directory of a Windows installation's fonts: Segoe UI,
# the modern look's font, is Microsoft's, and stays out of git. Without one
# the files are empty and src/font draws DejaVu Sans instead.
WINFONTS := /mnt/c/Windows/Fonts

# The goals other than cleaning and uninstalling, which need neither the
# dependencies nor a toolchain.
override BUILD_GOALS := $(filter-out clean distclean uninstall,$(or $(value MAKECMDGOALS),all))

# The goals that need the kernel proper, and so its modules (below), which
# are made before anything else whenever they're needed.
override KERNEL_GOALS := $(filter-out cases posix,$(BUILD_GOALS))

# The commands the build runs on what it links besides the compiler: the
# check of the code that runs with the MMU off (tools/check-mmu-off.sh) is
# aarch64's and loongarch64's.
override TOOLS := LD OBJCOPY
ifneq ($(filter aarch64 loongarch64,$(ARCH)),)
    override TOOLS += NM READELF
endif

# Ensure the dependencies have been obtained, and set up the toolchain
# helper, which makes Clang target the architecture.
ifneq ($(BUILD_GOALS),)
    ifeq ($(wildcard .deps-obtained),)
        $(error Please run the ./get-deps script first)
    endif
    override TCH_ARCH := $(ARCH)
    override TCH_CLANG_TARGET := $(ARCH)-unknown-none-elf
    # The oldest versions that the build works with: jsosc's IR has the
    # memory() attribute, which LLVM 16 introduced, and LLD links it.
    override TCH_MIN_CLANG := 16
    override TCH_MIN_LLD := 16
    override TCH_TOOLS := $(TOOLS)
    $(foreach t,$(TOOLS),$(eval override TCH_MIN_LLVM_$(t) := 16))
    override TCH_CROSS_HINT := use TOOLCHAIN=llvm
    include gmake-toolchain-helper/init.mk
    # Only Clang compiles LLVM IR, and only LLD links it with ThinLTO.
    ifneq ($(TCH_CC_IS_CLANG),1)
        $(error The compiler $(CC) is not Clang, which compiles the LLVM IR jsosc writes: use TOOLCHAIN=llvm)
    endif
    ifeq ($(findstring LLD,$(shell LC_ALL=C $(LD) --version 2>/dev/null </dev/null | head -n 1)),)
        $(error The linker $(LD) is not LLD, which links the modules with ThinLTO: use TOOLCHAIN=llvm)
    endif
endif

# Internal C flags that should not be changed by the user. Frame pointers
# everywhere (jsosc's code has them too): make perf's profiler walks them.
override CFLAGS += \
    -Wall \
    -Wextra \
    -std=gnu11 \
    -ffreestanding \
    -fno-builtin \
    -fno-exceptions \
    -fno-asynchronous-unwind-tables \
    -fno-unwind-tables \
    -fno-common \
    -fno-strict-aliasing \
    -fno-stack-protector \
    -fno-stack-check \
    -fno-PIC \
    -ffunction-sections \
    -fdata-sections \
    -fno-math-errno \
    -fno-omit-frame-pointer

# Internal C preprocessor flags that should not be changed by the user.
override CPPFLAGS := \
    -nostdinc \
    -I platform \
    -I limine-protocol/include \
    -isystem freestanding-c-hdrs/include \
    $(CPPFLAGS) \
    -MD \
    -MP

# Always ask for a build ID, naming its style, as compilers and linkers
# differ on both. Comes before LDFLAGS, which can override it.
override LDFLAGS := \
    -Wl,--build-id=sha1 \
    $(LDFLAGS)

# Internal linker flags that should not be changed by the user. Each
# function and object is in a section of its own (each embedded file too:
# platform/fontdata.c, images.c, sounds.c, wad.c), and what nothing refers to
# is left out: a test case's kernel then has no fonts, images or sounds it
# doesn't use. (ThinLTO's code comes in sections of their own anyway.) The
# linker script is each link's own (below).
override LDFLAGS += \
    -nostdlib \
    -static \
    -Wl,-z,max-page-size=0x1000 \
    -Wl,-z,noexecstack \
    -Wl,--gc-sections

# Architecture specific internal flags, and the macro that compilers define
# for the architecture, which the toolchain helper checks for, with those of
# the flags that pick it. THINLTO_ARCH gives ThinLTO's code generation, which
# sees none of the compiler's flags, the CPU and the code model (jsosc's
# functions carry noredzone and the frame pointer themselves), and
# POSIX_CFLAGS is what tests/posix's programs are built for.
ifeq ($(ARCH),x86_64)
    # The kernel is linked in the top 2 GiB (Limine's higher half): the
    # kernel code model. No red zone: interrupts land on the kernel's stack.
    # x86-64's baseline: programs have every extension the CPU has
    # (x86_64/fpu.c).
    override CFLAGS += \
        -m64 \
        -march=x86-64 \
        -mno-red-zone \
        -mcmodel=kernel
    override LDFLAGS += \
        -Wl,-m,elf_x86_64
    override TCH_TARGET_MACRO := __x86_64__
    override TCH_TARGET_FLAGS := -m64
    override THINLTO_ARCH := -mllvm -mcpu=x86-64 -mllvm -code-model=kernel
    override POSIX_CFLAGS := -march=x86-64
endif
ifeq ($(ARCH),aarch64)
    # The small code model is PC-relative (±4 GiB), so it works in the higher
    # half too; AAPCS64 has no red zone.
    override CFLAGS += \
        -mcpu=generic \
        -march=armv8-a \
        -mlittle-endian \
        -mcmodel=small
    override LDFLAGS += \
        -Wl,-m,aarch64elf
    override TCH_TARGET_MACRO := __aarch64__
    override THINLTO_ARCH := -mllvm -mcpu=generic
    override POSIX_CFLAGS := -march=armv8-a
endif
ifeq ($(ARCH),riscv64)
    # Compilers reject this instruction set with control flow protection on.
    override CFLAGS += \
        $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-fcf-protection=none)
    override TCH_TARGET_FLAGS := -mabi=lp64d -march=rv64gc
    # medany: PC-relative within ±2 GiB, wherever the kernel is.
    override CFLAGS += \
        $(TCH_TARGET_FLAGS) \
        -mcmodel=medany
    override LDFLAGS += \
        -Wl,-m,elf64lriscv
    override TCH_TARGET_MACRO := __riscv_xlen=64
    override THINLTO_ARCH := -mllvm -mattr=+m,+a,+f,+d,+c
endif
ifeq ($(ARCH),loongarch64)
    # LA64 with double-precision FP and no vector extensions (LSX, LASX).
    override CFLAGS += \
        -mabi=lp64d \
        -march=loongarch64
    override LDFLAGS += \
        -Wl,-m,elf64loongarch
    override TCH_TARGET_MACRO := __loongarch_grlen=64
    override THINLTO_ARCH := -mllvm -mattr=+64bit,+f,+d,+ual,-lsx,-lasx
endif

# Check the toolchain with the internal flags, which also makes Clang link
# with LLD unless LDFLAGS picks another linker.
ifneq ($(BUILD_GOALS),)
    include gmake-toolchain-helper/check.mk
endif

# Flags that depend on the toolchain. When nothing is to be built, the
# helper is not included: its macros expand to nothing, and TCH_CC_IS_CLANG
# and TCH_CC_LTO are empty.
override CFLAGS += \
    $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-fno-stack-clash-protection)

# Architecture specific flags that depend on the toolchain.
ifeq ($(ARCH),x86_64)
    override CFLAGS += \
        $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-fcf-protection=none)
endif
ifeq ($(ARCH),aarch64)
    override CFLAGS += \
        $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mbranch-protection=none)
    # Only the linker can work around Cortex-A53 erratum 843419.
    override LDFLAGS += \
        -Wl,--fix-cortex-a53-843419
endif
ifeq ($(ARCH),riscv64)
    # Many cores trap unaligned accesses for the firmware to emulate.
    # Compilers without the flag never make them.
    override CFLAGS += \
        $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mstrict-align)
    # Keep linker relaxation away from gp, which nothing sets up. Linkers
    # without the flag only use gp if the script defines __global_pointer$.
    override LDFLAGS += \
        $(call TCH_LINKER_HAS_FLAG,--no-relax-gp)
endif
ifeq ($(ARCH),loongarch64)
    # Do not go through the GOT for external symbols: its addresses are the
    # link's, and entry.S's mmu.c runs before paging, where QEMU loaded the
    # Image. Clang had its flag before the architecture existed.
    override CFLAGS += \
        -fdirect-access-external-data
    # Clang called this code model "small" before the ISA's own name. It is
    # PC-relative (±2 GiB), so it works in the higher half too.
    override CFLAGS += \
        $(or $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mcmodel=normal,-mcode-model),$(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mcmodel=small,-mcode-model))
endif

# Some compilers link static PIEs even when asked for -static, so pass
# them -no-pie when linking if they support it, and tell the linker as
# well, as the compiler does not always pass this on.
override LDFLAGS += \
    $(call TCH_DRIVER_HAS_LINK_FLAG,-no-pie)
override LDFLAGS += \
    $(call TCH_LINKER_HAS_FLAG,-no-pie)

# Check that the linker links correctly, now that the flags are final.
ifneq ($(BUILD_GOALS),)
    include gmake-toolchain-helper/link.mk
endif

# ThinLTO's flags for the link of the modules (below): their code is
# generated in parallel into one object, with functions imported across
# modules for inlining (an import limit of 1000 instructions: with the
# default 100, `make perf`'s session took 5% longer). Its cache keeps the
# code of modules that didn't change, 1 GiB of it at most (a few builds'
# worth), the oldest going first; it's pruned on every link.
override THINLTO_FLAGS := \
    $(THINLTO_ARCH) \
    -mllvm -import-instr-limit=1000 \
    --thinlto-cache-dir=obj-$(ARCH)/thinlto-cache \
    --thinlto-cache-policy=cache_size_bytes=1g:prune_interval=0s

# The runtime, which every kernel has.
override RUNTIME := ops jsstring object function builtins map exception symbol math regexp iterator number numparse jsmath global \
    typedarray json promise async generator asyncgen gc tls bigint date random encoding
override CFILES := $(patsubst %,../runtime/src/%.c,$(RUNTIME))

# The platform layer: what any architecture builds, and platform/ARCH/'s own
# part (arch.h, cpu.h): on aarch64 its exceptions, MMU and the devices the
# platform's C drives itself (the GIC, the RTC), found in the device tree, as
# the console's UART and fw_cfg are (PLATFORM_FDT, generic C); loongarch64's
# the same, with the EIOINTC instead of the GIC. ENTRY is aarch64's and
# loongarch64's entries, which the kernel for Limine shares (EL2's setup and
# page tables; the boot area) with the Image, whose header IMAGE is.
override PLATFORM := boot bootinfo limine_boot fdt fdt_memmap libc fb font machine hw user agent workers wad images sounds
override PLATFORM_FDT := serial uart_8250 uart_pl011 fw_cfg
override ASFILES :=
override ENTRY :=
ifeq ($(ARCH),x86_64)
    override PLATFORM += $(addprefix x86_64/,boot fpu irq hw machine user)
    override ASFILES := platform/x86_64/user_entry.S
endif
ifeq ($(ARCH),aarch64)
    override PLATFORM += $(PLATFORM_FDT) $(addprefix aarch64/,exceptions hw machine mmu limine user gic gicv2 gicv3 rtc)
    override ASFILES := $(addprefix platform/aarch64/,vectors.S user_entry.S)
    override ENTRY := platform/aarch64/entry.S platform/aarch64/linux_boot.c platform/aarch64/qcom_fb.c
endif
ifeq ($(ARCH),loongarch64)
    override PLATFORM += $(PLATFORM_FDT) $(addprefix loongarch64/,exceptions hw machine mmu limine user eiointc)
    override ASFILES := platform/loongarch64/vectors.S
    override ENTRY := platform/loongarch64/entry.S platform/loongarch64/linux_boot.c
endif
override CFILES += $(patsubst %,platform/%.c,$(PLATFORM))
override IMAGE := platform/$(ARCH)/image.S

# The compiler's runtime, which the compiler may emit calls to.
override CFILES += freestanding-lgrt/src/freestanding-lgrt.c

# Object files, named after their sources, the runtime's by its path from
# the repository's root, as the rest are from here.
override obj = $(addprefix obj-$(ARCH)/,$(patsubst ../%,%,$(addsuffix .o,$(1))))
override RUNTIME_OBJ := $(call obj,$(CFILES) $(ASFILES))
override ENTRY_OBJ := $(call obj,$(ENTRY))
override IMAGE_OBJ := $(call obj,$(IMAGE)) $(ENTRY_OBJ)

# The kernel proper: the runtime, the fonts' data (platform/fontdata.c) and
# the panic screen's glyphs (panicfont.c, below), which test cases' kernels
# don't draw, and the compiled TypeScript.
override OBJ := $(RUNTIME_OBJ) $(call obj,platform/fontdata.c) obj-$(ARCH)/panicfont.c.o obj-$(ARCH)/main.o
override HEADER_DEPS := $(patsubst %.o,%.d,$(filter %.c.o %.S.o,$(OBJ) $(IMAGE_OBJ)))

# The linker scripts: ARCH.lds for Limine, image.lds for the Image, which lay
# out the same sections (sections.lds); aarch64's and loongarch64's two
# share their boot area (boot-area.lds).
override LDS := $(addprefix linker-scripts/,$(ARCH).lds image.lds sections.lds boot-area.lds)

# The test cases.
override CASES := $(patsubst ../tests/cases/%.js,%,$(wildcard ../tests/cases/*.js))

# Default target. This must come first, before header dependencies.
.PHONY: all
all: bin-$(ARCH)/$(OUTPUT)

# Include header dependencies.
-include $(HEADER_DEPS)

# Each kind of file depends on records of the variables it is built with,
# named after them, which the toolchain helper remakes when they change.
override TCH_RECORDS := $(addprefix obj-$(ARCH)/,CC CFLAGS CPPFLAGS LDFLAGS OBJ JSOSC_DEBUG $(TOOLS))
ifneq ($(BUILD_GOALS),)
    include gmake-toolchain-helper/records.mk
endif

# Keep the intermediate files of the pattern rules (.ll, .ll.o, ...).
.SECONDARY:

.PHONY: FORCE
FORCE:

# This repository's own npm packages (../packages/), which package.json has
# by file: (node_modules links to them), each built into its dist/ with the
# kernel's tsc, as npm would have it published.
override PACKAGES_BUILT := ../packages/acpi.js/dist/index.js
../packages/acpi.js/dist/index.js: $(shell find ../packages/acpi.js/src -name '*.ts') ../packages/acpi.js/tsconfig.json
	node_modules/.bin/tsc -p ../packages/acpi.js

# What tsc makes of src/. From scratch: a deleted source's old .js would
# otherwise stay and still be bundled (apps/minesweeper.js shadowed
# apps/minesweeper/index.js).
override JS := obj-$(ARCH)/js
$(JS)/main.js: $(shell find src -name '*.ts' -o -name '*.tsx') tsconfig.json $(PACKAGES_BUILT)
	rm -rf $(JS)
	node_modules/.bin/tsc -p . --outDir $(JS)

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
# `--alias:@=./$(JS)`: the kernel's "@/x" imports (tsconfig.json's paths,
# which tsc leaves as they are) are of what tsc made of src/x.
override ESBUILD := node_modules/.bin/esbuild $(JS)/main.js --bundle --format=esm --platform=neutral --preserve-symlinks \
    --alias:@=./$(JS) --external:jsos:intrinsics --inject:$(JS)/globals.js --define:__JSOS_ARCH__='"$(ARCH)"' \
    --define:process.env.NODE_ENV='"production"' --main-fields=module,main --log-level=warning

obj-$(ARCH)/meta.json: $(JS)/main.js package-lock.json
	$(ESBUILD) --define:__JSOS_PACKAGES__=null --metafile=$@ --outfile=obj-$(ARCH)/bundle-probe.js

obj-$(ARCH)/packages.json: obj-$(ARCH)/meta.json tools/packages.mjs package-lock.json
	node tools/packages.mjs $< > $@

# The kernel's modules, compiled one at a time (make -j runs them in
# parallel, and an edit recompiles only the modules whose code changed):
# tools/modules.mjs cuts the bundle into obj-$(ARCH)/mods/ID.js, one per
# module (an import cycle's modules share one), and lists them in
# obj-$(ARCH)/mods.mk; jsosc compiles each to IR (`--module-id`; main is the
# `--entry`), Clang each to ThinLTO bitcode, and the linker's ThinLTO
# optimizes and generates code for them into main.o (THINLTO_FLAGS).
#
# Rewritten whenever the bundle's inputs change; mods.mk only when the list
# of modules does (and each ID.js only when its code does).
obj-$(ARCH)/mods.mk: $(JS)/main.js package-lock.json obj-$(ARCH)/packages.json tools/modules.mjs
	mkdir -p obj-$(ARCH)/mods
	node tools/modules.mjs obj-$(ARCH)/mods $(ARCH) obj-$(ARCH)/packages.json $(JS)
	touch $@
ifneq ($(KERNEL_GOALS),)
-include obj-$(ARCH)/mods.mk
endif
override MOD_OBJ := $(MODULES:%=obj-$(ARCH)/mods/%.ll.o)

obj-$(ARCH)/mods/%.js: obj-$(ARCH)/mods.mk ;
obj-$(ARCH)/mods/%.js.map: obj-$(ARCH)/mods.mk ;

# Calls to another module's functions are direct where its interface says
# they can be (compiler/src/interface.rs): jsosc writes each module's
# interface to ID.jsi, only when it changes, and a depfile making the
# module's IR depend on the interfaces of the modules it imports, so
# editing a function's body recompiles only its own module.
# jsosc inlines its fast paths in loops, and throughout the functions hot.txt
# names (the ones the top level's make perf's session spends its time in:
# make hot); the rest of the code calls them, so that what runs once stays
# small.
obj-$(ARCH)/mods/%.ll: obj-$(ARCH)/mods/%.js obj-$(ARCH)/mods/%.js.map $(JSOSC) hot.txt GNUmakefile obj-$(ARCH)/JSOSC_DEBUG
	$(JSOSC) --arch $(ARCH) $(JSOSC_DEBUG) --hot hot.txt --module-id $* $(if $(filter main,$*),--entry) \
		--interface $(@:.ll=.jsi) -MF $(@:.ll=.d) $< -o $@

obj-$(ARCH)/mods/%.jsi: obj-$(ARCH)/mods/%.ll ;
# (Before its module is compiled, a depfile is just missing: not something
# to make through the implicit rules, which mods/%.js would match.)
obj-$(ARCH)/mods/%.d: ;
-include $(MODULES:%=obj-$(ARCH)/mods/%.d)

obj-$(ARCH)/mods/%.ll.o: obj-$(ARCH)/mods/%.ll GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS
	$(CC) $(CFLAGS) -Wno-override-module -flto=thin -c -x ir $< -o $@

# The modules' link, by the linker itself rather than through the compiler,
# as the flags of the final link (the linker script, --gc-sections, -static,
# the build ID) do not apply to a relocatable one, and ThinLTO's options are
# the linker's.
obj-$(ARCH)/main.o: $(MOD_OBJ) obj-$(ARCH)/mods.mk GNUmakefile obj-$(ARCH)/LD
	$(LD) -r $(THINLTO_FLAGS) $(MOD_OBJ) -o $@

# The panic screen's glyphs, rendered by src/font (tools/panicfont.mjs).
obj-$(ARCH)/panicfont.c: tools/panicfont.mjs tools/fontmodules.mjs platform/fonts.h $(wildcard src/font/*.ts fonts/*.ttf) package-lock.json
	mkdir -p "$(dir $@)"
	node tools/panicfont.mjs $@

obj-$(ARCH)/panicfont.c.o: obj-$(ARCH)/panicfont.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	$(CC) $(CFLAGS) $(CPPFLAGS) -c $< -o $@

# Segoe UI, copied from WINFONTS when it's there.
override SEGOE_FILES := $(patsubst %,fonts/windows/%.ttf,segoeui seguisb segoeuii seguisbi)
fonts/windows/%.ttf: FORCE
	@mkdir -p "$(dir $@)"
	@if [ -f "$(WINFONTS)/$*.ttf" ]; then cmp -s "$(WINFONTS)/$*.ttf" $@ || cp "$(WINFONTS)/$*.ttf" $@; \
	elif [ ! -f $@ ]; then echo "$(WINFONTS)/$*.ttf not found: the modern look uses DejaVu Sans"; : > $@; fi

# What the platform layer embeds (.incbin), which header dependencies leave out.
obj-$(ARCH)/platform/fontdata.c.o: $(wildcard fonts/*.ttf) $(SEGOE_FILES)
obj-$(ARCH)/platform/fb.c.o: $(wildcard icons/*.ico)
obj-$(ARCH)/platform/images.c.o: $(wildcard images/* images/ie/*)
obj-$(ARCH)/platform/sounds.c.o: $(wildcard sounds/*.wav)
obj-$(ARCH)/platform/wad.c.o: $(wildcard wads/*.wad)

# The compiler may emit calls to the memory functions and the compiler
# runtime that LTO does not account for, so never build those with LTO.
obj-$(ARCH)/platform/libc.c.o obj-$(ARCH)/freestanding-lgrt/src/freestanding-lgrt.c.o: override CFLAGS += -fno-lto

# Interrupt entry may land anywhere in compiled TypeScript, which keeps
# doubles in FP/SIMD registers the entry doesn't save: the C it runs mustn't
# touch them. (loongarch64's entry saves them: there's no such flag for its
# LP64D ABI.)
ifneq ($(ARCH),loongarch64)
obj-$(ARCH)/platform/x86_64/irq.c.o obj-$(ARCH)/platform/x86_64/user.c.o obj-$(ARCH)/platform/aarch64/exceptions.c.o \
obj-$(ARCH)/platform/aarch64/user.c.o obj-$(ARCH)/platform/agent.c.o: override CFLAGS += -mgeneral-regs-only
endif

# Compilation rules for the runtime's *.c files.
obj-$(ARCH)/runtime/%.c.o: ../runtime/%.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(CPPFLAGS) -c $< -o $@

# Compilation rules for *.c files.
obj-$(ARCH)/%.c.o: %.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(CPPFLAGS) -c $< -o $@

# Compilation rules for *.S files.
obj-$(ARCH)/%.S.o: %.S GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(CPPFLAGS) -c $< -o $@

# Code that runs where the bootloader put the Image, with the MMU off
# (aarch64: entry.S, mmu.c; loongarch64: mmu.c, before paging is on):
# tools/check-mmu-off.sh checks that it only refers to things PC-relatively
# (no load address in it) and calls nothing outside it. aarch64's with
# -mstrict-align, because with the MMU off memory is Device memory, where
# unaligned accesses fault. $(call mmu_off,FLAGS,SYMBOLS,SECTIONS) compiles
# and checks one.
define mmu_off
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(1) $(CPPFLAGS) -MF $(@:.o=.d) -MT $@ -c $< -o $@.tmp
	sh tools/check-mmu-off.sh $(READELF) $(NM) $@.tmp "$(2)" $(3)
	mv $@.tmp $@
endef
ifeq ($(ARCH),aarch64)
obj-$(ARCH)/platform/aarch64/entry.S.o: platform/aarch64/entry.S tools/check-mmu-off.sh GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS obj-$(ARCH)/NM obj-$(ARCH)/READELF
	$(call mmu_off,,-,.text.boot)
obj-$(ARCH)/platform/aarch64/mmu.c.o: platform/aarch64/mmu.c tools/check-mmu-off.sh GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS obj-$(ARCH)/NM obj-$(ARCH)/READELF
	$(call mmu_off,-mstrict-align -mgeneral-regs-only,__boot_tables __boot_tables_end __image_start __rodata_start __data_start __boot_end jsos_idmap_start jsos_idmap_end kernel_stack)
endif
ifeq ($(ARCH),loongarch64)
obj-$(ARCH)/platform/loongarch64/mmu.c.o: platform/loongarch64/mmu.c tools/check-mmu-off.sh GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS obj-$(ARCH)/NM obj-$(ARCH)/READELF
	$(call mmu_off,,__image_start __text_start __rodata_start __data_start __boot_end __boot_tables __boot_tables_end jsos_tlb_refill jsos_machine_error)
endif

# $(call link,SCRIPT,OBJECTS): links $@, the kernel that's booted, with
# linker-scripts/SCRIPT, without its debug information, which goes to
# $@.debug (its symbols and DWARF, none of its code or data): $@ only says
# where that is (.gnu_debuglink), and gdb, llvm-symbolizer, llvm-addr2line
# and objdump -l/-S find it there. So nothing is kept twice.
define link
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(LDFLAGS) -Wl,-T,linker-scripts/$(1) $(2) -o $@.full
	$(OBJCOPY) --only-keep-debug $@.full $@.debug
	$(OBJCOPY) --strip-debug --add-gnu-debuglink=$@.debug $@.full $@
	rm $@.full
endef

# What every link depends on besides its objects.
override LINK_DEPS := $(LDS) GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/LDFLAGS obj-$(ARCH)/OBJ obj-$(ARCH)/OBJCOPY

# Link rules for the final executable.
bin-$(ARCH)/$(OUTPUT): $(OBJ) $(ENTRY_OBJ) $(LINK_DEPS)
	$(call link,$(ARCH).lds,$(ENTRY_OBJ) $(OBJ))

# The Linux boot protocol's Image (aarch64, loongarch64, riscv64): the kernel
# as a flat file, starting with the header the protocol defines
# (platform/ARCH/image.S), which branches to (loongarch64: says where)
# jsos_linux_entry: with the MMU off and the device tree's address in a
# register (aarch64: platform/aarch64/entry.S; loongarch64: an EFI system
# table's, platform/loongarch64/entry.S; riscv64: the port's to write,
# TODO.md).
.PHONY: image
ifeq ($(ARCH),x86_64)
image:
	@echo "make image: the Linux boot protocol's Image is aarch64's, loongarch64's and riscv64's (ARCH=aarch64)"; exit 1
else
image: bin-$(ARCH)/Image

bin-$(ARCH)/$(OUTPUT)-image: $(OBJ) $(IMAGE_OBJ) $(LINK_DEPS)
	$(call link,image.lds,$(IMAGE_OBJ) $(OBJ))

bin-$(ARCH)/Image: bin-$(ARCH)/$(OUTPUT)-image GNUmakefile obj-$(ARCH)/OBJCOPY
	$(OBJCOPY) -O binary $< $@
endif

# Test cases: each is a whole program importing only jsos:intrinsics, so it
# skips tsc and esbuild.
.PHONY: cases
cases: $(CASES:%=bin-$(ARCH)/cases/%)

obj-$(ARCH)/cases/%.ll: ../tests/cases/%.js $(JSOSC) GNUmakefile
	mkdir -p "$(dir $@)"
	$(JSOSC) --arch $(ARCH) $< -o $@

obj-$(ARCH)/cases/%.ll.o: obj-$(ARCH)/cases/%.ll GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS
	$(CC) $(CFLAGS) -Wno-override-module -c -x ir $< -o $@

$(CASES:%=bin-$(ARCH)/cases/%): bin-$(ARCH)/cases/%: obj-$(ARCH)/cases/%.ll.o $(RUNTIME_OBJ) $(ENTRY_OBJ) $(LINK_DEPS)
	$(call link,$(ARCH).lds,$(ENTRY_OBJ) $(RUNTIME_OBJ) $<)

# tests/posix: its programs, for programs' half of the CPU, and main.ts,
# which has them in it.
override POSIX_PROGRAMS := $(patsubst ../tests/posix/programs/%.c,%,$(wildcard ../tests/posix/programs/*.c))
obj-$(ARCH)/posix/%.bin: ../tests/posix/programs/%.c ../tests/posix/sys.h $(wildcard ../ports/abi/tsos/*.h ../ports/abi/sys/*.h) GNUmakefile obj-$(ARCH)/CC
	mkdir -p "$(dir $@)"
	$(CC) $(POSIX_CFLAGS) -O2 -ffreestanding -fno-stack-protector -fno-pic -nostdlib -static -fuse-ld=lld \
		-Wall -Wno-unused-function -o $@ $<

obj-$(ARCH)/posix/programs.ts: $(POSIX_PROGRAMS:%=obj-$(ARCH)/posix/%.bin)
	{ $(foreach p,$(POSIX_PROGRAMS),echo 'import $(p) from "./$(p).bin";';) echo 'export const programs: Record<string, Uint8Array> = { $(POSIX_PROGRAMS:%=%,) };'; } > $@

obj-$(ARCH)/posix/main.js: obj-$(ARCH)/posix/programs.ts $(wildcard ../tests/posix/*.ts) $(shell find src -name '*.ts') package-lock.json
	node_modules/.bin/esbuild ../tests/posix/main.ts --bundle --format=esm --platform=neutral --external:jsos:intrinsics --target=es2022 \
		--loader:.bin=binary --alias:programs=./obj-$(ARCH)/posix/programs.ts --define:__JSOS_ARCH__='"$(ARCH)"' \
		--main-fields=module,main --log-level=warning --outfile=$@

obj-$(ARCH)/posix/main.ll: obj-$(ARCH)/posix/main.js $(JSOSC) GNUmakefile
	$(JSOSC) --arch $(ARCH) $< -o $@

obj-$(ARCH)/posix/main.ll.o: obj-$(ARCH)/posix/main.ll GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS
	$(CC) $(CFLAGS) -Wno-override-module -c -x ir $< -o $@

# On x86-64 a kernel for Limine; elsewhere an Image, which QEMU boots itself.
.PHONY: posix
ifeq ($(ARCH),x86_64)
posix: bin-$(ARCH)/posix/$(OUTPUT)

bin-$(ARCH)/posix/$(OUTPUT): obj-$(ARCH)/posix/main.ll.o $(RUNTIME_OBJ) $(ENTRY_OBJ) $(LINK_DEPS)
	$(call link,$(ARCH).lds,$(ENTRY_OBJ) $(RUNTIME_OBJ) $<)
else
posix: bin-$(ARCH)/posix/Image

bin-$(ARCH)/posix/$(OUTPUT)-image: obj-$(ARCH)/posix/main.ll.o $(RUNTIME_OBJ) $(IMAGE_OBJ) $(LINK_DEPS)
	$(call link,image.lds,$(IMAGE_OBJ) $(RUNTIME_OBJ) $<)

bin-$(ARCH)/posix/Image: bin-$(ARCH)/posix/$(OUTPUT)-image GNUmakefile obj-$(ARCH)/OBJCOPY
	$(OBJCOPY) -O binary $< $@
endif

# Remove object files and the final executables.
.PHONY: clean
clean:
	rm -rf bin-$(ARCH) obj-$(ARCH)

# Remove everything built and generated including downloaded dependencies.
.PHONY: distclean
distclean:
	rm -rf bin-* obj-* .deps-obtained .cache compile_commands.json freestanding-c-hdrs freestanding-lgrt gmake-toolchain-helper limine-protocol \
		../packages/acpi.js/dist

# Install the final built executable to its final on-root location. Not
# install(1), which takes other arguments on illumos and Solaris.
.PHONY: install
install: all
	mkdir -p "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)"
	cp bin-$(ARCH)/$(OUTPUT) "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"
	chmod 644 "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"

# Try to undo whatever the "install" target did.
.PHONY: uninstall
uninstall:
	rm -f "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"
	rmdir "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)" 2>/dev/null || :
