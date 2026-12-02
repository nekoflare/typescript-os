// The architecture the kernel is built for (kernel/Makefile: ARCH, an
// esbuild --define). Code for one architecture goes behind
// `if (__JSOS_ARCH__ === "x86_64")` (or `?:`, `&&`, `switch`), tested
// directly: esbuild makes the test `"x86_64" === "x86_64"` and jsosc
// compiles only the branch that runs (compiler/src/constant.rs), so the
// others may use intrinsics this architecture lacks. Not through a
// variable: jsosc doesn't fold those.
declare const __JSOS_ARCH__: "x86_64" | "aarch64" | "loongarch64" | "riscv64";
