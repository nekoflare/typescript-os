# Makes the disk images that Limine boots the kernels from, and boots them in
# QEMU: the system (tsos-$(ARCH).hdd, tsos-$(ARCH)-rootfs.hdd with the
# userland), and the tests' (test-$(ARCH)/). kernel/GNUmakefile builds the
# kernels, with TOOLCHAIN and CFLAGS (below): here LLVM's and ThinLTO by
# default, where kernel/GNUmakefile's own defaults are the template's (cc,
# without link-time optimisation).
#
# The image is a whole disk, which BIOS (x86-64) and UEFI boot: a FAT
# partition with Limine and the kernel, and the root, an ext2 one, with the
# userland, if ports/ has built it. A GPT, which x86-64's has as an MBR.
#
#   make             the image
#   make run         boot it in QEMU with UEFI (OVMF), serial on stdio: the
#                    desktop, with keyboard and mouse
#   make run-bios    the same with SeaBIOS (x86-64)
#   make run-profile the same as run, with the live profiler in the browser
#                    (kernel/tools/kprof)
#   make run-image   aarch64, loongarch64, riscv64: boot the Linux boot
#                    protocol's Image by QEMU's own loader, with the image's
#                    root
#   make test-image  boot it to its end without a display (semihosting exit;
#                    loongarch64: power off)
#   make test        boot the kernel headless through the scripted session
#                    and compare its serial output with
#                    kernel/tests/session.expected, check what it wrote, run
#                    the host's tests (kernel/tests/GNUmakefile's test-fs,
#                    test-usb, test-ata, test-pwr, test-ps2, test-aero, test-gpu, test-font,
#                    test-flex, test-net, test-e1000, test-loader and test-sdk)
#                    and check that the sources are as Prettier formats them
#   make format      format the sources with Prettier (kernel/'s, drivers/'s and
#                    packages/*/'s, each with its .prettierrc.json)
#   make cases       boot each tests/cases/*.js's kernel: test-$(ARCH)/cases/
#                    NAME.serial gets its serial output, NAME.status QEMU's exit
#                    status (tests/run.ts compares them with the
#                    host's)
#   make posix       boot kernel/tests/posix's kernel, which runs programs,
#                    and what they print in test-$(ARCH)/posix/serial
#   make posix-amd   the same on an x86-64 CPU that has no sysenter
#                    (test-$(ARCH)/posix/serial-amd)
#   make perf        the scripted session without the repaint checks, and
#                    where its time went (kernel/tools/profile.py)
#   make hot         make perf, then kernel/hot.txt from where its session
#                    spent its time: the functions jsc inlines its fast paths
#                    in throughout
#   make install-kernel
#                    the kernel and its libraries, installed as kernel/GNUmakefile's install
#                    does (DESTDIR, PREFIX): ports/build-support/mkrootfs.sh
#                    packages it
#   make firmware    firmware that drivers load into their devices, from this
#                    computer's /lib/firmware (FIRMWARE_FROM=): the images have
#                    it from then on (kernel/tools/firmware.sh)
#   make usbtest     the USB core, hubs, HID and storage on the host, against
#                    simulated devices
#   make atatest     AHCI, ATA disks and CD drives on the host, against a
#                    simulated controller
#   make ps2test     the PS/2 and GPIO drivers on the host, against simulated
#                    controllers
#   make loadertest  drivers' files on the host: their linker and their .inf
#                    files, whole and damaged ones (SEED=n ROUNDS=n)
#   make nettest     the network stack on the host: IPv6, and both IPs' TCP,
#                    UDP and DNS, against a simulated router
#   make e1000test   the e1000 driver on the host, against a simulated card
#   make domtest     web pages with scripts on the host: their DOM, and what
#                    Internet Explorer does for them
#   make fstest      the filesystem drivers on the host, against fsck
#   make pwrtest     the planner of clocks, rails, power domains and resets on
#                    the host, against a simulated SoC
#   make aerotest    the aero look's glass and what a compositor is given, on
#                    the host: each repaint against a whole one
#   make gputest     the native GPU on the host: its driver, the layer above
#                    it and programs' DRM, against a simulated virtio GPU
#   make drmtest     programs' DRM for Intel's GPUs on the host, against a
#                    simulated one, and programs' address spaces
#   make arctest     the driver of Intel's Arc B580 on the host, against a
#                    simulated card (CASE="words of a case's name", V=1)
#   make virgltest   what @/gfx draws by virgl, with the host's GPU
#   make flextest    flexbox layout on the host, against what Yoga made of the
#                    same trees (CASE=name: that one, shown)
#                    (kernel/tests/GNUmakefile has these, and says more)
#
# QEMU runs with QEMU_MACHINE, QEMU_CPU and QEMU_DEVICES, then QEMUFLAGS,
# the user's, and a boot medium. DISKS=usb has the disks on USB.
#
# Needs what kernel/GNUmakefile needs, sgdisk, mtools, mke2fs and uuidgen
# (gptfdisk, mtools, e2fsprogs 1.47.1 or later, with libarchive,
# util-linux), mkfs.fat, fsck.fat and e2fsck (make test: dosfstools,
# e2fsprogs), curl, and qemu-system-x86_64 with KVM (qemu-system-ARCH
# elsewhere). Limine is the ports' (host:limine), which Jinx builds the first
# time: what Jinx needs, too (ports/README.md).

# Nuke built-in rules.
.SUFFIXES:

# Delete the target of a failed recipe.
.DELETE_ON_ERROR:

# Target architecture to build for. Default to x86_64.
ARCH := x86_64

# User controllable toolchain and C flags of the kernel, which
# kernel/GNUmakefile is given: LLVM's, with ThinLTO, unless the command
# line says otherwise (TOOLCHAIN_PREFIX picks another toolchain too, and
# another toolchain has no LTO unless CFLAGS asks for it).
TOOLCHAIN := $(if $(TOOLCHAIN_PREFIX),,llvm)
CFLAGS := -g -O2 -pipe $(if $(filter llvm,$(TOOLCHAIN)),-flto=thin)
override KERNEL_MAKE = $(MAKE) -C kernel TOOLCHAIN='$(TOOLCHAIN)' CFLAGS='$(CFLAGS)'

override comma := ,

# Default user QEMU flags. These are appended to the QEMU command calls.
QEMUFLAGS := -m 2G

# An xHCI controller with a keyboard and a tablet on it, and a (full speed)
# hub with a mouse on it (not on riscv64: no interrupts there yet). QEMU
# sends input to the newest keyboard and absolute pointer, so these get it
# rather than PS/2 and vmmouse: USB=none leaves them out (for PS/2).
# qemu-xhci has MSI-X; XHCI=qemu-xhci,msix=off,msi=on tries MSI,
# XHCI=qemu-xhci,msix=off INTx.
XHCI := qemu-xhci
USB := yes
override QEMU_USB :=
ifeq ($(USB)$(filter riscv64,$(ARCH)),yes)
    override QEMU_USB = -device $(XHCI),id=xhci -device usb-kbd,bus=xhci.0 -device usb-tablet,bus=xhci.0 \
        -device usb-hub,bus=xhci.0,port=3 -device usb-mouse,bus=xhci.0,port=3.1
    # What's run has no relative mouse: QEMU gives the pointer to the device
    # the guest polled last, and after a UEFI boot that's the hub's mouse,
    # which a click would have to grab.
    run run-bios run-profile: override QEMU_USB = -device $(XHCI),id=xhci -device usb-kbd,bus=xhci.0 \
        -device usb-tablet,bus=xhci.0 -device usb-hub,bus=xhci.0,port=3
endif

# An HDA controller with a line-out codec (not on riscv64: no interrupts
# there yet). `make run` plays through PipeWire where its daemon runs, else
# PulseAudio (WSLg serves one; PipeWire hosts usually do too), or
# AUDIODEV=alsa, sdl, ...; the tests through none (nothing is heard, but the
# controller plays), or AUDIODEV=wav,path=audio.wav to record what it played.
AUDIO := yes
AUDIODEV := $(if $(wildcard $(XDG_RUNTIME_DIR)/pipewire-0),pipewire,pa)
override QEMU_AUDIO :=
ifeq ($(AUDIO)$(filter riscv64,$(ARCH)),yes)
    override QEMU_AUDIO = -device ich9-intel-hda -device hda-output,audiodev=snd0 -audiodev $(AUDIODEV),id=snd0
endif

# Per-architecture user controllable QEMU flags. The devices are expanded
# where they're used, so that the tests' own audio backend takes effect.
ifeq ($(ARCH),x86_64)
    # KVM, with the host's CPU.
    QEMU_MACHINE := -M q35 -enable-kvm -no-reboot
    QEMU_CPU := -cpu host
    QEMU_NIC :=
    QEMU_DEVICES = $(QEMU_USB) $(QEMU_AUDIO)
else
    QEMU_MACHINE := -M virt -no-reboot
    ifeq ($(ARCH),aarch64)
        QEMU_CPU := -cpu max
    endif
    ifeq ($(ARCH),riscv64)
        QEMU_CPU := -cpu rv64
    endif
    ifeq ($(ARCH),loongarch64)
        QEMU_CPU := -cpu la464
    endif
    # The NIC is virt's own, virtio-net, added with -device: -nic gives it
    # no MSI-X vectors.
    QEMU_NIC := -netdev user,id=net0 -device virtio-net-pci,netdev=net0
    QEMU_DEVICES = $(QEMU_NIC) $(QEMU_USB) $(QEMU_AUDIO)
    ifeq ($(ARCH),riscv64)
        QEMU_NIC :=
        QEMU_DEVICES := -device ramfb
    endif
endif

override QEMU_USER_FLAGS := $(QEMUFLAGS)
override QEMUFLAGS = \
    $(QEMU_MACHINE) \
    $(QEMU_CPU) \
    $(QEMU_DEVICES) \
    $(QEMU_USER_FLAGS)
# What the case kernels and the POSIX test kernel boot with: no USB or sound,
# which they don't drive.
override QEMU_BARE_FLAGS = \
    $(QEMU_MACHINE) \
    $(QEMU_CPU) \
    $(QEMU_NIC) \
    $(QEMU_USER_FLAGS)
override QEMU_UEFI_FW := \
    -drive if=pflash,unit=0,format=raw,file=edk2-ovmf-bins/ovmf-code-$(ARCH).fd,readonly=on

# Internal per-architecture flags for sgdisk calls and for which EFI binaries
# to use.
ifeq ($(ARCH),x86_64)
    override LIMINE_EFI := BOOTX64.EFI BOOTIA32.EFI
    override SGDISK_MBR_FLAGS = -m $(1)
else
    ifeq ($(ARCH),aarch64)
        override LIMINE_EFI := BOOTAA64.EFI
    endif
    ifeq ($(ARCH),riscv64)
        override LIMINE_EFI := BOOTRISCV64.EFI
    endif
    ifeq ($(ARCH),loongarch64)
        override LIMINE_EFI := BOOTLOONGARCH64.EFI
    endif
    override SGDISK_MBR_FLAGS =
endif

# The userland (ports/): what its build makes, when it was built, in the
# image as its root. ROOTFS= for none, or another archive. The tests boot
# without, so what they print doesn't depend on it.
ROOTFS := $(wildcard ports/build-$(ARCH)/rootfs.tar)

override IMAGE_NAME := tsos-$(ARCH)$(if $(ROOTFS),-$(basename $(notdir $(ROOTFS))))

# Where the tests' images and results go.
override T := test-$(ARCH)

# User controllable size of the HDD image, in MiB: the boot partition's
# BOOT_SIZE, and the root partition the rest (4.5 GiB with the userland,
# 256 MiB without), but for the first and last.
HDD_SIZE := $(if $(ROOTFS),4800,514)

# Internal HDD geometry that should not be changed by the user. Older mtools
# require one; 64 heads of 32 sectors make a cylinder exactly 1 MiB in size.
override HDD_HEADS := 64
override HDD_SECTORS_PER_TRACK := 32
override HDD_CYLINDER_SECTORS := $(shell echo $$(( $(HDD_HEADS) * $(HDD_SECTORS_PER_TRACK) )))

# Internal HDD partition layout that should not be changed by the user. sgdisk
# lays the partitions out as GPT, even where it then converts the table to
# MBR, so the first and last cylinders are left to the GPT structures. The
# first partition, the boot one, is BOOT_SIZE cylinders where there's a root
# partition after it, and all the others where there isn't.
override BOOT_SIZE := 256
override HDD_PART_START := $(HDD_CYLINDER_SECTORS)
override HDD_PART_OFFSET := $(shell echo $$(( $(HDD_PART_START) * 512 )))
override BOOT_SECTORS := $(shell echo $$(( $(BOOT_SIZE) * $(HDD_CYLINDER_SECTORS) )))
override ROOT_START := $(shell echo $$(( $(HDD_PART_START) + $(BOOT_SECTORS) )))
override ROOT_OFFSET := $(shell echo $$(( $(ROOT_START) * 512 )))

# The image's IDs are new each time it's made: the disk's and the
# partitions' (GPT), the disk's signature (MBR), the root's UUID (which the
# image's limine.conf is given) and hash seed, and the boot partition's
# volume ID (which the userland's /etc/fstab is given).

# Toolchain for building the 'limine' executable for the host: none, as it's
# the ports' (below).

.PHONY: all
all: $(IMAGE_NAME).hdd


.PHONY: FORCE
FORCE:

.INTERMEDIATE: edk2-ovmf-bins.tar.gz
edk2-ovmf-bins.tar.gz:
	curl -fL -o $@ https://github.com/osdev0/edk2-ovmf-stable-bins/releases/latest/download/edk2-ovmf-bins.tar.gz

edk2-ovmf-bins: edk2-ovmf-bins.tar.gz
	rm -rf edk2-ovmf-bins
	gunzip < edk2-ovmf-bins.tar.gz | tar -xf -

# Limine is the ports' (ports/recipes/limine, ports/host-recipes/limine): its
# host package, which Jinx builds when the recipes are newer, unpacked here.
limine-binary/limine: ports/recipes/limine/recipe ports/host-recipes/limine/recipe
	sh kernel/tools/limine.sh limine-binary

kernel/.deps-obtained:
	./kernel/get-deps

# The kernels the goals need, made by one make in kernel/, as two at once
# would race.
override GOALS := $(or $(MAKECMDGOALS),all)
override KERNEL_TEST_GOALS := test-fs test-usb test-ata test-pwr test-ps2 test-aero test-gpu test-drm test-arc test-font test-flex test-net test-e1000 test-loader test-sdk test-dom usbtest atatest ps2test nettest e1000test domtest fstest pwrtest aerotest gputest drmtest arctest virgltest flextest loadertest sdkcompat sdkboot
override HOST_GOALS := firmware clean distclean format test-format $(KERNEL_TEST_GOALS) serve-media serve-ftp start-ircserver tap \
    untap profile-view edk2-ovmf-bins limine-binary/limine kernel/.deps-obtained
override KERNEL_GOALS := \
    $(if $(filter-out cases posix posix-amd install-kernel $(HOST_GOALS),$(GOALS)),all) \
    $(if $(filter cases,$(GOALS)),cases) \
    $(if $(filter posix posix-amd,$(GOALS)),posix) \
    $(if $(filter run-image test-image,$(GOALS)),image) \
    $(if $(filter install-kernel,$(GOALS)),install)

.PHONY: kernel install-kernel
kernel: kernel/.deps-obtained
	$(KERNEL_MAKE) $(KERNEL_GOALS)
install-kernel: kernel

override CASES := $(patsubst tests/cases/%.js,%,$(wildcard tests/cases/*.js))
kernel/bin-$(ARCH)/jsos kernel/bin-$(ARCH)/Image kernel/tests/bin-$(ARCH)/posix/jsos kernel/tests/bin-$(ARCH)/posix/Image \
$(CASES:%=kernel/tests/bin-$(ARCH)/cases/%): kernel ;

# The drivers the kernel loads while it runs (drivers/, kernel/libraries.json), which
# the images have in the boot partition's /drivers. (Those there are when make
# starts: when there's another, the kernel has changed too.)
override DRIVERS := $(wildcard kernel/bin-$(ARCH)/drivers/*.sys kernel/bin-$(ARCH)/drivers/*.inf)
# And the parts of it that are DLLs, which are in the root's /System32.
override DLLS := $(wildcard kernel/bin-$(ARCH)/System32/*.dll)
$(DRIVERS) $(DLLS): kernel ;
# Firmware for devices, which drivers find next to them, if there's any.
override FIRMWARE := $(wildcard kernel/firmware/*)
FIRMWARE_FROM := /lib/firmware
.PHONY: firmware
firmware:
	cd kernel && sh tools/firmware.sh "$(FIRMWARE_FROM)"

# $(call make_hdd,IMAGE,KERNEL,MIB,ROOT,ROOTFS,LIBRARIES): a disk image of so
# many MiB with the kernel, its drivers, which are in the directory
# LIBRARIES/drivers, if it's given and there, and, if ROOT isn't empty, a root partition with what's in
# an archive, if one is given (else empty: the kernel makes what every system
# has), whose UUID, new each time, its limine.conf names the root by, and with
# the kernel's DLLs, LIBRARIES/System32/*.dll, in /System32, root's, in place
# of those the archive has. The
# archive's /etc/fstab gets the boot partition's line, by the FAT volume's
# ID, new each time too. On x86-64, Limine's BIOS side, which `bios-install`
# puts between the MBR and the first partition, and a signature for the MBR
# (sgdisk leaves it 0).
define make_hdd
	mkdir -p "$(dir $(1))"
	rm -f $(1) $(1).limine.conf $(1).fat-id $(1).fstab $(1).dlls
	dd if=/dev/null bs=1024k seek=$(3) of=$(1)
	PATH=$$PATH:/usr/sbin:/sbin sgdisk $(1) \
		-n 1:$(HDD_PART_START):$(if $(4),$$(( $(ROOT_START) - 1 )),$$(( ($(3) - 1) * $(HDD_CYLINDER_SECTORS) - 1 ))) -t 1:ef00 \
		$(if $(4),-n 2:$(ROOT_START):$$(( ($(3) - 1) * $(HDD_CYLINDER_SECTORS) - 1 )) -t 2:8300) \
		$(call SGDISK_MBR_FLAGS,1$(if $(4),:2))
	$(if $(filter x86_64,$(ARCH)),head -c 4 /dev/urandom | dd of=$(1) bs=1 seek=440 conv=notrunc status=none)
	$(if $(filter x86_64,$(ARCH)),./limine-binary/limine bios-install $(1))
	sed 's/^\([ \t]*cmdline:.*root=\)[^ ]*/\1UUID=$(if $(4),'"$$(uuidgen)"')/' limine.conf > $(1).limine.conf
	od -An -N4 -tx4 /dev/urandom | tr -d ' \n' | tr a-f A-F > $(1).fat-id
	mformat -i $(1)@@$(HDD_PART_OFFSET) -T $(if $(4),$(BOOT_SECTORS),$$(( ($(3) - 2) * $(HDD_CYLINDER_SECTORS) ))) \
		-h $(HDD_HEADS) -s $(HDD_SECTORS_PER_TRACK) -F -H $(HDD_PART_START) -v TSOS_BOOT -N $$(cat $(1).fat-id) ::
	mmd -i $(1)@@$(HDD_PART_OFFSET) ::/EFI ::/EFI/BOOT ::/limine
	mcopy -i $(1)@@$(HDD_PART_OFFSET) $(2) ::/jsos
	printf '0.1, %s, image made %s\n' "$$(git describe --always --dirty=" with changes" --abbrev=10 --exclude='*' 2>/dev/null || echo 'of no commit known')" "$$(date '+%Y-%m-%d %H:%M')" | \
		mcopy -i $(1)@@$(HDD_PART_OFFSET) - ::/build.txt
	$(if $(6),if [ -d $(6)/drivers ]; then \
		mmd -i $(1)@@$(HDD_PART_OFFSET) ::/drivers && mcopy -i $(1)@@$(HDD_PART_OFFSET) $(6)/drivers/*.sys $(6)/drivers/*.inf $(FIRMWARE) ::/drivers; fi)
	mcopy -i $(1)@@$(HDD_PART_OFFSET) $(1).limine.conf ::/limine/limine.conf
	$(if $(filter x86_64,$(ARCH)),mcopy -i $(1)@@$(HDD_PART_OFFSET) limine-binary/limine-bios.sys ::/limine)
	mcopy -i $(1)@@$(HDD_PART_OFFSET) $(addprefix limine-binary/,$(LIMINE_EFI)) ::/EFI/BOOT
	$(if $(4),SOURCE_DATE_EPOCH=0 mke2fs -q -F -t ext2 -b 4096 -I 256 -m 1 -L TSOS \
		-U $$(sed -n 's/^[ \t]*cmdline:.*root=UUID=\([^ ]*\).*/\1/p' $(1).limine.conf) \
		-E offset=$(ROOT_OFFSET)$(comma)root_owner=0:0 \
		$(if $(5),-d $(5)) $(1) $$(( $(3) - 2 - $(BOOT_SIZE) ))M)
	$(if $(4),$(if $(5),{ tar -xOf $(5) ./etc/fstab && \
		printf 'FATID=%s-%s       /boot   vfat    defaults        0       2\n' $$(cut -c1-4 $(1).fat-id) $$(cut -c5-8 $(1).fat-id); } > $(1).fstab))
	$(if $(4),$(if $(5),printf '%s\n' 'rm /etc/fstab' 'write $(1).fstab /etc/fstab' 'sif /etc/fstab uid 0' 'sif /etc/fstab gid 0' \
		'sif /etc/fstab mode 0100644' | debugfs -w -f - '$(1)?offset=$(ROOT_OFFSET)' > /dev/null))
	$(if $(4),$(if $(5),debugfs -R 'cat /etc/fstab' '$(1)?offset=$(ROOT_OFFSET)' 2> /dev/null | cmp -s - $(1).fstab))
	$(if $(4),$(if $(6),{ debugfs -R 'stat /System32' '$(1)?offset=$(ROOT_OFFSET)' 2> /dev/null | grep -q '^Inode:' || echo 'mkdir /System32'; \
		printf '%s\n' 'sif /System32 uid 0' 'sif /System32 gid 0'; } > $(1).dlls; for f in $(6)/System32/*.dll; do [ -f "$$f" ] || continue; n=/System32/$${f##*/}; \
		printf '%s\n' "rm $$n" "write $$f $$n" "sif $$n uid 0" "sif $$n gid 0" "sif $$n mode 0100644" >> $(1).dlls; done; \
		if grep -q write $(1).dlls; then debugfs -w -f $(1).dlls '$(1)?offset=$(ROOT_OFFSET)' > /dev/null 2>&1; fi; \
		for f in $(6)/System32/*.dll; do [ ! -f "$$f" ] || \
			debugfs -R "cat /System32/$${f##*/}" '$(1)?offset=$(ROOT_OFFSET)' 2> /dev/null | cmp -s - "$$f" || exit 1; done))
	$(if $(4),e2fsck -fn '$(1)?offset=$(ROOT_OFFSET)' > $(1).fsck 2>&1 || { cat $(1).fsck; rm -f $(1).fsck; exit 1; })
	rm -f $(1).fsck $(1).limine.conf $(1).fat-id $(1).fstab $(1).dlls
endef

# The root= an image's limine.conf names, as $(call image_root,IMAGE) in a
# recipe: the Linux boot protocol's Image is given it (below).
override image_root = $$(mtype -i $(1)@@$(HDD_PART_OFFSET) ::/limine/limine.conf | sed -n 's/^[ \t]*cmdline:.*\(root=[^ ]*\).*/\1/p')

# The image, made anew whenever what's in it changes.
$(IMAGE_NAME).hdd: limine-binary/limine kernel/bin-$(ARCH)/jsos $(DRIVERS) $(DLLS) $(FIRMWARE) limine.conf $(ROOTFS)
	$(call make_hdd,$@,kernel/bin-$(ARCH)/jsos,$(HDD_SIZE),yes,$(ROOTFS),kernel/bin-$(ARCH))

# VM=N (1-9): another machine, with a disk of its own (a copy of the image,
# named vmN), and its own MAC and tap (NET=tap: tapN), so that two can run at
# once and reach each other (make tap).
VM := 0
ifeq ($(VM),0)
    override VM_DISK := $(IMAGE_NAME).hdd
else
    override VM_DISK := $(IMAGE_NAME)-vm$(VM).hdd
endif
$(IMAGE_NAME)-vm$(VM).hdd: $(IMAGE_NAME).hdd
	cp --reflink=auto --sparse=always $< $@
	printf 'vm%s\n' $(VM) > $@.hostname
	debugfs -w -R 'rm /etc/hostname' '$@?offset=$(ROOT_OFFSET)' >/dev/null 2>&1 || true
	printf '%s\n' 'write $@.hostname /etc/hostname' 'sif /etc/hostname uid 0' 'sif /etc/hostname gid 0' 'sif /etc/hostname mode 0100644' | \
		debugfs -w -f - '$@?offset=$(ROOT_OFFSET)' >/dev/null
	rm -f $@.hostname

# q35 has an AHCI controller; DISKS=usb has USB sticks instead. The virt
# machines have no disk controller, and edk2 there no AHCI driver.
ifeq ($(ARCH),x86_64)
    DISKS := ahci
else
    DISKS := usb
endif
ifeq ($(DISKS),usb)
    override QEMU_DISKS := -device qemu-xhci,id=disks
    override qemu_disk_device = usb-storage,bus=disks.0
else
    override QEMU_DISKS :=
    override qemu_disk_device = ide-hd,bus=ide.$(1)
endif
# $(call qemu_disk,N,FILE,MORE): disk N (0: the one that's booted), a file.
override qemu_disk = -drive if=none,id=disk$(1),format=raw,file=$(2) -device $(qemu_disk_device),drive=disk$(1),bootindex=$(1)$(3)
# `make run` has DISK=file besides its own, if it's given.
DISK :=
override QEMU_MORE_DISKS = $(if $(DISK),$(call qemu_disk,1,$(DISK)))

# What goes with what Limine boots from a disk on aarch64 and loongarch64:
# ramfb for edk2 to hand Limine (UEFI GOP), and no ACPI, as edk2 hands over a
# device tree only without ACPI tables, and the platform C (the GIC or the
# EIOINTC, the UART) knows only the device tree (TODO.md). The Image has
# bochs-display (drivers/bochs-display/bochs.ts) instead, whose dirty-page
# tracking lets QEMU redraw only what changed (ramfb's every refresh is the
# whole screen, which under TCG starves the guest: TODO.md).
override QEMU_DISK_DEVICES :=
override QEMU_IMAGE_DEVICES :=
ifneq ($(filter aarch64 loongarch64,$(ARCH)),)
    override QEMU_DISK_DEVICES := -device ramfb -machine acpi=off
    override QEMU_IMAGE_DEVICES := -device bochs-display
endif

# What make run's guest draws with: GPU=virgl, a virtio GPU whose 3D commands
# the host's GPU carries out (virglrenderer, through DISPLAY_GL, QEMU's
# window with OpenGL: gtk or sdl; egl-headless has none), which is the default
# on x86-64 where the host has a GPU; or GPU=none, QEMU's own VGA.
# (ioeventfd: without it each command the guest sends waits for QEMU's lock,
# and so for what the host is drawing.)
GPU := $(if $(filter x86_64,$(ARCH)),$(if $(wildcard /dev/dri/renderD*),virgl))
DISPLAY_GL := gtk
override QEMU_GPU :=
ifeq ($(GPU),virgl)
    override QEMU_GPU := -vga none -device virtio-vga-gl,ioeventfd=on -display $(DISPLAY_GL)$(if $(filter egl-headless,$(DISPLAY_GL)),,$(comma)gl=on)
endif

# NET=tap: make run's guest is on tapN (VM=N) instead of QEMU's user networking.
NET :=
override QEMU_NET :=
ifeq ($(NET),tap)
    override QEMU_NET := -nic tap,ifname=tap$(VM),script=no,downscript=no,model=e1000e$(if $(filter-out 0,$(VM)),$(comma)mac=52:54:00:12:35:0$(VM))
endif

# The RTC keeps local time so the taskbar clock shows it.
override QEMU_RUN = qemu-system-$(ARCH) \
    $(QEMU_GPU) $(QEMUFLAGS) \
    $(QEMU_DISKS) $(call qemu_disk,0,$(VM_DISK)) $(QEMU_MORE_DISKS) $(QEMU_DISK_DEVICES) $(QEMU_NET) \
    -serial stdio -rtc base=localtime

.PHONY: run
run: edk2-ovmf-bins $(VM_DISK)
	$(QEMU_RUN) $(QEMU_UEFI_FW)

ifeq ($(ARCH),x86_64)
.PHONY: run-bios
run-bios: $(VM_DISK)
	$(QEMU_RUN)
endif

# make run with the live profiler (kernel/tools/kprof): host perf events
# sample the vCPUs and a web app at PROFILE_PORT, opened in the browser,
# shows where the guest's time goes, by the kernel's functions (named, and
# their lines found, by its debug information: kernel/GNUmakefile's
# JSC_DEBUG), as it runs. Needs KVM and kernel.perf_event_paranoid <= 0.
# PROFILE_PERIOD is guest cycles a sample (1000000: ~4 kHz a busy vCPU);
# PROFILE_BROWSER=0 opens no browser. Profiles are saved in PROFILE_DIR;
# make profile-view PROFILE=FILE shows one again.
PROFILE_PORT := 8765
PROFILE_PERIOD := 1000000
PROFILE_BROWSER := 1
PROFILE_DIR := profiles
override KPROF = python3 kernel/tools/kprof/kprof.py --port $(PROFILE_PORT) --browser $(PROFILE_BROWSER) \
    --elf kernel/bin-$(ARCH)/jsos --out $(PROFILE_DIR)
.PHONY: run-profile profile-view
run-profile: edk2-ovmf-bins $(VM_DISK)
	@echo "Profiler: http://127.0.0.1:$(PROFILE_PORT)/ (log: $(PROFILE_DIR)/kprof.log)"
	$(KPROF) --period $(PROFILE_PERIOD) -- $(QEMU_RUN) $(QEMU_UEFI_FW)
profile-view:
	@test -n "$(PROFILE)" || { echo "Set PROFILE to a saved kprof-*.json.gz (see $(PROFILE_DIR))."; exit 1; }
	$(KPROF) --load "$(PROFILE)"

# The tests boot x86-64 by SeaBIOS (QEMU's default), and the rest by UEFI.
ifeq ($(ARCH),x86_64)
    override QEMU_TEST_FW :=
    override QEMU_TEST_FW_FILES :=
    # isa-debug-exit lets the kernel end QEMU (tests); `make run` leaves it
    # out so the window stays up with what the kernel drew. It makes QEMU
    # exit with 1 when jsos_main returns, 3 on a trap.
    override QEMU_TEST_DEVICES := -device isa-debug-exit,iobase=0xf4,iosize=0x04
else
    override QEMU_TEST_FW := $(QEMU_UEFI_FW)
    override QEMU_TEST_FW_FILES := edk2-ovmf-bins
    # No isa-debug-exit: nothing ends QEMU yet (TODO.md).
    override QEMU_TEST_DEVICES :=
endif

# The tests' disks, made anew each time: one to boot from, whose root is
# empty (so that the kernel makes what every system has), and another, 64
# MiB, laid out as the image is (a GPT, an MBR on x86-64) with one FAT32
# partition from 1 MiB to 1 MiB before the end.
# Its serial (JSOS-SCRATCH) lets the boot self-test write to its last,
# unpartitioned MiB. And a disc in a CD drive: all it has is a volume
# descriptor.
override TEST_DISKS := $(T)/test.hdd $(T)/test-disk.hdd $(T)/test.iso
override TEST_HDD_SIZE := $(shell echo $$(( 2 + $(BOOT_SIZE) + 256 )))
$(T)/test.hdd: FORCE limine-binary/limine kernel/bin-$(ARCH)/jsos limine.conf
	$(call make_hdd,$@,kernel/bin-$(ARCH)/jsos,$(TEST_HDD_SIZE),yes,,kernel/bin-$(ARCH))
$(T)/test-disk.hdd: FORCE
	mkdir -p "$(dir $@)"
	rm -f $@
	dd if=/dev/null bs=1024k seek=64 of=$@
	PATH=$$PATH:/usr/sbin:/sbin sgdisk $@ -U 4a534f53-0000-4000-8000-000000000100 \
		-n 1:$(HDD_PART_START):$$(( 63 * $(HDD_CYLINDER_SECTORS) - 1 )) -t 1:0700 \
		-u 1:4a534f53-0000-4000-8000-000000000101 $(call SGDISK_MBR_FLAGS,1) >/dev/null
	$(if $(filter x86_64,$(ARCH)),printf '\123\117\123\112' | dd of=$@ bs=1 seek=440 conv=notrunc status=none)
	mkfs.fat -F 32 -s 1 -n JSOS --invariant --offset $(HDD_PART_START) $@ 63488 >/dev/null 2>&1
$(T)/test.iso: GNUmakefile
	mkdir -p "$(dir $@)"
	printf '\001CD001\001' | dd of=$@ bs=2048 seek=16 status=none
	truncate -s 1M $@
override QEMU_TEST_DISKS = $(QEMU_DISKS) $(call qemu_disk,0,$(T)/test.hdd) $(QEMU_TEST_SCRATCH) $(QEMU_TEST_CD)
override QEMU_TEST_SCRATCH = $(call qemu_disk,1,$(T)/test-disk.hdd,$(comma)serial=JSOS-SCRATCH)
override QEMU_TEST_CD :=
ifeq ($(ARCH),x86_64)
    # On x86-64 the scratch disk is an NVMe controller's namespace (its
    # serial is the controller's).
    ifeq ($(DISKS),ahci)
        override QEMU_TEST_SCRATCH = -drive if=none,id=disk1,format=raw,file=$(T)/test-disk.hdd -device nvme,serial=JSOS-SCRATCH,drive=disk1
    endif
    override QEMU_TEST_CD = -drive if=none,id=cd,format=raw,media=cdrom,readonly=on,file=$(T)/test.iso -device ide-cd,bus=ide.2,drive=cd
endif

# opt/jsos/script: the desktop runs its scripted session and returns. The
# windows show the CPU's name, so the session gets the same one on every host
# (a long one wraps, and the windows' content sticks out: see TODO.md).
# 1 GiB: three Image Viewers' agents on a 85-frame GIF, besides every
# driver's agent.
ifeq ($(ARCH),x86_64)
test test-session perf: QEMU_CPU := -cpu 'host,model-id=TypeScriptOS test CPU'
endif
# TEST_MEMORY: that of the machines tests boot in. (kernel/tests/session.expected
# has the addresses of one with 1 GiB.)
TEST_MEMORY := 1G
test test-session perf test-image: AUDIODEV := none
override QEMU_TEST = qemu-system-$(ARCH) $(QEMUFLAGS) -m $(TEST_MEMORY) $(QEMU_TEST_DEVICES) $(QEMU_TEST_FW) $(QEMU_TEST_DISKS) \
    $(QEMU_DISK_DEVICES) -fw_cfg name=opt/jsos/script,string=1

# The scripted session, and beside it (make -j) the host's tests of the
# filesystem drivers, the power graph, glass, the GPU, text, flexbox layout and the
# network stack, then the USB core's. test.passed says it all passed, for tests/run.ts,
# whose one make does other things besides.
.PHONY: test test-session test-format format
test: test-format test-session test-fs test-ata test-pwr test-ps2 test-aero test-gpu test-drm test-font test-flex test-net test-e1000 test-loader test-sdk
	@# After the session: kernel/tests/usbtest.mjs runs on real time (ten
	@# times fast), which the busiest part of tests/run.ts, at the start, can
	@# make miss (TODO.md).
	$(MAKE) --no-print-directory test-usb
	touch $(T)/test.passed
test-session: $(TEST_DISKS) $(QEMU_TEST_FW_FILES)
	timeout 120 $(QEMU_TEST) -display none -serial file:$(T)/serial.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat $(T)/serial.txt; exit 1; }
	diff -u kernel/tests/session.expected $(T)/serial.txt
	@# What the session wrote: clean filesystems, both, and what's on the FAT one read back by mtools.
	e2fsck -fn "$(T)/test.hdd?offset=$(ROOT_OFFSET)" > $(T)/fsck.txt 2>&1 || { cat $(T)/fsck.txt; exit 1; }
	debugfs -R "cat /home/user/note.txt" "$(T)/test.hdd?offset=$(ROOT_OFFSET)" 2>/dev/null | grep -qx "kept on the root"
	dd if=$(T)/test-disk.hdd of=$(T)/test-part.img bs=512 skip=2048 count=126976 status=none
	fsck.fat -n $(T)/test-part.img > $(T)/fsck.txt || { cat $(T)/fsck.txt; exit 1; }
	MTOOLS_SKIP_CHECK=1 mtype -i $(T)/test-part.img "::/My Documents/A long file name.txt" | grep -qx "written by JSOS"
	MTOOLS_SKIP_CHECK=1 mtype -i $(T)/test-part.img "::/My Documents/Read Me.txt" | grep -qx "short"
# The sources as Prettier formats them (make format to make them so).
test-format:
	cd kernel && node_modules/.bin/prettier --check . --log-level warn
	cd drivers && ../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/acpi.js && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/driver-sdk && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/h264.js && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/mp4.js && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/piecemeal.js && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
	cd packages/x86-64.js && ../../kernel/node_modules/.bin/prettier --check . --log-level warn
format:
	cd kernel && node_modules/.bin/prettier --write . --log-level warn
	cd drivers && ../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/acpi.js && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/driver-sdk && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/h264.js && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/mp4.js && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/piecemeal.js && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
	cd packages/x86-64.js && ../../kernel/node_modules/.bin/prettier --write . --log-level warn
# The host's tests of the kernel's code (kernel/tests/GNUmakefile), their
# output in $(T). The packages they bundle are made first, by one make, as
# two at once would race.
.PHONY: $(KERNEL_TEST_GOALS) packages
$(KERNEL_TEST_GOALS): packages
	$(MAKE) -C kernel $@ RESULTS=$(CURDIR)/$(T)
packages:
	$(MAKE) -C kernel $@

# The scripted session without the repaint checks, and where its time went.
# kernel/hot.txt from a make perf session's profile (kernel/tools/hot.py):
# run when the kernel's hot code has changed a lot, and commit it.
.PHONY: perf hot
perf: $(TEST_DISKS) $(QEMU_TEST_FW_FILES)
	timeout 120 $(QEMU_TEST) -fw_cfg name=opt/jsos/perf,string=1 -display none -serial file:$(T)/perf.txt \
		-debugcon file:$(T)/profile.txt; \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; cat $(T)/perf.txt; exit 1; }
	grep '^perf:' $(T)/perf.txt
hot: perf
	python3 kernel/tools/hot.py $(T)/profile.txt kernel/bin-$(ARCH)/jsos > $(T)/hot.txt
	mv $(T)/hot.txt kernel/hot.txt

# Test cases: each a kernel of its own (kernel/tests/GNUmakefile), booted
# from an image of its own. A timeout writes no status, so it is retried.
.PHONY: cases
cases: $(CASES:%=$(T)/cases/%.status)

# Keep the cases' images, which their statuses are made from.
.SECONDARY: $(CASES:%=$(T)/cases/%.hdd)

$(T)/cases/%.hdd: kernel/tests/bin-$(ARCH)/cases/% limine.conf limine-binary/limine
	$(call make_hdd,$@,$<,50,,)

$(T)/cases/%.status: $(T)/cases/%.hdd $(QEMU_TEST_FW_FILES)
	timeout 60 qemu-system-$(ARCH) $(QEMU_BARE_FLAGS) -m 768M $(QEMU_TEST_DEVICES) $(QEMU_TEST_FW) $(QEMU_DISKS) \
		$(call qemu_disk,0,$<) -display none -serial file:$(T)/cases/$*.serial; \
		status=$$?; [ $$status -ne 124 ] || { echo "$*: QEMU timed out"; exit 1; }; echo $$status > $@

# kernel/tests/posix's kernel (kernel/tests/GNUmakefile), which runs its
# programs: on x86-64 from an image, of which each run is a snapshot;
# elsewhere its Image, by QEMU's own loader, which ends QEMU by semihosting.
ifeq ($(ARCH),x86_64)
$(T)/posix/posix.hdd: kernel/tests/bin-$(ARCH)/posix/jsos limine.conf limine-binary/limine
	$(call make_hdd,$@,$<,50,,)
override POSIX_MEDIUM := $(T)/posix/posix.hdd
override POSIX_BOOT = $(QEMU_TEST_DEVICES) $(QEMU_DISKS) $(call qemu_disk,0,$(POSIX_MEDIUM)) -snapshot
else
override POSIX_MEDIUM := kernel/tests/bin-$(ARCH)/posix/Image
override POSIX_BOOT = -kernel $(POSIX_MEDIUM) -semihosting -fw_cfg name=opt/jsos/exit,string=semihosting
endif
# $(call run_posix,SERIAL,FLAGS)
define run_posix
	mkdir -p "$(dir $(1))"
	rm -f $(1)
	timeout 300 qemu-system-$(ARCH) $(2) $(POSIX_BOOT) -display none -serial file:$(1); \
		status=$$?; [ $$status -eq 1 ] || { echo "QEMU exited with $$status"; tail -n 40 $(1); exit 1; }
	@# (QEMU exits with 1 when it couldn't start, too.)
	[ -s $(1) ]
endef
.PHONY: posix posix-amd
posix: $(POSIX_MEDIUM)
	$(call run_posix,$(T)/posix/serial,$(QEMU_BARE_FLAGS) -m 768M)
posix-amd: $(POSIX_MEDIUM)
	$(call run_posix,$(T)/posix/serial-amd,-M q35 -m 768M -accel tcg -cpu max$(comma)vendor=AuthenticAMD -no-reboot)

# The Linux boot protocol's Image (aarch64, loongarch64, riscv64;
# kernel/GNUmakefile's `make image`), which QEMU's own loader puts in RAM and
# jumps to: no firmware. Its root is the image's, as $(call qemu_image,IMAGE).
override qemu_image = -kernel kernel/bin-$(ARCH)/Image -append "$(call image_root,$(1))" $(QEMU_IMAGE_DEVICES)
.PHONY: run-image test-image
ifeq ($(ARCH),x86_64)
run-image test-image:
	@echo "make $@: the Linux boot protocol's Image is aarch64's, loongarch64's and riscv64's (ARCH=aarch64)"; exit 1
else
run-image: kernel/bin-$(ARCH)/Image $(IMAGE_NAME).hdd
	qemu-system-$(ARCH) $(QEMUFLAGS) $(call qemu_image,$(IMAGE_NAME).hdd) $(QEMU_DISKS) $(call qemu_disk,0,$(IMAGE_NAME).hdd) $(QEMU_MORE_DISKS) -serial stdio

# The Image's boot without a display, through the scripted desktop session
# to its end: virt has no isa-debug-exit, so the kernel ends QEMU by
# semihosting (opt/jsos/exit), with status 1 when jsos_main returns, as on
# x86-64. No expected log of its own yet (the hardware lines differ from
# session.expected's): it prints what it said. TCG takes about 90 s
# (loongarch64's, longer). loongarch64's has neither: the kernel powers the
# machine off (the device tree's syscon-poweroff), and QEMU exits with 0, a
# trap's too.
ifeq ($(ARCH),loongarch64)
    override IMAGE_EXIT := -fw_cfg name=opt/jsos/exit,string=poweroff
    override IMAGE_EXIT_STATUS := 0
else
    override IMAGE_EXIT := -semihosting -fw_cfg name=opt/jsos/exit,string=semihosting
    override IMAGE_EXIT_STATUS := 1
endif
test-image: kernel/bin-$(ARCH)/Image $(TEST_DISKS)
	timeout 600 qemu-system-$(ARCH) $(QEMUFLAGS) -m $(TEST_MEMORY) $(call qemu_image,$(T)/test.hdd) $(QEMU_TEST_DISKS) -display none $(IMAGE_EXIT) \
		-fw_cfg name=opt/jsos/script,string=1 -serial file:$(T)/serial-image.txt; \
		status=$$?; cat $(T)/serial-image.txt; [ $$status -eq $(IMAGE_EXIT_STATUS) ] || { echo "QEMU exited with $$status"; exit 1; }
	@# (QEMU exits with 1 when it couldn't start, too.)
	grep -qx "shell: script done" $(T)/serial-image.txt
	! grep -q "^jsos trap: " $(T)/serial-image.txt
endif

# Serves media/ (your own sound files: not in git) over HTTP to the guest,
# which reaches the host at 10.0.2.2: aplay http://10.0.2.2:8642/x.wav
MEDIA_PORT := 8642
.PHONY: serve-media serve-ftp start-ircserver tap untap
serve-media:
	python3 -m http.server -d media $(MEDIA_PORT)

# Serves kernel/tests/ftp/ over FTP, as anonymous (any password), on port 21
# (so sudo).
# What's served is a copy, in ftp-root/, with 256 KiB of random bytes besides
# (pub/random.bin): what's put there stays from one run to the next. The
# client's transfers are active (PORT): the server connects to the guest,
# which QEMU's user networking doesn't let it, so the guest has to be on the
# tap network (make tap, then make run NET=tap) and reach this at 10.0.3.1:
# ftp 10.0.3.1. Needs pyftpdlib (pacman -S python-pyftpdlib).
override FTP_ROOT := ftp-root
serve-ftp:
	mkdir -p $(FTP_ROOT)/incoming
	cp -r kernel/tests/ftp/. $(FTP_ROOT)/
	head -c 262144 /dev/urandom > $(FTP_ROOT)/pub/random.bin
	sudo python3 -m pyftpdlib -p 21 -w -d $(FTP_ROOT)

# An IRC server with things to try mIRC on (kernel/tools/ircserver.py says
# what: bots, ServBot's !help, channels with keys, invites, limits and bans,
# a crowd, 40 more for List Channels). The guest reaches it at 10.0.2.2,
# which is mIRC's "Random Local Server" (or /server 10.0.2.2); a client on
# the host can join at 127.0.0.1. IRC_HOST=10.0.3.1 for a guest on the tap
# network (make run NET=tap); IRC_QUIET=1 for no chatter.
IRC_HOST := 127.0.0.1
IRC_PORT := 6667
start-ircserver:
	python3 kernel/tools/ircserver.py --host $(IRC_HOST) --port $(IRC_PORT) $(if $(IRC_QUIET),--quiet)

# A LAN of the host's and the guests' alone: tap0, tap1, ... (TAPS of them)
# on a bridge, br-jsos (10.0.3.0/24, the host 10.0.3.1, the guests' addresses
# by DHCP from dnsmasq), where the guests reach each other and the host
# reaches them. No routing beyond it, and no DNS. ufw, if it's on, lets in
# what comes on the bridge (DHCP, FTP); the bridge's frames are forwarded
# should br_netfilter put them through iptables (Docker's FORWARD drops).
# make untap takes all that away.
override TAP_DNSMASQ_PID := /run/jsos-tap-dnsmasq.pid
override TAP_BRIDGE := br-jsos
TAPS := 2
override TAP_NAMES = $(addprefix tap,$(shell seq 0 $$(($(TAPS) - 1))))
override ufw_active = sudo ufw status 2>/dev/null | grep -q "Status: active"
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

# The web build (kernel/platform/web/, npm install'ed there and in kernel/)
# in site/, and that put on a server: what's in DEPLOY_DIR on DEPLOY_HOST is
# replaced, as root's, by ssh. Old builds' assets stay there; they're named
# by their hashes and do no harm.
DEPLOY_HOST := root@pornhub
DEPLOY_DIR := /root/TSOS
.PHONY: site deploy
site:
	cd kernel/platform/web && npm run build -- --outDir ../../../site --emptyOutDir
# The userland's pieces (npm run userland there), hundreds of megabytes, are
# named by what's in them: only those the server hasn't are sent, before the
# rest, which has their index.
override PIECES := @jsos/userland
deploy: site
	if [ -d site/$(PIECES) ]; then \
	  ssh $(DEPLOY_HOST) "mkdir -p $(DEPLOY_DIR)/$(PIECES) && cd $(DEPLOY_DIR)/$(PIECES) && find . -type f" | LC_ALL=C sort > site.there && \
	  (cd site/$(PIECES) && find . -type f ! -name index) | LC_ALL=C sort | LC_ALL=C comm -23 - site.there > site.missing && \
	  tar -cf - --owner=0 --group=0 -C site/$(PIECES) -T site.missing | ssh $(DEPLOY_HOST) "tar -xf - -C $(DEPLOY_DIR)/$(PIECES)" && \
	  rm -f site.there site.missing; \
	fi
	tar -czf - --owner=0 --group=0 --exclude='./$(PIECES)/??' -C site . | ssh $(DEPLOY_HOST) "mkdir -p $(DEPLOY_DIR) && tar -xzf - -C $(DEPLOY_DIR)"
# The access server it dials (server/inf-eth0/README.md), there too.
.PHONY: deploy-inf-eth0
deploy-inf-eth0:
	tar -czf - --owner=0 --group=0 -C server/inf-eth0 inf-eth0d.py migrate.py ios.py devices.py isp.py tcp.py modem.py nat64.py ip6.py rack.py net.py boot.py lines.py view.py firewall.sh inf-eth0.service site | ssh $(DEPLOY_HOST) \
	  "mkdir -p /opt/inf-eth0 && rm -rf /opt/inf-eth0/site && tar -xzf - -C /opt/inf-eth0 && mv /opt/inf-eth0/inf-eth0.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable inf-eth0 && systemctl restart inf-eth0"

.PHONY: clean
clean:
	$(MAKE) -C kernel clean
	rm -rf tsos-$(ARCH).hdd tsos-$(ARCH)-*.hdd $(T)

.PHONY: distclean
distclean:
	$(MAKE) -C kernel distclean
	rm -rf tsos-*.hdd test-* limine-binary limine-binary.lock edk2-ovmf-bins edk2-ovmf-bins.tar.gz $(PROFILE_DIR) $(FTP_ROOT)
