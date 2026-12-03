//! The integration tests, one binary so that they run at the same time (cargo
//! runs test binaries one after another).
//!
//! What boots in QEMU on x86-64 is made and run by one make (`make -k -j`)
//! at the top level, as two in test-x86_64/ at once would race: the
//! scripted session (`test`), the cases' kernels (`cases`) and the POSIX
//! kernel's programs (`posix`, `posix-amd`). The first test that needs it
//! runs it ([`kernel_run`]); each checks its own part of what it left.

mod arch;
mod boot;
mod cases;
mod posix;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// Where the top-level GNUmakefile leaves what the tests of `arch` boot and
/// print.
pub fn results(arch: &str) -> PathBuf {
    repo_root().join(format!("test-{arch}"))
}

/// kernel/, or None (with a note) if what boots can't be tested here.
pub fn kernel_dir() -> Option<PathBuf> {
    let kernel = repo_root().join("kernel");
    if !Path::new("/dev/kvm").exists() {
        eprintln!("skipping the kernel boot tests: no /dev/kvm");
        return None;
    }
    if !kernel.join("node_modules/.bin/tsc").exists() {
        eprintln!("skipping the kernel boot tests: run `npm install` in kernel/ first");
        return None;
    }
    Some(kernel)
}

/// `make` at the top level with this jsosc, in parallel. The kernel's
/// dependencies (kernel/get-deps) are fetched first, once, as two makes
/// that each fetched them would race.
pub fn make(args: &[&str]) -> std::process::Output {
    static DEPS: OnceLock<()> = OnceLock::new();
    DEPS.get_or_init(|| {
        let _ = Command::new("make").arg("-C").arg(repo_root()).arg("kernel/.deps-obtained").status();
    });
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get());
    Command::new("make")
        .arg("-C")
        .arg(repo_root())
        .arg(format!("-j{jobs}"))
        .args(args)
        .arg(concat!("JSOSC=", env!("CARGO_BIN_EXE_jsosc")))
        .arg("BUILD_JSOSC=:")
        .output()
        .expect("failed to run make")
}

/// What the one make said (for failures' messages), once it's done.
pub struct KernelRun {
    pub log: String,
}

/// Makes and runs everything x86-64 that boots, once (see above): what each
/// test checks is removed first, so that only this run's results count.
pub fn kernel_run() -> &'static KernelRun {
    static RUN: OnceLock<KernelRun> = OnceLock::new();
    RUN.get_or_init(|| {
        let results = results("x86_64");
        let _ = std::fs::remove_file(results.join("test.passed"));
        for f in ["posix/serial", "posix/serial-amd"] {
            let _ = std::fs::remove_file(results.join(f));
        }
        if let Ok(entries) = std::fs::read_dir(results.join("cases")) {
            for e in entries.flatten() {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "status" || x == "serial") {
                    std::fs::remove_file(p).unwrap();
                }
            }
        }
        let out = make(&["-k", "test", "cases", "posix", "posix-amd"]);
        KernelRun { log: format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)) }
    })
}
