# TypeScriptOS's ports

The userland: GNU and other POSIX programs, cross-compiled for
`x86_64-tsos-gnu` and `aarch64-tsos-gnu` (what they can expect of the kernel is
in `ABI.md`). It is built with [Jinx](https://github.com/Mintsuki/Jinx), as a
Jinx tree is laid out: `Jinxfile`, `recipes/` (the target's packages),
`host-recipes/` (the cross toolchain), patches next to the recipe they belong
to, `build-support/`. The C library is glibc as it was released, with our own
system dependent part (`recipes/glibc/patches`). The packages are XBPS's: the
image has every one built, as the repository the system installs from, and
the install hooks of those in it run at its first boot (`tsos-first-boot`).

## Building

Needs what Jinx does: `awk`, `bash`, `curl`, `git`, `grep`, `gzip`, `sed`,
`tar`, `wget`, `zstd`, `find` and `xargs`, `chroot`, `sha256sum`, `free`,
`flock`, `mount`, `unshare`, `perl` and `xzcat`, and user namespaces. The
`jinx` script here fetches the commit of Jinx it is pinned to on first use.
The kernel needs it, too: its images are made with `host:limine`, which the
top-level `GNUmakefile` has built in `build-x86_64` when there's none of the
recipe's version (every architecture's Limine is in it). `limine` is the same
Limine for the userland.

    mkdir -p build-x86_64 && cd build-x86_64      # or build-aarch64
    ../build-support/mkrootfs.sh

builds everything that `recipes/base` and the packages listed at the top of
`mkrootfs.sh` pull in (the toolchain first: about half an hour on a fast
machine) and packs a root file system of them as `build-x86_64/rootfs.tar`,
which the top-level `GNUmakefile` makes the disk image's root of when it is
there.
`PKGS_TO_INSTALL` replaces that list: `""` leaves just base, `"*"` is
everything. `IMAGE` is the name of the archive, so that there can be several:

    IMAGE=small.tar PKGS_TO_INSTALL="nano tree" ../build-support/mkrootfs.sh
    make -C ../.. run ROOTFS=ports/build-x86_64/small.tar

The kernel is a package as well, `tsos-kernel`, which `base` has: `mkrootfs.sh`
has `kernel/GNUmakefile` build and install it (with its `drivers/`, for `/boot/drivers`,
and its DLLs, for `/System32`) first,
through the top-level `GNUmakefile` (`make install-kernel`, with its toolchain
and flags), so it needs what that needs.
The archive has every package built (`pkgs/`) as a repository,
`/usr/share/tsos/repository`, which `xbps-install` there uses, and what XBPS
knows of what's installed: the system's first boot does what the packages do
when they're installed, which can't be done here (`xbps-reconfigure -a`).

Programs with windows speak Wayland, to the kernel (`kernel/src/wayland/`): the
libraries are ports like others (`wayland`, without its server's side, and
`libxkbcommon`), and so are GTK 3 (`gtk3`: `gtk3-demo`, `gtk3-widget-factory`,
`gtk3-icon-browser`) and Weston's demo clients and terminal (`weston`, which
is not a compositor here).

OpenGL, OpenGL ES and EGL are Mesa's (`mesa`: llvmpipe and softpipe, which
draw with the CPU, LLVM compiling llvmpipe's shaders; lavapipe for Vulkan;
virgl for the GPUs of the DRM drivers `virtio_gpu` and `webgpu`, and for `xe`,
on x86-64, iris and anv, whose OpenCL C shaders `host:mesa`'s `mesa_clc`
compiles),
behind `libglvnd`'s `libOpenGL` and `libEGL`. Mesa runs as on GNU/Hurd, with
DRI and no KMS, and its Wayland platform needs no `libwayland-server`. Meson
asks `build-support/cross-llvm-config` about the sysroot's LLVM (`llvm-libs`,
only the native target's code generator). SDL 3 (`sdl3`, and `sdl2-compat`)
uses Wayland and OSS; Taisei (`taisei`) and QEMU (`qemu`: TCG only, GTK's,
SDL's and VNC's displays) are its users.

`libdrm` is what asks GPUs' devices (`ABI.md`), with our driver's header; fastfetch and
Mesa do. Programs' OpenGL is drawn by the GPU natively where there's one with a driver (a
virtio GPU with 3D: `make run` has one), and by the CPU with `LIBGL_ALWAYS_SOFTWARE=1`; on
the web it's the CPU's unless they're started with `LIBGL_ALWAYS_SOFTWARE=0`
(`weston-simple-egl`).

`oss` is Open Sound System's `<sys/soundcard.h>` and `ossplay`: the devices are the
kernel's (`ABI.md`), and its mixers' programs aren't there, as volumes are the
desktop's. `util-tsos/` has the sources of what's TypeScriptOS's own: `mount` and
`umount`.

The accounts there are at first are `base-files/etc/passwd`'s and `shadow`'s:
`root` and `user`, without passwords. `mkrootfs.sh` makes the files under `/home/user`
theirs, all others root's, with the modes the packages have (set-ID bits
too); what the install hooks would do for modes is repeated there.

The one locale there is at first is C.UTF-8; `locale-gen` makes those
`/etc/locale.gen` names.

The same packages give the same archive, byte by byte.

A single package is built with `../jinx build NAME`; after its recipe changed,
`../jinx rebuild NAME` builds it anew.

To change the patch of a package, edit `sources/NAME-workdir/`, then run
`../jinx regen NAME` and `../jinx rebuild NAME`.

The system calls are our own (`ABI.md`), so programs run on TypeScriptOS only.
After a change of the interface (`kernel/src/posix/abi.ts`), `node tools/abi.mjs`
in `kernel/` makes the headers in `abi/` anew, and glibc has to be rebuilt; when
constants or structures changed, everything does: `../jinx revbump glibc`, and
`mkrootfs.sh` again.
