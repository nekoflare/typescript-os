//! The architecture jsosc compiles for (`--arch`, x86-64 by default): what
//! of the runtime's layout differs between them. The kernel's code is
//! compiled per architecture anyway (esbuild folds `__JSOS_ARCH__` into the
//! bundle), and the host tests run on x86-64.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arch {
    X86_64,
    Aarch64,
    Riscv64,
    Loongarch64,
}

impl Arch {
    pub const ALL: [Arch; 4] = [Arch::X86_64, Arch::Aarch64, Arch::Riscv64, Arch::Loongarch64];

    /// As `__JSOS_ARCH__` and clang's triples spell it.
    pub fn name(self) -> &'static str {
        match self {
            Arch::X86_64 => "x86_64",
            Arch::Aarch64 => "aarch64",
            Arch::Riscv64 => "riscv64",
            Arch::Loongarch64 => "loongarch64",
        }
    }

    pub fn from_name(name: &str) -> Option<Arch> {
        Arch::ALL.into_iter().find(|a| a.name() == name)
    }

    /// Words of `jsos_handler` (kernel/runtime/src/exception.h) before `prev`: the
    /// registers jsos_setjmp saves (the callee-saved ones, the stack
    /// pointer and where to resume). `prev` follows them.
    pub fn handler_regs(self) -> usize {
        match self {
            // rbx, rbp, r12-r15, rsp, rip
            Arch::X86_64 => 8,
            // x19-x28, x29 (fp), x30 (lr: where to resume), sp, d8-d15
            Arch::Aarch64 => 21,
            // s0-s11, ra (where to resume), sp, fs0-fs11
            Arch::Riscv64 => 26,
            // s0-s8, fp, ra (where to resume), sp, fs0-fs7
            Arch::Loongarch64 => 20,
        }
    }
}
