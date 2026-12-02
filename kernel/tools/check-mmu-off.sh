#!/bin/sh
# Checks an object's code that runs with the MMU off (paging, on
# loongarch64), before the kernel is where it was linked (platform/ARCH/:
# the Linux boot protocol's entry).
# Such code runs at whatever address the bootloader chose, so it may only
# refer to anything PC-relatively: every relocation in SECTIONS (all but
# debug info when none are named) must be a PC-relative kind or the low 12
# bits of an address paired with one (the Image's offset from its link
# address is a multiple of 2 MiB, so those are the same either way). And
# it may call nothing outside itself but what ALLOWED names: a memset the
# compiler made of a loop is the kernel's, which assumes the MMU on
# (ALLOWED "-": don't check, for assembly whose later parts call out).
#
#   check-mmu-off.sh READELF NM OBJ "ALLOWED SYMBOLS" [SECTION...]
set -eu
readelf=$1 nm=$2 obj=$3 allowed=$4
shift 4

pcrel='(R_AARCH64_(ADR_PREL_PG_HI21|ADR_PREL_LO21|ADD_ABS_LO12_NC|LDST(8|16|32|64|128)_ABS_LO12_NC|CALL26|JUMP26|CONDBR19|TSTBR14|LD_PREL_LO19|PREL(16|32|64))|R_LARCH_(PCALA_HI20|PCALA_LO12|PCREL20_S2|B16|B21|B26|CALL36|RELAX|ALIGN))$'

# "Relocation section '.rela.text.boot' at offset ..." headers, then entries.
bad=$("$readelf" -rW "$obj" | awk -v want="$*" -v pcrel="$pcrel" '
  /^Relocation section/ {
    sec = $3; gsub(/\047/, "", sec); sub(/^\.rela/, "", sec)
    if (want == "") check = sec !~ /^\.debug/
    else { check = 0; n = split(want, w, " "); for (i = 1; i <= n; i++) if (w[i] == sec) check = 1 }
    next
  }
  check && $3 ~ /^R_/ && $3 !~ pcrel { print sec ": " $3 " " $5 }
')
if [ -n "$bad" ]; then
  echo "$obj: code that runs with the MMU off has relocations that aren't PC-relative:" >&2
  echo "$bad" >&2
  exit 1
fi

[ "$allowed" = - ] && exit 0
for s in $("$nm" -u "$obj" | awk '{ print $NF }'); do
  case " $allowed " in
    *" $s "*) ;;
    *) echo "$obj: code that runs with the MMU off calls or uses $s, from outside" >&2; exit 1 ;;
  esac
done
