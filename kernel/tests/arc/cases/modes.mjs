// Pictures of a client's (the compositor's) that go on coming while the mode
// is changed, at whatever moment: none of them costs the client the screen,
// and what's shown after is what it gave last.
import { Desk } from "../desk.mjs";
import { test } from "../rig.mjs";

/** CTA's codes for 1920x1080 at 60, 50, 24, 30 and 100 Hz, and for 1280x720 at 60 and 50. */
const VICS = [0x90, 31, 32, 34, 64, 4, 19];
const FULL = [24, 30, 50, 60, 100];

/** A client with three pictures of each size, and the driver whose modes can be set. */
async function shower() {
  const d = await Desk.boot({
    options: { "arc.modes": "on" },
    card: { monitor: { vics: VICS } },
  });
  const { m, card } = d;
  const { k } = d.agents.get(0);
  const [g] = await m.run(k.gpus());
  const client = await m.run(k.openNative(g));
  const pipe = card.display.lit();
  const made = new Map();
  /** Where each is, once it was on the screen. */
  const places = new Map();
  for (const [width, height, stride] of [
    [1920, 1080, 7680],
    [1280, 720, 5120],
  ]) {
    const all = [];
    for (let i = 0; i < 3; i++)
      all.push((await m.run(client.make(stride * height, "vram"))).buffer);
    made.set(`${width}x${height}`, { all, width, height, stride });
  }
  const { adapter } = m.adapters.at(-1);
  const s = {
    d,
    adapter,
    pipe,
    size: "1920x1080",
    errors: [],
    /** The last that the client was told is there, the one it gave after that, and how many there were. */
    last: null,
    next: null,
    given: 0,
    on: true,
    /** Gives one, and the next `apart` ms after that is there. */
    give(apart) {
      if (!s.on) return;
      const { all, ...picture } = made.get(s.size);
      const n = (s.next = all[s.given++ % 3]);
      client.show(n, picture, [], (error) => {
        if (error !== null) s.errors.push(error);
        // What was there before isn't looked at any more.
        const now = pipe.plane?.surface;
        for (const [other, at] of places)
          if (other !== n && at === now)
            s.errors.push(`${other} is still there when ${n} should be`);
        s.last = n;
        m.every(() => s.give(apart), apart(), false);
      });
    },
    /** Whether the screen shows the last, or already the next. */
    there: () =>
      [s.last, s.next].some((n) => pipe.plane?.surface === places.get(n)),
    async set(width, height, rate) {
      const modes = adapter.modes.filter(
        (x) => x.width === width && x.height === height,
      );
      const mode = modes.find((x) => Math.round(x.rate) === rate);
      if (mode === undefined)
        throw new Error(
          `no ${width}x${height} at ${rate}, only ${modes.map((x) => x.rate)}`,
        );
      return m.run(adapter.set(mode));
    },
  };
  // One after another by itself, to know where they are.
  for (const [size, { all, ...picture }] of [...made].reverse()) {
    const [w, h] = size.split("x").map(Number);
    if (w !== 1920) await s.set(w, h, 60);
    else await s.set(w, h, 100);
    for (const n of all) {
      let error;
      client.show(n, picture, [], (e) => (error = e));
      await m.pass(100, () => error !== undefined);
      places.set(n, pipe.plane.surface);
    }
  }
  return s;
}

/** All pairs of `n` things, each once, as a walk from one to the next. */
function pairs(n) {
  const left = Array.from({ length: n }, (_, a) =>
    Array.from({ length: n }, (_, b) => b).filter((b) => b !== a),
  );
  const walk = [];
  const visit = (a) => {
    while (left[a].length > 0) visit(left[a].pop());
    walk.push(a);
  };
  visit(0);
  return walk.reverse();
}

test("modes: every rate after every other, with pictures all the time", async (t) => {
  const s = await shower();
  const { m, card } = s.d;
  let n = 0;
  s.give(() => (n++ * 0.77) % 3);
  let changes = 0;
  for (let round = 0; round < 4; round++)
    for (const i of pairs(FULL.length)) {
      // (Another moment of a frame each time.)
      await m.pass(20 + ((changes * 5.3) % 41));
      const from = s.errors.length;
      const fb = await s.set(1920, 1080, FULL[i]);
      t.check(`${FULL[i]} Hz is set`, fb !== null);
      await m.pass(5);
      t.check(
        `to ${FULL[i]} Hz (${changes})`,
        s.errors.length === from,
        s.errors.at(-1),
      );
      changes++;
    }
  await m.pass(200);
  s.on = false;
  await m.pass(100);
  t.check("so many", changes > 80 && s.given > 500, `${changes}, ${s.given}`);
  t.check("the last is there", s.there());
  t.same("nothing went wrong", s.errors, []);
  t.same("underruns", card.display.underrunsSeen, 0);
});

test("modes: other sizes, with pictures all the time", async (t) => {
  const s = await shower();
  const { m, card } = s.d;
  let n = 0;
  s.give(() => (n++ * 0.77) % 3);
  const all = [
    [1920, 1080, 60],
    [1280, 720, 60],
    [1920, 1080, 24],
    [1280, 720, 50],
    [1920, 1080, 100],
  ];
  let changes = 0;
  for (const i of pairs(all.length)) {
    await m.pass(20 + ((changes++ * 5.3) % 41));
    const [width, height, rate] = all[i];
    const what = `${width}x${height} at ${rate} Hz`;
    t.check(`${what} is set`, (await s.set(width, height, rate)) !== null);
    // (The client hears of it a little later.)
    await m.pass(changes % 7);
    s.size = `${width}x${height}`;
    await m.pass(150);
    t.check(`${what}: the last is there`, s.there());
  }
  t.same("nothing went wrong", s.errors, []);
  t.same("underruns", card.display.underrunsSeen, 0);
});
