#!/usr/bin/env python3
# Reads the sampling profile `make perf` leaves in build/perf.txt ("profile:
# rip count" lines, from profileDump) and prints where the time went: by
# part of the kernel (the compiled TypeScript, the C runtime, Yoga, the rest
# of the platform layer), then by function, with build/jsos.elf's symbols.
# Run from kernel/ after make perf:
#   python3 tools/profile.py [how many functions, default 40]
import bisect
import glob
import subprocess
import sys

TOP = int(sys.argv[1]) if len(sys.argv) > 1 else 40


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

funcs = sorted(symbols("build/jsos.elf"))
starts = [a for a, _ in funcs]

samples = {}
lost = 0
for line in open("build/perf.txt", errors="replace"):
    if not line.startswith("profile: "):
        continue
    f = line.split()
    if f[1] == "lost":
        lost = int(f[2], 16)
        continue
    rip, n = int(f[1], 16), int(f[2], 16)
    i = bisect.bisect_right(starts, rip) - 1
    name = funcs[i][1] if i >= 0 else "?"
    samples[name] = samples.get(name, 0) + n

total = sum(samples.values())
if not total:
    sys.exit("no samples in build/perf.txt (run make perf first)")
print(f"{total} samples" + (f" ({lost} lost: the table was full)" if lost else ""))

by_part = {}
for name, n in samples.items():
    p = part_of.get(name, "platform")
    by_part[p] = by_part.get(p, 0) + n
print()
for p, n in sorted(by_part.items(), key=lambda x: -x[1]):
    print(f"{100 * n / total:6.2f}%  {p}")
print()
for name, n in sorted(samples.items(), key=lambda x: -x[1])[:TOP]:
    print(f"{100 * n / total:6.2f}%  {name}  ({part_of.get(name, 'platform')})")
