#!/bin/sh
# kernel/tools/limine.sh DIR: Limine as the ports build it
# (ports/host-recipes/limine), unpacked into DIR as Limine's binary release
# has it: the `limine` tool, the EFI loaders and limine-bios.sys side by side
# (the top-level GNUmakefile's limine-binary).
# Jinx builds it in ports/build-x86_64 when there's no package of the recipes'
# version and revision there yet (any build directory's has every architecture's
# Limine). Makes that need it at once wait for each other here; Jinx refuses to
# run while another Jinx does (a ports build), and then this fails.

set -e

dir=$1
ports="$(cd "$(dirname "$0")/../../ports" && pwd -P)"
build="${ports}/build-x86_64"

mkdir -p "$(dirname "${dir}")"
exec 9>"${dir}.lock"
flock 9

# (Another make may have done it while this one waited.)
if [ -x "${dir}/limine" ] && [ "${dir}/limine" -nt "${ports}/recipes/limine/recipe" ] \
    && [ "${dir}/limine" -nt "${ports}/host-recipes/limine/recipe" ]; then
    exit 0
fi

version="$(. "${ports}/recipes/limine/recipe" && echo "${version}")"
revision="$(. "${ports}/host-recipes/limine/recipe" && echo "${revision}")"
pkg="${build}/host-pkgs/limine-${version}_${revision}.x86_64.xbps"
if [ ! -f "${pkg}" ]; then
    mkdir -p "${build}"
    ( cd "${build}" && { [ -f .jinx-parameters ] || ../jinx init .. ARCH=x86_64; } && ../jinx update -b host:limine )
fi

rm -rf "${dir}.new"
mkdir -p "${dir}.new"
tar -xf "${pkg}" -C "${dir}.new" ./usr/local/bin/limine ./usr/local/share/limine
mv "${dir}.new"/usr/local/bin/limine "${dir}.new"/usr/local/share/limine/* "${dir}.new"/
rm -rf "${dir:?}.new/usr"
rm -rf "${dir}"
mv "${dir}.new" "${dir}"
touch "${dir}/limine"
