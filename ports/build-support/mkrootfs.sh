#!/bin/sh

# Builds the packages named in $PKGS_TO_INSTALL (base is implied; "*" is all)
# and packs a root file system of them as $IMAGE (rootfs.tar), which the
# top-level GNUmakefile makes its disk image of, with every package built, as
# the repository the system installs from. Run it in the build directory.

set -e

: "${PKGS_TO_INSTALL=bc cmatrix dosfstools e2fsprogs fastfetch gcc git gptfdisk gtk3 lua m4 make mtools nyancat os-test oss python qemu taisei tree vim weston wine xorriso}"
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

# The kernel is a package too (tsos-kernel), of what kernel/GNUmakefile
# builds and installs, with the top-level GNUmakefile's toolchain and flags
# (install-kernel), as the image's is: packaged anew when it's another.
test -f "${source_dir}"/../kernel/.deps-obtained || "${source_dir}"/../kernel/get-deps
rm -rf kernel/install
make -C "${source_dir}"/.. ARCH="${ARCH}" install-kernel DESTDIR="${build_dir}"/kernel/install PREFIX=/usr/local
new=kernel/install/usr/local/share/jsos/jsos-"${ARCH}"
new_drivers=kernel/install/usr/local/share/jsos/drivers-"${ARCH}"
new_dlls=kernel/install/usr/local/share/jsos/System32-"${ARCH}"
mkdir -p "${new_drivers}" "${new_dlls}" kernel/drivers kernel/System32
if cmp -s "${new}" kernel/jsos && diff -r "${new_drivers}" kernel/drivers >/dev/null && diff -r "${new_dlls}" kernel/System32 >/dev/null && [ -n "$(find pkgs -maxdepth 1 -name 'tsos-kernel-*.xbps' 2>/dev/null)" ]; then
    :
else
    cp "${new}" kernel/jsos
    rm -rf kernel/drivers kernel/System32
    cp -r "${new_drivers}" kernel/drivers
    cp -r "${new_dlls}" kernel/System32
    "${source_dir}"/jinx rebuild tsos-kernel
fi
rm -rf kernel/install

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

# What XBPS knows of them, so that the first boot does what they do when
# they're installed (tsos-first-boot: xbps-reconfigure -a). It says where they
# came from, and when, which would make every archive another.
as_root sed -i -e "s|<string>${build_dir}/pkgs</string>|<string>/usr/share/tsos/repository</string>|" \
    -e '/<key>install-date<\/key>/{n;s|<string>[^<]*</string>|<string>1970-01-01 00:00 UTC</string>|}' \
    sysroot/var/db/xbps/pkgdb-0.38.plist

# Every package built, which the system installs from (its installer, or
# xbps-install), as there's no repository to download them from yet.
as_root mkdir -p sysroot/usr/share/tsos/repository sysroot/etc/xbps.d
as_root cp -l pkgs/*.xbps "pkgs/${ARCH}-repodata" sysroot/usr/share/tsos/repository/
echo "repository=/usr/share/tsos/repository" | as_root tee sysroot/etc/xbps.d/00-repository-live.conf >/dev/null

trap 'rm -f rootfs.tar.tmp' EXIT HUP INT TERM

# The same packages yield the same archive. /boot is the boot partition's,
# which has the kernel the image is made with.
as_root tar --create --file=rootfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 \
    --anchored --exclude=./var/db/xbps/lock --exclude='./boot/*' --exclude=./home/user .
as_root tar --append --file=rootfs.tar.tmp --directory=sysroot \
    --format=pax --pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f \
    --sort=name --mtime=@0 --numeric-owner --owner=1000 --group=1000 \
    ./home/user
mv rootfs.tar.tmp "${IMAGE}"
trap - EXIT HUP INT TERM

ls -l "${IMAGE}"
