#!/usr/bin/env python3
# Makes hot.txt, the functions jsosc inlines its fast paths in throughout
# (jsosc --hot; elsewhere only in loops), from the sampling profile `make
# perf` leaves in test-x86_64/profile.txt: each JavaScript function the profile
# has at least MIN samples in (on its own, inlined into another, or in a
# fast path it called), by its name in the source (debug information has its
# C name, which jsnames.py reads) and the base name of its file, `NAME|FILE`.
# The profile's names are the kernel's own functions only: what hot.txt has of
# files that are in libraries (DLLs, drivers' .sys) stays as it is.
# Run from kernel/ after make perf (make hot does both):
#   python3 tools/hot.py [PROFILE] [ELF] [MIN] > hot.txt
import bisect
import collections
import json
import os
import subprocess
import sys

from jsnames import js_name

KERNEL_BASE = 0xFFFFFFFF80000000
SOURCES = (".ts", ".tsx", ".js", ".mjs", ".cjs")


def in_libraries(elf):
    """The files of the libraries' modules, by their base names: mods.mk lists the modules, their source maps the files."""
    obj = os.path.join(os.path.dirname(elf), "..", os.path.basename(os.path.dirname(elf)).replace("bin-", "obj-", 1))
    files = set()
    for line in open(os.path.join(obj, "mods.mk")):
        if line.startswith("LIBRARY_") and not line.startswith("LIBRARY_IMPORTS_"):
            for module in line.split(":=")[1].split():
                with open(os.path.join(obj, "mods", module + ".js.map")) as f:
                    files |= {os.path.basename(s) for s in json.load(f)["sources"]}
    return files


def main():
    prof = sys.argv[1] if len(sys.argv) > 1 else "../test-x86_64/profile.txt"
    elf = sys.argv[2] if len(sys.argv) > 2 else "bin-x86_64/jsos"
    minimum = int(sys.argv[3]) if len(sys.argv) > 3 else 3
    # "profile: N* period rip ret1 ...": where the CPU was, and what called it.
    addr = lambda a: int(a, 16) if a.startswith("0x") else KERNEL_BASE + int(a, 16)
    stacks = []
    for line in open(prof):
        t = line.split()
        if len(t) < 4 or t[0] != "profile:" or not t[1].endswith("*"):
            continue
        stacks.append((addr(t[3]), addr(t[4]) if len(t) > 4 else None))
    rips = [s for s, _ in stacks]
    uniq = sorted(set(rips) | {r for _, r in stacks if r is not None})
    out = subprocess.run(["llvm-symbolizer", "--obj", elf, "--inlining", "--functions=short"],
                         input="".join(f"{a:#x}\n" for a in uniq), capture_output=True, text=True, check=True).stdout
    # Per address, its frames, innermost first: a name line and a FILE:LINE:COL line each.
    frames = {}
    for a, block in zip(uniq, out.strip("\n").split("\n\n")):
        ls = block.split("\n")
        frames[a] = {(js_name(ls[i]), os.path.basename(ls[i + 1].rsplit(":", 2)[0])) for i in range(0, len(ls) - 1, 2)}
    # A sample in a fast path that wasn't inlined (runtime/src/compiled.h's
    # jsosn_* and jsosc_* functions, a copy per module) counts for its caller.
    nm = subprocess.run(["llvm-nm", "-n", "--defined-only", elf], capture_output=True, text=True, check=True).stdout
    syms = [(int(a, 16), n) for a, k, n in (l.split()[:3] for l in nm.splitlines() if len(l.split()) >= 3) if k in "tT"]
    starts = [a for a, _ in syms]

    def helper(a):
        i = bisect.bisect_right(starts, a) - 1
        return i >= 0 and syms[i][1].startswith(("jsosn_", "jsosc_"))

    def js(fs):
        return {f for f in fs if f[1].endswith(SOURCES)}
    samples = collections.Counter()
    for rip, ret in stacks:
        here = js(frames.get(rip, ()))
        if not here and ret is not None and helper(rip):
            here = js(frames.get(ret, ()))
        for f in here:
            samples[f] += 1
    libraries = in_libraries(elf)
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../hot.txt")) as f:
        before = [tuple(line.strip().split("|")) for line in f if "|" in line and not line.startswith("#")]
    kept = {f for f in before if f[1] in libraries}
    hot = sorted({f for f, n in samples.items() if n >= minimum} | kept)
    print(f"# Made by tools/hot.py from make perf's profile ({len(rips)} samples): functions with {minimum} or more, and those of libraries' files ({len(kept)}) as they were before.")
    for name, file in hot:
        print(f"{name}|{file}")


main()
