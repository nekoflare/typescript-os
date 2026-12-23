#!/bin/bash
# The scripted session on GitHub's machines: that it runs to its end, and
# prints what it should but for numbers, as those are the machine's.
# (`make test-session` compares them too, so its own verdict isn't asked.)
make -j"$(nproc)" ROOTFS= TEST_MEMORY=8G test-session
serial=test-x86_64/serial.txt
[ -s "$serial" ] || { echo "FAIL: it printed nothing"; exit 1; }
code=0
grep -a "jsos trap" "$serial" && code=1
[ "$(tail -n 1 "$serial" | tr -d '\r')" = "shell: script done" ] || { echo "FAIL: it didn't get to its end"; code=1; }
numbers='s/0x[0-9A-Fa-f]+/N/g; s/[0-9]+(\.[0-9]+)?/N/g; s/\r$//'
if diff <(sed -E "$numbers" kernel/tests/session.expected) <(sed -E "$numbers" "$serial") > session.diff; then
  echo "The session printed what it should"
else
  echo "FAIL: the session differs from kernel/tests/session.expected (<: expected)"
  cat session.diff
  code=1
fi
exit $code
