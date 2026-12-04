// The architecture jsosc compiles for (`--arch`, x86-64 by default). What
// differs between them is the C compiler's business now; jsosc knows the
// names, as `__JSOS_ARCH__` and clang's triples spell them, for the asm
// intrinsics' checks.
export const ARCHS = ["x86_64", "aarch64", "riscv64", "loongarch64"] as const;
export type Arch = (typeof ARCHS)[number];

export function archFromName(name: string): Arch | null {
  return (ARCHS as readonly string[]).includes(name) ? (name as Arch) : null;
}
