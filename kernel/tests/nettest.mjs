// The network stack on the host: IPv6 (addresses, neighbour discovery, path
// MTUs), what TCP, UDP, DNS and sockets do over either IP, and what they do
// with what they shouldn't get. Two of the kernel's stacks (net/, bundled by
// esbuild with jsos:intrinsics, hw/wait, hw/link and hw/device replaced by
// what's here, and loaded twice) have a card each on links made here, with
// a router between them that's made here too, down to its bytes. Time is
// virtual: it passes when nothing is left to do, so nothing here is slow or
// depends on how busy the machine is. And virtio-net's driver
// (drivers/virtio-net/), against a device made here.
//
//   node tests/nettest.mjs [-v]     (from kernel/; -v prints what the kernel prints)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const VERBOSE = process.argv.includes("-v");

// ---------------------------------------------------------------- time

const clock = { now: 1000, timers: [], order: 0 };
const sleep = (ms) =>
  new Promise((done) => {
    if (ms === Infinity) return;
    clock.timers.push({
      at: clock.now + Math.max(0, ms),
      order: clock.order++,
      done,
    });
  });
/** Whatever can happen without time passing. */
const settle = () => new Promise((r) => setImmediate(r));
/** Lets `ms` go by, or less if `until()` holds: whether it did. */
async function pass(ms, until = () => false) {
  const end = clock.now + ms;
  for (;;) {
    await settle();
    if (until()) return true;
    clock.timers.sort((a, b) => a.at - b.at || a.order - b.order);
    const next = clock.timers[0];
    if (next === undefined || next.at > end) {
      clock.now = end;
      return false;
    }
    clock.timers.shift();
    clock.now = Math.max(clock.now, next.at);
    next.done();
  }
}
/** What a promise comes to, within `ms`. */
async function outcome(p, ms = 60_000) {
  let r = null;
  p.then(
    (value) => (r = { value }),
    (error) => (r = { error }),
  );
  await pass(ms, () => r !== null);
  return r ?? { error: new Error("nothing came of it") };
}

globalThis.__nettest = { clock, sleep, log: [], verbose: VERBOSE };

// ---------------------------------------------------------------- the kernel's code

const shims = {
  name: "shims",
  setup(b) {
    const T = "globalThis.__nettest";
    const contents = {
      intrinsics: `
        export const print = (s) => { ${T}.log.push(s); if (${T}.verbose) console.log("  | " + s); };
        export const timeNow = () => ${T}.clock.now;`,
      wait: `export const sleep = ${T}.sleep;`,
      link: `
        export const isDriverAgent = () => false;
        export const onAgentEnded = () => {};
        export const handle = () => {};
        export const tell = () => false;
        export const askNow = () => { throw new Error("no agents here"); };`,
      device: `export const root = { path: () => "/" }; export const deviceAt = () => root;`,
    };
    b.onResolve(
      { filter: /^(jsos:intrinsics|@\/hw\/(wait|link|device))$/ },
      (a) => ({ path: a.path.split(/[:/]/).pop(), namespace: "shim" }),
    );
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
    }));
  },
};
const out = path.join(os.tmpdir(), `jsos-nettest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export * as addr from "./src/net/addr";
      export * as select from "./src/net/select";
      export * as nic from "./src/net/nic";
      export * as stack from "./src/net/stack";
      export * as ip6 from "./src/net/ip6";
      export * as tcp from "./src/net/tcp";
      export * as socket from "./src/net/socket";
      export * as dns from "./src/net/dns";
      export * as http from "./src/net/http";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
});
const outDriver = path.join(
  os.tmpdir(),
  `jsos-nettest-virtio-${process.pid}.mjs`,
);
{
  // virtio-net's driver, over a transport of the device's (below).
  const T = "globalThis.__nettest";
  const contents = {
    "jsos:intrinsics": `
      export const print = (s) => void ${T}.log.push(s);
      export const timeNow = () => ${T}.clock.now;
      export const dmaAlloc = (bytes) => ${T}.dmaAlloc(bytes);
      export const asm = { volatile() {} };`,
    "@/hw/wait": `
      export const sleep = ${T}.sleep;
      export const timer = (ms) => ({ done: sleep(ms), cancel() {} });`,
    "@/hw/link": `
      export const isDriverAgent = () => false;
      export const onAgentEnded = () => {};
      export const handle = () => {};
      export const tell = () => false;
      export const askNow = () => {};`,
    "@/hw/device": `export const root = {}; export const deviceAt = () => root;`,
    "@/hw/irq/irq": `export const interruptsRunning = () => true;`,
    "@/hw/virtio/mmio": `
      export const VIRTIO_MMIO_MATCHES = [], virtioMmioId = () => 0;
      export class VirtioMmio {}`,
    "@/hw/virtio/pci": `
      export const virtioPciIds = () => [];
      export const virtioPci = (dev) => dev.transport;`,
  };
  await esbuild.build({
    stdin: {
      contents: `
        export { virtioNetDriver } from "../drivers/virtio-net/virtio-net";
        export { Features, Virtqueue } from "./src/hw/virtio/virtio";
        export { allNics, onNic } from "./src/net/nic";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
    outfile: outDriver,
    plugins: [
      {
        name: "shims",
        setup(b) {
          b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) =>
            a.path in contents
              ? { path: a.path, namespace: "shim" }
              : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
            contents: contents[a.path],
            loader: "js",
          }));
        },
      },
    ],
    logLevel: "error",
  });
}
const load = (n) => import(`${pathToFileURL(out)}?${n}`);
const [A, B] = [await load(1), await load(2)];
fs.unlinkSync(out);

let failures = 0;
let checks = 0;
function check(what, ok, detail = "") {
  checks++;
  if (ok) {
    if (VERBOSE) console.log(`ok   ${what}`);
    return;
  }
  failures++;
  console.log(`FAIL ${what}${detail !== "" ? `: ${detail}` : ""}`);
}
const same = (what, got, expected) =>
  check(what, got === expected, `${got}, not ${expected}`);

const { addr, select } = A;
const ip = (s) => addr.parseIp(s);
const text = (x) => addr.formatIp(x);

// ---------------------------------------------------------------- addresses

for (const [s, expected = s] of [
  ["10.0.2.15"],
  ["::"],
  ["::1"],
  ["2001:DB8:0:0:8:800:200C:417A", "2001:db8::8:800:200c:417a"],
  ["2001:db8:0:1:1:1:1:1"],
  ["fe80::1%7"],
  ["ff02::1%3"],
  // (A global address has no zone.)
  ["2001:db8::1%7", "2001:db8::1"],
])
  same(`${s} read and written`, ip(s) === null ? null : text(ip(s)), expected);
for (const s of [
  "",
  "1.2.3",
  "1.2.3.256",
  ":",
  ":::",
  "1::2::3",
  "12345::",
  "1:2:3:4:5:6:7",
  "fe80::1%",
  "fe80::1%nowhere",
  "fe80::1%1%2",
  "::1 ",
])
  same(`"${s}" isn't an address`, ip(s), null);
same("an IPv4-mapped one", addr.unmapped(ip("::ffff:10.0.2.15")), 0x0a00020f);
same("and back", addr.mapped(0x0a00020f), ip("::ffff:10.0.2.15"));
same(
  "one that isn't",
  addr.unmapped(ip("::fffe:1.2.3.4")),
  ip("::fffe:1.2.3.4"),
);
same(
  "a solicited-node group",
  text(addr.solicitedNode(ip("4037::1:800:200e:8c6c"))),
  "ff02::1:ff0e:8c6c",
);
same(
  "a group's MAC",
  A.nic.formatMac(addr.multicastMac(ip("ff02::1:ff0e:8c6c"))),
  "33:33:ff:0e:8c:6c",
);
same("bits in common", addr.commonBits(ip("2001:db8::"), ip("2001:db9::")), 31);
same(
  "its bytes and back",
  addr.ip6Of(addr.ip6Bytes(ip("2001:db8::d800:dfff"))),
  ip("2001:db8::d800:dfff"),
);
{
  const { ANY, ANY6, covers } = addr;
  const [four, six] = [ip("10.0.0.1"), ip("2001:db8::1")];
  check(
    "what's bound to any address of a kind, or to any",
    covers(0, four) &&
      !covers(0, six) &&
      covers(ANY6, six) &&
      !covers(ANY6, four) &&
      covers(ANY, four) &&
      covers(ANY, six) &&
      !covers(four, six),
  );
}

// ---------------------------------------------------------------- which address (RFC 6724 section 10)

const source = (dst, ...ours) =>
  text(
    select.pickSource(
      ours.map((s) => ({
        ip: ip(s.replace("-", "")),
        prefix: 64,
        ready: true,
        preferred: s.startsWith("-") ? 0 : Infinity,
        valid: Infinity,
      })),
      ip(dst),
      1,
    ),
  );
for (const [dst, ours, expected] of [
  ["2001:db8:1::1", ["2001:db8:3::1", "fe80::1"], "2001:db8:3::1"],
  ["ff05::1", ["2001:db8:3::1", "fe80::1"], "2001:db8:3::1"],
  ["2001:db8:1::1", ["-2001:db8:1::1", "2001:db8:2::1"], "2001:db8:1::1"],
  ["fe80::1", ["-fe80::2", "2001:db8:1::1"], "fe80::2"],
  ["2001:db8:1::1", ["2001:db8:1::2", "2001:db8:3::2"], "2001:db8:1::2"],
  [
    "2002:c633:6401::1",
    ["2002:c633:6401::d5e3", "2001:db8:1::2"],
    "2002:c633:6401::d5e3",
  ],
  ["2001:db8:1::1", ["-2001:db8:1::2", "2001:db8:9::2"], "2001:db8:9::2"],
  ["2600::1", ["fd00::2", "2a00::2"], "2a00::2"],
])
  same(`to ${dst} from ${ours.join(" or ")}`, source(dst, ...ours), expected);
for (const [what, list, expected] of [
  [
    "IPv6 before IPv4",
    [
      ["198.51.100.121", "198.51.100.117"],
      ["2001:db8:1::1", "2001:db8:1::2"],
    ],
    "2001:db8:1::1",
  ],
  [
    "IPv4 where IPv6 is the link's alone",
    [
      ["2001:db8:1::1", "fe80::1"],
      ["198.51.100.121", "198.51.100.117"],
    ],
    "198.51.100.121",
  ],
  [
    "IPv4 where IPv6 is the site's alone",
    [
      ["2001:db8:1::1", "fec0::1"],
      ["198.51.100.121", "10.0.2.15"],
    ],
    "198.51.100.121",
  ],
  [
    "what can be reached at all",
    [
      ["2001:db8:1::1", null],
      ["10.0.0.1", "10.0.0.2"],
    ],
    "10.0.0.1",
  ],
  [
    "the order given, where nothing says otherwise",
    [
      ["10.0.0.9", "10.0.0.2"],
      ["10.0.0.3", "10.0.0.2"],
    ],
    "10.0.0.9",
  ],
])
  same(
    `first: ${what}`,
    text(
      select.orderDestinations(
        list.map(([d, s]) => ({ dst: ip(d), src: s === null ? null : ip(s) })),
      )[0],
    ),
    expected,
  );

// ---------------------------------------------------------------- wires

const u16 = (b, at) => (b[at] << 8) | b[at + 1];
const u32 = (b, at) => (u16(b, at) * 65536 + u16(b, at + 2)) >>> 0;
const be16 = (v) => [(v >> 8) & 255, v & 255];
const be32 = (v) => [...be16(v >>> 16), ...be16(v & 0xffff)];
const mac = (s) => s.split(":").map((x) => parseInt(x, 16));
/** An address's bytes, worked out here. */
const bytesOf = (s) => {
  const [head, tail] = s.split("::");
  const parts = (x) =>
    x ? x.split(":").flatMap((g) => be16(parseInt(g, 16))) : [];
  const [h, t] = [parts(head), parts(tail)];
  return tail === undefined
    ? h
    : [...h, ...Array(16 - h.length - t.length).fill(0), ...t];
};
const hexOf = (b) => Buffer.from(b).toString("hex");
const isAt = (frame, at, s) =>
  hexOf(frame.subarray(at, at + 16)) === hexOf(bytesOf(s));
function sum(bytes) {
  let s = 0;
  for (let k = 0; k < bytes.length; k += 2)
    s += (bytes[k] << 8) | (bytes[k + 1] ?? 0);
  while (s > 0xffff) s = (s & 0xffff) + (s >>> 16);
  return ~s & 0xffff;
}
const pseudo = (src, dst, length, next) => [
  ...src,
  ...dst,
  ...be32(length),
  ...be32(next),
];
/** An IPv6 packet in a frame, its transport's checksum right (at `sumAt`), unless `spoil`. */
function packet6({
  to,
  from,
  src,
  dst,
  next,
  hop = 64,
  body,
  sumAt,
  spoil,
  extension = [],
  first = next,
}) {
  const b = [...body];
  if (sumAt !== undefined) {
    b[sumAt] = b[sumAt + 1] = 0;
    const c = sum([
      ...pseudo(bytesOf(src), bytesOf(dst), b.length, next),
      ...b,
    ]);
    [b[sumAt], b[sumAt + 1]] = be16(spoil ? c ^ 1 : c);
  }
  return Uint8Array.from([
    ...mac(to),
    ...mac(from),
    0x86,
    0xdd,
    0x60,
    0,
    0,
    0,
    ...be16(extension.length + b.length),
    first,
    hop,
    ...bytesOf(src),
    ...bytesOf(dst),
    ...extension,
    ...b,
  ]);
}
const icmp6 = (o) => packet6({ next: 58, sumAt: 2, hop: 255, ...o });

/** A link: who's on it gets what the others send, if `pass` lets it (which may give another frame, or none). */
class Wire {
  ends = [];
  frames = [];
  pass = (f) => f;
  attach(receive) {
    const end = { receive };
    this.ends.push(end);
    return (frame) => this.send(end, frame);
  }
  send(from, frame) {
    this.frames.push(frame);
    const f = this.pass(frame);
    if (f !== null)
      for (const e of this.ends)
        if (e !== from) void Promise.resolve().then(() => e.receive(f.slice()));
  }
  /** What went over it since the last time that's an ICMPv6 message of that type. */
  icmp(type) {
    return this.frames.filter(
      (f) => f[12] === 0x86 && f[20] === 58 && f[54] === type,
    );
  }
}

/** A card of a stack's, whose link comes up at once. */
function plug(k, wire, address, ops = {}) {
  const card = { groups: [], frames: [] };
  const send = wire.attach((f) => {
    // (As a real one's filter: its own, broadcasts, and the groups it's told.)
    if (
      (f[0] & 1) === 0
        ? hexOf(f.subarray(0, 6)) !== hexOf(mac(address))
        : f[0] === 0x33 && !card.groups.includes(hexOf(f.subarray(0, 6)))
    )
      return;
    card.nic.received(f);
  });
  card.nic = k.nic.addNic(
    { path: () => "/" },
    {
      mac: Uint8Array.from(mac(address)),
      describe: () => "A card",
      multicast: (groups) => (card.groups = groups.map(hexOf)),
      transmit: (f, offload) => {
        card.frames.push({ f, offload });
        send(f);
        return true;
      },
      ...ops,
    },
  );
  card.nic.setLink(true, "1000 Mb/s");
  card.iface = k.stack.allIfaces().find((i) => i.nic === card.nic);
  return card;
}

/** A router with a leg on each wire: fe80::1 and a /64 on each, and an MTU between them. */
class Router {
  legs = [];
  neighbours = new Map();
  mtu = 1500;
  forwarded = 0;
  tooBig = 0;
  leg(wire, address, prefix, o = {}) {
    const leg = { wire, address, prefix, o, send: null };
    leg.send = wire.attach((f) => this.receive(leg, f));
    this.legs.push(leg);
    return leg;
  }
  advertise(leg, o = {}) {
    const {
      lifetime = 1800,
      valid = 86400,
      preferred = 14400,
      preference = 0,
      mtu = 1500,
    } = { ...leg.o, ...o };
    leg.send(
      icmp6({
        to: "33:33:00:00:00:01",
        from: leg.address,
        src: "fe80::1",
        dst: "ff02::1",
        body: [
          134,
          0,
          0,
          0,
          61,
          (preference & 3) << 3,
          ...be16(lifetime),
          ...be32(0),
          ...be32(0),
          1,
          1,
          ...mac(leg.address),
          5,
          1,
          0,
          0,
          ...be32(mtu),
          3,
          4,
          64,
          0xc0,
          ...be32(valid),
          ...be32(preferred),
          ...be32(0),
          ...bytesOf(leg.prefix),
          // One it can't know.
          200,
          1,
          1,
          2,
          3,
          4,
          5,
          6,
        ],
      }),
    );
  }
  receive(leg, f) {
    if (u16(f, 12) !== 0x86dd) return;
    const src = hexOf(f.subarray(22, 38));
    const dst = hexOf(f.subarray(38, 54));
    const type = f[20] === 58 ? f[54] : -1;
    if (type === 133) return this.advertise(leg);
    if (type === 135) {
      const target = f.subarray(62, 78);
      if (hexOf(f.subarray(22, 38)) !== "0".repeat(32) && f.length >= 86)
        this.neighbours.set(src, [...f.subarray(80, 86)]);
      if (hexOf(target) !== hexOf(bytesOf("fe80::1"))) return;
      return leg.send(
        icmp6({
          to: A.nic.formatMac(f.subarray(6, 12)),
          from: leg.address,
          src: "fe80::1",
          dst: this.text(f.subarray(22, 38)),
          body: [
            136,
            0,
            0,
            0,
            0xe0,
            0,
            0,
            0,
            ...target,
            2,
            1,
            ...mac(leg.address),
          ],
        }),
      );
    }
    if (hexOf(f.subarray(0, 6)) !== hexOf(mac(leg.address))) return;
    const way = this.legs.find(
      (l) => l !== leg && dst.startsWith(hexOf(bytesOf(l.prefix)).slice(0, 16)),
    );
    if (way === undefined) return;
    const length = 40 + u16(f, 18);
    if (length > this.mtu) {
      this.tooBig++;
      return leg.send(
        icmp6({
          to: A.nic.formatMac(f.subarray(6, 12)),
          from: leg.address,
          src: "fe80::1",
          dst: this.text(f.subarray(22, 38)),
          hop: 64,
          body: [
            2,
            0,
            0,
            0,
            ...be32(this.mtu),
            ...f.subarray(14, 14 + Math.min(length, 1232)),
          ],
        }),
      );
    }
    this.forwarded++;
    const g = f.slice(0, 14 + length);
    // (The hosts' addresses are of their MACs, as EUI-64 has it.)
    const d = [...f.subarray(46, 54)];
    g.set([d[0] ^ 2, d[1], d[2], d[5], d[6], d[7]]);
    g.set(mac(way.address), 6);
    g[21]--;
    way.send(g);
  }
  text(b) {
    return Array.from({ length: 8 }, (_, k) => u16(b, k * 2).toString(16)).join(
      ":",
    );
  }
}

const MAC_A = "52:54:00:12:34:56";
const MAC_B = "52:54:00:12:34:57";
const LL_A = "fe80::5054:ff:fe12:3456";
const LL_B = "fe80::5054:ff:fe12:3457";
A.stack.flushNetLog();
B.stack.flushNetLog();
A.stack.startNet();
B.stack.startNet();
A.tcp.startTcp();
B.tcp.startTcp();
const log = globalThis.__nettest.log;
const logged = (s) => log.includes(s);

// ---------------------------------------------------------------- a link comes up

const one = new Wire();
const two = new Wire();
const router = new Router();
const r1 = router.leg(one, "02:00:00:00:00:01", "2001:db8:1::");
const r2 = router.leg(two, "02:00:00:00:00:02", "2001:db8:2::");
const a = plug(A, one, MAC_A);
await pass(500);
{
  const asked = one.icmp(135).map((f) => A.nic.formatMac(f.subarray(0, 6)));
  check(
    "an address is asked for first, from ::",
    one.icmp(135).length === 2 &&
      one
        .icmp(135)
        .every((f) => isAt(f, 22, "::") && f[21] === 255 && f.length === 78),
    asked.join(),
  );
  same("in its solicited-node group", asked[0], "33:33:ff:12:34:56");
  check(
    "and routers are asked for",
    one.icmp(133).length === 1 && isAt(one.icmp(133)[0], 38, "ff02::2"),
  );
  same("nothing's used meanwhile", a.iface.ip6.length, 0);
  same("nor can anything be sent", A.stack.wayTo(ip("2001:db8:1::9")), null);
  check(
    "the card is told the groups",
    ["333300000001", "3333ff123456"].every((g) => a.groups.includes(g)),
    a.groups.join(),
  );
  const report = one.frames.find(
    (f) => f[12] === 0x86 && f[20] === 0 && f[62] === 143,
  );
  check(
    "and the routers that keep track of them",
    report !== undefined &&
      isAt(report, 38, "ff02::16") &&
      report[21] === 1 &&
      report[70] === 4 &&
      isAt(report, 74, "ff02::1:ff12:3456") &&
      sum([
        ...pseudo(bytesOf("::"), bytesOf("ff02::16"), report.length - 62, 58),
        ...report.subarray(62),
      ]) === 0,
  );
}
check(
  "what a router says is logged",
  logged("eth0: IPv6: 2001:db8:1:0:5054:ff:fe12:3456/64, gateway fe80::1"),
  log.join("\n"),
);
await pass(1000);
same(
  "then they're ours",
  a.iface.ip6.map((x) => text(addr.withoutZone(x.ip))).join(" "),
  `${LL_A} 2001:db8:1:0:5054:ff:fe12:3456`,
);
same("the hop limit is the router's", a.iface.link6.hopLimit, 61);

const b = plug(B, two, MAC_B);
await pass(2000);
const GA = ip("2001:db8:1::5054:ff:fe12:3456");
const GB = ip("2001:db8:2::5054:ff:fe12:3457");
check("the other one has its own", B.stack.wayTo(GA)?.src === GB);
// (Both stacks have an interface 2, its first.)
const here = plug(B, one, "52:54:00:12:34:58");
await pass(2000);
const GC = ip("2001:db8:1::5054:ff:fe12:3458");

// ---------------------------------------------------------------- neighbours, echo

{
  one.frames.length = 0;
  const r = (await outcome(A.stack.ping(GC, 1, 1))).value;
  check(
    "a neighbour answers an echo request",
    r.kind === "reply" && r.from === GC && r.bytes === 64,
    JSON.stringify(r),
  );
  const ns = one.icmp(135).find((f) => isAt(f, 62, text(GC)));
  check(
    "it was asked for in its group",
    ns !== undefined &&
      ns[0] === 0x33 &&
      isAt(ns, 22, text(GA)) &&
      ns[78] === 1,
  );
  const link = ip(`fe80::5054:ff:fe12:3458`);
  const l = (await outcome(A.stack.ping(link, 1, 2))).value;
  check(
    "by its link-local address too, without a zone",
    l.kind === "reply" &&
      text(l.from) === `fe80::5054:ff:fe12:3458%${a.iface.index}`,
    JSON.stringify(l),
  );
  const far = (await outcome(A.stack.ping(GB, 1, 3))).value;
  check(
    "and one behind the router",
    far.kind === "reply" && far.ttl === 60 && router.forwarded === 2,
    JSON.stringify(far),
  );
  const t0 = clock.now;
  const none = (await outcome(A.stack.ping(ip("2001:db8:1::dead"), 1, 4)))
    .value;
  check(
    "a neighbour that isn't there is given up after 3 s",
    none.kind === "error" &&
      none.message === "Destination Host Unreachable" &&
      clock.now - t0 === 3000,
    JSON.stringify(none),
  );
  same(
    "and forgotten",
    a.iface.link6.neighbours.has(ip("2001:db8:1::dead")),
    false,
  );
  same(
    "no way there: nothing's sent",
    (await outcome(A.stack.ping(ip("::1"), 1, 5))).value.message,
    "Network is unreachable",
  );

  // Not heard of for a while: asked again, alone, while packets go on.
  await pass(40_000);
  one.frames.length = 0;
  const again = (await outcome(A.stack.ping(GC, 1, 6))).value;
  await pass(100);
  const asked = one.icmp(135).filter((f) => isAt(f, 62, text(GC)));
  check(
    "a neighbour not heard of is asked itself",
    again.kind === "reply" && asked.length === 1 && asked[0][0] === 0x52,
    `${asked.length}`,
  );
}

// ---------------------------------------------------------------- TCP

/** Takes `n` bytes from A at B, checked; where they came from. */
async function transfer(to, port, listen, n, from = A, at = B) {
  const server = new at.socket.TcpServer(port, listen);
  const data = new Uint8Array(n);
  for (let k = 0; k < n; k++) data[k] = (k * 31 + (k >> 8)) & 255;
  const serving = (async () => {
    const s = await server.accept();
    const parts = [];
    let got = 0;
    for await (const chunk of s) {
      parts.push(chunk);
      got += chunk.length;
    }
    await s.write(`got ${got}`);
    s.close();
    server.close();
    return { data: Buffer.concat(parts), remote: s.remoteAddress };
  })();
  const sending = (async () => {
    const s = await from.socket.TcpSocket.connect(to, port);
    await s.write(data);
    s.end();
    let answer = "";
    for await (const chunk of s) answer += new TextDecoder().decode(chunk);
    return answer;
  })();
  const r = await outcome(Promise.all([serving, sending]), 120_000);
  if (r.error) return `${r.error}`;
  const [{ data: got, remote }, answer] = r.value;
  return Buffer.compare(got, data) !== 0
    ? "other data"
    : answer !== `got ${n}`
      ? answer
      : text(remote);
}
const { ANY, ANY6 } = addr;
same(
  "a TCP connection on the link",
  await transfer(GC, 80, ANY6, 300_000),
  text(GA),
);
same("one through the router", await transfer(GB, 81, ANY, 300_000), text(GA));
{
  const syn = two.frames.find(
    (f) => f[20] === 6 && (f[67] & 2) !== 0 && (f[67] & 16) === 0,
  );
  same("its MSS is the MTU's less 60", u16(syn, 76), 1440);
}
router.mtu = 1300;
{
  const t0 = clock.now;
  same(
    "one whose way takes less than the link",
    await transfer(GB, 82, ANY, 300_000),
    text(GA),
  );
  check(
    "it's known after the first are too big, without a timeout for each",
    router.tooBig >= 1 && router.tooBig <= 8 && clock.now - t0 < 5000,
    `${router.tooBig} in ${clock.now - t0} ms`,
  );
  same(
    "and by the next connection from the start",
    A.ip6.pathMtu(a.iface, GB),
    1300,
  );
  router.tooBig = 0;
  same(
    "which sends nothing too big",
    `${await transfer(GB, 83, ANY, 50_000)} ${router.tooBig}`,
    `${text(GA)} 0`,
  );
  const big = await outcome(
    A.stack.udpSend(GB, 5000, 5001, new Uint8Array(1400)),
  );
  check(
    "a datagram that's too big for it is refused",
    /^Message too long \(MTU 1300\)$/.test(big.error?.message),
    `${big.error}`,
  );
  await pass(11 * 60_000);
  same("that's forgotten after a while", A.ip6.pathMtu(a.iface, GB), 1500);
}
router.mtu = 1500;
{
  // (Loss, every way: retransmission is the same for both IPs.)
  let n = 0;
  two.pass = (f) => (f[20] === 6 && ++n % 23 === 0 ? null : f);
  same(
    "one that loses packets",
    await transfer(GB, 84, ANY, 100_000),
    text(GA),
  );
  two.pass = (f) => f;
}
A.stack.configure(a.iface, ip("10.0.0.1"), 24, 0, []);
B.stack.configure(here.iface, ip("10.0.0.2"), 24, 0, []);
same(
  "IPv4, to who listens for both",
  await transfer(ip("10.0.0.2"), 85, ANY, 100_000),
  "10.0.0.1",
);
{
  const refused = (to, port) =>
    outcome(A.socket.TcpSocket.connect(to, port)).then(
      (r) => r.error?.message ?? "connected",
    );
  same("nobody listens: refused", await refused(GC, 86), "Connection refused");
  const four = new B.socket.TcpServer(87, 0);
  same(
    "IPv4's listener isn't IPv6's",
    await refused(GC, 87),
    "Connection refused",
  );
  const six = new B.socket.TcpServer(87, ANY6);
  same("which may be on the same port", await refused(GC, 87), "connected");
  for (const [what, address] of [
    ["both", ANY],
    ["an address of theirs", GC],
  ]) {
    let error = "";
    try {
      new B.socket.TcpServer(87, address);
    } catch (e) {
      error = e.message;
    }
    same(`but not another for ${what}`, error, "Address already in use");
  }
  six.close();
  same(
    "nor is IPv4's touched when that closes",
    await refused(ip("10.0.0.2"), 87),
    "connected",
  );
  four.close();
  const s = await outcome(
    A.socket.TcpSocket.connect(
      [ip("2001:db8:2::dead"), ip("2001:db8:2::beef"), ip("10.0.0.2")],
      88,
    ),
    // (Every SYN is sent again five times first: 63 s.)
    70_000,
  );
  same(
    "nobody at any address: why the first to fail did",
    s.error?.message,
    "Connection refused",
  );
  const server = new B.socket.TcpServer(89, ANY);
  const t1 = clock.now;
  const tried = [];
  const got = await outcome(
    A.socket.TcpSocket.connect(
      [ip("2001:db8:2::dead"), ip("2001:db8:2::beef"), ip("10.0.0.2")],
      89,
      { trying: (x) => tried.push(text(x)) },
    ),
  );
  check(
    "one that doesn't answer costs a quarter of a second",
    got.value?.remoteAddress === ip("10.0.0.2") &&
      clock.now - t1 === 250 &&
      tried.join() === "2001:db8:2::dead,10.0.0.2",
    `${tried} ${clock.now - t1}`,
  );
  server.close();
}
{
  // A card that cuts segments up itself.
  const wire = new Wire();
  const [x, y] = [
    plug(A, wire, "52:54:00:00:01:01", {
      offloads: { checksum: true, tso: true, tso6: true },
    }),
    plug(B, wire, "52:54:00:00:01:02"),
  ];
  // (It does: headers for each piece, and checksums.)
  const cut = (f, o) => {
    const at = 54;
    const n = o.tso?.headerLength ?? f.length;
    const size = o.tso?.mss ?? f.length;
    for (let k = n; k < f.length || k === n; k += size) {
      const g = Uint8Array.from([
        ...f.subarray(0, n),
        ...f.subarray(k, k + size),
      ]);
      const more = k + size < f.length;
      g.set(be16(g.length - at), 18);
      if (o.tso) {
        g.set(be32(u32(f, at + 4) + k - n), at + 4);
        if (more) g[at + 13] &= ~9;
      }
      g.set([0, 0], at + 16);
      g.set(
        be16(
          sum([
            ...pseudo(g.subarray(22, 38), g.subarray(38, 54), g.length - at, 6),
            ...g.subarray(at),
          ]),
        ),
        at + 16,
      );
      wire.send(null, g);
    }
  };
  wire.pass = (f) => {
    const sent = x.frames.find((s) => s.f === f && !s.done);
    if (sent === undefined || f[12] !== 0x86 || f[20] !== 6) return f;
    sent.done = true;
    cut(f, sent.offload);
    return null;
  };
  await pass(2000);
  const to = addr.withZone(ip("fe80::5054:ff:fe00:102"), x.iface.index);
  const from = await transfer(to, 90, ANY, 300_000);
  check(
    "a card that does segmentation gets IPv6's",
    from.startsWith("fe80::5054:ff:fe00:101%") &&
      x.frames.some(
        (s) =>
          s.offload?.tso?.ip6 &&
          s.offload.tso.headerLength === 74 &&
          s.f.length > 10_000,
      ),
    from,
  );
  A.nic.removeNic(x.nic);
  B.nic.removeNic(y.nic);
}

// ---------------------------------------------------------------- UDP

{
  const server = B.socket.UdpSocket.bind(4000);
  const s = A.socket.UdpSocket.bind();
  for (const [what, to, from] of [
    ["IPv6", GB, GA],
    ["IPv4", ip("10.0.0.2"), ip("10.0.0.1")],
  ]) {
    void s.send(to, 4000, `by ${what}`);
    const d = (await outcome(server.receive(1000))).value;
    check(
      `a datagram by ${what}`,
      d !== null &&
        d.from === from &&
        new TextDecoder().decode(d.data) === `by ${what}`,
    );
    void server.send(d.from, d.port, "yes");
    same(
      "and its answer",
      new TextDecoder().decode((await outcome(s.receive(1000))).value?.data),
      "yes",
    );
  }
  // One nobody takes, as another system would say.
  void s.send(GC, 4001, "hello");
  await pass(100);
  const f = one.frames.findLast((x) => x[20] === 17);
  a.nic.received(
    icmp6({
      to: MAC_A,
      from: "52:54:00:12:34:58",
      src: text(GC),
      dst: text(GA),
      hop: 64,
      body: [1, 4, 0, 0, 0, 0, 0, 0, ...f.subarray(14)],
    }),
  );
  const e = await outcome(s.receive(1000));
  same(
    "a port nobody has: its sender is told",
    e.error?.message,
    "Destination Port Unreachable",
  );
  server.close();
  s.close();
}

// ---------------------------------------------------------------- names

{
  const ask = [];
  const names = {
    "both.example": {
      A: ["10.0.0.2"],
      AAAA: ["2001:db8:2::5054:ff:fe12:3457"],
    },
    "four.example": { A: ["10.0.0.2"], AAAA: [] },
    "six.example": { A: [], AAAA: ["2001:db8:1::5054:ff:fe12:3458"] },
    "mute.example": { A: ["10.0.0.2"] },
    "none.example": { A: [], AAAA: [] },
  };
  const server = B.socket.UdpSocket.bind(53);
  void (async () => {
    for (;;) {
      const d = await server.receive();
      if (d === null) return;
      let at = 12;
      const labels = [];
      for (; d.data[at] !== 0; at += 1 + d.data[at])
        labels.push(
          new TextDecoder().decode(
            d.data.subarray(at + 1, at + 1 + d.data[at]),
          ),
        );
      const name = labels.join(".");
      const type = u16(d.data, at + 1) === 28 ? "AAAA" : "A";
      ask.push(`${name} ${type}`);
      const list = names[name] === undefined ? [] : names[name][type];
      if (list === undefined) continue;
      const answers = list.flatMap((s) => {
        const data = type === "A" ? s.split(".").map(Number) : bytesOf(s);
        return [
          0xc0,
          12,
          0,
          type === "A" ? 1 : 28,
          0,
          1,
          ...be32(60),
          ...be16(data.length),
          ...data,
        ];
      });
      const flags = names[name] === undefined ? 0x8183 : 0x8180;
      await server.send(
        d.from,
        d.port,
        Uint8Array.from([
          d.data[0],
          d.data[1],
          ...be16(flags),
          0,
          1,
          ...be16(list.length),
          0,
          0,
          0,
          0,
          ...d.data.subarray(12, at + 5),
          ...answers,
        ]),
      );
    }
  })();
  A.dns.setServers([GC]);
  const look = async (name, family) => {
    const r = await outcome(A.dns.lookup(name, family));
    return r.error ? r.error.code : r.value.addresses.map(text).join(" ");
  };
  const [B6, C6] = [text(GB), text(GC)];
  same(
    "a name with both: IPv6's first, asked by IPv6",
    await look("both.example"),
    `${B6} 10.0.0.2`,
  );
  same("one with an IPv4 address", await look("four.example"), "10.0.0.2");
  same("one with an IPv6 address", await look("six.example"), C6);
  const t0 = clock.now;
  same(
    "one whose server says nothing of IPv6",
    await look("mute.example"),
    "10.0.0.2",
  );
  check("isn't waited for long", clock.now - t0 <= 300, `${clock.now - t0}`);
  same("one without any", await look("none.example"), "NODATA");
  same("one there isn't", await look("nothing.example"), "NXDOMAIN");
  same("IPv4's alone", await look("both.example", 4), "10.0.0.2");
  same("IPv6's alone", await look("both.example", 6), B6);
  same("an address is its own", await look("2001:db8::7"), "2001:db8::7");
  same("but not one of the other kind", await look("2001:db8::7", 4), "NODATA");
  A.dns.setHosts(new Map([["here", [ip("10.0.0.9"), ip("2001:db8:2::9")]]]));
  same("what /etc/hosts has", await look("here"), "2001:db8:2::9 10.0.0.9");

  const web = new B.socket.TcpServer(8080, ANY);
  let head = "";
  void (async () => {
    const s = await web.accept();
    head = new TextDecoder().decode(await s.read());
    await s.write(
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi",
    );
    s.close();
  })();
  const r = await outcome(
    A.http.request({ url: `http://[${C6}]:8080/x` }).then((x) => x.text()),
  );
  check(
    "a URL with an address",
    r.value === "hi" &&
      head.startsWith("GET /x HTTP/1.1\r\n") &&
      head.includes(`\r\nHost: [${C6}]:8080\r\n`),
    `${r.error ?? head}`,
  );
  web.close();
  server.close();
  const url = (s) => {
    try {
      const u = A.http.parseUrl(s);
      return `${u.host} ${u.port} ${A.http.formatUrl(u)}`;
    } catch (e) {
      return e.message;
    }
  };
  same("one without a port", url("[::1]"), "::1 80 http://[::1]/");
  same(
    "one with a zone",
    url("http://[fe80::1%252]:81/"),
    "fe80::1%2 81 http://[fe80::1]:81/",
  );
  same("one that's bad", url("http://[::1/"), "URL rejected: Bad IPv6 address");
  same(
    "one that's no address",
    url("http://[example.com]/"),
    "URL rejected: Bad IPv6 address",
  );
}

// ---------------------------------------------------------------- what a router says later

{
  const life = (p) =>
    a.iface.link6.addresses.find((x) => x.ip === GA)?.[p] - clock.now;
  router.advertise(r1, { valid: 60, preferred: 60 });
  await pass(10);
  check(
    "an address's life isn't cut below two hours",
    Math.abs(life("valid") - 7_200_000) < 100,
    `${life("valid")}`,
  );
  router.advertise(r1, { valid: 60, preferred: 0 });
  await pass(10);
  check(
    "but it may be deprecated",
    life("preferred") <= 0 && Math.abs(life("valid") - 7_200_000) < 100,
  );
  router.advertise(r1);
  await pass(10);
  check("and lengthened again", Math.abs(life("valid") - 86_400_000) < 100);
  router.advertise(r1, { mtu: 1400 });
  await pass(10);
  same("the link's MTU", a.iface.link6.mtu, 1400);
  router.advertise(r1, { mtu: 1000 });
  await pass(10);
  same("not one that's less than IPv6's least", a.iface.link6.mtu, 1400);
  router.advertise(r1, { lifetime: 0 });
  await pass(10);
  same("a router that's one no more", A.stack.wayTo(GB), null);
  check("while the link is as it was", A.stack.wayTo(GC) !== null);
  router.advertise(r1);
  await pass(10);
  const other = "02:00:00:00:00:09";
  const ra = (src, preference, extra = {}) =>
    icmp6({
      to: "33:33:00:00:00:01",
      from: other,
      src,
      dst: "ff02::1",
      body: [
        134,
        0,
        0,
        0,
        64,
        preference << 3,
        ...be16(1800),
        ...be32(0),
        ...be32(0),
        1,
        1,
        ...mac(other),
      ],
      ...extra,
    });
  a.nic.received(ra("fe80::9", 1));
  same(
    "one that's to be preferred is",
    text(A.ip6.route6(GB).next),
    `fe80::9%${a.iface.index}`,
  );
  a.nic.received(ra("fe80::8", 1, { hop: 254 }));
  a.nic.received(ra("2001:db8:1::8", 1));
  a.nic.received(ra("fe80::7", 1, { spoil: true }));
  same(
    "not one from elsewhere, or by a global address, or that's damaged",
    a.iface.link6.routers.size,
    2,
  );
  a.iface.link6.routers.delete(ip(`fe80::9%${a.iface.index}`));

  // Everything ends, if nobody says otherwise.
  r1.o = { lifetime: 0 };
  await pass(86_400_000 + 120_000);
  same("addresses end with their lives", a.iface.link6.addresses.length, 1);
  same(
    "prefixes and routers too",
    a.iface.link6.prefixes.size + a.iface.link6.routers.size,
    0,
  );
  check("and the card is told", a.groups.length === 2, a.groups.join());
}

// ---------------------------------------------------------------- somebody else's address

{
  const wire = new Wire();
  const taken = "fe80::5054:ff:fe00:201";
  const mine = "2001:db8:3:0:5054:ff:fe00:201";
  let defended = mine;
  const send = wire.attach((f) => {
    if (f[20] !== 58 || f[54] !== 135 || !isAt(f, 62, defended)) return;
    send(
      icmp6({
        to: "33:33:00:00:00:01",
        from: "02:00:00:00:00:07",
        src: defended,
        dst: "ff02::1",
        body: [
          136,
          0,
          0,
          0,
          0x20,
          0,
          0,
          0,
          ...bytesOf(defended),
          2,
          1,
          ...mac("02:00:00:00:00:07"),
        ],
      }),
    );
  });
  new Router().leg(wire, "02:00:00:00:00:03", "2001:db8:3::");
  const x = plug(A, wire, "52:54:00:00:02:01");
  await pass(2000);
  same(
    "an address somebody has isn't used",
    x.iface.ip6.map((i) => text(addr.withoutZone(i.ip))).join(),
    taken,
  );
  check(
    "which is said",
    logged(`${x.nic.name}: IPv6: ${text(ip(mine))} is somebody else's`),
    log.slice(-3).join("\n"),
  );
  x.nic.setLink(false);
  defended = taken;
  x.nic.setLink(true);
  await pass(2000);
  same("without a link-local one there's no IPv6", x.iface.ip6.length, 0);
  // Two that want it at once: neither has it.
  x.nic.setLink(false);
  defended = "none";
  x.nic.setLink(true);
  await pass(10);
  x.nic.received(
    icmp6({
      to: "33:33:ff:00:02:01",
      from: "02:00:00:00:00:07",
      src: "::",
      dst: "ff02::1:ff00:201",
      body: [135, 0, 0, 0, 0, 0, 0, 0, ...bytesOf(taken)],
    }),
  );
  await pass(2000);
  same("nor where another asks for it at the same time", x.iface.ip6.length, 0);
  A.nic.removeNic(x.nic);
}

// ---------------------------------------------------------------- what shouldn't come

{
  r1.o = {};
  router.advertise(r1);
  await pass(2000);
  const from = "02:00:00:00:00:66";
  const src = "2001:db8:1::66";
  const answers = async (o) => {
    one.frames.length = 0;
    a.nic.received(
      packet6({
        to: MAC_A,
        from,
        src,
        dst: text(GA),
        next: 58,
        sumAt: 2,
        body: [128, 0, 0, 0, 0, 1, 0, 1, 1, 2, 3],
        ...o,
      }),
    );
    // (Who asks is a neighbour, which says so.)
    await pass(1);
    if (one.icmp(135).some((f) => isAt(f, 62, src)))
      a.nic.received(
        icmp6({
          to: MAC_A,
          from,
          src,
          dst: text(GA),
          body: [
            136,
            0,
            0,
            0,
            0x60,
            0,
            0,
            0,
            ...bytesOf(src),
            2,
            1,
            ...mac(from),
          ],
        }),
      );
    await pass(3500);
    return one.icmp(129).length;
  };
  same("an echo request's answered", await answers({}), 1);
  same("a damaged one isn't", await answers({ spoil: true }), 0);
  same(
    "nor one to an address that isn't ours",
    await answers({ dst: "2001:db8:1::67" }),
    0,
  );
  same("nor one from a group", await answers({ src: "ff02::1" }), 0);
  same("nor one from ::1", await answers({ src: "::1" }), 0);
  same("nor one from us", await answers({ src: text(GA) }), 0);
  same(
    "nor one from an IPv4-mapped address",
    await answers({ src: "::ffff:a00:9" }),
    0,
  );
  const dest = (...o) => [58, 0, ...o];
  same(
    "options that may be skipped are",
    await answers({ first: 60, extension: dest(0x3e, 4, 1, 2, 3, 4) }),
    1,
  );
  same(
    "others aren't",
    await answers({ first: 60, extension: dest(0x7e, 4, 1, 2, 3, 4) }),
    0,
  );
  same(
    "nor ones that go on too long",
    await answers({ first: 60, extension: dest(0x3e, 9, 1, 2, 3, 4) }),
    0,
  );
  same(
    "a fragment that's the whole",
    await answers({ first: 44, extension: [58, 0, 0, 0, 0, 0, 0, 1] }),
    1,
  );
  same(
    "one that isn't",
    await answers({ first: 44, extension: [58, 0, 0, 1, 0, 0, 0, 1] }),
    0,
  );
  same(
    "a routing header that's done",
    await answers({ first: 43, extension: [58, 0, 0, 0, 0, 0, 0, 0] }),
    1,
  );
  same(
    "one that goes on",
    await answers({ first: 43, extension: [58, 0, 0, 1, 0, 0, 0, 0] }),
    0,
  );
  same(
    "a header longer than the packet",
    await answers({ first: 60, extension: [58, 200, 1, 4, 0, 0, 0, 0] }),
    0,
  );

  // An error about what we never sent makes no path narrower.
  a.nic.received(
    icmp6({
      to: MAC_A,
      from,
      src,
      dst: text(GA),
      hop: 64,
      body: [
        2,
        0,
        0,
        0,
        ...be32(1280),
        ...packet6({
          to: from,
          from: MAC_A,
          src: text(GA),
          dst: text(GC),
          next: 6,
          body: Array(20).fill(9),
        }).subarray(14),
      ],
    }),
  );
  same(
    "an error about nothing of ours says nothing",
    A.ip6.pathMtu(a.iface, GC),
    a.iface.link6.mtu,
  );

  // More neighbours than there's room for.
  for (let k = 0; k < 3000; k++) {
    const s = `2001:db8:1::${(k + 0x1000).toString(16)}`;
    a.nic.received(
      icmp6({
        to: MAC_A,
        from,
        src: s,
        dst: text(GA),
        body: [
          135,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          ...bytesOf(text(GA)),
          1,
          1,
          ...mac(from),
        ],
      }),
    );
  }
  await pass(10_000);
  check(
    "neighbours are only so many",
    a.iface.link6.neighbours.size <= 512,
    `${a.iface.link6.neighbours.size}`,
  );
  for (let k = 0; k < 100; k++)
    a.nic.received(
      icmp6({
        to: "33:33:00:00:00:01",
        from,
        src: `fe80::${(k + 16).toString(16)}`,
        dst: "ff02::1",
        body: [
          134,
          0,
          0,
          0,
          64,
          0,
          ...be16(1800),
          ...be32(0),
          ...be32(0),
          3,
          4,
          64,
          0xc0,
          ...be32(9000),
          ...be32(9000),
          ...be32(0),
          ...bytesOf(`2001:db8:${(k + 256).toString(16)}::`),
        ],
      }),
    );
  await pass(3000);
  const l = a.iface.link6;
  check(
    "so are routers, prefixes and addresses",
    l.routers.size <= 16 && l.prefixes.size <= 16 && l.addresses.length <= 16,
    `${l.routers.size} ${l.prefixes.size} ${l.addresses.length}`,
  );

  // Anything at all: right packets with bytes changed, or cut short.
  let seed = 1;
  const random = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const before = log.length;
  const good = [
    icmp6({
      to: "33:33:00:00:00:01",
      from,
      src: "fe80::66",
      dst: "ff02::1",
      body: [
        134,
        0,
        0,
        0,
        64,
        0,
        ...be16(1800),
        ...be32(0),
        ...be32(0),
        1,
        1,
        ...mac(from),
        5,
        1,
        0,
        0,
        ...be32(1400),
        3,
        4,
        64,
        0xc0,
        ...be32(9000),
        ...be32(9000),
        ...be32(0),
        ...bytesOf("2001:db8:1::"),
      ],
    }),
    icmp6({
      to: MAC_A,
      from,
      src,
      dst: text(GA),
      body: [
        135,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        ...bytesOf(text(GA)),
        1,
        1,
        ...mac(from),
      ],
    }),
    icmp6({
      to: "33:33:00:00:00:01",
      from,
      src: "fe80::66",
      dst: "ff02::1",
      hop: 1,
      body: [130, 0, 0, 0, ...be16(1000), 0, 0, ...bytesOf("::"), 2, 125, 0, 0],
    }),
    icmp6({
      to: MAC_A,
      from,
      src,
      dst: text(GA),
      body: [
        1,
        4,
        0,
        0,
        0,
        0,
        0,
        0,
        ...packet6({
          to: from,
          from: MAC_A,
          src: text(GA),
          dst: src,
          next: 17,
          body: [15, 160, 15, 160, 0, 8, 0, 0],
        }).subarray(14),
      ],
    }),
    packet6({
      to: MAC_A,
      from,
      src,
      dst: text(GA),
      next: 17,
      sumAt: 6,
      body: [15, 160, 15, 160, 0, 12, 0, 0, 1, 2, 3, 4],
      first: 0,
      extension: [17, 0, 1, 4, 0, 0, 0, 0],
    }),
    packet6({
      to: MAC_A,
      from,
      src,
      dst: text(GA),
      next: 6,
      sumAt: 16,
      body: [
        15,
        160,
        0,
        80,
        ...be32(1),
        ...be32(0),
        0x60,
        2,
        ...be16(1000),
        0,
        0,
        0,
        0,
        2,
        4,
        5,
        160,
      ],
    }),
  ];
  for (let k = 0; k < 20_000; k++) {
    const f = good[random(good.length)].slice();
    for (let n = random(4); n > 0; n--)
      f[14 + random(f.length - 14)] = random(256);
    // (Mostly with the right checksum, or little would come through.)
    if (random(8) !== 0 && f[20] === 58) {
      f[56] = f[57] = 0;
      f.set(
        be16(
          sum([
            ...pseudo(
              f.subarray(22, 38),
              f.subarray(38, 54),
              f.length - 54,
              58,
            ),
            ...f.subarray(54),
          ]),
        ),
        56,
      );
    }
    a.nic.received(random(5) === 0 ? f.subarray(0, random(f.length)) : f);
    if (k % 500 === 0) await pass(100);
  }
  await pass(10_000);
  const bad = log.slice(before).filter((s) => /dropped a packet/.test(s));
  same(
    "20,000 damaged packets are only dropped, none in surprise",
    bad.join("\n"),
    "",
  );
  check(
    "and it still works",
    l.neighbours.size <= 512 && l.addresses.length <= 16,
  );
}
{
  // A query of the routers' that keep track of groups.
  a.nic.setLink(false);
  same(
    "nothing's left when the link goes",
    a.iface.link6.addresses.length +
      a.iface.link6.neighbours.size +
      a.iface.link6.groups.size,
    0,
  );
  a.nic.setLink(true);
  await pass(3000);
  one.frames.length = 0;
  a.nic.received(
    icmp6({
      to: "33:33:00:00:00:01",
      from: r1.address,
      src: "fe80::1",
      dst: "ff02::1",
      hop: 1,
      body: [130, 0, 0, 0, ...be16(1000), 0, 0, ...bytesOf("::"), 2, 125, 0, 0],
    }),
  );
  await pass(1500);
  const report = one.frames.find(
    (f) => f[20] === 0 && f[62] === 143 && f[70] === 2,
  );
  check(
    "a query is answered with the groups we're in",
    report !== undefined &&
      isAt(report, 22, LL_A) &&
      isAt(report, 74, "ff02::1:ff12:3456"),
  );
  one.frames.length = 0;
  a.nic.announce();
  const na = one.icmp(136);
  check(
    "our addresses are announced when the card asks",
    na.length === 2 &&
      na.every((f) => isAt(f, 38, "ff02::1") && f[58] === 0x20),
    `${na.length}`,
  );
}
void [LL_B, r2, b];

// ---------------------------------------------------------------- virtio-net

{
  let nextPhys = 0x100000;
  const memory = [];
  globalThis.__nettest.dmaAlloc = (size) => {
    const m = { bytes: new Uint8Array((size + 4095) & ~4095), phys: nextPhys };
    nextPhys += m.bytes.length;
    memory.push(m);
    return m;
  };
  const at = (phys, length) => {
    const m = memory.find(
      (m) => phys >= m.phys && phys + length <= m.phys + m.bytes.length,
    );
    return m.bytes.subarray(phys - m.phys, phys - m.phys + length);
  };
  const r16 = (b, off) => b.u8[off] | (b.u8[off + 1] << 8);
  const V = await import(pathToFileURL(outDriver));
  fs.unlinkSync(outDriver);
  /** A queue's next chain the device hasn't taken: its buffers. */
  const next = (s) => {
    if (r16(s.q.avail, 2) === s.taken) return null;
    const head = r16(s.q.avail, 4 + 2 * (s.taken % s.q.size));
    s.taken = (s.taken + 1) & 0xffff;
    const pieces = [];
    for (let d = head; ; d = r16(s.q.desc, d * 16 + 14)) {
      const flags = r16(s.q.desc, d * 16 + 12);
      pieces.push({
        write: (flags & 2) !== 0,
        bytes: at(s.q.desc.r64(d * 16), s.q.desc.r32(d * 16 + 8)),
      });
      if (!(flags & 1)) return { head, pieces };
    }
  };
  const use = (s, head, length) => {
    const n = s.used % s.q.size;
    s.q.used.w32(4 + 8 * n, head);
    s.q.used.w32(8 + 8 * n, length);
    s.used = (s.used + 1) & 0xffff;
    s.q.used.w32(0, s.used << 16);
  };

  /** A device with a control queue, which takes `slow(n)` ms over command n. */
  const device = ({ legacy = false, slow = () => 0 } = {}) => {
    const MAC = 5,
      CTRL_VQ = 17,
      CTRL_RX = 18,
      VERSION_1 = 32;
    const d = { queues: [], commands: [], live: false, busy: false };
    const offered = new V.Features([
      MAC,
      CTRL_VQ,
      CTRL_RX,
      ...(legacy ? [] : [VERSION_1]),
    ]);
    const work = () => {
      const c = d.busy || !d.live ? null : next(d.queues[2]);
      if (c === null) return;
      d.busy = true;
      void sleep(slow(d.commands.length)).then(() => {
        d.busy = false;
        if (!d.live) return;
        const read = c.pieces.filter((p) => !p.write).map((p) => [...p.bytes]);
        d.commands.push(read);
        const [cls] = read[0];
        // (As such devices check: the command, then its data in one, or a table each.)
        const good = !legacy || read.length === (cls === 1 ? 3 : 2);
        c.pieces.at(-1).bytes[0] = good ? 0 : 1;
        use(d.queues[2], c.head, 1);
        d.interrupt({ config: false, queue: 2 });
        work();
      });
    };
    d.transport = {
      offered,
      accepted: new V.Features(),
      legacy,
      negotiate(wanted) {
        this.accepted = offered.and(wanted(offered));
      },
      interrupts: (_name, _n, f) => void (d.interrupt = f),
      describeInterrupts: () => "simulated",
      queue(index) {
        const q = new V.Virtqueue(
          index,
          64,
          () => index === 2 && work(),
          legacy,
        );
        d.queues[index] = { q, taken: 0, used: 0 };
        return q;
      },
      ready: () => void (d.live = true),
      reset: () => void (d.live = false),
      config: (f) => f({ u8: (n) => [2, 0, 0, 0, 0, 9][n], u16: () => 1 }),
    };
    return d;
  };
  const probe = (d) =>
    V.virtioNetDriver.probe({
      name: "net",
      pci: {},
      transport: d.transport,
      path: () => "/net",
    });
  const GROUP = [0x33, 0x33, 0xff, 0, 0, 1];
  const table = (...macs) => [macs.length, 0, 0, 0, ...macs.flat()];
  const all = (d) => JSON.stringify(d.commands);

  {
    // The index the device may read between any two stores of the driver's.
    const q = new V.Virtqueue(0, 256, () => {});
    let torn = 0;
    let last = 0;
    const bytes = q.avail.u8;
    const watched = (array) =>
      new Proxy(array, {
        get: (t, k) => t[k],
        set(t, k, v) {
          t[k] = v;
          const idx = r16({ u8: bytes }, 2);
          if (idx !== last && idx !== ((last + 1) & 0xffff)) torn++;
          last = idx;
          return true;
        },
      });
    const s = { q, used: 0 };
    q.avail.u8 = watched(bytes);
    q.avail.u32 = watched(q.avail.u32);
    for (let i = 0; i < 70000; i++) {
      const head = q.add([{ phys: 0, length: 1, write: false }]);
      if (i % 3 === 0) q.quiet(i % 2 === 0);
      q.kick();
      use(s, head, 0);
      q.takeUsed();
    }
    same("a queue's index is never half written", torn, 0);
    const before = r16({ u8: bytes }, 2);
    q.add([{ phys: 0, length: 1, write: false }]);
    q.quiet(true);
    same("nor published before it's kicked", r16({ u8: bytes }, 2), before);
  }
  for (const legacy of [false, true]) {
    const d = device({ legacy });
    const inst = probe(d);
    await pass(100);
    const nic = V.allNics()[0];
    nic?.multicast([GROUP]);
    await pass(100);
    const expected = legacy
      ? [
          [[0, 0], [0]],
          [[0, 1], [0]],
          [[1, 0], table(), table(GROUP)],
        ]
      : [[[0, 0, 0]], [[0, 1, 0]], [[1, 0, ...table(), ...table(GROUP)]]];
    same(
      `the receive filter is set${legacy ? " as a legacy device takes it" : ""}`,
      all(d),
      JSON.stringify(expected),
    );
    check(
      "and the card isn't promiscuous",
      !inst.status().includes("promiscuous"),
      inst.status(),
    );
    inst.remove();
    same("a card removed is gone", V.allNics().length, 0);
  }
  {
    // One that's slow with the first command, and with one later.
    const d = device({ slow: (n) => (n === 0 || n === 3 ? 5000 : 0) });
    const inst = probe(d);
    await pass(1500);
    const nic = V.allNics()[0];
    check("a card starts though a command isn't answered", nic !== undefined);
    nic?.multicast([]);
    nic?.multicast([GROUP]);
    await pass(5000);
    same(
      "what it's told meanwhile, it's told when it has answered",
      all(d),
      JSON.stringify([
        [[0, 0, 0]],
        [[0, 1, 0]],
        [[1, 0, ...table(), ...table(GROUP)]],
      ]),
    );
    check(
      "and it isn't promiscuous then",
      !inst.status().includes("promiscuous"),
      inst.status(),
    );
    nic?.multicast([]);
    await pass(1500);
    nic?.multicast([GROUP]);
    nic?.multicast([GROUP, GROUP]);
    await pass(6000);
    same(
      "of groups said while it's busy, the last count",
      JSON.stringify(d.commands.slice(3)),
      JSON.stringify([
        [[1, 0, ...table(), ...table()]],
        [[1, 0, ...table(), ...table(GROUP, GROUP)]],
      ]),
    );
    inst.remove();
  }
  {
    // Removed in the middle of a command, and while its card is added.
    const d = device({ slow: () => 5000 });
    const inst = probe(d);
    let ready = false;
    void inst.ready.then(() => (ready = true));
    await pass(100);
    inst.remove();
    await pass(0);
    check("a start ends when the device is removed", ready);
    let added = 0;
    let going = null;
    V.onNic(
      () => {
        added++;
        going?.remove();
      },
      () => added--,
    );
    going = probe(device());
    await pass(100);
    check(
      "a card whose device goes while it's added is taken away",
      V.allNics().length === 0 && added === 0,
    );
  }
}

console.log(`${checks} checks, ${failures} failed`);
process.exit(failures ? 1 : 0);
