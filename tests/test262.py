#!/usr/bin/env python3
"""Runs test262 (tc39's conformance suite) through jsosc and the host runtime.

    tests/test262.py [PATH...]          default: the directories in DEFAULT
    tests/test262.py --update-known     rewrite test262.known from this run

test262 is fetched at a pinned commit into build/test262 (sparse: the
harness and the directories asked for). Each test is the harness
(assert.js, sta.js, doneprintHandle.js for async tests, its includes) and
the test, after an import from jsos:intrinsics, compiled as one module (so
in strict mode) and linked with the runtime (built once into
build/test262-runtime), by CC (cc unless the environment says). PASS
needs exit 0, and for async tests
Test262:AsyncTestComplete; negative runtime tests need the trap
"Uncaught <Type>...". Unhandled rejections aren't failures in test262, so
each test ends by draining the job queue and dropping them.

Skipped: noStrict/raw/module tests, tests using eval, and features or
harness files jsosc doesn't have yet (SKIP_FEATURES, SKIP_INCLUDES).
test262.known lists the tests expected to fail, with why; the run fails
only on a test failing that isn't listed, and reports listed ones that
pass now.
"""
import concurrent.futures, os, re, subprocess, sys, tempfile

COMMIT = "4e4505c343d64b3c25da2338f2594504b0728594"
DEFAULT = [
    "test/built-ins/Promise",
    "test/built-ins/AggregateError",
    "test/language/statements/async-function",
    "test/language/expressions/async-function",
    "test/language/expressions/async-arrow-function",
    "test/language/expressions/await",
    "test/language/statements/generators",
    "test/language/expressions/generators",
    "test/language/expressions/yield",
    "test/built-ins/GeneratorPrototype",
    "test/built-ins/GeneratorFunction",
    "test/language/statements/async-generator",
    "test/language/expressions/async-generator",
    "test/language/statements/for-await-of",
    "test/built-ins/AsyncGeneratorPrototype",
    "test/built-ins/AsyncGeneratorFunction",
    "test/built-ins/AsyncFromSyncIteratorPrototype",
    "test/built-ins/AsyncIteratorPrototype",
    "test/built-ins/Reflect",
    "test/language/expressions/tagged-template",
    "test/built-ins/String/raw",
]
SKIP_FEATURES = {"Proxy", "await-dictionary", "BigInt", "top-level-await", "explicit-resource-management"}
SKIP_INCLUDES = set()

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T262 = os.path.join(REPO, "build", "test262")
RUNTIME = os.path.join(REPO, "build", "test262-runtime")
LIB = os.path.join(RUNTIME, "libjsos.a")
JSOSC = ["node", os.path.join(REPO, "compiler", "src", "main.ts")]
KNOWN = os.path.join(REPO, "tests", "test262.known")


def git(*args):
    subprocess.run(["git", "-C", T262, *args], check=True, capture_output=True)


def fetch(paths):
    if not os.path.isdir(os.path.join(T262, ".git")):
        os.makedirs(T262, exist_ok=True)
        git("init", "-q")
        git("remote", "add", "origin", "https://github.com/tc39/test262.git")
        git("sparse-checkout", "init", "--cone")
    git("sparse-checkout", "set", "harness", *paths)
    have = subprocess.run(["git", "-C", T262, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if have != COMMIT:
        git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", COMMIT)
        git("checkout", "-q", COMMIT)


# The C compiler (CC, by default cc), with what the runtime and jsosc's C
# are built with: no errno for the square root, no fused multiply-adds.
CC = os.environ.get("CC", "cc")
CFLAGS = ["-march=x86-64", "-fno-math-errno", "-ffp-contract=off"]


def build():
    objs = []
    src = os.path.join(REPO, "kernel", "runtime", "src")
    os.makedirs(RUNTIME, exist_ok=True)
    # The runtime, and its platform layer on the host (with libc).
    files = [os.path.join(src, f) for f in sorted(os.listdir(src)) if f.endswith(".c")]
    files.append(os.path.join(REPO, "kernel", "runtime", "host", "host.c"))
    for c in files:
        o = os.path.join(RUNTIME, os.path.basename(c)[:-2] + ".o")
        objs.append(o)
        subprocess.run([CC, "-O1", "-g", *CFLAGS, "-c", c, "-o", o], check=True)
    if os.path.exists(LIB):
        os.remove(LIB)
    subprocess.run(["ar", "rcs", LIB, *objs], check=True)


def meta(src):
    m = re.search(r"/\*---(.*?)---\*/", src, re.S)
    text = m.group(1) if m else ""

    def listval(key):
        mm = re.search(rf"^{key}:\s*\[(.*?)\]", text, re.M)
        if mm:
            return [x.strip() for x in mm.group(1).split(",") if x.strip()]
        mm = re.search(rf"^{key}:\s*\n((?:\s+-\s*.*\n)+)", text, re.M)
        return [x.strip()[1:].strip() for x in mm.group(1).splitlines()] if mm else []

    neg = re.search(r"negative:\s*\n\s*phase:\s*(\w+)\s*\n\s*type:\s*(\w+)", text)
    return {"includes": listval("includes"), "flags": listval("flags"), "features": listval("features"),
            "negative": (neg.group(1), neg.group(2)) if neg else None}


def harness(name):
    with open(os.path.join(T262, "harness", name)) as f:
        return f.read()


def run(path):
    rel = os.path.relpath(path, os.path.join(T262, "test"))
    with open(path) as f:
        src = f.read()
    m = meta(src)
    if {"noStrict", "raw", "module"} & set(m["flags"]):
        return rel, "SKIP", "flags " + ",".join(m["flags"])
    missing = SKIP_FEATURES & set(m["features"]) or SKIP_INCLUDES & set(m["includes"])
    if missing:
        return rel, "SKIP", "needs " + ",".join(sorted(missing))
    if re.search(r"\beval\b", src):
        return rel, "SKIP", "needs eval"
    # A module's top-level `this` is undefined; test262's scripts mean the global object.
    src = src.replace("verifyProperty(this,", "verifyProperty(globalThis,")
    parts = ['import { print, runMicrotasks, takeUnhandledRejections } from "jsos:intrinsics";', harness("assert.js"), harness("sta.js")]
    if "async" in m["flags"]:
        # asyncHelpers.js wants $DONE on the global object, not just in scope.
        parts += [harness("doneprintHandle.js"), "globalThis.$DONE = $DONE;"]
    parts += [harness(i) for i in m["includes"]]
    parts += [src, "runMicrotasks(); takeUnhandledRejections();"]
    with tempfile.TemporaryDirectory() as d:
        js, cfile, exe = (os.path.join(d, n) for n in ("t.js", "t.c", "t"))
        with open(js, "w") as f:
            f.write("\n".join(parts))
        c = subprocess.run([*JSOSC, "--arch", "x86_64", js, "-o", cfile], capture_output=True, text=True)
        if m["negative"] and m["negative"][0] in ("parse", "resolution"):
            # An early error: jsosc (oxc) must refuse it.
            if c.returncode != 0:
                return rel, "PASS", ""
            return rel, "FAIL", f"expected a {m['negative'][0]} {m['negative'][1]}, but it compiled"
        if c.returncode != 0:
            err = (c.stderr.strip().splitlines() or ["?"])[0]
            return rel, "FAIL", "jsosc: " + re.sub(r"^.*?error: ", "", err)
        c = subprocess.run([CC, "-O0", *CFLAGS, "-I", os.path.join(REPO, "kernel", "runtime", "src"), cfile, LIB, "-lm", "-o", exe],
                           capture_output=True, text=True)
        if c.returncode != 0:
            return rel, "FAIL", "link: " + c.stderr.strip()[:200]
        try:
            r = subprocess.run([exe], capture_output=True, text=True, timeout=20)
        except subprocess.TimeoutExpired:
            return rel, "FAIL", "timeout"
    trap = re.search(r"jsos trap: (.*)", r.stderr)
    trap = trap.group(1) if trap else None
    if m["negative"]:
        phase, typ = m["negative"]
        if phase == "runtime" and trap and trap.startswith(f"Uncaught {typ}"):
            return rel, "PASS", ""
        return rel, "FAIL", f"expected a {phase} {typ}; exit {r.returncode} {trap or ''}"
    if r.returncode != 0:
        return rel, "FAIL", trap or f"exit {r.returncode}"
    if "async" in m["flags"] and "Test262:AsyncTestComplete" not in r.stdout:
        return rel, "FAIL", next((l for l in r.stdout.splitlines() if "AsyncTestFailure" in l), "no Test262:AsyncTestComplete")
    return rel, "PASS", ""


def read_known():
    known = {}
    if os.path.exists(KNOWN):
        with open(KNOWN) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#"):
                    test, _, why = line.partition(" ")
                    known[test] = why.strip()
    return known


def main():
    args = sys.argv[1:]
    update = "--update-known" in args
    paths = [a for a in args if not a.startswith("--")] or DEFAULT
    fetch(paths)
    build()
    files = []
    for p in paths:
        full = os.path.join(T262, p)
        if os.path.isdir(full):
            for root, _, names in os.walk(full):
                files += [os.path.join(root, n) for n in names if n.endswith(".js") and "_FIXTURE" not in n]
        else:
            files.append(full)
    files.sort()
    known = read_known()
    counts, failures, fixed = {}, {}, []
    with concurrent.futures.ThreadPoolExecutor(max_workers=os.cpu_count()) as ex:
        for rel, status, why in ex.map(run, files):
            counts[status] = counts.get(status, 0) + 1
            if status == "FAIL":
                failures[rel] = why
                if rel not in known:
                    print(f"NEW FAILURE {rel}: {why}")
            elif status == "PASS" and rel in known:
                fixed.append(rel)
    for rel in fixed:
        print(f"now passes (remove from test262.known): {rel}")
    print(" ".join(f"{k} {v}" for k, v in sorted(counts.items())))
    if update:
        with open(KNOWN, "w") as f:
            f.write("# test262 tests expected to fail (tests/test262.py), with why. Regenerate with --update-known.\n")
            for rel in sorted(failures):
                f.write(f"{rel} {known.get(rel) or failures[rel]}\n")
        return 0
    return 1 if any(rel not in known for rel in failures) else 0


sys.exit(main())
