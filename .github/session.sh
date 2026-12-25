#!/bin/bash
# The scripted session on GitHub's machines: that it runs to its end, and
# prints what it should but for what's the machine's: numbers, how an
# interrupt is wired (COM1's is another in each version of QEMU), and which
# of a network card's addresses comes first.
# (`make test-session` compares them too, so its own verdict isn't asked.)
make -j"$(nproc)" ROOTFS= TEST_MEMORY=8G test-session
serial=test-x86_64/serial.txt
[ -s "$serial" ] || { echo "FAIL: it printed nothing"; exit 1; }
code=0
grep -a "jsos trap" "$serial" && code=1
[ "$(tail -n 1 "$serial" | tr -d '\r')" = "shell: script done" ] || { echo "FAIL: it didn't get to its end"; code=1; }
normal() {
  sed -E 's/\r$//; s/0x[0-9A-Fa-f]+|\b[0-9A-F]{6,}\b/N/g; s/[0-9]+(\.[0-9]+)?/N/g; s/(IRQ N) \([^)]*\)/\1/' "$1" |
    awk '/^ethN: (DHCP|IPv6): / { addresses[++n] = $0; next } { print } END { for (i = 1; i <= n; i++) print addresses[i] | "sort" }'
}
if diff <(normal kernel/tests/session.expected) <(normal "$serial") > session.diff; then
  echo "The session printed what it should"
else
  echo "FAIL: the session differs from kernel/tests/session.expected (<: expected)"
  cat session.diff
  code=1
fi
exit $code
