//! End-to-end tests: compile each `tests/cases/*.js` with jsosc, link it with
//! the host runtime via clang, run it, and compare stdout with `<name>.expected`.
//! A case whose source contains `// expect-trap` must exit abnormally.

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

fn run_case(js: &Path, out_dir: &Path) -> Result<(), String> {
    let name = js.file_stem().unwrap().to_str().unwrap();
    let ll = out_dir.join(format!("{name}.ll"));
    let exe = out_dir.join(name);
    let runtime = repo_root().join("runtime/src");

    let out = Command::new(env!("CARGO_BIN_EXE_jsosc")).arg(js).arg("-o").arg(&ll).output().unwrap();
    if !out.status.success() {
        return Err(format!("jsosc failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }

    let out = Command::new("clang")
        .args(["-O2", "-Wno-override-module", "-o"])
        .arg(&exe)
        .arg(&ll)
        .arg(runtime.join("ops.c"))
        .arg(runtime.join("host.c"))
        .arg("-lm")
        .output()
        .unwrap();
    if !out.status.success() {
        return Err(format!("clang failed:\n{}", String::from_utf8_lossy(&out.stderr)));
    }

    let out = Command::new(&exe).output().unwrap();
    let source = std::fs::read_to_string(js).unwrap();
    let expect_trap = source.contains("// expect-trap");
    if out.status.success() == expect_trap {
        return Err(format!(
            "exit status {} (expected {}); stderr:\n{}",
            out.status,
            if expect_trap { "a trap" } else { "success" },
            String::from_utf8_lossy(&out.stderr)
        ));
    }

    let expected = std::fs::read_to_string(js.with_extension("expected")).unwrap_or_default();
    let actual = String::from_utf8_lossy(&out.stdout);
    if actual != expected {
        return Err(format!("stdout mismatch\n--- expected\n{expected}--- actual\n{actual}"));
    }
    Ok(())
}

#[test]
fn cases() {
    let out_dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("cases");
    std::fs::create_dir_all(&out_dir).unwrap();

    let mut cases: Vec<PathBuf> = std::fs::read_dir(repo_root().join("tests/cases"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "js"))
        .collect();
    cases.sort();
    assert!(!cases.is_empty(), "no test cases found");

    let mut failures = Vec::new();
    for case in &cases {
        let name = case.file_name().unwrap().to_string_lossy();
        match run_case(case, &out_dir) {
            Ok(()) => eprintln!("ok   {name}"),
            Err(e) => {
                eprintln!("FAIL {name}\n{e}");
                failures.push(name.to_string());
            }
        }
    }
    assert!(failures.is_empty(), "failed cases: {failures:?}");
}
