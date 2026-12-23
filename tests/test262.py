#!/usr/bin/env python3
"""Runs test262 (tc39's conformance suite) through jsosc and the host runtime.

    tests/test262.py [PATH...]          default: the directories in DEFAULT
    tests/test262.py --update-known     rewrite test262.known from this run
    tests/test262.py --all              everything of the language and its built-ins
    tests/test262.py --shard I/N ...    only the I-th of N parts of it (from 1)
    tests/test262.py --report FILE ...  also write what came of each test, as JSON
    tests/test262.py --summary FILE...  what such reports come to, together, as Markdown

All of it is tens of thousands of tests, each compiled and linked: GitHub
runs it, in parts (.github/workflows/test262.yml).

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
import collections, concurrent.futures, json, os, re, subprocess, sys, tempfile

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
ALL = ["test/built-ins", "test/language"]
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


def summary(files):
    """Markdown of what the reports in `files` come to: by directory, and why tests fail most often."""
    results = {}
    for name in files:
        with open(name) as f:
            results.update(json.load(f))
    dirs, why = {}, collections.Counter()
    for rel, (status, reason) in results.items():
        dirs.setdefault("/".join(rel.split("/")[:2]), collections.Counter())[status] += 1
        if status == "FAIL":
            # What differs from test to test (values, names) out, so that the same reasons are counted together.
            why[re.sub(r"«[^»]*»|\b\d+\b|`[^`]*`|'[^']*'", "…", reason)[:120].replace("|", "\\|")] += 1
    total = collections.Counter(status for status, _ in results.values())
    run = total["PASS"] + total["FAIL"]
    out = [f"## test262: {total['PASS']} of {run} pass ({100 * total['PASS'] / max(run, 1):.1f}%), {total['SKIP']} skipped", ""]
    out += ["| Directory | Pass | Fail | Skipped |", "|---|--:|--:|--:|"]
    out += [f"| {d} | {c['PASS']} | {c['FAIL']} | {c['SKIP']} |" for d, c in sorted(dirs.items(), key=lambda x: (-x[1]["FAIL"], x[0]))]
    out += ["", "| Why tests fail, most often first | Tests |", "|---|--:|"]
    out += [f"| {reason} | {n} |" for reason, n in why.most_common(40)]
    return "\n".join(out)


def main():
    args = sys.argv[1:]
    if args[:1] == ["--summary"]:
        print(summary(args[1:]))
        return 0

    def option(name):
        if name not in args:
            return None
        i = args.index(name)
        if i + 1 == len(args):
            sys.exit(f"{name} needs a value")
        value = args[i + 1]
        del args[i : i + 2]
        return value

    shard, report = option("--shard"), option("--report")
    part = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", shard or "1/1")
    if not part or int(part[1]) > int(part[2]):
        sys.exit(f"--shard: I/N, not {shard}")
    update = "--update-known" in args
    every = "--all" in args
    if update and (shard or every):
        sys.exit("--update-known is for whole runs of what's checked")
    paths = [a for a in args if not a.startswith("--")] or (ALL if every else DEFAULT)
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
    # Every N-th, so that slow directories are spread over the parts.
    files = files[int(part[1]) - 1 :: int(part[2])]
    known = read_known()
    counts, failures, fixed, results = {}, {}, [], {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=os.cpu_count()) as ex:
        for rel, status, why in ex.map(run, files):
            counts[status] = counts.get(status, 0) + 1
            results[rel] = (status, why)
            if status == "FAIL":
                failures[rel] = why
                if rel not in known:
                    print(f"NEW FAILURE {rel}: {why}")
            elif status == "PASS" and rel in known:
                fixed.append(rel)
    for rel in fixed:
        print(f"now passes (remove from test262.known): {rel}")
    print(" ".join(f"{k} {v}" for k, v in sorted(counts.items())))
    if report:
        with open(report, "w") as f:
            json.dump(results, f)
    if update:
        with open(KNOWN, "w") as f:
            f.write("# test262 tests expected to fail (tests/test262.py), with why. Regenerate with --update-known.\n")
            for rel in sorted(failures):
                f.write(f"{rel} {known.get(rel) or failures[rel]}\n")
        return 0
    # (test262.known is only of DEFAULT: what else fails, --all is there to find out.)
    return 1 if not every and any(rel not in known for rel in failures) else 0


sys.exit(main())
