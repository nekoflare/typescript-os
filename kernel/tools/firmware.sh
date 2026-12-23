#! /bin/sh
# Firmware that drivers load into their devices (drivers/*/, DriverInfo's
# `firmware`), copied from this computer's, where its system has it
# (linux-firmware's packages), into kernel/firmware/, with its licence: the
# image then has it in /boot/drivers. It isn't ours, so nothing fetches it,
# and none is committed.
#
#   sh tools/firmware.sh [DIRECTORY]    (from kernel/; /lib/firmware)
set -e
from=${1:-/lib/firmware}
mkdir -p firmware

# $1: the file, as linux-firmware names it. $2: its licence.
get() {
    name=${1##*/}
    if [ -f "$from/$1" ]; then cp "$from/$1" "firmware/$name.new"
    elif [ -f "$from/$1.zst" ]; then zstd -dqfo "firmware/$name.new" "$from/$1.zst"
    elif [ -f "$from/$1.xz" ]; then xz -dc "$from/$1.xz" > "firmware/$name.new"
    else
        echo "there's no $1 in $from (nor .zst, .xz): linux-firmware's package has it" >&2
        return 1
    fi
    licence=
    for l in "$from/$2" /usr/share/licenses/*firmware*/"$2" /usr/share/doc/*firmware*/"$2"; do
        if [ -f "$l" ]; then licence=$l; break; fi
    done
    if [ -z "$licence" ]; then
        rm "firmware/$name.new"
        echo "$1 is here, but its licence ($2) isn't, which has to go with it" >&2
        return 1
    fi
    cp "$licence" "firmware/$2"
    mv "firmware/$name.new" "firmware/$name"
    chmod 644 "firmware/$name" "firmware/$2"
    touch "firmware/$name" "firmware/$2" # (newer than the image, for make)
    echo "kernel/firmware/$name, $(wc -c < "firmware/$name") bytes ($licence)"
}

# drivers/arc: GuC of the Arc B580 (guc/file.ts says which versions it takes).
get xe/bmg_guc_70.bin LICENSE.xe
