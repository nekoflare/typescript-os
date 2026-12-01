# TypeScriptOS's ports

The userland: GNU and other POSIX programs, cross-compiled for
`riscv64-tsos-mlibc` (riscv64 ELF, which the kernel emulates; what they can
expect of it is in `ABI.md`). It is built with
[Jinx](https://github.com/Mintsuki/Jinx), and the recipes are
[Gloire](https://codeberg.org/Ironclad/Gloire)'s, whose layout and conventions
this tree follows: `Jinxfile`, `recipes/` (the target's packages),
`host-recipes/` (the cross toolchain), patches next to the recipe they belong
to, `build-support/`. What differs: the C library is mlibc, with our own
system dependent part (`recipes/mlibc/patches`), as in Gloire before its glibc
port, whose recipes for what comes with that (`libintl`, `libiconv`) are used
too; and there is no package manager on the system yet, so the packages'
install hooks don't run.

## Building

Needs what Jinx does: `awk`, `bash`, `curl`, `git`, `grep`, `gzip`, `sed`,
`tar`, `wget`, `zstd`, `find` and `xargs`, `chroot`, `sha256sum`, `free`,
`flock`, `mount`, `unshare`, `perl` and `xzcat`, and user namespaces. The
`jinx` script here fetches the commit of Jinx it is pinned to on first use.

    mkdir -p build-riscv64 && cd build-riscv64
    ../build-support/mkrootfs.sh

builds everything that `recipes/base` and the packages listed at the top of
`mkrootfs.sh` pull in (the toolchain first: about half an hour on a fast
machine) and packs a root file system of them as `build-riscv64/rootfs.tar`,
which `kernel/Makefile` makes the disk image's root of when it is there.
`PKGS_TO_INSTALL` replaces that list: `""` leaves just base, `"*"` is
everything. `IMAGE` is the name of the archive, so that there can be several:

    IMAGE=small.tar PKGS_TO_INSTALL="nano tree" ../build-support/mkrootfs.sh
    make -C ../../kernel run ROOTFS=../ports/build-riscv64/small.tar

Programs with windows speak Wayland, to the kernel (`kernel/src/wayland/`): the
libraries are ports like others (`wayland`, without its server's side, and
`libxkbcommon`), and so are GTK 3 (`gtk3`: `gtk3-demo`, `gtk3-widget-factory`,
`gtk3-icon-browser`) and Weston's demo clients and terminal (`weston`, which
is not a compositor here). What draws pixels is built with
`-fno-tree-vectorize`: the JIT interprets much of the vector code GCC makes of
such loops.

`oss` is Open Sound System's `<sys/soundcard.h>` and `ossplay`: the devices are the
kernel's (`ABI.md`), and its mixers' programs aren't there, as volumes are the
desktop's. `util-tsos/` has the sources of what's TypeScriptOS's own: `mount` and
`umount`.

The accounts there are at first are `base-files/etc/passwd`'s and `shadow`'s:
`root` and `user`, without passwords. `mkrootfs.sh` makes the files under `/home/user`
theirs, all others root's, with the modes the packages have (set-ID bits
too); what the install hooks would do for modes is repeated there.

The same packages give the same archive, byte by byte.

A single package is built with `../jinx build NAME`; after its recipe changed,
`../jinx rebuild NAME` builds it anew.

To change the patch of a package, edit `sources/NAME-workdir/`, then run
`../jinx regen NAME` and `../jinx rebuild NAME`.

The system calls are our own (`ABI.md`), so programs run on TypeScriptOS only.
After a change of the interface (`kernel/src/posix/abi.ts`), `node tools/abi.mjs`
in `kernel/` makes the headers in `abi/` anew, and mlibc has to be rebuilt; when
constants or structures changed, everything does: `../jinx revbump mlibc`, and
`mkrootfs.sh` again.
