# Compiles and links the kernel (bin-$(ARCH)/jsos), and through
# tests/GNUmakefile the test kernels, made of its runtime and platform layer,
# and the host's tests of its code. The top-level GNUmakefile makes the disk
# images Limine boots the kernels from, and boots them.
#
# The kernel: TypeScript --tsc--> JS --esbuild--> the kernel's modules and the
# npm packages they import, a JS file each --jsc--> C each, compiled as the
# rest of the kernel's C is (the runtime, runtime/src, and the platform
# layer, platform/), and linked with it into an ELF Limine boots.
#
#   make           the kernel, bin-$(ARCH)/jsos (its debug information in
#                  bin-$(ARCH)/jsos.debug, which it names)
#                  and on x86_64 the drivers libraries.json lists, which the
#                  kernel loads while it runs, in bin-$(ARCH)/drivers/:
#                  NAME.sys (its debug information in NAME.sys.debug), and
#                  NAME.inf, which says what it is and what devices it's for;
#                  and the parts of the kernel that are DLLs, which it loads
#                  from /System32, in bin-$(ARCH)/System32/ (NAME.dll, and
#                  NAME.dll.debug)
#   make image     aarch64, loongarch64, riscv64: bin-$(ARCH)/Image, for the
#                  Linux boot protocol (a bootloader, or QEMU's -kernel, loads
#                  it and jumps to its start)
#   make cases     a kernel of each ../tests/cases/*.js, which imports only
#                  jsos:intrinsics (no tsc or esbuild):
#                  tests/bin-$(ARCH)/cases/NAME
#   make posix     tests/posix's kernel, with its programs in it:
#                  tests/bin-x86_64/posix/jsos, elsewhere
#                  tests/bin-$(ARCH)/posix/Image
#   make tests     both
#   make test-fs, test-usb, test-ata, test-pwr, test-ps2, test-aero, test-gpu, test-font, test-flex,
#                test-net, test-e1000, test-loader, test-sdk, test-dom, fstest, usbtest, atatest, ps2test, nettest, e1000test, domtest, pwrtest,
#                test-drm, test-arc, aerotest, gputest, drmtest, arctest, virgltest, flextest, loadertest
#                  the host's tests (tests/GNUmakefile says what they are)
#   make install   the kernel as $(DESTDIR)$(PREFIX)/share/jsos/jsos-$(ARCH),
#                  and its libraries (and firmware/, if there's any: the top level's
#                  make firmware) in $(DESTDIR)$(PREFIX)/share/jsos/drivers-$(ARCH)/
#                  and System32-$(ARCH)/
#
# riscv64 doesn't build yet (the platform layer's #errors say what it needs).
#
# Needs GCC and GNU binutils, or Clang, LLD and LLVM's binary utilities
# (TOOLCHAIN=llvm), node and `npm install` here (tsc, esbuild) and in
# ../jsc (its parser), and what ./get-deps fetches.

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

# User controllable toolchain and toolchain prefix.
TOOLCHAIN :=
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

# User controllable binary utilities commands, which the build runs on what
# it links (TOOLCHAIN=llvm's are llvm-objcopy and so on).
OBJCOPY := $(TOOLCHAIN_PREFIX)objcopy
NM := $(TOOLCHAIN_PREFIX)nm
READELF := $(TOOLCHAIN_PREFIX)readelf

# Defaults overrides for variables if using "llvm" as toolchain.
ifeq ($(TOOLCHAIN),llvm)
    CC := clang
endif

# User controllable C flags.
CFLAGS := -g -O2 -pipe

# User controllable C preprocessor flags. We set none by default.
CPPFLAGS :=

# User controllable linker flags. We set none by default.
LDFLAGS :=

# User controllable jsc, which node runs from its TypeScript, and what the
# C it writes depends on of it (its sources, the parser `npm install` put in
# ../jsc/node_modules).
JSC := node $(abspath ../jsc/src/main.ts)
override JSC_DEPS := $(wildcard ../jsc/src/*.ts) ../jsc/package-lock.json

# User controllable jsc flag for debug information for the JavaScript too:
# the C's `#line`s are the TypeScript's, through the modules' source maps
# (tools/modules.mjs), and each function's C name is its name in the source
# (`Mixer.fill`, jsc/src/cbuild.ts's mangle), for kprof, objdump -S and
# llvm-symbolizer, in jsos.debug. Empty for none.
JSC_DEBUG := -g

# User controllable directory of a Windows installation's fonts: Segoe UI,
# the modern look's font, is Microsoft's, and stays out of git. Without one
# the files are empty and src/font draws DejaVu Sans instead.
WINFONTS := /mnt/c/Windows/Fonts

# tests/GNUmakefile's goals, made through it (below): the test kernels, made
# of what's made here, and the host's tests, which need nothing of it.
override TEST_KERNEL_GOALS := cases posix
override TEST_HOST_GOALS := test-fs test-usb test-ata test-pwr test-ps2 test-aero test-gpu test-drm test-arc test-font test-flex test-net test-e1000 test-loader test-sdk test-dom fstest usbtest atatest ps2test nettest e1000test domtest pwrtest aerotest gputest drmtest arctest virgltest flextest loadertest sdkcompat sdkboot

# The goals other than cleaning, uninstalling and the host's tests, which
# need neither the dependencies nor a toolchain.
override BUILD_GOALS := $(filter-out clean distclean uninstall $(TEST_HOST_GOALS),$(or $(value MAKECMDGOALS),all))

# The goals that need the kernel proper, and so its modules (below), which
# are made before anything else whenever they're needed.
override KERNEL_GOALS := $(filter-out tests $(TEST_KERNEL_GOALS),$(BUILD_GOALS))

# The commands the build runs on what it links besides the compiler: the
# check of the code that runs with the MMU off (tools/check-mmu-off.sh) is
# aarch64's and loongarch64's.
override TOOLS := OBJCOPY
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
    # The oldest versions that the build and its dependencies work with:
    # the runtime's __builtin_roundeven came with GCC 10 and Clang 11.
    override TCH_MIN_GCC := 10
    override TCH_MIN_CLANG := 11
    override TCH_MIN_LLD := 6
    override TCH_TOOLS := $(TOOLS)
    override TCH_CROSS_HINT := use TOOLCHAIN=llvm or a cross compiler for $(ARCH) with TOOLCHAIN_PREFIX
    include gmake-toolchain-helper/init.mk
    ifeq ($(wildcard ../jsc/src/main.ts),)
        $(error Please run `git submodule update --init` first (jsc, the compiler))
    endif
    ifeq ($(wildcard runtime/src/compiled.h),)
        $(error Please run `git submodule update --init` first (runtime, what it compiles runs on))
    endif
    ifeq ($(wildcard ../jsc/node_modules/oxc-parser),)
        $(error Please run `npm install` in ../jsc first (its parser))
    endif
endif

# Internal C flags that should not be changed by the user. Frame pointers
# everywhere (jsc's code has them too): make perf's profiler walks them.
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
    -ffp-contract=off \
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
# doesn't use. The linker script is each link's own (below).
override LDFLAGS += \
    -nostdlib \
    -static \
    -Wl,-z,max-page-size=0x1000 \
    -Wl,-z,noexecstack \
    -Wl,--gc-sections

# Architecture specific internal flags, and the macro that compilers define
# for the architecture, which the toolchain helper checks for, with those of
# the flags that pick it.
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
    # LLD 9 misaligns code that is left to linker relaxation to align.
    override TCH_MIN_LLD := 10
endif
ifeq ($(ARCH),loongarch64)
    # LA64 with double-precision FP and no vector extensions (LSX, LASX).
    override CFLAGS += \
        -mabi=lp64d \
        -march=loongarch64
    override LDFLAGS += \
        -Wl,-m,elf64loongarch
    override TCH_TARGET_MACRO := __loongarch_grlen=64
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
    # Clang does not take this ABI name.
    ifneq ($(TCH_CC_IS_CLANG),1)
        override CFLAGS += \
            $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mabi=lp64)
    endif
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
    ifeq ($(TCH_CC_IS_CLANG),1)
        override CFLAGS += \
            -fdirect-access-external-data
    else
        override CFLAGS += \
            $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mdirect-extern-access)
    endif
    # Clang called this code model "small" before the ISA's own name. It is
    # PC-relative (±2 GiB), so it works in the higher half too.
    override CFLAGS += \
        $(or $(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mcmodel=normal,-mcode-model),$(call TCH_DRIVER_HAS_COMPILE_FLAG,CC,-mcmodel=small,-mcode-model))
    # Some Clangs do not record the LoongArch ABI in LTO objects, so pass
    # it to LTO if the IR does not record it.
    ifeq ($(TCH_CC_IS_CLANG),1)
        ifeq ($(TCH_CC_LTO),1)
            override CC_LTO_HAS_ABI := $(shell ! $(call TCH_COMPILE,CC,-S -emit-llvm -o -) | grep -q target-abi; echo $$?)
            ifneq ($(CC_LTO_HAS_ABI),1)
                override LDFLAGS += \
                    -Wl,-plugin-opt=-target-abi=lp64d
            endif
        endif
    endif
endif

# Some compilers link static PIEs even when asked for -static, so pass
# them -no-pie when linking if they support it, and tell the linker as
# well, as the compiler does not always pass this on.
override LDFLAGS += \
    $(call TCH_DRIVER_HAS_LINK_FLAG,-no-pie)
override LDFLAGS += \
    $(call TCH_LINKER_HAS_FLAG,-no-pie)

# With ThinLTO, LLD compiles every module when it links. It keeps what it
# made of each, and takes that again for what hasn't changed: the same
# kernel, in seconds rather than minutes. The oldest go when it's over 2 GB.
ifeq ($(TCH_CC_LTO),1)
    ifneq ($(call TCH_LINKER_HAS_FLAG,--thinlto-cache-dir),)
        override LDFLAGS += \
            -Wl,--thinlto-cache-dir=obj-$(ARCH)/ltocache \
            -Wl,--thinlto-cache-policy=cache_size_bytes=2g
    endif
endif

# Check that the linker links correctly, now that the flags are final.
ifneq ($(BUILD_GOALS),)
    include gmake-toolchain-helper/link.mk
endif

# Use "find" to glob all *.c and *.S files of the runtime (runtime/src; its
# platform layer on a host OS, runtime/host, is the compiler tests'), of what
# drivers from outside have of it (sdk/), of the platform layer (platform/,
# except the platform/ARCH/ directories, as those are added in the next
# step) and of the compiler's runtime, which the compiler may emit calls to.
override SRCFILES := $(shell find -L runtime/src sdk platform freestanding-lgrt/src -type f ! -path 'platform/*/*' 2>/dev/null | LC_ALL=C sort)
# Add the architecture's own part of the platform layer (arch.h, cpu.h): on
# aarch64 its exceptions, MMU and the devices the platform's C drives itself
# (the GIC, the RTC), found in the device tree, as the console's UART and
# fw_cfg are (PLATFORM_FDT, generic C); loongarch64's the same, with the
# EIOINTC instead of the GIC.
override SRCFILES += $(shell find -L platform/$(ARCH) -type f 2>/dev/null | LC_ALL=C sort)

# Of those, some aren't in every kernel, or come first in it: the fonts
# (FONTDATA), which test kernels don't draw; the C of the devices a device
# tree has (PLATFORM_FDT), aarch64's and loongarch64's only; ENTRY,
# aarch64's and loongarch64's entries, which the kernel for Limine shares
# (EL2's setup and page tables; the boot area) with the Image, first in
# every link; and IMAGE, the Image's header. The rest (BASE) is in every
# kernel.
override FONTDATA := platform/fontdata.c
override PLATFORM_FDT := $(addprefix platform/,fw_cfg.c serial.c uart_8250.c uart_pl011.c)
override ENTRY := $(filter $(addprefix platform/$(ARCH)/,entry.S linux_boot.c qcom_fb.c),$(SRCFILES))
override IMAGE := $(filter platform/$(ARCH)/image.S,$(SRCFILES))
override BASE := $(filter-out $(FONTDATA) $(ENTRY) $(IMAGE) $(if $(filter aarch64 loongarch64,$(ARCH)),,$(PLATFORM_FDT)),$(SRCFILES))

# Object files, named after their sources: what every kernel has (the
# runtime and the platform layer), ENTRY's, and the Image's header and
# ENTRY's.
override obj = $(addprefix obj-$(ARCH)/,$(addsuffix .o,$(1)))
override BASE_OBJ := $(call obj,$(filter %.c %.S,$(BASE)))
override ENTRY_OBJ := $(call obj,$(ENTRY))
override IMAGE_OBJ := $(call obj,$(IMAGE)) $(ENTRY_OBJ)

# The kernel's modules (below), which obj-$(ARCH)/mods.mk lists.
ifneq ($(KERNEL_GOALS),)
-include obj-$(ARCH)/mods.mk
endif
override MOD_OBJ := $(MODULES:%=obj-$(ARCH)/mods/%.c.o)

# The kernel proper: what every kernel has, the fonts and the panic screen's
# glyphs (panicfont.c, below), which test kernels don't draw, and the
# compiled TypeScript.
override OBJ := $(BASE_OBJ) $(call obj,$(FONTDATA)) obj-$(ARCH)/panicfont.c.o $(MOD_OBJ)

# The libraries (libraries.json lists them: drivers, whose sources are in
# ../drivers/, and DLLs, parts of src/ and npm packages, where they're files):
# modules the kernel loads while it runs, by relocating them. LIBRARIES, in
# mods.mk, are their paths in bin-$(ARCH)/, drivers/NAME.sys and
# System32/NAME.dll, and LIBRARY_PATH each one's modules. They're
# linked by themselves, and to the kernel by exports.S: the kernel's symbols
# they may use (tools/libraries.mjs). So editing a library's module links that
# library again, and the kernel only when the library uses something new of it.
# late.c is what the kernel has of DLLs' modules that others import.
override LIBRARY_OBJ := $(foreach l,$(LIBRARIES),$(LIBRARY_$(l):%=obj-$(ARCH)/libraries/%.c.o))
override DRIVER_FILES := $(filter drivers/%,$(LIBRARIES))
override DLL_FILES := $(filter System32/%,$(LIBRARIES))
override LIBRARY_FILES := $(LIBRARIES:%=bin-$(ARCH)/%) $(DRIVER_FILES:%.sys=bin-$(ARCH)/%.inf)
ifneq ($(LIBRARIES),)
    override OBJ += $(addprefix obj-$(ARCH)/,abi.S.o exports.S.o late.c.o)
endif

override HEADER_DEPS := $(patsubst %.o,%.d,$(filter %.c.o %.S.o,$(OBJ) $(IMAGE_OBJ) $(LIBRARY_OBJ)))

# The linker scripts: ARCH.lds for Limine, image.lds for the Image, which lay
# out the same sections (sections.lds); aarch64's and loongarch64's two
# share their boot area (boot-area.lds).
override LDS := $(addprefix linker-scripts/,$(ARCH).lds image.lds sections.lds boot-area.lds)

# Default target. This must come first, before header dependencies.
.PHONY: all
all: bin-$(ARCH)/$(OUTPUT) $(LIBRARY_FILES)

# Include header dependencies, for the goals that build (the host's tests
# may run beside a make here that's writing them).
ifneq ($(BUILD_GOALS),)
-include $(HEADER_DEPS)
endif

# Each kind of file depends on records of the variables it is built with,
# named after them, which the toolchain helper remakes when they change.
override TCH_RECORDS := $(addprefix obj-$(ARCH)/,CC CFLAGS CPPFLAGS LDFLAGS OBJ JSC_DEBUG $(TOOLS))
ifneq ($(BUILD_GOALS),)
    include gmake-toolchain-helper/records.mk
endif

# Keep the intermediate files of the pattern rules (mods/ID.c, ...).
.SECONDARY:

.PHONY: FORCE
FORCE:

# This repository's own npm packages (../packages/), which package.json has
# by file: (node_modules links to them), each built into its dist/ with the
# kernel's tsc, as npm would have it published.
override PACKAGES_BUILT := ../packages/acpi.js/dist/index.js
../packages/acpi.js/dist/index.js: $(shell find ../packages/acpi.js/src -name '*.ts') ../packages/acpi.js/tsconfig.json
	node_modules/.bin/tsc -p ../packages/acpi.js
.PHONY: packages
packages: $(PACKAGES_BUILT)

# What tsc makes of src/ and ../drivers/, each at its path in the repository. From scratch: a deleted source's old .js would
# otherwise stay and still be bundled (apps/minesweeper.js shadowed
# apps/minesweeper/index.js). The same for every architecture (__JSOS_ARCH__
# is esbuild's to define), so the functions' names, which hot.txt lists, are.
override JS := obj-js
$(JS)/kernel/src/main.js: $(shell find src ../drivers -name '*.ts' -o -name '*.tsx') tsconfig.json $(PACKAGES_BUILT)
	rm -rf $(JS)
	node_modules/.bin/tsc -p . --outDir $(JS)

# esbuild resolves the imports, npm packages included, for jsc, which
# sees only ES modules importing each other by relative paths
# (tools/bundle.mjs has its options). A first bundle says what npm packages
# are in the kernel (__JSOS_PACKAGES__, for the Packages app).
obj-$(ARCH)/packages.json: $(JS)/kernel/src/main.js tools/packages.mjs tools/bundle.mjs package-lock.json
	mkdir -p obj-$(ARCH)
	node tools/packages.mjs $(JS) $(ARCH) > $@

# The kernel's modules, compiled one at a time (make -j runs them in
# parallel, and an edit recompiles only the modules whose code changed):
# tools/modules.mjs cuts the bundle into obj-$(ARCH)/mods/ID.js, one per
# module (an import cycle's modules share one), and lists them in
# obj-$(ARCH)/mods.mk; jsc compiles each to C (`--module-id`; main is the
# `--entry`, and DYNAMIC_MODULES, which import() can evaluate, are
# `--dynamic`), which is compiled as any other C is (with the runtime's
# headers: what compiled code calls is runtime/src/compiled.h) and linked
# with the rest.
#
# Rewritten whenever the bundle's inputs change; mods.mk only when the list
# of modules does (and each ID.js only when its code does).
obj-$(ARCH)/mods.mk: $(JS)/kernel/src/main.js package-lock.json obj-$(ARCH)/packages.json tools/modules.mjs tools/graph.mjs tools/drivers.mjs tools/system32.mjs tools/bundle.mjs \
		../jsc/src/late.ts libraries.json
	mkdir -p obj-$(ARCH)/mods
	node tools/modules.mjs obj-$(ARCH)/mods $(ARCH) obj-$(ARCH)/packages.json $(JS)
	touch $@

obj-$(ARCH)/mods/%.js: obj-$(ARCH)/mods.mk ;
obj-$(ARCH)/mods/%.js.map: obj-$(ARCH)/mods.mk ;

# Calls to another module's functions are direct where its interface says
# they can be (jsc/src/interface.ts): jsc writes each module's
# interface to ID.jsi, only when it changes, and a depfile making the
# module's C depend on the interfaces of the modules it imports, so
# editing a function's body recompiles only its own module.
# jsc inlines its fast paths in loops, and throughout the functions hot.txt
# names (the ones the top level's make perf's session spends its time in:
# make hot); the rest of the code calls them, so that what runs once stays
# small.
obj-$(ARCH)/mods/%.c: obj-$(ARCH)/mods/%.js obj-$(ARCH)/mods/%.js.map $(JSC_DEPS) hot.txt GNUmakefile obj-$(ARCH)/JSC_DEBUG
	$(JSC) --arch $(ARCH) $(JSC_DEBUG) --hot hot.txt --module-id $* $(if $(filter main,$*),--entry) \
		$(if $(filter $*,$(DYNAMIC_MODULES)),--dynamic )--interface $(@:.c=.jsi) -MF $(@:.c=.jsd) $< -o $@

obj-$(ARCH)/mods/%.jsi: obj-$(ARCH)/mods/%.c ;
# (Before its module is compiled, a depfile is just missing: not something
# to make through the implicit rules, which mods/%.js would match.)
obj-$(ARCH)/mods/%.jsd: ;
obj-$(ARCH)/mods/%.c.d: ;
-include $(MODULES:%=obj-$(ARCH)/mods/%.jsd) $(foreach l,$(LIBRARIES),$(LIBRARY_$(l):%=obj-$(ARCH)/mods/%.jsd))

# Their debug information is functions and lines (the TypeScript's), not
# the C's types and variables, which would be most of jsos.debug: -g1, with
# CFLAGS' -g.
override MOD_CFLAGS = $(CFLAGS) $(if $(filter-out -g0,$(lastword $(filter -g%,$(CFLAGS)))),-g1) $(CPPFLAGS) -I runtime/src
obj-$(ARCH)/mods/%.c.o: obj-$(ARCH)/mods/%.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	$(CC) $(MOD_CFLAGS) -c $< -o $@

# The libraries' modules: the same, but machine code whatever CFLAGS says of
# LTO, as nothing compiles them later, and the kernel's thread-local
# variables at their offsets, without a GOT: a kernel's link has the linker
# take that out, but `ld -r` leaves it in. In sections of the module's, so that
# the assembler, not the kernel's loader, resolves what's between its functions.
obj-$(ARCH)/libraries/%.c.o: obj-$(ARCH)/mods/%.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(MOD_CFLAGS) -fno-lto -ftls-model=local-exec -fno-function-sections -fno-data-sections -c $< -o $@

ifneq ($(LIBRARIES),)
# jsos_abi: what's hashed is what decides whether a library compiled now
# fits a kernel compiled now, and the other way round. abi.S and exports.S
# are only written when they change, so what's made of them stays: the
# .stamp files say when they were last looked at.
override ABI_DEPS := $(JSC_DEPS) $(wildcard runtime/src/*.h) \
    $(addprefix obj-$(ARCH)/,CC CFLAGS CPPFLAGS late.c) \
    $(foreach l,$(LIBRARIES),$(LIBRARY_IMPORTS_$(l):%=obj-$(ARCH)/mods/%.jsi))
obj-$(ARCH)/abi.stamp: $(ABI_DEPS) tools/libraries.mjs GNUmakefile obj-$(ARCH)/mods.mk
	node tools/libraries.mjs abi obj-$(ARCH)/abi.S $(ARCH) $(ABI_DEPS)
	touch $@
obj-$(ARCH)/abi.S: obj-$(ARCH)/abi.stamp ;

# (exports.list, late.c: modules.mjs writes them, only when they change.)
obj-$(ARCH)/exports.list obj-$(ARCH)/late.c: obj-$(ARCH)/mods.mk ;
obj-$(ARCH)/exports.stamp: $(LIBRARIES:%=bin-$(ARCH)/%) tools/libraries.mjs runtime/src/compiled.h obj-$(ARCH)/exports.list obj-$(ARCH)/late.c \
		$(foreach l,$(LIBRARIES),$(LIBRARY_IMPORTS_$(l):%=obj-$(ARCH)/mods/%.jsi)) obj-$(ARCH)/mods.mk
	node tools/libraries.mjs exports obj-$(ARCH)/exports.S obj-$(ARCH)/exports.list obj-$(ARCH)/mods obj-$(ARCH)/late.c $(LIBRARIES:%=bin-$(ARCH)/%)
	rm -f $(filter-out $(foreach l,$(DLL_FILES),bin-$(ARCH)/$(l) bin-$(ARCH)/$(l).debug),$(wildcard bin-$(ARCH)/System32/*))
	touch $@
obj-$(ARCH)/exports.S: obj-$(ARCH)/exports.stamp ;

obj-$(ARCH)/abi.S.o obj-$(ARCH)/exports.S.o: obj-$(ARCH)/%.S.o: obj-$(ARCH)/%.S GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	$(CC) $(CFLAGS) $(CPPFLAGS) -fno-lto -c $< -o $@
obj-$(ARCH)/late.c.o: obj-$(ARCH)/late.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	$(CC) $(MOD_CFLAGS) -fno-lto -c $< -o $@
obj-$(ARCH)/libraries/abi.S.o: obj-$(ARCH)/abi.S GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(CPPFLAGS) -DJSOS_LIBRARY -fno-lto -c $< -o $@

# $(call library,PATH): a library's link, into one relocatable object (with
# the linker LDFLAGS picks, but none of the flags of a program's link), and
# that without its debug information, as `link` (below) does it. (GNU as
# leaves _GLOBAL_OFFSET_TABLE_ undefined in what calls functions, though
# nothing needs it.) A DLL has a sum at its end, which the loader checks; a
# driver's is in its .inf.
define library
obj-$(ARCH)/libraries/$(1).list: obj-$(ARCH)/mods.mk ;
obj-$(ARCH)/libraries/$(1): $$(LIBRARY_$(1):%=obj-$(ARCH)/libraries/%.c.o) obj-$(ARCH)/libraries/abi.S.o \
		linker-scripts/library.lds GNUmakefile obj-$(ARCH)/libraries/$(1).list obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/LDFLAGS
	$$(CC) $$(CFLAGS) -fno-lto $$(filter -fuse-ld=% --ld-path=% -Wl$$(comma)-m$$(comma)% -Wno-%,$$(LDFLAGS)) -nostdlib -r \
		-Wl,--build-id=none -Wl,-T,linker-scripts/library.lds $$(filter %.o,$$^) -o $$@
bin-$(ARCH)/$(1): obj-$(ARCH)/libraries/$(1) obj-$(ARCH)/OBJCOPY tools/libraries.mjs
	mkdir -p "$$(dir $$@)"
	$$(OBJCOPY) --only-keep-debug $$< $$@.debug
	$$(OBJCOPY) --strip-debug --strip-unneeded-symbol=_GLOBAL_OFFSET_TABLE_ --add-gnu-debuglink=$$@.debug $$< $$@
	$(if $(filter System32/%,$(1)),node tools/libraries.mjs seal $$@)
endef
override comma := ,
$(foreach l,$(LIBRARIES),$(eval $(call library,$(l))))

# Their .infs, all at once, which are only written when they change, too:
# whenever the library does, as each has its hash.
obj-$(ARCH)/inf.stamp: $(DRIVER_FILES:%=bin-$(ARCH)/%) obj-$(ARCH)/abi.S $(JS)/kernel/src/main.js libraries.json tools/libraries.mjs tools/drivers.mjs tools/bundle.mjs GNUmakefile
	node tools/libraries.mjs inf bin-$(ARCH)/drivers obj-$(ARCH)/abi.S $(JS) $(ARCH)
	touch $@
$(DRIVER_FILES:%.sys=bin-$(ARCH)/%.inf): obj-$(ARCH)/inf.stamp ;
endif

# The panic screen's glyphs, rendered by src/font (tools/panicfont.mjs). That's a
# DLL's, too: an edit there that changes no glyph doesn't have the kernel linked.
obj-$(ARCH)/panicfont.stamp: tools/panicfont.mjs tools/fontmodules.mjs platform/fonts.h $(wildcard src/font/*.ts fonts/*.ttf) package-lock.json
	mkdir -p "$(dir $@)"
	node tools/panicfont.mjs obj-$(ARCH)/panicfont.c
	touch $@
obj-$(ARCH)/panicfont.c: obj-$(ARCH)/panicfont.stamp ;

obj-$(ARCH)/panicfont.c.o: obj-$(ARCH)/panicfont.c GNUmakefile obj-$(ARCH)/CC obj-$(ARCH)/CFLAGS obj-$(ARCH)/CPPFLAGS
	$(CC) $(CFLAGS) $(CPPFLAGS) -c $< -o $@

# Segoe UI, copied from WINFONTS when it's there; else Selawik, which
# Microsoft made as wide as it and lets anybody have (it has no italics).
override SEGOE_FILES := $(patsubst %,fonts/windows/%.ttf,segoeui seguisb segoeuii seguisbi)
fonts/windows/%.ttf: FORCE
	@mkdir -p "$(dir $@)"
	@if [ -f "$(WINFONTS)/$*.ttf" ]; then cmp -s "$(WINFONTS)/$*.ttf" $@ || cp "$(WINFONTS)/$*.ttf" $@; \
	elif [ ! -s $@ ]; then \
		case $* in \
			segoeui) cp fonts/Selawik-Regular.ttf $@;; \
			seguisb) cp fonts/Selawik-Semibold.ttf $@;; \
			*) [ -f $@ ] || : > $@;; \
		esac; \
	fi

# What the platform layer embeds (.incbin), which header dependencies leave out.
obj-$(ARCH)/platform/fontdata.c.o: $(wildcard fonts/*.ttf) $(SEGOE_FILES)
obj-$(ARCH)/platform/fb.c.o: $(wildcard icons/*.ico)
obj-$(ARCH)/platform/images.c.o: $(wildcard images/* images/*/*)
obj-$(ARCH)/platform/sounds.c.o: $(wildcard sounds/*.wav)
obj-$(ARCH)/platform/wad.c.o: $(wildcard wads/*.wad)

# The compiler may emit calls to the memory functions and the compiler
# runtime that LTO does not account for, so never build those with LTO.
obj-$(ARCH)/platform/libc.c.o obj-$(ARCH)/freestanding-lgrt/src/freestanding-lgrt.c.o: override CFLAGS += -fno-lto

# Nor what defines symbols in assembly at file scope, or refers to them
# only from there, which GCC's LTO does not see: the files embedded with
# .incbin, setjmp and longjmp, x86-64's entry (which calls
# jsos_limine_boot_info) and its interrupt stubs.
obj-$(ARCH)/platform/fontdata.c.o obj-$(ARCH)/platform/images.c.o obj-$(ARCH)/platform/sounds.c.o \
obj-$(ARCH)/platform/wad.c.o obj-$(ARCH)/platform/fb.c.o obj-$(ARCH)/runtime/src/setjmp.c.o \
obj-$(ARCH)/platform/x86_64/boot.c.o obj-$(ARCH)/platform/x86_64/irq.c.o: override CFLAGS += -fno-lto

# Interrupt entry may land anywhere in compiled TypeScript, which keeps
# doubles in FP/SIMD registers the entry doesn't save: the C it runs mustn't
# touch them. (loongarch64's entry saves them: there's no such flag for its
# LP64D ABI.)
ifneq ($(ARCH),loongarch64)
obj-$(ARCH)/platform/x86_64/irq.c.o obj-$(ARCH)/platform/x86_64/user.c.o obj-$(ARCH)/platform/aarch64/exceptions.c.o \
obj-$(ARCH)/platform/aarch64/user.c.o obj-$(ARCH)/platform/agent.c.o: override CFLAGS += -mgeneral-regs-only
endif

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

# tests/GNUmakefile's goals, made by one make there, as two at once would
# race; `make tests` is the test kernels. They're given what they're made
# of, by their paths from there: the toolchain and its flags, jsc, and the
# objects made here (what every kernel has, ENTRY's, which comes first, and
# the Image's header with it). The host's tests need none of that, but the
# packages, as all that bundles src/.
override TEST_GOALS := $(or $(filter $(TEST_KERNEL_GOALS) $(TEST_HOST_GOALS),$(MAKECMDGOALS)),$(TEST_KERNEL_GOALS))
override TEST_KERNELS := $(filter $(TEST_KERNEL_GOALS),$(TEST_GOALS))
.PHONY: tests $(TEST_KERNEL_GOALS) $(TEST_HOST_GOALS)
$(TEST_KERNEL_GOALS) $(TEST_HOST_GOALS): tests
	@:
tests: $(PACKAGES_BUILT) $(if $(TEST_KERNELS),$(JSC_DEPS) $(ENTRY_OBJ) $(BASE_OBJ) $(if $(filter posix,$(TEST_KERNELS)),$(IMAGE_OBJ)) $(LINK_DEPS))
	$(MAKE) -C tests $(TEST_GOALS) ARCH=$(ARCH) $(if $(TEST_KERNELS),CC='$(CC)' CFLAGS='$(CFLAGS)' LDFLAGS='$(LDFLAGS)' \
		OBJCOPY='$(OBJCOPY)' JSC='$(JSC)' JSC_DEPS='$(addprefix ../,$(JSC_DEPS))' BASE_OBJ='$(addprefix ../,$(BASE_OBJ))' \
		ENTRY_OBJ='$(addprefix ../,$(ENTRY_OBJ))' IMAGE_OBJ='$(addprefix ../,$(IMAGE_OBJ))')

# Remove object files and the final executables.
.PHONY: clean
clean:
	$(MAKE) -C tests clean
	rm -rf bin-$(ARCH) obj-$(ARCH)

# Remove everything built and generated including downloaded dependencies.
.PHONY: distclean
distclean:
	$(MAKE) -C tests distclean
	rm -rf bin-* obj-* .deps-obtained .cache compile_commands.json freestanding-c-hdrs freestanding-lgrt gmake-toolchain-helper limine-protocol \
		../packages/acpi.js/dist

# Install the final built executable to its final on-root location. Not
# install(1), which takes other arguments on illumos and Solaris.
.PHONY: install
install: all
	mkdir -p "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)"
	cp bin-$(ARCH)/$(OUTPUT) "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"
	chmod 644 "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"
	rm -rf "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/drivers-$(ARCH)"
ifneq ($(DRIVER_FILES),)
	mkdir "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/drivers-$(ARCH)"
	cp $(filter bin-$(ARCH)/drivers/%,$(LIBRARY_FILES)) $(wildcard firmware/*) "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/drivers-$(ARCH)"
	chmod 644 "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/drivers-$(ARCH)"/*
endif
	rm -rf "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/System32-$(ARCH)"
ifneq ($(DLL_FILES),)
	mkdir "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/System32-$(ARCH)"
	cp $(DLL_FILES:%=bin-$(ARCH)/%) "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/System32-$(ARCH)"
	chmod 644 "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/System32-$(ARCH)"/*
endif

# Try to undo whatever the "install" target did.
.PHONY: uninstall
uninstall:
	rm -f "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/$(OUTPUT)-$(ARCH)"
	rm -rf "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/drivers-$(ARCH)" "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)/System32-$(ARCH)"
	rmdir "$(DESTDIR)$(PREFIX)/share/$(OUTPUT)" 2>/dev/null || :
