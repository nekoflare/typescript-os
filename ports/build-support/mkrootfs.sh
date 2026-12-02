#!/bin/sh

# Builds the packages named in $PKGS_TO_INSTALL (base is implied; "*" is all)
# and packs a root file system of them as $IMAGE (rootfs.tar), which the
# kernel's Makefile makes its disk image of. Run it in the build directory.

set -e

: "${PKGS_TO_INSTALL=bc cmatrix dosfstools e2fsprogs fastfetch gcc git gtk3 limine lua m4 make mtools nyancat os-test oss python tree vim weston xbps xorriso}"
: "${IMAGE=rootfs.tar}"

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
    build-x86_64)  ARCH=x86_64  ;;
    build-aarch64) ARCH=aarch64 ;;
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

trap 'rm -f rootfs.tar.tmp' EXIT HUP INT TERM

# The same packages yield the same archive (what XBPS notes of them has dates).
as_root tar --create --file=rootfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 \
    --anchored --exclude=./var/db/xbps --exclude=./home/user .
as_root tar --append --file=rootfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=1000 --group=1000 \
    ./home/user
mv rootfs.tar.tmp "${IMAGE}"
trap - EXIT HUP INT TERM

ls -l "${IMAGE}"
