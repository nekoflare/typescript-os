#!/bin/sh
# Our shaders on the real Arc B580, under Linux (README.md: read it first).
#
#   run.sh prepare [STEP...]            makes the jobs, and tries them without
#                                       the card
#   run.sh stand-in [--go-on] [STEP...] the whole run, by a made-up card
#   run.sh [--go-on] [STEP...]          THE REAL ONE: from the first step that
#                                       hasn't passed yet, or these. It stops
#                                       at the first thing that's wrong;
#                                       --go-on: not at a wrong picture
#
# The real one is refused unless the file CARD-OK is there, which only whoever
# the user has said "now" to makes, right before; and it stops when that goes:
#
#   ~/.cache/jsos-staged/arc-notes/CARD-OK
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../.."
ok=$HOME/.cache/jsos-staged/arc-notes/CARD-OK
data=${XE2_CARD:-$HOME/.cache/jsos-staged/xe2-card}
export XE2_CARD="$data"
mkdir -p "$data"

# What needs no card can't see one.
without_card() {
  if command -v bwrap >/dev/null && bwrap --dev-bind / / --tmpfs /dev/dri true 2>/dev/null
  then bwrap --dev-bind / / --tmpfs /dev/dri "$@"
  else "$@"
  fi
}

case ${1:-} in
prepare)
  shift
  without_card node tests/xe2/card/prepare.mjs "$@"
  exit ;;
stand-in)
  shift
  if [ -z "${XE2_STAND_IN_OK:-}" ]; then
    XE2_STAND_IN_OK=$(mktemp)
    export XE2_STAND_IN_OK
    trap 'rm -f "$XE2_STAND_IN_OK"' EXIT
  fi
  without_card node tests/xe2/card/run.mjs --stand-in "$@"
  exit ;;
esac
for step in "$@"; do
  case $step in
  --go-on) ;;
  '' | *[!0-9]*) sed -n '2,18s/^# \{0,1\}//p' "$0"; exit 2 ;;
  esac
done

if [ ! -f "$ok" ]; then
  echo "The card isn't touched: there's no $ok."
  echo "It's made when the user has said \"now\", by whoever they said it to, and by nobody else."
  exit 2
fi
if [ "$(id -u)" = 0 ]; then
  echo "Not as root."
  exit 2
fi
exec node tests/xe2/card/run.mjs "$@"
