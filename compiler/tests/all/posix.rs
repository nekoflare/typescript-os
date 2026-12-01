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

use std::path::Path;
use std::process::Command;

use crate::{kernel_dir, kernel_run, make, repo_root};

fn run(cmd: &mut Command) {
    let out = cmd.output().unwrap_or_else(|e| panic!("{cmd:?}: {e}"));
    assert!(out.status.success(), "{cmd:?} failed:\n{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

fn check(serial: &Path, log: &str) {
    let Ok(printed) = std::fs::read_to_string(serial) else { panic!("no {} (make said:\n{log})", serial.display()) };
    let printed = printed.replace('\r', "");
    let expected = std::fs::read_to_string(repo_root().join("tests/posix/expected")).unwrap_or_default();
    assert!(printed == expected, "{} has:\n{printed}--- expected:\n{expected}", serial.display());
}

#[test]
fn abi_headers() {
    let kernel = repo_root().join("kernel");
    if !kernel.join("node_modules/.bin/esbuild").exists() {
        eprintln!("skipping the ABI headers' check: run `npm install` in kernel/ first");
        return;
    }
    run(Command::new("node").args(["tools/abi.mjs", "--check"]).current_dir(kernel));
}

#[test]
fn programs() {
    let Some(kernel) = kernel_dir() else { return };
    let run = kernel_run(&kernel);
    check(&kernel.join("build/posix/serial"), &run.log);
    check(&kernel.join("build/posix/serial-amd"), &run.log);
}

#[test]
fn programs_aarch64() {
    let kernel = repo_root().join("kernel");
    if !kernel.join("node_modules/.bin/esbuild").exists() {
        eprintln!("skipping the POSIX programs on aarch64: run `npm install` in kernel/ first");
        return;
    }
    if Command::new("qemu-system-aarch64").arg("--version").output().is_err() {
        eprintln!("skipping the POSIX programs on aarch64: no qemu-system-aarch64");
        return;
    }
    let out = make(&kernel, &["ARCH=aarch64", "posix"]);
    let log = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(out.status.success(), "make ARCH=aarch64 posix failed:\n{log}");
    check(&kernel.join("build/aarch64/posix/serial"), &log);
}
