// The architecture's name for people ("x86-64"), and the CPU baseline the
// kernel is compiled for (kernel/Makefile's ARCH_FLAGS).
export const ARCH_NAME = __JSOS_ARCH__ === "x86_64" ? "x86-64" : __JSOS_ARCH__;
export const ARCH_BASELINE =
  __JSOS_ARCH__ === "x86_64"
    ? "x86-64 (sse2)"
    : __JSOS_ARCH__ === "aarch64"
      ? "armv8-a"
      : __JSOS_ARCH__ === "loongarch64"
        ? "la64 (double-precision FP, no LSX)"
        : "rv64gc";
