//! The emulator and the POSIX kernel (kernel/src/riscv, kernel/src/posix) on
//! the host: `tests/posix/main.ts`, bundled by the kernel's esbuild, compiled
//! by jsosc and linked with the runtime and `tests/posix/machine.c`, runs
//! `tests/posix/programs/*.c` (riscv64, by clang, without a libc) interpreted
//! and by the JIT. What that prints must match `tests/posix/expected`.
//!
//! Skipped, with a note, when the kernel's npm dependencies are missing or
//! the host isn't x86-64 (the JIT's only host).

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

fn run(cmd: &mut Command) -> String {
    let out = cmd.output().unwrap_or_else(|e| panic!("{cmd:?}: {e}"));
    assert!(out.status.success(), "{cmd:?} failed:\n{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn programs() {
    let root = repo_root();
    let esbuild = root.join("kernel/node_modules/.bin/esbuild");
    if !cfg!(target_arch = "x86_64") || !esbuild.exists() {
        eprintln!("skipping the POSIX programs: not x86-64, or run `npm install` in kernel/ first");
        return;
    }
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("posix");
    std::fs::create_dir_all(&dir).unwrap();
    let posix = root.join("tests/posix");

    let mut names: Vec<String> = std::fs::read_dir(posix.join("programs")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "c")).map(|p| p.file_stem().unwrap().to_str().unwrap().to_string()).collect();
    names.sort();
    for name in &names {
        run(Command::new("clang")
            .args(["--target=riscv64-unknown-linux-gnu", "-march=rva23u64", "-mabi=lp64d", "-O2", "-ffreestanding", "-fno-stack-protector", "-nostdlib", "-static", "-fuse-ld=lld", "-Wall", "-Wno-unused-function", "-o"])
            .arg(dir.join(name))
            .arg(posix.join(format!("programs/{name}.c"))));
    }

    let (js, ll) = (dir.join("main.js"), dir.join("main.ll"));
    run(Command::new(&esbuild).arg(posix.join("main.ts")).args(["--bundle", "--format=esm", "--external:jsos:intrinsics", "--log-level=warning"]).arg(format!("--outfile={}", js.display())));
    run(Command::new(env!("CARGO_BIN_EXE_jsosc")).arg(&js).arg("-o").arg(&ll));
    let flags = ["-O2", "-march=x86-64-v3", "-Wno-override-module"];
    let mut sources: Vec<PathBuf> = std::fs::read_dir(root.join("runtime/src")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "c") && p.file_name().unwrap() != "host_nolibc.c").collect();
    sources.push(posix.join("machine.c"));
    let objects: Vec<PathBuf> = std::thread::scope(|s| {
        let handles: Vec<_> = sources
            .iter()
            .map(|c| {
                let o = dir.join(c.file_name().unwrap()).with_extension("o");
                s.spawn(move || {
                    run(Command::new("clang").args(flags).arg("-c").arg(c).arg("-o").arg(&o));
                    o
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let exe = dir.join("posix");
    run(Command::new("clang").args(flags).arg("-o").arg(&exe).arg(&ll).args(&objects).arg("-lm"));

    let printed = run(Command::new(&exe).env("PROGRAMS", &dir).env("NAMES", names.join(" ")));
    let expected = std::fs::read_to_string(posix.join("expected")).unwrap_or_default();
    assert!(printed == expected, "printed:\n{printed}--- expected:\n{expected}");
}
