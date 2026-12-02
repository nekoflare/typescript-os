//! End-to-end tests: compile each `tests/cases/*.js` with jsosc, link it with
//! the host runtime via clang, run it, and compare stdout with `<name>.expected`.
//! A case with a line `// expect-trap MESSAGE` must exit abnormally after
//! printing `jsos trap: MESSAGE` (or any trap, if MESSAGE is empty).
//!
//! Each `tests/errors/*.js` must be rejected by jsosc. Its first line is
//! `// error LINE:COL: MESSAGE`, and stderr must contain `:LINE:COL: error: MESSAGE`.
//!
//! Each `tests/modules/NAME/` is a program of several ES modules: each
//! `.js` file in it (and its subdirectories) is compiled on its own with
//! `--module-id` (its path without `.js`; `main.js` is the `--entry`), they
//! are linked together, and stdout must match `NAME/expected`.
//!
//! Each `runtime/tests/*.c` is a C program (defining `jsos_main`) linked with
//! the runtime; it must exit successfully.
//!
//! `JSOS_CFLAGS` in the environment adds flags for the runtime:
//! `-DJSOS_GC_STRESS -DJSOS_GC_VERIFY` runs everything with collections every
//! few allocations, each minor one checking the write barrier first.
//!
//! The cases also run on aarch64, riscv64 and loongarch64, under qemu-user
//! (skipped, with a note, without `qemu-aarch64`/`qemu-riscv64`/`qemu-loongarch64`): jsosc's `--arch`,
//! the runtime built for that Linux, without libc (runtime/src/host_nolibc.c
//! instead of host.c), linked statically by ld.lld.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

const RUNTIME: &[&str] = &["ops.c", "jsstring.c", "object.c", "function.c", "builtins.c", "map.c", "exception.c", "symbol.c", "math.c", "regexp.c", "iterator.c", "number.c", "numparse.c", "jsmath.c", "global.c", "typedarray.c", "json.c", "promise.c", "async.c", "generator.c", "asyncgen.c", "gc.c", "tls.c", "bigint.c", "date.c", "random.c", "encoding.c"];

const CFLAGS: &[&str] = &["-O2", "-Wall", "-Wno-override-module"];

/// Where the cases are built and run.
#[derive(Clone, Copy)]
struct Target {
    /// jsosc's `--arch`, and the Linux triple's.
    arch: &'static str,
    /// Run natively, with libc (host.c); else under qemu-user (host_nolibc.c).
    native: bool,
}

const NATIVE: Target = Target { arch: "x86_64", native: true };
const AARCH64: Target = Target { arch: "aarch64", native: false };
const RISCV64: Target = Target { arch: "riscv64", native: false };
const LOONGARCH64: Target = Target { arch: "loongarch64", native: false };

impl Target {
    fn cflags(self) -> Vec<String> {
        let mut f: Vec<String> = CFLAGS.iter().map(|s| s.to_string()).collect();
        // More for the runtime, e.g. JSOS_CFLAGS="-DJSOS_GC_STRESS -DJSOS_GC_VERIFY"
        // to collect every few allocations and check the write barrier.
        f.extend(std::env::var("JSOS_CFLAGS").unwrap_or_default().split_whitespace().map(String::from));
        if self.native {
            f.push("-march=x86-64-v3".into());
        } else {
            f.extend([format!("--target={}-unknown-linux-gnu", self.arch), "-ffreestanding".into(), "-fno-math-errno".into(), "-fno-stack-protector".into()]);
            if self.arch == "aarch64" {
                // libgcc, which clang may find and count on, isn't linked.
                f.push("-mno-outline-atomics".into());
            }
        }
        f
    }

    fn host(self) -> &'static str {
        if self.native { "host.c" } else { "host_nolibc.c" }
    }

    fn qemu(self) -> String {
        format!("qemu-{}", self.arch)
    }

    /// Runs `exe` (under qemu when not native).
    fn run(self, exe: &Path) -> std::process::Output {
        if self.native {
            Command::new(exe).output().unwrap()
        } else {
            Command::new(self.qemu()).arg(exe).output().unwrap()
        }
    }

    /// Whether this machine can run it (or a note why not).
    fn available(self) -> bool {
        if self.native {
            return true;
        }
        let ok = Command::new(self.qemu()).arg("--version").output().is_ok_and(|o| o.status.success());
        if !ok {
            eprintln!("skipping the {} cases: no {}", self.arch, self.qemu());
        }
        ok
    }
}

/// The runtime's object files, compiled once per test binary and target (in
/// parallel) and shared by every case: recompiling the runtime for each case
/// was most of the suite's time.
fn runtime_objects(t: Target) -> Result<&'static [PathBuf], String> {
    static OBJECTS: [OnceLock<Result<Vec<PathBuf>, String>>; 4] = [OnceLock::new(), OnceLock::new(), OnceLock::new(), OnceLock::new()];
    let slot = match t.arch {
        "x86_64" => 0,
        "aarch64" => 1,
        "riscv64" => 2,
        _ => 3,
    };
    OBJECTS[slot]
        .get_or_init(|| {
            let src = repo_root().join("runtime/src");
            let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("runtime-objects-{}", t.arch));
            std::fs::create_dir_all(&dir).unwrap();
            let flags = t.cflags();
            let host = t.host();
            let results: Vec<Result<PathBuf, String>> = std::thread::scope(|s| {
                let handles: Vec<_> = RUNTIME
                    .iter()
                    .chain([&host])
                    .map(|f| {
                        let (c, o) = (src.join(f), dir.join(f).with_extension("o"));
                        let flags = &flags;
                        s.spawn(move || {
                            let out = Command::new("clang").args(flags).arg("-c").arg(&c).arg("-o").arg(&o).output().unwrap();
                            if out.status.success() {
                                Ok(o)
                            } else {
                                Err(format!("clang failed on {f}:\n{}", String::from_utf8_lossy(&out.stderr)))
                            }
                        })
                    })
                    .collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });
            results.into_iter().collect()
        })
        .as_deref()
        .map_err(Clone::clone)
}

/// Link `main_file` (LLVM IR or C) with the host runtime into `exe`: by
/// clang with libc natively, else compiled by clang and linked statically by
/// ld.lld, with nothing else.
fn link(t: Target, main_file: &Path, exe: &Path) -> Result<(), String> {
    link_all(t, &[main_file.to_path_buf()], exe)
}

/// Like `link`, for several files (a program's modules).
fn link_all(t: Target, files: &[PathBuf], exe: &Path) -> Result<(), String> {
    let objects = runtime_objects(t)?;
    let out = if t.native {
        Command::new("clang").args(t.cflags()).arg("-o").arg(exe).args(files).args(objects).output().unwrap()
    } else {
        let mut objs = Vec::new();
        for (i, f) in files.iter().enumerate() {
            let o = exe.with_extension(format!("{i}.o"));
            let out = Command::new("clang").args(t.cflags()).arg("-c").arg(f).arg("-o").arg(&o).output().unwrap();
            if !out.status.success() {
                return Err(format!("clang failed:\n{}", String::from_utf8_lossy(&out.stderr)));
            }
            objs.push(o);
        }
        Command::new("ld.lld").arg("-static").arg("-o").arg(exe).args(&objs).args(objects).output().unwrap()
    };
    if !out.status.success() {
        return Err(format!("linking failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }
    Ok(())
}

fn run_case(t: Target, js: &Path, out_dir: &Path) -> Result<(), String> {
    let name = js.file_stem().unwrap().to_str().unwrap();
    let ll = out_dir.join(format!("{name}.ll"));
    let exe = out_dir.join(name);

    // Natively with debug information (-g), elsewhere without: both are compiled.
    let debug: &[&str] = if t.native { &["-g"] } else { &[] };
    let out = Command::new(env!("CARGO_BIN_EXE_jsosc")).args(["--arch", t.arch]).args(debug).arg(js).arg("-o").arg(&ll).output().unwrap();
    if !out.status.success() {
        return Err(format!("jsosc failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }
    link(t, &ll, &exe)?;

    let out = t.run(&exe);
    let source = std::fs::read_to_string(js).unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    let trap = source.lines().find_map(|l| l.strip_prefix("// expect-trap")).map(str::trim);
    if out.status.success() == trap.is_some() {
        return Err(format!(
            "exit status {} (expected {}); stderr:\n{stderr}",
            out.status,
            if trap.is_some() { "a trap" } else { "success" },
        ));
    }
    if let Some(msg) = trap {
        if !stderr.contains(&format!("jsos trap: {msg}")) {
            return Err(format!("expected trap `{msg}`; stderr:\n{stderr}"));
        }
    }

    let expected = std::fs::read_to_string(js.with_extension("expected")).unwrap_or_default();
    let actual = String::from_utf8_lossy(&out.stdout);
    if actual != expected {
        return Err(format!("stdout mismatch\n--- expected\n{expected}--- actual\n{actual}"));
    }
    Ok(())
}

/// The `.js` files under `dir`, as paths relative to it.
fn js_files_under(dir: &Path, rel: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir.join(rel)).unwrap().map(|e| e.unwrap().path()).collect();
    entries.sort();
    for p in entries {
        let name = rel.join(p.file_name().unwrap());
        if p.is_dir() {
            js_files_under(dir, &name, out);
        } else if p.extension().is_some_and(|e| e == "js") {
            out.push(name);
        }
    }
}

fn run_modules(t: Target, dir: &Path, out_dir: &Path) -> Result<(), String> {
    let name = dir.file_name().unwrap().to_str().unwrap();
    let build = out_dir.join(name);
    std::fs::create_dir_all(&build).unwrap();
    let mut modules = Vec::new();
    js_files_under(dir, Path::new(""), &mut modules);
    let mut lls = Vec::new();
    for m in &modules {
        let id = m.with_extension("").to_str().unwrap().to_string();
        let ll = build.join(format!("{}.ll", id.replace('/', "__")));
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_jsosc"));
        cmd.args(["--arch", t.arch, "-g", "--module-id", &id]);
        if id == "main" {
            cmd.arg("--entry");
        }
        let out = cmd.arg(dir.join(m)).arg("-o").arg(&ll).output().unwrap();
        if !out.status.success() {
            return Err(format!("jsosc failed on {id}:\n{}", String::from_utf8_lossy(&out.stderr)));
        }
        lls.push(ll);
    }
    let exe = build.join("program");
    link_all(t, &lls, &exe)?;
    let out = t.run(&exe);
    if !out.status.success() {
        return Err(format!("exit status {}; stderr:\n{}", out.status, String::from_utf8_lossy(&out.stderr)));
    }
    let expected = std::fs::read_to_string(dir.join("expected")).unwrap_or_default();
    let actual = String::from_utf8_lossy(&out.stdout);
    if actual != expected {
        return Err(format!("stdout mismatch\n--- expected\n{expected}--- actual\n{actual}"));
    }
    Ok(())
}

fn check_error(js: &Path) -> Result<(), String> {
    let source = std::fs::read_to_string(js).unwrap();
    let first = source.lines().next().unwrap_or_default();
    let Some(spec) = first.strip_prefix("// error ") else {
        return Err("first line must be `// error LINE:COL: MESSAGE`".into());
    };
    let (pos, message) = spec.split_once(": ").ok_or("missing `: ` after LINE:COL")?;
    let want = format!(":{pos}: error: {message}");

    let out = Command::new(env!("CARGO_BIN_EXE_jsosc")).arg(js).arg("-o").arg("/dev/null").output().unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.success() {
        return Err("jsosc accepted the program".into());
    }
    if !stderr.contains(&want) {
        return Err(format!("expected stderr to contain\n  {want}\ngot\n  {stderr}"));
    }
    Ok(())
}

fn run_c_test(c: &Path, out_dir: &Path) -> Result<(), String> {
    let exe = out_dir.join(c.file_stem().unwrap());
    link(NATIVE, c, &exe)?;
    let out = Command::new(&exe).output().unwrap();
    if !out.status.success() {
        return Err(format!(
            "exit status {}\nstdout:\n{}stderr:\n{}",
            out.status,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}

fn files_with_ext(dir: &str, ext: &str) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(repo_root().join(dir))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == ext))
        .collect();
    files.sort();
    assert!(!files.is_empty(), "no test cases found in {dir}");
    files
}

/// Runs every file through `run` on a few threads; reports them in order.
fn run_all(files: &[PathBuf], run: impl Fn(&Path) -> Result<(), String> + Sync) {
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get()).min(files.len());
    let next = AtomicUsize::new(0);
    let results: Vec<Mutex<Option<Result<(), String>>>> = files.iter().map(|_| Mutex::new(None)).collect();
    std::thread::scope(|s| {
        for _ in 0..jobs {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= files.len() {
                    break;
                }
                *results[i].lock().unwrap() = Some(run(&files[i]));
            });
        }
    });
    let mut failures = Vec::new();
    for (case, result) in files.iter().zip(results) {
        let name = case.file_name().unwrap().to_string_lossy();
        match result.into_inner().unwrap().unwrap() {
            Ok(()) => eprintln!("ok   {name}"),
            Err(e) => {
                eprintln!("FAIL {name}\n{e}");
                failures.push(name.to_string());
            }
        }
    }
    assert!(failures.is_empty(), "failed cases: {failures:?}");
}

fn cases_on(t: Target, dir: &str) {
    if !t.available() {
        return;
    }
    let out_dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(dir);
    std::fs::create_dir_all(&out_dir).unwrap();
    run_all(&files_with_ext("tests/cases", "js"), |js| run_case(t, js, &out_dir));
}

#[test]
fn cases() {
    cases_on(NATIVE, "cases");
}

#[test]
fn cases_aarch64() {
    cases_on(AARCH64, "cases-aarch64");
}

#[test]
fn cases_riscv64() {
    cases_on(RISCV64, "cases-riscv64");
}

#[test]
fn cases_loongarch64() {
    cases_on(LOONGARCH64, "cases-loongarch64");
}

fn module_programs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(repo_root().join("tests/modules")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs
}

fn modules_on(t: Target, dir: &str) {
    if !t.available() {
        return;
    }
    let out_dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(dir);
    run_all(&module_programs(), |d| run_modules(t, d, &out_dir));
}

#[test]
fn modules() {
    modules_on(NATIVE, "modules");
}

#[test]
fn modules_aarch64() {
    modules_on(AARCH64, "modules-aarch64");
}

#[test]
fn errors() {
    run_all(&files_with_ext("tests/errors", "js"), check_error);
}

#[test]
fn runtime() {
    let out_dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("runtime");
    std::fs::create_dir_all(&out_dir).unwrap();
    run_all(&files_with_ext("runtime/tests", "c"), |c| run_c_test(c, &out_dir));
}
