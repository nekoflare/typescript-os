#!/bin/bash
# build.sh [DIR]: Mesa's tools for the yardstick, and xe2c, in DIR (default:
# $XE2_MESA, or ~/.cache/jsos-staged/xe2-mesa), from a copy of the sources the
# ports have (MESA_SOURCES). Nothing is downloaded and nothing opens the GPU.
# Mako, which Mesa's build needs, is taken from a flatpak runtime if Python
# doesn't have it.
set -e
here=$(cd "$(dirname "$0")" && pwd)
to=${1:-${XE2_MESA:-$HOME/.cache/jsos-staged/xe2-mesa}}
from=${MESA_SOURCES:-$HOME/Desktop/Projects/JSOS/ports/sources/mesa}
mkdir -p "$to"
export PYTHONPATH="$to/py" PYTHONDONTWRITEBYTECODE=1
if ! python3 -c 'import mako' 2>/dev/null; then
  mako=$(find /var/lib/flatpak/runtime -type d -path '*/site-packages/mako' 2>/dev/null | head -n 1)
  [ -n "$mako" ] || { echo "Mesa's build needs Python's mako"; exit 1; }
  mkdir -p "$to/py"
  cp -r "$mako" "$to/py/"
fi
if [ ! -d "$to/src" ]; then
  cp -a --reflink=auto "$from" "$to/src"
  # Without a driver Mesa builds no NIR, and only the compilers are wanted.
  sed -i 's/^with_gfx_compute = \[/&\n  with_intel_tools,/' "$to/src/meson.build"
fi
mkdir -p "$to/src/src/intel/yardstick"
grep -q "subdir('yardstick')" "$to/src/src/intel/meson.build" ||
  echo "subdir('yardstick')" >> "$to/src/src/intel/meson.build"
for f in xe2c.c xe2decode.c meson.build; do
  cmp -s "$here/$f" "$to/src/src/intel/yardstick/$f" || cp "$here/$f" "$to/src/src/intel/yardstick/$f"
done
if [ ! -f "$to/build/build.ninja" ]; then
  meson setup "$to/build" "$to/src" --wrap-mode=nodownload -Dbuildtype=debugoptimized \
    -Dplatforms= -Dglx=disabled -Degl=disabled -Dgbm=disabled -Dopengl=false \
    -Dgles1=disabled -Dgles2=disabled -Dgallium-drivers= -Dvulkan-drivers= \
    -Dtools=intel -Dintel-elk=false -Dllvm=disabled -Dvalgrind=disabled \
    -Dlibunwind=disabled -Dlmsensors=disabled -Dspirv-tools=disabled -Dbuild-tests=true
fi
nice -n 19 ionice -c3 ninja -C "$to/build" -j"${J:-2}" \
  src/intel/compiler/gen/gentool src/intel/yardstick/xe2c src/intel/yardstick/xe2decode \
  src/intel/tools/aubinator src/intel/tools/aubinator_error_decode \
  src/intel/tools/intel_dev_info src/intel/executor/executor
