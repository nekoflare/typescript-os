//! Boots the kernel (`kernel/`) in QEMU with KVM:
//!
//! - `kernel_boots`: the kernel proper (`make test`), whose serial output
//!   must match `kernel/test.expected`;
//! - `cases_in_kernel`: every `tests/cases/*.js` built as a kernel of its own
//!   (`make cases`), whose serial output must be what the host run of the
//!   case prints (`<name>.expected`), followed by `jsos trap: MESSAGE` for a
//!   case with `// expect-trap MESSAGE` (see tests/cases.rs).
//!
//! Skipped, with a note, when KVM or the kernel's npm dependencies are missing.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

/// The two tests share kernel/build.
static KERNEL_BUILD: Mutex<()> = Mutex::new(());

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// kernel/, or None (with a note) if it can't be booted here.
fn kernel_dir() -> Option<PathBuf> {
    let kernel = repo_root().join("kernel");
    if !Path::new("/dev/kvm").exists() {
        eprintln!("skipping kernel boot test: no /dev/kvm");
        return None;
    }
    if !kernel.join("node_modules/.bin/tsc").exists() {
        eprintln!("skipping kernel boot test: run `npm install` in kernel/ first");
        return None;
    }
    Some(kernel)
}

fn make(kernel: &Path, args: &[&str]) -> std::process::Output {
    Command::new("make")
        .arg("-C")
        .arg(kernel)
        .args(args)
        .arg(concat!("JSOSC=", env!("CARGO_BIN_EXE_jsosc")))
        .arg("BUILD_JSOSC=:")
        .output()
        .expect("failed to run make")
}

#[test]
fn kernel_boots() {
    let Some(kernel) = kernel_dir() else { return };
    let _lock = KERNEL_BUILD.lock().unwrap_or_else(|e| e.into_inner());
    // In parallel: after a change to jsosc every module is compiled again.
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get());
    let out = make(&kernel, &[&format!("-j{jobs}"), "test"]);
    assert!(
        out.status.success(),
        "kernel boot test failed:\n{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn check_case(js: &Path, results: &Path) -> Result<(), String> {
    let name = js.file_stem().unwrap().to_str().unwrap();
    let source = std::fs::read_to_string(js).unwrap();
    let trap = source.lines().find_map(|l| l.strip_prefix("// expect-trap")).map(str::trim);
    let expected = std::fs::read_to_string(js.with_extension("expected")).unwrap_or_default();

    let Ok(status) = std::fs::read_to_string(results.join(format!("{name}.status"))) else {
        return Err("not built or not run (see the make output above)".into());
    };
    let serial = std::fs::read_to_string(results.join(format!("{name}.serial"))).unwrap_or_default();
    // isa-debug-exit: QEMU exits with 1 when jsos_main returns, 3 on a trap.
    let want_status = if trap.is_some() { "3" } else { "1" };
    if status.trim() != want_status {
        return Err(format!("QEMU exit status {} (expected {want_status}); serial:\n{serial}", status.trim()));
    }
    let ok = match trap {
        None => serial == expected,
        Some("") => serial.strip_prefix(expected.as_str()).is_some_and(|rest| rest.starts_with("jsos trap: ")),
        Some(msg) => serial == format!("{expected}jsos trap: {msg}\n"),
    };
    if !ok {
        let trap_line = trap.map(|m| format!("jsos trap: {m}\n")).unwrap_or_default();
        return Err(format!("serial output differs from the host's\n--- expected\n{expected}{trap_line}--- actual\n{serial}"));
    }
    Ok(())
}

#[test]
fn cases_in_kernel() {
    let Some(kernel) = kernel_dir() else { return };
    let _lock = KERNEL_BUILD.lock().unwrap_or_else(|e| e.into_inner());
    let results = kernel.join("build/cases");
    // Boot every case again, even if its kernel is unchanged.
    if let Ok(entries) = std::fs::read_dir(&results) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x == "status" || x == "serial") {
                std::fs::remove_file(p).unwrap();
            }
        }
    }
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get().min(8));
    let out = make(&kernel, &["-k", &format!("-j{jobs}"), "cases"]);
    if !out.status.success() {
        eprintln!("make cases failed:\n{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }

    let mut cases: Vec<PathBuf> = std::fs::read_dir(repo_root().join("tests/cases"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "js"))
        .collect();
    cases.sort();
    let mut failures = Vec::new();
    for js in &cases {
        let name = js.file_name().unwrap().to_string_lossy();
        match check_case(js, &results) {
            Ok(()) => eprintln!("ok   {name}"),
            Err(e) => {
                eprintln!("FAIL {name}\n{e}");
                failures.push(name.to_string());
            }
        }
    }
    assert!(failures.is_empty(), "cases that differ in the kernel: {failures:?}");
}
