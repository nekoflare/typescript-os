//! Boots the kernel (`kernel/`) in QEMU with KVM (made and run by
//! [`kernel_run`], with the top-level GNUmakefile):
//!
//! - `kernel_boots`: the kernel proper (`make test`), whose serial output
//!   must match `kernel/tests/session.expected`;
//! - `cases_in_kernel`: every `tests/cases/*.js` built as a kernel of its own
//!   (`make cases`), whose serial output must be what the host run of the
//!   case prints (`<name>.expected`), followed by `jsos trap: MESSAGE` for a
//!   case with `// expect-trap MESSAGE` (see cases.rs).
//!
//! Skipped, with a note, when KVM or the kernel's npm dependencies are missing.

use std::path::{Path, PathBuf};

use crate::{kernel_dir, kernel_run, repo_root, results};

#[test]
fn kernel_boots() {
    if kernel_dir().is_none() {
        return;
    }
    let run = kernel_run();
    assert!(results("x86_64").join("test.passed").exists(), "kernel boot test failed:\n{}", run.log);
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
    if kernel_dir().is_none() {
        return;
    }
    let run = kernel_run();
    let results = results("x86_64").join("cases");

    let mut cases: Vec<PathBuf> = std::fs::read_dir(repo_root().join("tests/cases"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "js"))
        .collect();
    cases.sort();
    let mut failures = Vec::new();
    for js in &cases {
        let name = js.file_name().unwrap().to_string_lossy();
        if let Err(e) = check_case(js, &results) {
            eprintln!("FAIL {name}\n{e}");
            failures.push(name.to_string());
        }
    }
    if !failures.is_empty() {
        eprintln!("make said:\n{}", run.log);
    }
    assert!(failures.is_empty(), "cases that differ in the kernel: {failures:?}");
}
