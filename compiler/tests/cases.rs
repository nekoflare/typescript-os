//! End-to-end tests: compile each `tests/cases/*.js` with jsosc, link it with
//! the host runtime via clang, run it, and compare stdout with `<name>.expected`.
//! A case with a line `// expect-trap MESSAGE` must exit abnormally after
//! printing `jsos trap: MESSAGE` (or any trap, if MESSAGE is empty).
//!
//! Each `tests/errors/*.js` must be rejected by jsosc. Its first line is
//! `// error LINE:COL: MESSAGE`, and stderr must contain `:LINE:COL: error: MESSAGE`.
//!
//! Each `runtime/tests/*.c` is a C program (defining `jsos_main`) linked with
//! the runtime; it must exit successfully.

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

const RUNTIME: &[&str] = &["ops.c", "jsstring.c", "object.c", "function.c", "builtins.c", "map.c", "exception.c", "symbol.c", "math.c", "regexp.c", "iterator.c", "number.c", "numparse.c", "jsmath.c", "global.c", "gc.c", "host.c"];

/// Link `main_file` (LLVM IR or C) with the host runtime into `exe`.
fn link(main_file: &Path, exe: &Path) -> Result<(), String> {
    let runtime = repo_root().join("runtime/src");
    let out = Command::new("clang")
        .args(["-O2", "-march=x86-64-v3", "-Wall", "-Wno-override-module", "-o"])
        .arg(exe)
        .arg(main_file)
        .args(RUNTIME.iter().map(|f| runtime.join(f)))
        .output()
        .unwrap();
    if !out.status.success() {
        return Err(format!("clang failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }
    Ok(())
}

fn run_case(js: &Path, out_dir: &Path) -> Result<(), String> {
    let name = js.file_stem().unwrap().to_str().unwrap();
    let ll = out_dir.join(format!("{name}.ll"));
    let exe = out_dir.join(name);

    let out = Command::new(env!("CARGO_BIN_EXE_jsosc")).arg(js).arg("-o").arg(&ll).output().unwrap();
    if !out.status.success() {
        return Err(format!("jsosc failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }
    link(&ll, &exe)?;

    let out = Command::new(&exe).output().unwrap();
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
    link(c, &exe)?;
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

fn run_all(files: &[PathBuf], run: impl Fn(&Path) -> Result<(), String>) {
    let mut failures = Vec::new();
    for case in files {
        let name = case.file_name().unwrap().to_string_lossy();
        match run(case) {
            Ok(()) => eprintln!("ok   {name}"),
            Err(e) => {
                eprintln!("FAIL {name}\n{e}");
                failures.push(name.to_string());
            }
        }
    }
    assert!(failures.is_empty(), "failed cases: {failures:?}");
}

#[test]
fn cases() {
    let out_dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("cases");
    std::fs::create_dir_all(&out_dir).unwrap();
    run_all(&files_with_ext("tests/cases", "js"), |js| run_case(js, &out_dir));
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
