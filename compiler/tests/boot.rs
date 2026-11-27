//! Boots the kernel (`kernel/`, via `make test`) in QEMU with KVM and compares
//! its serial output with `kernel/test.expected`. Skipped, with a note, when
//! KVM or the kernel's npm dependencies (tsc) are missing.

use std::path::Path;
use std::process::Command;

#[test]
fn kernel_boots() {
    let kernel = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("kernel");
    if !Path::new("/dev/kvm").exists() {
        eprintln!("skipping kernel boot test: no /dev/kvm");
        return;
    }
    if !kernel.join("node_modules/.bin/tsc").exists() {
        eprintln!("skipping kernel boot test: run `npm install` in kernel/ first");
        return;
    }
    let out = Command::new("make")
        .arg("-C")
        .arg(&kernel)
        .arg("test")
        .arg(concat!("JSOSC=", env!("CARGO_BIN_EXE_jsosc")))
        .arg("BUILD_JSOSC=:")
        .output()
        .expect("failed to run make");
    assert!(
        out.status.success(),
        "kernel boot test failed:\n{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}
