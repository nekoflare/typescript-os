// The simulated card's GT by itself: waking, steering, video memory's
// tables, GuC and engines, by hand and without the driver; and what's wrong
// in each is found.
import { boot, mapped, test } from "../rig.mjs";
import { GUC_FILE, makeFirmware } from "../guc.mjs";

const bit = (n) => 2 ** n;
const MIB = 1024 * 1024;
const PAGE = 4096;
const file = makeFirmware();

async function gt(o = {}) {
  const rig = await boot({ files: { [GUC_FILE]: file }, ...o });
  const { m, card } = rig;
  const base = mapped(rig);
  const r = (at) => m.physRead(base + at, 32);
  const w = (at, v) => m.physWrite(base + at, 32, v >>> 0);
  const spin = (at, mask, value, ms) => {
    for (const end = m.now + ms; ;) {
      if (((r(at) & mask) ^ value) >>> 0 === 0) return true;
      if (m.now > end) return false;
    }
  };
  const post = () => (m.fence(), w(0x1901f8, 0));
  const wake = () => {
    w(0xa188, 0x10001);
    const a = spin(0xdfc, 1, 1, 50);
    w(0xa278, 0x10001);
    return a && spin(0xd84, 1, 1, 50);
  };
  const steered = (f) => {
    m.irqEnable(false);
    while (r(0xfd0) !== 1);
    const v = f();
    w(0xfd4, bit(31));
    w(0xfd0, 1);
    m.irqEnable(true);
    return v;
  };
  const words = (at, bytes) => {
    const b = m.deviceMemory(card.bar2 + at, bytes);
    return new Uint32Array(b.buffer, b.byteOffset, bytes / 4);
  };
  return { ...rig, base, r, w, spin, post, wake, steered, words };
}

test("sim: waking, and steering", async (t) => {
  const x = await gt();
  const { m, r, w } = x;
  t.check("both domains", x.wake());
  t.same(
    "a copy",
    x.steered(() => (w(0xfd4, bit(31) + 0x101), r(0xe7cc))),
    2,
  );
  m.expect(/where there's no copy of it/);
  x.steered(() => (w(0xfd4, bit(31) + 0x900), r(0xe7cc)));
  m.expect(/without the steering semaphore/);
  r(0xe7cc);
  m.expect(/writes still go to one copy only/);
  m.irqEnable(false);
  r(0xfd0);
  w(0xfd4, 0x101);
  w(0xfd0, 1);
  m.irqEnable(true);
  m.expect(/taken with interrupts on/);
  r(0xfd0);
  await m.pass(1);
  m.expect(/semaphore was held 1\./);
  m.expect(/writes still go to one copy only/);
  w(0xfd0, 1);
  // One that sleeps again.
  w(0xa278, 0x10000);
  m.expect(/may sleep/);
  r(0x14800);
  const y = await gt({ card: { faults: { asleep: "gt" } } });
  y.w(0xa188, 0x10001);
  t.same("never awake", y.spin(0xdfc, 1, 1, 50), false);
});

test("sim: PAT, MOCS and workarounds are Linux's", async (t) => {
  const x = await gt();
  x.wake();
  t.check("what isn't set up is told", x.card.notSetUp("rcs0").length > 50);
  x.m.expect(/PAT_INDEX\(2\) .*is 3c: Linux's is f/);
  x.steered(() => x.w(0x4808, 0x3c));
  x.m.expect(/Linux doesn't change/);
  x.steered(() => x.w(0x8828, 0));
});

test("sim: the GGTT's entries: how many, and what's in them", async () => {
  const x = await gt();
  const { m, base } = x;
  const entry = (at, lo, hi = 0) =>
    m.physWrite64(base + 0x800000 + (at / PAGE) * 8, lo, hi);
  m.expect(/more than 1100 entries/);
  for (let i = 0; i < 1101; i++) entry(16 * MIB + i * PAGE, 64 * MIB + 3);
  x.w(0xd8c, 0);
  for (const [like, at, lo, hi] of [
    [/the driver has 800000 to fee00000/, 0x7ff000, 64 * MIB + 3, 0],
    [/isn't the driver's/, 16 * MIB, 0xfb800003, 2],
    [/nobody gave it/, 16 * MIB, 0x40000001, 1],
    [/has bits nobody knows/, 16 * MIB, 64 * MIB + 0x13, 0],
    [
      /PAT index 2, before the driver has a PAT/,
      16 * MIB,
      64 * MIB + 3,
      0x200000,
    ],
  ]) {
    m.expect(like);
    entry(at, lo, hi);
  }
});

test("sim: page tables, walked, and a TLB that remembers", async (t) => {
  const x = await gt();
  const { m, card, words } = x;
  const { memory } = card;
  // Five tables at 100 MiB, for va: its page at 200 MiB.
  const [root, va] = [100 * MIB, 0x123456789000];
  const T = words(root, 5 * PAGE);
  const index = (l) => Math.floor(va / (PAGE * 512 ** l)) % 512;
  for (let l = 4; l > 0; l--)
    T[(4 - l) * 1024 + index(l) * 2] = root + (5 - l) * PAGE + 0x1b;
  const leaf = 4 * 1024 + index(0) * 2;
  T[leaf] = 200 * MIB + 0x803;
  words(200 * MIB, 2 * PAGE).fill(0x55);
  words(200 * MIB, 2 * PAGE).fill(0x66, 1024);
  x.post();
  const space = { root, asid: 1 };
  const get = () => {
    const a = memory.spaceRead(space, va + 8, 4, "the case");
    return a.bad === undefined ? a.bytes[0] : null;
  };
  t.same("what's there", get(), 0x55);
  t.same(
    "nothing next to it",
    memory.spaceRead(space, va + PAGE, 4, "the case").bad,
    va + PAGE,
  );
  T[leaf] = 200 * MIB + PAGE + 0x803;
  m.expect(/which the CPU wrote and didn't post/);
  m.expect(/the TLB wasn't told/, true);
  get();
  x.post();
  memory.forget(1, va, PAGE);
  t.same("told, it's the other", get(), 0x66);
  T[leaf] = 200 * MIB + PAGE + 0x803;
  T[leaf + 1] = 0x40000000;
  x.post();
  memory.forget();
  T[3 * 1024 + index(1) * 2] = root + 4 * PAGE + 3;
  x.post();
  m.expect(/a table's has 01b/);
  get();
});

/** GuC loaded as xe_guc.c does it, bare: its status in the end. `spoil(x)`: before the DMA. */
async function load(x, spoil = () => {}) {
  const { m, w, r, words, post, base } = x;
  const map = (at, vram, bytes) => {
    for (let i = 0; i < bytes / PAGE; i++) {
      if (i % 1000 === 0) w(0xd8c, 0);
      m.physWrite64(
        base + 0x800000 + (at / PAGE + i) * 8,
        vram + i * PAGE + 3,
        0,
      );
    }
    w(0xd8c, 0);
  };
  const up = (n) => Math.ceil(n / PAGE) * PAGE;
  const [fw, log, ads] = [16 * MIB, 32 * MIB, 40 * MIB];
  const image = m.deviceMemory(x.card.bar2 + fw, up(file.length));
  image.set(file);
  const whole = 0x20000 + up(0x901000);
  const a = words(ads, up(whole));
  a.fill(0);
  a[4100 / 4] = ads + 4572;
  a[4104 / 4] = ads + 4668;
  a[4244 / 4] = ads + 0x20000;
  a[(4572 + 64) / 4] = 500000;
  a[(4572 + 68) / 4] = 1;
  a[(4572 + 72) / 4] = 15;
  a.fill(0x20202020, 4668 / 4, 4668 / 4 + 128);
  words(log, 0x200000).fill(0);
  map(fw, fw, up(file.length));
  map(log, log, 0x200000);
  map(ads, ads, up(whole));
  w(0xcf80, 0x40);
  w(0xcf7c, 1);
  w(0xc050, 0x7f3000);
  w(0xc340, 0x4000);
  w(0x941c, 8);
  x.spin(0x941c, 8, 0, 5);
  await m.pass(1);
  [
    log + 0x3f7,
    0,
    0,
    0x40,
    (ads / PAGE) * 2,
    0xe20b0000,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ].forEach((v, i) => w(0xc184 + i * 4, v));
  w(0xc064, 0x03008602);
  w(0x13816c, 1);
  w(0xa168, r(0xa168) & ~bit(9));
  const size = 128 + 0x5d700;
  w(0xc200, fw + size);
  w(0xc300, fw);
  w(0xc304, 0x80000);
  w(0xc308, 0x2000);
  w(0xc30c, 0x70000);
  w(0xc310, size);
  spoil({ a, image, w, words });
  post();
  w(0xc314, 0x110011);
  await m.pass(30);
  return { rom: (r(0xc000) >>> 1) & 0x7f, kernel: (r(0xc000) >>> 8) & 0xff };
}
test("sim: GuC starts, and says its table", async (t) => {
  const x = await gt();
  x.wake();
  t.same("its status", await load(x), { rom: 0x76, kernel: 0xf0 });
  const ask = async (...w) => {
    w.forEach((v, i) => x.w(0x190240 + i * 4, v));
    x.w(0x1901f0, 0);
    await x.m.pass(1);
    return x.r(0x190240);
  };
  t.same(
    "how big its table is",
    await ask(0x4100, 0, 0, 0),
    0xf0000000 + x.card.guc.table.length * 4,
  );
  x.m.expect(/GuC is asked 1234/);
  t.same("what it doesn't know", await ask(0x1234, 0, 0, 0), 0xe0000030);
});
for (const [what, spoil, status, likes] of [
  [
    "a bit of its code is wrong",
    ({ image }) => (image[5000] ^= 1),
    { rom: 0x50, kernel: 0 },
    [],
  ],
  [
    "the key is said to be elsewhere",
    ({ w }) => w(0xc200, 16 * MIB),
    { rom: 0x50, kernel: 0 },
    [],
  ],
  [
    "its policies aren't valid",
    ({ a }) => (a[(4572 + 68) / 4] = 0),
    { rom: 0x76, kernel: 0x71 },
    [/its policies are/],
  ],
  [
    "its private data isn't zeroed",
    ({ a }) => (a[0x30000 / 4] = 1),
    { rom: 0x76, kernel: 0x71 },
    [/isn't zeroed/],
  ],
  [
    "another card's ID",
    ({ w }) => w(0xc198, 0xe20c0000),
    { rom: 0x76, kernel: 0x02 },
    [/device's ID/],
  ],
  [
    "too much is moved",
    ({ w }) => w(0xc310, 0x5d700),
    { rom: 0x13, kernel: 0 },
    [/isn't its header and code/],
  ],
])
  test(`sim: GuC doesn't start: ${what}`, async (t) => {
    const x = await gt();
    x.wake();
    for (const l of likes) x.m.expect(l);
    t.same("its status", await load(x, spoil), status);
  });
test("sim: WOPCM is said once", async () => {
  const x = await gt();
  x.wake();
  x.w(0xc050, 0x7f3000);
  x.m.expect(/it's locked/);
  x.w(0xc050, 0x100000);
});
test("sim: a card that's gone", async (t) => {
  const x = await gt();
  x.card.vanish();
  t.same(
    "registers",
    [x.r(0x101010), x.r(0xc000), x.dev.pci.config.u16(4)],
    [0xffffffff, 0xffffffff, 0xffff],
  );
});
