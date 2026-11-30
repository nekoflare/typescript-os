//! The emulator and the POSIX kernel (kernel/src/riscv, kernel/src/posix) on
//! Linux: `tests/posix/main.ts`, bundled by the kernel's esbuild, compiled
//! by jsosc and linked with the runtime and `tests/posix/machine.c`, runs
//! `tests/posix/programs/*.c` (riscv64, by clang, without a libc) interpreted
//! and by the JIT. What that prints must match `tests/posix/expected`.
//!
//! The same for aarch64, by the JIT only, under qemu-aarch64 (skipped, with a
//! note, where there's none): its part of `expected` is the "(jit)" one.
//!
//! And `ports/abi/` must be what `kernel/tools/abi.mjs` makes of the
//! interface's definition.
//!
//! Skipped, with a note, when the kernel's npm dependencies are missing or
//! the host isn't x86-64.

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

/// Whether the programs can be run here (or a note why not).
fn available() -> bool {
    let ok = cfg!(target_arch = "x86_64") && repo_root().join("kernel/node_modules/.bin/esbuild").exists();
    if !ok {
        eprintln!("skipping the POSIX programs: not x86-64, or run `npm install` in kernel/ first");
    }
    ok
}

/// What the programs print, run on `arch`.
fn programs_on(arch: &str) -> String {
    let root = repo_root();
    let native = arch == "x86_64";
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("posix-{arch}"));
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
    std::fs::write(dir.join("NAMES"), names.join("\n")).unwrap();

    let (js, ll) = (dir.join("main.js"), dir.join("main.ll"));
    run(Command::new(root.join("kernel/node_modules/.bin/esbuild"))
        .arg(posix.join("main.ts"))
        .args(["--bundle", "--format=esm", "--external:jsos:intrinsics", "--log-level=warning"])
        .arg(format!("--define:__JSOS_ARCH__=\"{arch}\""))
        .arg(format!("--outfile={}", js.display())));
    run(Command::new(env!("CARGO_BIN_EXE_jsosc")).args(["--arch", arch]).arg(&js).arg("-o").arg(&ll));

    let mut flags = vec!["-O2".to_string(), "-Wno-override-module".into()];
    if native {
        flags.push("-march=x86-64-v3".into());
    } else {
        // (-mno-outline-atomics: libgcc, which clang may find and count on, isn't linked.)
        flags.extend([format!("--target={arch}-unknown-linux-gnu"), "-ffreestanding".into(), "-fno-math-errno".into(), "-fno-stack-protector".into(), "-mno-outline-atomics".into()]);
    }
    let other_host = if native { "host_nolibc.c" } else { "host.c" };
    let mut sources: Vec<PathBuf> = std::fs::read_dir(root.join("runtime/src")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "c") && p.file_name().unwrap() != other_host).collect();
    sources.push(posix.join("machine.c"));
    sources.push(ll);
    let objects: Vec<PathBuf> = std::thread::scope(|s| {
        let flags = &flags;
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
    if native {
        run(Command::new("clang").args(&flags).arg("-o").arg(&exe).args(&objects).arg("-lm"));
        run(Command::new(&exe).current_dir(&dir))
    } else {
        run(Command::new("ld.lld").arg("-static").arg("-o").arg(&exe).args(&objects));
        run(Command::new(format!("qemu-{arch}")).arg(&exe).current_dir(&dir))
    }
}

fn expected() -> String {
    std::fs::read_to_string(repo_root().join("tests/posix/expected")).unwrap_or_default()
}

#[test]
fn abi_headers() {
    if !available() {
        return;
    }
    run(Command::new("node").args(["tools/abi.mjs", "--check"]).current_dir(repo_root().join("kernel")));
}

#[test]
fn programs() {
    if !available() {
        return;
    }
    let (printed, expected) = (programs_on("x86_64"), expected());
    assert!(printed == expected, "printed:\n{printed}--- expected:\n{expected}");
}

#[test]
fn programs_aarch64() {
    if !available() {
        return;
    }
    if Command::new("qemu-aarch64").arg("--version").output().is_err() {
        eprintln!("skipping the POSIX programs on aarch64: no qemu-aarch64");
        return;
    }
    let (printed, expected) = (programs_on("aarch64"), expected());
    // The JIT's part: what comes after the interpreted programs.
    let jit = expected.find(" (jit)\n").map_or("", |i| &expected[expected[..i].rfind("--- ").unwrap()..]);
    assert!(printed == jit, "printed:\n{printed}--- expected:\n{jit}");
}
