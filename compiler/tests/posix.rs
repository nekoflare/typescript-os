//! The POSIX kernel (kernel/src/posix) and programs: `tests/posix/main.ts` is
//! a kernel of its own (`make posix` in kernel/) that runs
//! `tests/posix/programs/*.c` (by clang, without a libc) in user mode, and
//! what they print must match `tests/posix/expected`. In QEMU: x86-64 with
//! KVM, x86-64 as an AMD CPU (emulated), where a program's `sysenter` is an
//! invalid instruction the kernel takes for a call, and aarch64 (emulated).
//!
//! And `ports/abi/` must be what `kernel/tools/abi.mjs` makes of the
//! interface's definition.
//!
//! Skipped, with a note, where that's missing.

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// kernel/, or None (with a note) without its npm dependencies.
fn kernel_dir() -> Option<PathBuf> {
    let kernel = repo_root().join("kernel");
    if !kernel.join("node_modules/.bin/esbuild").exists() {
        eprintln!("skipping the POSIX programs: run `npm install` in kernel/ first");
        return None;
    }
    Some(kernel)
}

fn run(cmd: &mut Command) {
    let out = cmd.output().unwrap_or_else(|e| panic!("{cmd:?}: {e}"));
    assert!(out.status.success(), "{cmd:?} failed:\n{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

fn make(kernel: &Path, args: &[&str]) {
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get());
    run(Command::new("make").arg("-C").arg(kernel).arg(format!("-j{jobs}")).args(args).arg(concat!("JSOSC=", env!("CARGO_BIN_EXE_jsosc"))).arg("BUILD_JSOSC=:"));
}

fn check(serial: &Path) {
    let printed = std::fs::read_to_string(serial).unwrap().replace('\r', "");
    let expected = std::fs::read_to_string(repo_root().join("tests/posix/expected")).unwrap_or_default();
    assert!(printed == expected, "{} has:\n{printed}--- expected:\n{expected}", serial.display());
}

#[test]
fn abi_headers() {
    let Some(kernel) = kernel_dir() else { return };
    run(Command::new("node").args(["tools/abi.mjs", "--check"]).current_dir(kernel));
}

#[test]
fn programs() {
    let Some(kernel) = kernel_dir() else { return };
    if !Path::new("/dev/kvm").exists() {
        eprintln!("skipping the POSIX programs: no /dev/kvm");
        return;
    }
    make(&kernel, &["posix", "posix-amd"]);
    check(&kernel.join("build/posix/serial"));
    check(&kernel.join("build/posix/serial-amd"));
}

#[test]
fn programs_aarch64() {
    let Some(kernel) = kernel_dir() else { return };
    if Command::new("qemu-system-aarch64").arg("--version").output().is_err() {
        eprintln!("skipping the POSIX programs on aarch64: no qemu-system-aarch64");
        return;
    }
    make(&kernel, &["ARCH=aarch64", "posix"]);
    check(&kernel.join("build/aarch64/posix/serial"));
}
