// The architecture the kernel is built for (kernel/GNUmakefile: ARCH, an
// esbuild --define). Code for one architecture goes behind
// `if (__JSOS_ARCH__ === "x86_64")` (or `?:`, `&&`, `switch`), tested
// directly: esbuild makes the test `"x86_64" === "x86_64"` and jsosc
// compiles only the branch that runs (compiler/src/constant.ts), so the
// others may use intrinsics and asm this architecture lacks. Not through a
// variable: jsosc doesn't fold those. "web" is the browser's
// (platform/web/: Vite defines it), where there is no hardware.
declare const __JSOS_ARCH__:
  "x86_64" | "aarch64" | "loongarch64" | "riscv64" | "web";
// The architecture of the programs it runs (src/posix/), folded alike: the
// kernel's own, but on the web, whose CPU for them is packages/x86-64.js.
declare const __JSOS_USER_ARCH__:
  "x86_64" | "aarch64" | "loongarch64" | "riscv64";
