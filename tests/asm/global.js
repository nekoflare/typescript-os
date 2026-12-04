import { asm, print } from "jsos:intrinsics";

// File-scope asm: a function the inline asm below calls.
asm.global(".text\n.globl jsos_asm_test_triple\njsos_asm_test_triple:\n\tlea (%rdi,%rdi,2), %rax\n\tret\n");

function triple(n) {
  return asm.volatile("call jsos_asm_test_triple", {
    out: { r: ["=a", "u64"] },
    in: { n: ["D", "u64", n] },
    clobber: ["rcx", "rdx", "rsi", "r8", "r9", "r10", "r11", "xmm0", "xmm1", "memory", "cc"],
  }).r;
}
print(triple(14));
print(triple(1000000));
