//! `jsos_handler` is laid out twice: by kernel/runtime/src/exception.h, per
//! architecture, and by jsosc for each `--arch` (src/arch.rs). For each
//! architecture, the size clang gives the struct must be the size of the
//! handler jsosc allocates for a `try`, and `prev` must be its last word.

use std::path::Path;
use std::process::Command;

const ARCHS: &[&str] = &["x86_64", "aarch64", "riscv64", "loongarch64"];

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("arch");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

/// sizeof(jsos_handler) / 8 and offsetof(prev) / 8 for `arch`, from clang.
fn c_layout(arch: &str) -> (usize, usize) {
    let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("../kernel/runtime/src");
    let src = scratch(&format!("{arch}.c"));
    std::fs::write(
        &src,
        "#include \"exception.h\"\nunsigned long long words = sizeof(jsos_handler) / 8, prev = offsetof(jsos_handler, prev) / 8;\n",
    )
    .unwrap();
    let out = Command::new("clang")
        .args([&format!("--target={arch}-unknown-none-elf"), "-ffreestanding", "-S", "-emit-llvm", "-o", "-"])
        .arg("-I")
        .arg(&runtime)
        .arg(&src)
        .output()
        .expect("failed to run clang");
    assert!(out.status.success(), "{arch}: {}", String::from_utf8_lossy(&out.stderr));
    let ir = String::from_utf8(out.stdout).unwrap();
    let global = |name: &str| -> usize {
        let line = ir.lines().find(|l| l.starts_with(&format!("@{name} ="))).unwrap();
        // `@words = dso_local global i64 9, align 8`
        let mut tokens = line.split_whitespace().skip_while(|t| *t != "i64");
        tokens.nth(1).unwrap().trim_end_matches(',').parse().unwrap()
    };
    (global("words"), global("prev"))
}

/// The words jsosc allocates for a handler, and where it finds `prev`.
fn jsosc_layout(arch: &str) -> (usize, usize) {
    let js = scratch("try.js");
    std::fs::write(&js, "try { throw 1; } catch (e) {}\n").unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_jsosc")).args(["--arch", arch]).arg(&js).output().unwrap();
    assert!(out.status.success(), "{arch}: {}", String::from_utf8_lossy(&out.stderr));
    let ir = String::from_utf8(out.stdout).unwrap();
    let alloca = ir.lines().find(|l| l.contains("%handler.") && l.contains("alloca [")).expect("no handler alloca");
    let words = alloca.split('[').nth(1).unwrap().split_whitespace().next().unwrap().parse().unwrap();
    let gep = ir.lines().find(|l| l.contains("getelementptr i8, ptr %handler.")).expect("no prev");
    let prev: usize = gep.rsplit(' ').next().unwrap().parse().unwrap();
    (words, prev / 8)
}

#[test]
fn handler_layout_matches_runtime() {
    for arch in ARCHS {
        let c = c_layout(arch);
        assert_eq!(c.1 + 1, c.0, "{arch}: prev isn't jsos_handler's last word");
        assert_eq!(jsosc_layout(arch), c, "{arch}: jsosc's handler (words, prev) differs from exception.h's");
    }
}
