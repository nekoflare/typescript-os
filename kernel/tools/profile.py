#!/usr/bin/env python3
# Reads the sampling profile the top level's `make perf` leaves in
# test-x86_64/profile.txt (QEMU's debug console; test-x86_64/perf.txt,
# serial, on machines without one) ("profile:
# rip ret1 ret2 ..." lines, from profileDump: where the CPU was and the
# return addresses up the stack) and prints where the time went: by part of
# the kernel (the compiled TypeScript, the C runtime, the rest of the
# platform layer), by function on its own (self) and with what it called
# (inclusive), and for the functions given with --callers (default: the
# busiest runtime functions), the compiled TypeScript that called them.
# With --alloc it reads the allocation profile instead ("alloc: kind size
# marks ret1 ..." lines: a sample every N bytes the GC hands out) and prints
# where the bytes went: by cell kind and size, by the runtime function that
# asked the GC, and by compiled TypeScript function (self and inclusive).
# Run from kernel/ after make perf:
#   python3 tools/profile.py [-n how many, default 30] [--callers NAME ...] [--alloc]
import os
import argparse
import bisect
import collections
import glob
import subprocess
import sys


KERNEL_BASE = 0xFFFFFFFF80000000


def addr(t):
    """A dumped address: 0x... as it is, else a hex offset from the kernel's base."""
    return int(t, 16) if t.startswith("0x") else KERNEL_BASE + int(t, 16)


def counted(f):
    """A dumped row's repeat count ("N*" first, from merging identical rows) and its fields."""
    if f and f[0].endswith("*"):
        return int(f[0][:-1]), f[1:]
    return 1, f

# (From kernel/.) What make perf left, and what it booted.
RESULTS = "../test-x86_64"
OBJ = "obj-x86_64"
ELF = "bin-x86_64/jsos"


def dump_lines():
    """The dump's lines: profile.txt (the debug console) and perf.txt (serial)."""
    for path in (f"{RESULTS}/profile.txt", f"{RESULTS}/perf.txt"):
        if os.path.exists(path):
            yield from open(path, errors="replace")

ap = argparse.ArgumentParser()
ap.add_argument("-n", type=int, default=30)
ap.add_argument("--callers", nargs="*")
ap.add_argument("--alloc", action="store_true")
args = ap.parse_args()


def symbols(path):
    out = subprocess.run(["llvm-nm", "-n", "--defined-only", path], capture_output=True, text=True, check=True).stdout
    for line in out.splitlines():
        parts = line.split(maxsplit=2)
        if len(parts) == 3 and parts[1] in "tTwW":
            yield int(parts[0], 16), parts[2]


# Which part each function is from, by the object file defining it.
PARTS = [
    ("compiled TypeScript", [f"{OBJ}/main.o"]),
    ("C runtime", glob.glob(f"{OBJ}/runtime/src/*.o") + glob.glob(f"{OBJ}/sdk/*.o")),
    ("platform", glob.glob(f"{OBJ}/platform/*.o")),
]
part_of = {}
for part, objs in PARTS:
    for o in objs:
        for _, name in symbols(o):
            part_of.setdefault(name, part)
part = lambda name: part_of.get(name, "platform")

funcs = sorted(symbols(ELF))
starts = [a for a, _ in funcs]


def name_at(addr):
    i = bisect.bisect_right(starts, addr) - 1
    return funcs[i][1] if i >= 0 else "?"


KINDS = {1: "values", 2: "bytes", 3: "string (latin-1)", 4: "string (utf-16)", 5: "object", 6: "symbol"}


def alloc_report():
    samples = []  # (kind, size, weight in marks, stack of names)
    every = lost = 0
    for line in dump_lines():
        if not line.startswith("alloc: "):
            continue
        f = line.split()[1:]
        if f[0] in ("every", "lost"):
            v = int(f[1], 16)
            every, lost = (v, lost) if f[0] == "every" else (every, v)
            continue
        count, f = counted(f)
        kind, size, marks = (int(x, 16) for x in f[:3])
        marks *= count
        names = [name_at(addr(a) - 1) for a in f[3:]]
        # Drop the sampler and the GC itself.
        while names and (names[0] in ("alloc_sample", "sample", "jsos_gc_alloc") or part(names[0]) == "platform"):
            names.pop(0)
        samples.append((kind, size, marks, names))
    total = sum(m for _, _, m, _ in samples)
    if not total:
        sys.exit(f"no allocation samples in {RESULTS}/perf.txt (run make perf first)")
    mib = lambda m: f"{m * every / 1048576:8.1f} MiB"
    pct = lambda n: f"{100 * n / total:6.2f}%"
    print(f"{mib(total)} allocated, sampled every {every} bytes" + (f" ({lost} marks lost)" if lost else ""))

    def table(title, counter):
        print(f"\n{title}")
        for k, n in counter.most_common(args.n):
            print(f"{pct(n)} {mib(n)}  {k}")

    table("by cell kind", collections.Counter({KINDS.get(k, k): 0 for k, *_ in samples}) + collections.Counter(
        sum((collections.Counter({KINDS.get(k, k): m}) for k, _, m, _ in samples), collections.Counter())))
    sizes = collections.Counter()
    for k, sz, m, _ in samples:
        sizes[f"{KINDS.get(k, k)}, {sz} B cells"] += m
    table("by kind and cell size", sizes)
    asker = collections.Counter()
    ts_self = collections.Counter()
    ts_incl = collections.Counter()
    for _, _, m, names in samples:
        asker[next((n for n in names if part(n) != "compiled TypeScript"), names[0] if names else "?") if names and part(names[0]) != "compiled TypeScript" else "(compiled code directly)"] += m
        ts = [n for n in names if part(n) == "compiled TypeScript"]
        ts_self[ts[0] if ts else "(no TypeScript caller)"] += m
        for n in set(ts):
            ts_incl[n] += m
    table("by runtime function asking the GC", asker)
    table("by TypeScript function (self: the innermost on the stack)", ts_self)
    table("by TypeScript function (inclusive; stacks are cut at 25 frames)", ts_incl)
    for t in args.callers or []:
        callers = collections.Counter()
        for _, _, m, names in samples:
            if t in names:
                above = names[names.index(t) + 1 :]
                callers[next((n for n in above if part(n) == "compiled TypeScript"), "(none)")] += m
        table(f"{t}: called from", callers)


if args.alloc:
    alloc_report()
    sys.exit()

stacks = []
lost = 0
for line in dump_lines():
    if not line.startswith("profile: "):
        continue
    f = line.split()[1:]
    if f[0] == "lost":
        lost = int(f[1], 16)
        continue
    count, f = counted(f)
    addrs = [addr(a) for a in f]
    # Return addresses point after the call: look up the byte before.
    stack = [name_at(addrs[0])] + [name_at(a - 1) for a in addrs[1:]]
    stacks.extend([stack] * count)

total = len(stacks)
if not total:
    sys.exit(f"no samples in {RESULTS}/perf.txt (run make perf first)")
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
