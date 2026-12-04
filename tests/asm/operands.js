import { asm, print } from "jsos:intrinsics";

// Inputs and an output, by name.
const { r } = asm("lea (%[a],%[b]), %[r]", { out: { r: ["=r", "u64"] }, in: { a: ["r", "u64", 40], b: ["r", "u64", 2] } });
print(r);

// Read and written (`+`), and a modifier.
const { x } = asm("bswap %k[x]", { inout: { x: ["+r", "u32", 0x11223344] } });
print(x.toString(16));

// Types: truncation and sign of integers, doubles, 64 bits.
print(asm("mov %[v], %[o]", { out: { o: ["=r", "i8"] }, in: { v: ["r", "i8", 255] } }).o);
print(asm("mov %[v], %[o]", { out: { o: ["=r", "u16"] }, in: { v: ["r", "u16", -1] } }).o);
print(asm("mov %[v], %[o]", { out: { o: ["=r", "i32"] }, in: { v: ["r", "i32", 2 ** 31] } }).o);
print(asm("mov %[v], %[o]", { out: { o: ["=r", "u64"] }, in: { v: ["r", "u64", 2 ** 40 + 3] } }).o);
print(asm("addsd %[y], %[s]", { inout: { s: ["+x", "f64", 1.5] }, in: { y: ["x", "f64", 2.25] } }).s);
print(asm("addss %[y], %[s]", { inout: { s: ["+x", "f32", 0.1] }, in: { y: ["x", "f32", 0.2] } }).s);

// Operands in registers of their own (explicit register variables).
print(asm("lea 1(%%r10), %%rax", { out: { r: ["={rax}", "u64"] }, in: { v: ["{r10}", "u64", 41] } }).r);
print(asm("addsd %%xmm3, %[x]", { inout: { x: ["+x", "f64", 1] }, in: { y: ["{xmm3}", "f64", 0.5] } }).x);

// A typed array's data as a pointer, and memory clobbered.
const buf = new Uint8Array(4);
asm.volatile("movl $0x04030201, (%[p])", { in: { p: ["r", "ptr", buf] }, clobber: ["memory"] });
print(buf.join(","));
const words = new Uint32Array([5, 6, 7]);
const { sum } = asm("mov (%[p]), %[sum]\n\tadd 4(%[p]), %[sum]\n\tadd 8(%[p]), %[sum]", { out: { sum: ["=&r", "u32"] }, in: { p: ["r", "ptr", words.subarray(0)] }, clobber: ["memory", "cc"] });
print(sum);

// asm goto: the label it went to, or undefined.
function sign(n) {
  return asm.goto("test %[v], %[v]\n\tjs %l[neg]\n\tjz %l[zero]", { in: { v: ["r", "i64", n] }, clobber: ["cc"], labels: ["neg", "zero"] }) ?? "pos";
}
print([sign(-5), sign(0), sign(7)].join(" "));

// In a loop, where the C is hot, and with a numeric local.
let total = 0;
for (let i = 0; i < 10; i++) total += asm("imul %[a], %[a]", { inout: { a: ["+r", "i32", i] }, clobber: ["cc"] }).a;
print(total);

// The operands are evaluated in order, each converted after.
const order = [];
const note = (n, v) => (order.push(n), v);
asm("", { in: { a: ["r", "u32", note("a", 1)], b: ["r", "u32", note("b", 2)] }, inout: { c: ["+r", "u32", note("c", 3)] } });
print(order.join(""));

// Across an await, the outputs are the frame's.
async function later(v) {
  await null;
  const { y } = asm("lea 1(%[v]), %[y]", { out: { y: ["=r", "u32"] }, in: { v: ["r", "u32", v] } });
  await null;
  return y;
}
later(41).then((v) => print(v));
