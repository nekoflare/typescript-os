#!/usr/bin/env python3
# Reads the sampling profile `make perf` leaves in build/perf.txt ("profile:
# rip ret1 ret2 ..." lines, from profileDump: where the CPU was and the
# return addresses up the stack) and prints where the time went: by part of
# the kernel (the compiled TypeScript, the C runtime, Yoga, the rest of the
# platform layer), by function on its own (self) and with what it called
# (inclusive), and for the functions given with --callers (default: the
# busiest runtime functions), the compiled TypeScript that called them.
# Run from kernel/ after make perf:
#   python3 tools/profile.py [-n how many, default 30] [--callers NAME ...]
import argparse
import bisect
import collections
import glob
import subprocess
import sys

ap = argparse.ArgumentParser()
ap.add_argument("-n", type=int, default=30)
ap.add_argument("--callers", nargs="*")
args = ap.parse_args()


def symbols(path):
    out = subprocess.run(["llvm-nm", "-n", "--defined-only", path], capture_output=True, text=True, check=True).stdout
    for line in out.splitlines():
        parts = line.split(maxsplit=2)
        if len(parts) == 3 and parts[1] in "tTwW":
            yield int(parts[0], 16), parts[2]


# Which part each function is from, by the object file defining it.
PARTS = [
    ("compiled TypeScript", ["build/main.o"]),
    ("C runtime", glob.glob("build/runtime/*.o")),
    ("Yoga", glob.glob("build/yoga/**/*.o", recursive=True) + ["build/platform/layout.o", "build/platform/cxx.o"]),
    ("platform", glob.glob("build/platform/*.o")),
]
part_of = {}
for part, objs in PARTS:
    for o in objs:
        for _, name in symbols(o):
            part_of.setdefault(name, part)
part = lambda name: part_of.get(name, "platform")

funcs = sorted(symbols("build/jsos.elf"))
starts = [a for a, _ in funcs]


def name_at(addr):
    i = bisect.bisect_right(starts, addr) - 1
    return funcs[i][1] if i >= 0 else "?"


stacks = []
lost = 0
for line in open("build/perf.txt", errors="replace"):
    if not line.startswith("profile: "):
        continue
    f = line.split()[1:]
    if f[0] == "lost":
        lost = int(f[1], 16)
        continue
    addrs = [int(a, 16) for a in f]
    # Return addresses point after the call: look up the byte before.
    stacks.append([name_at(addrs[0])] + [name_at(a - 1) for a in addrs[1:]])

total = len(stacks)
if not total:
    sys.exit("no samples in build/perf.txt (run make perf first)")
pct = lambda n: f"{100 * n / total:6.2f}%"
print(f"{total} samples" + (f" ({lost} lost: the buffer was full)" if lost else ""))

self_time = collections.Counter(s[0] for s in stacks)
inclusive = collections.Counter(n for s in stacks for n in set(s))
by_part = collections.Counter(part(s[0]) for s in stacks)

print("\nby part (self)")
for p, n in by_part.most_common():
    print(f"{pct(n)}  {p}")
print("\nself")
for name, n in self_time.most_common(args.n):
    print(f"{pct(n)}  {name}  ({part(name)})")
print("\ninclusive")
for name, n in inclusive.most_common(args.n):
    print(f"{pct(n)}  {name}  ({part(name)})")

targets = args.callers
if targets is None:
    targets = [n for n, _ in self_time.most_common() if part(n) == "C runtime"][:6]
for t in targets:
    callers = collections.Counter()
    for s in stacks:
        if t not in s:
            continue
        above = s[s.index(t) + 1 :]
        ts = next((n for n in above if part(n) == "compiled TypeScript"), "(no TypeScript caller)")
        callers[ts] += 1
    print(f"\n{t}: {pct(inclusive[t])} inclusive, from")
    for name, n in callers.most_common(12):
        print(f"  {pct(n)}  {name}")
