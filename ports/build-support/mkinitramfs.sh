#!/bin/sh

# Builds the packages named in $PKGS_TO_INSTALL (base is implied; "*" is all)
# and packs a root file system of them as $IMAGE (initramfs.tar), which the
# kernel's Makefile puts in the ISO. Run it in the build directory.

set -e

: "${PKGS_TO_INSTALL=bc cmatrix fastfetch gtk3 lua m4 make nyancat os-test tree vim weston}"
: "${IMAGE=initramfs.tar}"

script_dir="$(dirname "$0")"
test -z "${script_dir}" && script_dir=.

source_dir="$(cd "${script_dir}"/.. && pwd -P)"
build_dir="$(pwd -P)"

# Run a command as root of a user namespace that maps root to the user who
# builds, where the files of that user are root's, as they have to be in the
# image, and with root's usual umask.
as_root() {
    ( umask 022 && exec unshare --user --map-root-user -- "$@" )
}

# Set ARCH based on the build directory.
case "$(basename "${build_dir}")" in
    build-riscv64) ARCH=riscv64 ;;
    *)
        echo "error: The build directory must be called 'build-<architecture>'." 1>&2
        exit 1
        ;;
esac

# If already initialized, get ARCH from .jinx-parameters file.
if [ -f .jinx-parameters ]; then
    if ! [ "${ARCH}" = "$(. ./.jinx-parameters && echo "${JINX_ARCH}")" ]; then
        echo "error: Jinx architecture and build dir derived architecture mismatch. Delete build dir." 1>&2
        exit 1
    fi
fi

# Build the sysroot with jinx, and make sure the packages the particular
# target needs.
set -f
as_root rm -rf sysroot

if ! [ -f .jinx-parameters ]; then
    "${source_dir}"/jinx init "${source_dir}" ARCH="${ARCH}"
fi

# (With all they need when they run: those may be out of date, too.)
"${source_dir}"/jinx update -b $("${source_dir}"/jinx closure base $PKGS_TO_INSTALL)

as_root "${source_dir}"/jinx install "sysroot" base $PKGS_TO_INSTALL

set +f

# The packages' INSTALL scripts run on the target, which has no XBPS yet: what
# they do that matters is in base-files already, but for what they make of
# several packages' files together, and for ownership (below).
if ls sysroot/usr/share/glib-2.0/schemas/*.gschema.xml >/dev/null 2>&1; then
    "${source_dir}"/jinx run-in gsettings-desktop-schemas glib-compile-schemas /build_dir/sysroot/usr/share/glib-2.0/schemas
fi
as_root chmod 600 sysroot/etc/shadow
as_root chmod 750 sysroot/root
as_root chmod 1777 sysroot/tmp sysroot/var/spool/mail
as_root chmod 710 sysroot/home/user

trap 'rm -f initramfs.tar.tmp exclude.tmp' EXIT HUP INT TERM

# It all stays in memory, so without what nothing there reads: translations,
# what man and Perl would, every terminal but the ones somebody may have, what
# the same zone's file is twice.
cat >exclude.tmp <<'EOF'
./var/db/xbps
./usr/lib/gcc/*/*/plugin
./usr/bin/lto-dump
./usr/share/doc
./usr/share/locale
./usr/share/info
./usr/share/man
./usr/share/texi2any
./usr/share/texinfo
./usr/bin/makeinfo
./usr/bin/pod2texi
./usr/bin/texi2any
./usr/bin/texi2dvi
./usr/bin/texi2pdf
./usr/bin/texindex
./usr/bin/pdftexi2dvi
./usr/share/vim/*/lang/*
./usr/share/zoneinfo/posix
./usr/share/zoneinfo/right
EOF

( cd sysroot && find usr/share/terminfo ! -type d | grep -Ev \
    '/(ansi|dumb|linux|screen|screen-256color|tmux|tmux-256color|vt100|vt102|vt220|xterm|xterm-16color|xterm-256color|xterm-color)$' \
    | sed 's|^|./|' ) >>exclude.tmp

if ! [ -e sysroot/usr/bin/gcc ]; then
    cat >>exclude.tmp <<'EOF'
./usr/include
./usr/lib/gcc
./usr/lib/pkgconfig
./usr/lib/*.a
./usr/lib/*.o
./usr/lib/*.modules.json
./usr/share/aclocal
./usr/share/os-test/include
./usr/share/os-test/namespace
./usr/share/os-test/out
./usr/share/pkgconfig
EOF
fi

# The same sysroot yields the same archive.
as_root tar --create --file=initramfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 \
    --anchored --wildcards --no-wildcards-match-slash \
    --exclude-from=exclude.tmp --exclude=./home/user .
as_root tar --append --file=initramfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=1000 --group=1000 \
    ./home/user
mv initramfs.tar.tmp "${IMAGE}"
rm -f exclude.tmp
trap - EXIT HUP INT TERM

ls -l "${IMAGE}"
