# The kernel's tests: kernels of their own, which the top-level GNUmakefile
# boots, and the host's tests of the kernel's code, which node runs. The test
# kernels are made of the runtime and the platform layer that ../GNUmakefile
# builds, and it makes them through here, saying where those are: `make
# cases` or `make posix` here goes through it. What's made here is in
# obj-$(ARCH)/ and bin-$(ARCH)/.
#
#   make cases      a kernel of each ../../tests/cases/*.js, which imports
#                   only jsos:intrinsics (no tsc or esbuild):
#                   bin-$(ARCH)/cases/NAME
#   make posix      posix/'s kernel, which runs programs (posix/programs/,
#                   which it has in it) in the POSIX kernel:
#                   bin-x86_64/posix/jsos, elsewhere bin-$(ARCH)/posix/Image
#   make            both
#   make test-fs    fstest, briefly (500 operations)
#   make test-usb   usbtest
#   make test-ata   atatest, and sparetest: with disks=root, no disk is
#                   written but the root's
#   make test-pwr   pwrtest
#   make test-ps2   ps2test
#   make test-aero  aerotest
#   make test-gpu   gputest
#   make test-drm   spacetest, drmtest and endtest
#   make test-arc   arctest: minutes, so it's no part of make test
#   make test-font  text (src/font) on the host: metrics, shaping and glyphs
#                   against recorded ones (fonttest.mjs)
#   make test-flex  flextest
#   make test-net   nettest
#   make test-e1000 e1000test
#   make test-dom   domtest
#   make test-sdk   sdkcompat, and the driver SDK's own tests, as a package
#                   each with its output in RESULTS/NAME.txt, shown if it
#                   fails: the top level's make test runs them
#   make usbtest    the USB core, hubs, HID, storage and serial ports on the
#                   host, against simulated devices (hubs of every speed,
#                   digitizers, floppies on CBI, sticks that misbehave,
#                   serial converters and modems): V=1 prints all
#   make ps2test    the PS/2 and GPIO drivers on the host, against a simulated
#                   i8042 and PL061: keys as the mouse is started, devices
#                   pulled out, removed and back again
#   make nettest    the network stack on the host, two of them with a router
#                   between that's simulated: IPv6, TCP, UDP and DNS over
#                   either IP, damaged packets: V=1 prints all
#   make e1000test  the e1000 driver on the host, against a simulated card that
#                   sends when it likes, resets as slowly as a real one, gets
#                   stuck and goes away: V=1 prints all
#   make loadertest drivers' files on the host: their linker, against objects
#                   made there, whole and damaged ones, and their .inf files
#                   (SEED=n ROUNDS=n, SYS=e1000.sys INF=e1000.inf: those too);
#                   and what drivers made with the driver SDK have of the kernel
#   make sdkcompat  what the driver SDK promises, on the host: interfaces are
#                   what's recorded (sdk/N.txt), a driver that was built once
#                   (sdk/N/) runs on other kernels, and what isn't promised is
#                   refused (sdkcompat.mjs says how to record one, or freeze it)
#   make sdkboot    the drivers that were built once, in QEMU, on IMAGE (the disk
#                   image at the top)
#   make domtest    web pages with scripts on the host: the world they run in
#                   on the web, and Internet Explorer's side of it: V=1
#                   prints all
#   make fstest     the filesystem drivers on the host: random operations
#                   against a model on FAT12, 16 and 32 and ext2 images,
#                   fsck.fat or e2fsck after each (SEED=n OPS=n; needs
#                   dosfstools, mtools and e2fsprogs)
#   make pwrtest    the power graph's planner (clocks, rails, domains,
#                   resets) on the host, against a simulated SoC that checks
#                   every step (SEED=n ROUNDS=n)
#   make aerotest   the aero look's glass and soft light on the host, drawn in
#                   memory and for a simulated compositor: random windows,
#                   each repaint against a whole one (SEED=n ROUNDS=n,
#                   PNG=DIR: pictures to look at too)
#   make gputest    the native GPU on the host (virtio-gpu's driver, the layer
#                   above it, programs' DRM), against a simulated device that
#                   checks what it's told (SEED=n ROUNDS=n, V=1 prints all)
#   make drmtest    programs' DRM for Intel's GPUs (posix/drm/xe.ts) and its
#                   sync objects on the host, called as Mesa does, against a
#                   simulated GPU (SEED=n ROUNDS=n); and programs' address
#                   spaces (posix/space.ts), against a model; and whose their
#                   memory is when the POSIX kernel ends while a GPU draws
#   make arctest    the driver of Intel's Arc B580 (drivers/arc) on the host,
#                   against a simulated card made after Linux's driver, which
#                   says what's done wrong (CASE="words of its name": those
#                   of arctest.mjs alone; V=1: the driver's log); and what
#                   GPUInfo shows of that card (PNG=DIR: pictures of it, too)
#   make virgltest  what @/gfx draws by virgl's commands on the host, with its
#                   GPU (virglrenderer's virgl_test_server): the shaders'
#                   compiler, against values worked out in JavaScript, and
#                   pictures, Doom's too, against the software rasterizer's;
#                   and what composites the desktop (src/compositor/): glass
#                   as measured of Windows 7, and parts against the whole.
#                   No part of make test, as it needs a GPU
#   make flextest   flexbox layout (src/flexbox/) on the host: recorded trees
#                   (flextest.txt) laid out to the bit as Yoga laid them out
#                   (CASE=name: that one, all it prints)
#
# The host's tests run from the kernel's directory, as its tools do, and
# need node and `npm install` there.

# Nuke built-in rules.
.SUFFIXES:

# Delete the target of a failed recipe.
.DELETE_ON_ERROR:

# Target architecture to build for. Default to x86_64.
ARCH := x86_64

# User controllable directory of the host's tests' output: the top level's,
# where its tests' results are.
RESULTS := ../../test-$(ARCH)

# What the test kernels are made with, which ../GNUmakefile gives: the
# toolchain and its flags (CC, CFLAGS, LDFLAGS, OBJCOPY), jsosc (JSOSC, and
# JSOSC_DEPS, what the C it writes depends on of it), and
# its objects, by their paths from here: what every kernel has (BASE_OBJ),
# the entry, which comes first in a link (ENTRY_OBJ, aarch64's and
# loongarch64's), and that with the Image's header before it (IMAGE_OBJ).
BASE_OBJ :=

# The test cases.
override CASES := $(patsubst ../../tests/cases/%.js,%,$(wildcard ../../tests/cases/*.js))

ifeq ($(BASE_OBJ),)

# Made here, the test kernels are made through ../GNUmakefile, by one make
# there.
override KERNEL_GOALS := $(filter all cases posix,$(or $(value MAKECMDGOALS),all))
.PHONY: all cases posix kernels
all cases posix: kernels
	@:
kernels:
	$(MAKE) -C .. $(if $(filter all,$(KERNEL_GOALS)),cases posix,$(KERNEL_GOALS))

else

.PHONY: all
all: cases posix

# Keep the intermediate files of the pattern rules (cases/NAME.c, ...).
.SECONDARY:

# What the POSIX test's programs are built for: x86-64's and armv8-a's
# baselines, with aarch64's atomics inline (GCC calls libgcc's otherwise,
# which they're linked without). They're linked as the kernel is (LDFLAGS:
# static, with the linker the toolchain helper picked), without its linker
# script.
ifeq ($(ARCH),x86_64)
    override POSIX_CFLAGS := -march=x86-64
endif
ifeq ($(ARCH),aarch64)
    override POSIX_CFLAGS := -march=armv8-a -mno-outline-atomics
endif

# The records of the toolchain and its flags that ../GNUmakefile keeps,
# which it remakes when they change.
override RECORDS := ../obj-$(ARCH)

# What the C jsosc writes is compiled with, besides CFLAGS: the freestanding
# headers and the runtime's (compiled.h is what compiled code calls), with
# header dependencies.
override JSOSC_CPPFLAGS := -nostdinc -isystem ../freestanding-c-hdrs/include -I ../runtime/src -MD -MP
-include $(wildcard obj-$(ARCH)/cases/*.c.d obj-$(ARCH)/posix/*.c.d)

# $(call link,SCRIPT,OBJECTS): links $@ as ../GNUmakefile links the kernel,
# with ../linker-scripts/SCRIPT (whose INCLUDEs, by their path from there,
# -L finds), its debug information in $@.debug, which it names.
define link
	mkdir -p "$(dir $@)"
	$(CC) $(CFLAGS) $(LDFLAGS) -Wl,-L,.. -Wl,-T,../linker-scripts/$(1) $(2) -o $@.full
	$(OBJCOPY) --only-keep-debug $@.full $@.debug
	$(OBJCOPY) --strip-debug --add-gnu-debuglink=$@.debug $@.full $@
	rm $@.full
endef

# What every link depends on besides its objects.
override LINK_DEPS := $(addprefix ../linker-scripts/,$(ARCH).lds image.lds sections.lds boot-area.lds) GNUmakefile \
    $(addprefix $(RECORDS)/,CC CFLAGS LDFLAGS OBJ OBJCOPY)

# Test cases: each is a whole program importing only jsos:intrinsics, so it
# skips tsc and esbuild.
.PHONY: cases
cases: $(CASES:%=bin-$(ARCH)/cases/%)

obj-$(ARCH)/cases/%.c: ../../tests/cases/%.js $(JSOSC_DEPS) GNUmakefile
	mkdir -p "$(dir $@)"
	$(JSOSC) --arch $(ARCH) $< -o $@

obj-$(ARCH)/cases/%.c.o: obj-$(ARCH)/cases/%.c GNUmakefile $(RECORDS)/CC $(RECORDS)/CFLAGS
	$(CC) $(CFLAGS) $(JSOSC_CPPFLAGS) -c $< -o $@

$(CASES:%=bin-$(ARCH)/cases/%): bin-$(ARCH)/cases/%: obj-$(ARCH)/cases/%.c.o $(BASE_OBJ) $(ENTRY_OBJ) $(LINK_DEPS)
	$(call link,$(ARCH).lds,$(ENTRY_OBJ) $(BASE_OBJ) $<)

# posix/: its programs, for programs' half of the CPU, and main.ts, which
# has them in it.
override POSIX_PROGRAMS := $(patsubst posix/programs/%.c,%,$(wildcard posix/programs/*.c))
obj-$(ARCH)/posix/%.bin: posix/programs/%.c posix/sys.h $(wildcard ../../ports/abi/tsos/*.h ../../ports/abi/sys/*.h) GNUmakefile $(RECORDS)/CC $(RECORDS)/LDFLAGS
	mkdir -p "$(dir $@)"
	$(CC) $(POSIX_CFLAGS) -O2 -ffreestanding -fno-stack-protector -fno-pic $(LDFLAGS) \
		-Wall -Wno-unused-function -o $@ $<

obj-$(ARCH)/posix/programs.ts: $(POSIX_PROGRAMS:%=obj-$(ARCH)/posix/%.bin)
	{ $(foreach p,$(POSIX_PROGRAMS),echo 'import $(p) from "./$(p).bin";';) echo 'export const programs: Record<string, Uint8Array> = { $(POSIX_PROGRAMS:%=%,) };'; } > $@

obj-$(ARCH)/posix/main.js: obj-$(ARCH)/posix/programs.ts $(wildcard posix/*.ts) $(shell find ../src -name '*.ts') ../package-lock.json
	../node_modules/.bin/esbuild posix/main.ts --bundle --format=esm --platform=neutral --external:jsos:intrinsics --target=es2022 \
		--loader:.bin=binary --alias:programs=./obj-$(ARCH)/posix/programs.ts --define:__JSOS_ARCH__='"$(ARCH)"' --define:__JSOS_USER_ARCH__='"$(ARCH)"' \
		--main-fields=module,main --log-level=warning --outfile=$@

obj-$(ARCH)/posix/main.c: obj-$(ARCH)/posix/main.js $(JSOSC_DEPS) GNUmakefile
	$(JSOSC) --arch $(ARCH) $< -o $@

obj-$(ARCH)/posix/main.c.o: obj-$(ARCH)/posix/main.c GNUmakefile $(RECORDS)/CC $(RECORDS)/CFLAGS
	$(CC) $(CFLAGS) $(JSOSC_CPPFLAGS) -c $< -o $@

# On x86-64 a kernel for Limine; elsewhere an Image, which QEMU boots itself.
.PHONY: posix
ifeq ($(ARCH),x86_64)
posix: bin-$(ARCH)/posix/jsos

bin-$(ARCH)/posix/jsos: obj-$(ARCH)/posix/main.c.o $(BASE_OBJ) $(ENTRY_OBJ) $(LINK_DEPS)
	$(call link,$(ARCH).lds,$(ENTRY_OBJ) $(BASE_OBJ) $<)
else
posix: bin-$(ARCH)/posix/Image

bin-$(ARCH)/posix/jsos-image: obj-$(ARCH)/posix/main.c.o $(BASE_OBJ) $(IMAGE_OBJ) $(LINK_DEPS)
	$(call link,image.lds,$(IMAGE_OBJ) $(BASE_OBJ) $<)

bin-$(ARCH)/posix/Image: bin-$(ARCH)/posix/jsos-image GNUmakefile $(RECORDS)/OBJCOPY
	$(OBJCOPY) -O binary $< $@
endif

endif

# $(call host_test,NAME,ARGUMENTS): NAME.mjs, its output in RESULTS/NAME.txt,
# shown if it fails.
define host_test
	mkdir -p "$(RESULTS)"
	cd .. && node tests/$(1).mjs $(2) > "$(abspath $(RESULTS))/$(1).txt" || { cat "$(abspath $(RESULTS))/$(1).txt"; exit 1; }
endef

.PHONY: test-fs test-usb test-ata test-pwr test-ps2 test-aero test-gpu test-drm test-arc test-font test-flex test-net test-e1000 test-loader test-sdk
test-fs:
	$(call host_test,fstest,1 500)
test-usb:
	$(call host_test,usbtest)
test-ata:
	$(call host_test,atatest)
	$(call host_test,sparetest)
test-pwr:
	$(call host_test,pwrtest,1 2000)
test-ps2:
	$(call host_test,ps2test)
test-aero:
	$(call host_test,aerotest,1 300)
test-gpu:
	$(call host_test,gputest,1 16000)
test-drm:
	$(call host_test,spacetest,1 1500)
	mkdir -p "$(RESULTS)/arc"
	$(call host_test,arc/drmtest,1 3000)
	$(call host_test,arc/endtest)
test-arc:
	mkdir -p "$(RESULTS)/arc"
	$(call host_test,arc/coretest)
	$(call host_test,arc/memorytest)
	$(call host_test,arc/guctest)
	$(call host_test,arc/enginetest)
	$(call host_test,arctest)
	$(call host_test,gpuinfotest)
test-font:
	$(call host_test,fonttest)
test-flex:
	$(call host_test,flextest)
test-net:
	$(call host_test,nettest)
test-e1000:
	$(call host_test,e1000test)
test-loader:
	$(call host_test,loadertest)
	$(call host_test,inftest)
	$(call host_test,sdktest)
# (One after the other: both make the SDK's dist/.)
test-sdk:
	$(call host_test,sdkcompat)
	cd ../../packages/driver-sdk && node --test test/ > "$(abspath $(RESULTS))/sdkpackage.txt" || { cat "$(abspath $(RESULTS))/sdkpackage.txt"; exit 1; }
test-dom:
	$(call host_test,domtest)

.PHONY: usbtest atatest ps2test nettest e1000test loadertest sdkcompat sdkboot domtest fstest pwrtest aerotest gputest drmtest arctest virgltest flextest
usbtest:
	cd .. && node tests/usbtest.mjs $(if $(V),-v)
ps2test:
	cd .. && node tests/ps2test.mjs
nettest:
	cd .. && node tests/nettest.mjs $(if $(V),-v)
e1000test:
	cd .. && node tests/e1000test.mjs $(if $(V),-v)
loadertest:
	cd .. && node tests/loadertest.mjs $(or $(SEED),1) $(or $(ROUNDS),3000) $(SYS)
	cd .. && node tests/inftest.mjs $(or $(SEED),1) $(or $(ROUNDS),5000) $(INF)
	cd .. && node tests/sdktest.mjs
sdkcompat:
	cd .. && node tests/sdkcompat.mjs
sdkboot:
	cd .. && node tests/sdkboot.mjs $(IMAGE)
domtest:
	cd .. && node tests/domtest.mjs $(if $(V),-v)
fstest:
	cd .. && node tests/fstest.mjs $(or $(SEED),1) $(or $(OPS),1500)
pwrtest:
	cd .. && node tests/pwrtest.mjs $(or $(SEED),1) $(or $(ROUNDS),2000)
aerotest:
	cd .. && node tests/aerotest.mjs $(or $(SEED),1) $(or $(ROUNDS),1000) $(if $(PNG),--png "$(abspath $(PNG))")
gputest:
	cd .. && node tests/gputest.mjs $(or $(SEED),1) $(or $(ROUNDS),16000) $(if $(V),-v)
drmtest:
	cd .. && node tests/spacetest.mjs $(or $(SEED),1) $(or $(ROUNDS),3000)
	cd .. && node tests/arc/drmtest.mjs $(or $(SEED),1) $(or $(ROUNDS),6000) $(if $(V),-v)
	cd .. && node tests/arc/endtest.mjs $(if $(V),-v)
arctest:
ifndef CASE
	cd .. && node tests/arc/coretest.mjs
	cd .. && node tests/arc/memorytest.mjs
	cd .. && node tests/arc/guctest.mjs
	cd .. && node tests/arc/enginetest.mjs
	cd .. && node tests/gpuinfotest.mjs $(if $(PNG),--png "$(abspath $(PNG))")
endif
	cd .. && node tests/arctest.mjs $(CASE) $(if $(V),-v)
virgltest:
	cd .. && node tests/virgl/wgsltest.mjs $(SEED)
	cd .. && node tests/virgl/gfxtest.mjs
	cd .. && node tests/virgl/compositortest.mjs
flextest:
	cd .. && node tests/flextest.mjs $(CASE)

# Remove object files and the test kernels.
.PHONY: clean
clean:
	rm -rf bin-$(ARCH) obj-$(ARCH)

# Remove everything built.
.PHONY: distclean
distclean:
	rm -rf bin-* obj-*
