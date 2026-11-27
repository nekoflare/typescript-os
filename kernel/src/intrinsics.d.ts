// Types for the intrinsics jsosc provides (compiler/src/codegen.rs, INTRINSICS).
declare module "jsos:intrinsics" {
  /** Writes ToString(value) and a newline to the console (COM1 in the kernel). */
  export function print(value: unknown): void;
  /** Forces a garbage collection. */
  export function gc(): void;
}
