// Pages that aren't there until they're asked for: `run` stops with a Fault,
// and goes on as if nothing had been, once `translate` says where they are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createX86, Exit, PAGE } from "../dist/index.js";

const CODE = 0x400;
const DATA = 0x500;
/** Runs code that begins so far before a page's end; every page comes when it's asked for. */
function run(code, before, threshold) {
  const memory = new ArrayBuffer(16 * PAGE);
  const u8 = new Uint8Array(memory);
  const where = new Map([
    [CODE, 1 * PAGE],
    [CODE + 1, 2 * PAGE],
    [DATA, 3 * PAGE],
    [DATA + 1, 5 * PAGE],
  ]);
  const here = new Set();
  const cpu = createX86({
    memory,
    threshold,
    translate: (page) => (here.has(page) ? where.get(page) : -1),
  });
  u8.set(code, 2 * PAGE - before);
  // (The data's second page isn't next to its first.)
  for (let n = 0; n < PAGE; n++) {
    u8[3 * PAGE + n] = n % 251;
    u8[5 * PAGE + n] = (PAGE + n) % 251;
  }
  cpu.pc = (CODE + 1) * PAGE - before;
  const asked = [];
  for (;;) {
    const why = cpu.run(() => false);
    if (why !== Exit.Fault) return { why, cpu, asked, u8 };
    const page = Math.floor(cpu.address / PAGE);
    assert.ok(where.has(page) && !here.has(page), `page ${page.toString(16)}`);
    asked.push(page);
    here.add(page);
  }
}

for (const [how, threshold] of [
  ["interpreted", Infinity],
  ["compiled", 0],
]) {
  test(`an instruction on two pages, ${how}`, () => {
    // inc rax, three times; syscall
    const inc = [0x48, 0xff, 0xc0];
    const code = [...inc, ...inc, ...inc, 0x0f, 0x05];
    for (let before = 1; before <= code.length; before++) {
      const { why, cpu, asked } = run(code, before, threshold);
      assert.equal(why, Exit.Call);
      assert.equal(cpu.registers[0], 3, `${before} bytes before the end`);
      assert.deepEqual(asked, before < code.length ? [CODE, CODE + 1] : [CODE]);
    }
  });
  test(`data on two pages, ${how}`, () => {
    // mov esi, DATA's end less 4; add rax, [rsi]; mov [rsi], rax; syscall
    const at = (DATA + 1) * PAGE - 4;
    const imm = [0, 8, 16, 24].map((n) => (at >>> n) & 255);
    const code = [0xbe, ...imm, 0x48, 0x03, 0x06, 0x48, 0x89, 0x06, 0x0f, 0x05];
    const { why, cpu, asked } = run(code, 64, threshold);
    const bytes = Array.from({ length: 8 }, (_, n) => (PAGE - 4 + n) % 251);
    const word = (b) => b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
    assert.equal(why, Exit.Call);
    assert.equal(cpu.registers[0], word(bytes));
    assert.equal(cpu.registers[1], word(bytes.slice(4)));
    assert.deepEqual(asked, [CODE, DATA, DATA + 1]);
  });
  test(`a string instruction goes on where it was, ${how}`, () => {
    // mov esi, DATA + 2000; mov edi, DATA + 4000; mov ecx, 1000; rep movsb; syscall
    const imm = (v) => [0, 8, 16, 24].map((n) => (v >>> n) & 255);
    const code = [
      ...[0xbe, ...imm(DATA * PAGE + 2000)],
      ...[0xbf, ...imm(DATA * PAGE + 4000)],
      ...[0xb9, ...imm(1000)],
      ...[0xf3, 0xa4, 0x0f, 0x05],
    ];
    const { why, cpu, u8 } = run(code, 64, threshold);
    assert.equal(why, Exit.Call);
    assert.equal(cpu.registers[2], 0);
    for (let n = 0; n < 1000; n++) {
      const to = 4000 + n;
      const got = u8[to < PAGE ? 3 * PAGE + to : 5 * PAGE + to - PAGE];
      assert.equal(got, (2000 + n) % 251, `byte ${n}`);
    }
  });
}
