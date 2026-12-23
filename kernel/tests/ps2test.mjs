// The PS/2 and GPIO drivers (drivers/ps2, drivers/gpio) on the host, against
// a simulated i8042 with a keyboard and a mouse, and a simulated PL061: what
// QEMU doesn't do. Keys pressed while the mouse is started, a mouse that
// firmware left reporting, devices that are pulled out and come back, ones
// removed and probed again, ports with nothing behind them. The controller
// has one output buffer, which a byte nobody reads blocks, as the real one.
//
//   node tests/ps2test.mjs     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const T = (globalThis.__ps2test = {
  events: [],
  power: 0,
  now: 0,
  onTime: null,
  timers: [],
  vmmouse: null,
});
const HERE = "globalThis.__ps2test";
const shims = {
  "jsos:intrinsics": `
    export const print = () => {};
    // (Time goes on as it's looked at.)
    export const timeNow = () => { ${HERE}.now += 0.05; ${HERE}.onTime?.(); return ${HERE}.now; };`,
  "@/hw/device": ``,
  "@/hw/irq/irq": `export const interruptsRunning = () => true;`,
  "@/hw/input/inputdev": `
    export const emitInput = (e) => void ${HERE}.events.push(...e);
    export const addInputSource = () => {};`,
  "@/hw/wait": `
    export function timer(ms) {
      let t; const done = new Promise((resolve) => { t = { at: ${HERE}.now + ms, resolve }; });
      ${HERE}.timers.push(t);
      return { done, cancel() { ${HERE}.timers = ${HERE}.timers.filter((x) => x !== t); } };
    }`,
  "@/hw/acpi/events": `export const powerButton = () => void ${HERE}.power++;`,
  "@/hw/pwr/use": `export const powerOf = () => ({ up: () => Promise.resolve() });`,
  "./vmmouse": `
    export const vmmouseInit = () => ${HERE}.vmmouse !== null;
    export const vmmouseActive = () => ${HERE}.vmmouse !== null;
    export const vmmouseRead = () => ${HERE}.vmmouse?.splice(0) ?? [];
    export const vmmouseStop = () => {};`,
};
const out = path.join(os.tmpdir(), `jsos-ps2test-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export * from "../drivers/ps2/ps2"; export * from "../drivers/gpio/pl061"; export * from "../drivers/gpio/gpio";`,
    resolveDir: ".",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) =>
          a.path in shims ? { path: a.path, namespace: "shim" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shims[a.path],
        }));
      },
    },
  ],
});

let failures = 0;
function same(what, got, want) {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g === w) return;
  failures++;
  console.log(`FAIL: ${what}: ${g}, not ${w}`);
}

/** An i8042, its keyboard and its mouse. */
class Machine {
  config = 0x47; // as firmware leaves it
  out = null;
  answers = [];
  keys = [];
  moves = [];
  next = null; // what a byte to the data port is for
  /** Called with each byte the mouse is sent. */
  onMouseByte = () => {};
  scanning = true;
  /** Whether a port that's off holds its device back (QEMU's doesn't). */
  holds = true;
  mouse = { there: true, reporting: false, rates: [], id: 0, param: false };
  irq = {};
  constructor() {
    T.events = [];
    T.timers = [];
    T.onTime = null;
    T.vmmouse = null;
  }
  fill() {
    if (this.out !== null) return;
    const from = this.answers.length
      ? [this.answers, 0, 0]
      : this.keys.length && !(this.holds && this.config & 0x10)
        ? [this.keys, 0, 1]
        : this.moves.length && !(this.holds && this.config & 0x20)
          ? [this.moves, 0x20, 2]
          : null;
    if (from === null) return;
    this.out = { b: from[0].shift(), from: from[1] };
    if (this.config & from[2])
      this.pending = from[2] === 1 ? "keyboard" : "mouse";
  }
  status() {
    this.fill();
    return this.out === null ? 0 : 1 | this.out.from;
  }
  data() {
    const b = this.out?.b ?? 0;
    this.out = null;
    return b;
  }
  command(c) {
    if (c === 0x20) this.answers.push(this.config);
    else if (c === 0x60 || c === 0xd4) this.next = c;
    else if (c === 0xa7) this.config |= 0x20;
    else if (c === 0xa8) this.config &= ~0x20;
    else if (c === 0xad) this.config |= 0x10;
    else if (c === 0xae) this.config &= ~0x10;
  }
  write(b) {
    if (this.next === 0x60) this.config = b;
    else if (this.next === 0xd4) this.toMouse(b);
    else if (b === 0xf4 || b === 0xf5) {
      this.scanning = b === 0xf4;
      this.keys.push(0xfa);
    }
    this.next = null;
  }
  toMouse(b) {
    const m = this.mouse;
    if (!m.there) return;
    this.onMouseByte(b);
    if (m.param) {
      m.param = false;
      m.rates.push(b);
      if (m.rates.slice(-3).join() === "200,100,80") m.id = 3;
    } else if (b === 0xf3) m.param = true;
    else if (b === 0xf4) m.reporting = true;
    else if (b === 0xf5 || b === 0xf6) m.reporting = false;
    this.moves.push(0xfa);
    if (b === 0xf2) this.moves.push(m.id);
  }
  type(...bytes) {
    if (this.scanning) this.keys.push(...bytes);
  }
  move(...bytes) {
    if (this.mouse.reporting) this.moves.push(...bytes);
  }
  /** Runs what interrupts there are, and time, until nothing comes of either. */
  async run() {
    for (let i = 0; i < 1000; i++) {
      this.fill();
      const p = this.pending;
      this.pending = null;
      if (p) this.irq[p]?.();
      else if (T.timers.length) {
        const t = T.timers.shift();
        T.now = Math.max(T.now, t.at);
        t.resolve();
      } else break;
      await new Promise((r) => setImmediate(r));
    }
    return T.events.splice(0);
  }
  device(ports, irqs = true) {
    const status = {
      in8: () => this.status(),
      out8: (_, c) => this.command(c),
    };
    const data = { in8: () => this.data(), out8: (_, b) => this.write(b) };
    return {
      io: (i) => (ports ? [data, status][i] : null),
      irq: (_i, name, h) => {
        if (!irqs) throw new Error("no interrupt");
        this.irq[name] = h;
      },
    };
  }
}

let n = 0;
/** A machine, and the drivers from scratch. */
async function start() {
  return { m: new Machine(), ...(await import(`${out}?${n++}`)) };
}
const key = (code, down) => ({ type: "key", code, down });
const move = (dx, dy, buttons = 0, wheel = 0) => ({
  type: "move",
  dx,
  dy,
  buttons,
  wheel,
});
const A = [0x1e, 0x9e];
const TYPED = [key("KeyA", true), key("KeyA", false)];

/** Keys and movements get through, and the wheel is on. */
async function works(what, m) {
  same(`${what}: configuration`, m.config, 0x47);
  T.events = [];
  m.type(...A);
  same(`${what}: a key`, await m.run(), TYPED);
  same(`${what}: reporting`, m.mouse.reporting, true);
  m.move(0x18, 0xff, 0, 0);
  same(`${what}: a movement`, await m.run(), [move(-1, 0)]);
}

for (const holds of [true, false]) {
  const { m, keyboardDriver, mouseDriver } = await start();
  m.holds = holds;
  const k = keyboardDriver.probe(m.device(true));
  let mouse = mouseDriver.probe(m.device(false));
  same("status", mouse.status(), "mouse (wheel)");
  await works("both", m);
  m.move(0x08, 0, 0, 0x08, 0x08, 0, 0, 0xf7);
  same("fast wheels", await m.run(), [move(0, 0, 0, 8), move(0, 0, 0, -9)]);
  m.move(0x49, 0x10, 0, 0);
  same("an overflow", await m.run(), [move(16, 0, 1)]);
  m.move(0x08, 0, 0, 0);
  await m.run();
  m.move(0x18, 0xff, 0);
  same("a byte lost", await m.run(), []);
  await works("after it", m);
  m.type(
    0xe0,
    0x30,
    0xe0,
    0xb0,
    0xe1,
    0x1d,
    0x45,
    0xe1,
    0x9d,
    0xc5,
    0x54,
    0xd4,
  );
  same(
    "more keys",
    (await m.run()).map((e) => e.code + e.down).join(),
    "AudioVolumeUptrue,AudioVolumeUpfalse,Pausetrue,Pausefalse,PrintScreentrue,PrintScreenfalse",
  );
  // Pulled out with a key and a button held, and plugged in again.
  m.type(0x1e, 0xaa);
  same("the keyboard resets", await m.run(), TYPED);
  m.type(0x2a, 0x1e, 0xaa, 0x9e);
  same("ShiftLeft's release", (await m.run()).length, 4);
  m.move(0x09, 0, 0, 0);
  await m.run();
  m.mouse = { there: true, reporting: false, rates: [], id: 0, param: false };
  m.moves.push(0xaa, 0);
  same("the mouse resets", await m.run(), [move(0, 0, 0)]);
  await works("after that", m);
  // Removed and probed again, while the other goes on.
  m.move(0x09, 0, 0, 0);
  await m.run();
  mouse.remove();
  same("the mouse removed", await m.run(), [move(0, 0, 0)]);
  m.move(0x08, 1, 0, 0);
  m.type(...A);
  same("the keyboard without it", await m.run(), TYPED);
  mouse = mouseDriver.probe(m.device(false));
  await works("the mouse again", m);
  m.type(0x1e);
  await m.run();
  k.remove();
  same("the keyboard removed", await m.run(), [key("KeyA", false)]);
  m.type(0x1e);
  m.move(0x08, 1, 0, 0);
  same("the mouse without it", await m.run(), [move(1, 0)]);
  m.keys = [];
  keyboardDriver.probe(m.device(true));
  await works("the keyboard again", m);
}
{
  // A key after each byte the mouse is sent, and a mouse left reporting, whose movements look like answers.
  const { m, keyboardDriver, mouseDriver } = await start();
  m.mouse.reporting = true;
  m.move(0x18, 0xfa, 0, 0x08);
  mouseDriver.probe(m.device(false));
  let keys = 0;
  m.onMouseByte = () => (m.type(...A), keys++);
  keyboardDriver.probe(m.device(true));
  m.onMouseByte = () => {};
  same(
    "keys as it starts",
    (await m.run()).filter((e) => e.code === "KeyA").length,
    keys * 2,
  );
  await works("after them", m);
}
{
  // A mouse that reports, and isn't bound; one whose interrupt can't be had, which waited or not.
  for (const first of [null, true, false]) {
    const { m, keyboardDriver, mouseDriver } = await start();
    m.mouse.reporting = true;
    const probe = () => {
      try {
        return mouseDriver.probe(m.device(false, false)).status();
      } catch (e) {
        return e.message;
      }
    };
    if (first === true) probe();
    keyboardDriver.probe(m.device(true));
    if (first === false) same("its probe", probe(), "no interrupt");
    m.move(0x08, 1, 0);
    m.type(...A);
    same("a mouse that isn't bound", await m.run(), TYPED);
  }
}
{
  const { m, mouseDriver, keyboardDriver } = await start();
  mouseDriver.probe(m.device(true));
  m.type(...A);
  m.move(0x08, 1, 0, 0);
  same("a mouse without a keyboard", await m.run(), [move(1, 0)]);
  m.keys = [];
  keyboardDriver.probe(m.device(true));
  await works("and with one", m);
}
{
  // No mouse, with a key held, which repeats as its answer is waited for.
  const { m, mouseDriver, keyboardDriver } = await start();
  m.mouse.there = false;
  keyboardDriver.probe(m.device(true));
  let at = 0;
  T.onTime = () => {
    if (T.now < at) return;
    at = T.now + 30;
    m.type(0x1e);
  };
  same(
    "no mouse",
    mouseDriver.probe(m.device(false)).status(),
    "no mouse answers",
  );
  T.onTime = null;
  m.mouse.there = true;
  m.moves.push(0xaa, 0);
  await m.run();
  await works("one plugged in", m);
}
{
  const { m, keyboardDriver } = await start();
  m.status = m.data = () => 0xff;
  same("nothing behind the ports", keyboardDriver.probe(m.device(true)), null);
}
{
  // vmmouse: its positions' notices, moves of 1, together and late, and a movement besides.
  const { m, keyboardDriver, mouseDriver } = await start();
  T.vmmouse = [];
  keyboardDriver.probe(m.device(true));
  mouseDriver.probe(m.device(false));
  const p = { x: 0.5, y: 0.5, buttons: 0, wheel: 0 };
  const position = { type: "position", ...p };
  T.vmmouse.push(p, p);
  m.move(0x08, 1, 0, 0);
  same("positions", await m.run(), [position, position]);
  m.move(0x08, 1, 0, 0);
  same("a late notice", await m.run(), []);
  m.move(0x08, 1, 0, 0);
  same("a movement", await m.run(), [move(1, 0)]);
}
{
  const { gpioKeysDriver, pl061Driver } = await start();
  const regs = {};
  let irq = null;
  const pl061 = {
    name: "gpio",
    fdt: { u32: () => 7 },
    mem: () => ({
      u32: (r) => regs[r] ?? 0,
      w32: (r, v) => void (regs[r] = v),
    }),
    irq: (_i, _name, h) => (irq = h),
  };
  const node = {
    name: "poweroff",
    cells: () => [7, 3, 0],
    u32: () => 116,
    strings: () => [],
  };
  const keys = { fdt: { children: [node] } };
  const press = () => {
    T.power = 0;
    if (regs[0x410] & 8) {
      regs[0x418] = 8;
      irq();
    }
    return T.power;
  };
  const probe = async () => {
    const i = pl061Driver.probe(pl061);
    await i.ready;
    return i;
  };
  let k = gpioKeysDriver.probe(keys);
  let g = await probe();
  same("the power button", press(), 1);
  g.remove();
  g = await probe();
  same("its controller again", press(), 1);
  k.remove();
  same("gpio-keys removed", press(), 0);
  k = gpioKeysDriver.probe(keys);
  same("and again", press(), 1);
  g.remove();
  const i = pl061Driver.probe(pl061);
  i.remove();
  irq = null;
  await i.ready;
  same("removed as it starts", irq, null);
}

fs.unlinkSync(out);
console.log(failures ? `ps2test: ${failures} FAILED` : "ps2test: ok");
process.exit(failures ? 1 : 0);
