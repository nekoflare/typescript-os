// What came of a run, to be read at a glance: a line for each step, and what
// the shaders took on the GPU, ours beside Mesa's.
import { placeOf } from "./job.mjs";

/** The clock has so many bits (device.ts). */
const WRAP = 2 ** 36;
/** How long each draw of a timed job took (ns), one of those between two looks at the clock. */
export function timesOf(j, pieces, back, clock) {
  return j.times.map(({ address, draws }) => {
    const at = placeOf(pieces, address);
    const [from, to] = [0, 8].map(
      (k) => Number(back.readBigUInt64LE(at + k)) % WRAP,
    );
    return ((((to - from + WRAP) % WRAP) / clock) * 1e9) / draws;
  });
}

const HD = 1920 * 1080;
/** For each shader of a frame: ours and Mesa's. */
export function together(times, names) {
  const by = new Map();
  for (const t of times) {
    const shader = names[t.shader] ?? t.fragment;
    const frame = t.frame.replace(/, timed$/, "");
    const key = `${shader} ${frame}`;
    let row = by.get(key);
    if (row === undefined) by.set(key, (row = { shader, frame }));
    const sum = (row[t.by] ??= { ns: 0, pixels: 0, steps: 0, threads: 0 });
    sum.ns += Math.min(...t.ns);
    for (const k of ["pixels", "steps", "threads"]) sum[k] += t[k];
  }
  return [...by.values()];
}
function table(times, { names }) {
  const lines = [
    "What each shader took on the GPU, kept busy with it, as if it were a picture",
    "of 1920x1080 (ms), and how many instructions a thread was simulated with:",
    "",
    `  ${"shader".padEnd(26)}${"frame".padEnd(26)}${"ours".padStart(8)}${"Mesa's".padStart(9)}${"ours:".padStart(8)}   instructions`,
  ];
  const ms = (x) =>
    x === undefined ? "-" : (((x.ns / x.pixels) * HD) / 1e6).toFixed(3);
  const each = (x) =>
    x === undefined ? "-" : (x.steps / x.threads).toFixed(0);
  for (const { shader, frame, ours, mesa } of together(times, names)) {
    const part =
      ours === undefined || mesa === undefined
        ? ""
        : (ours.ns / ours.pixels / (mesa.ns / mesa.pixels)).toFixed(2);
    lines.push(
      `  ${shader.padEnd(26)}${frame.padEnd(26)}${ms(ours).padStart(8)}${ms(mesa).padStart(9)}${part.padStart(8)}   ${each(ours)} / ${each(mesa)}`,
    );
  }
  return lines;
}

/** The whole of it, as text, plain and with colors. */
export function summary(all) {
  const { status, headline, standIn, made, came, times, folder } = all;
  const [RED, GREEN, GRAY] = [31, 32, 90];
  const lines = [];
  const line = (text = "", color = null) => lines.push([text, color]);
  const rule = "=".repeat(78);
  line();
  line(rule);
  if (standIn) line("THE STAND-IN, not the card: nothing here is the card's.");
  line(headline, status === 0 ? GREEN : RED);
  line();
  const count = (n) => made.jobs.filter((j) => j.step === n).length;
  for (const { n, name, wrong } of made.steps) {
    const c = came.get(n);
    const total = count(n);
    const text = (how) => `  ${String(n).padStart(2)} ${name.padEnd(46)}${how}`;
    if (total === 0) line(text("no jobs: run.sh prepare"), GRAY);
    else if (c === undefined) {
      if (all.passed(n)) line(text("right, in a run before"), GREEN);
      else line(text("not run"), GRAY);
    } else if (c.wrong > 0) {
      line(text(`WRONG: ${c.wrong}, right: ${c.right} of ${total}`), RED);
      line(`       ${c.first}`, RED);
      line(`       It may be ${wrong}.`, RED);
    } else if (all.passed(n)) line(text(`right, all ${total}`), GREEN);
    else line(text(`STOPPED after ${c.right} of ${total}`), RED);
    // (Small shaders are all called f.)
    const by = [...(c?.by ?? [])].filter((x) => !/^(f|second|clear)$/.test(x));
    if (by.length > 1) line(`       right: ${by.join(", ")}`, GREEN);
  }
  if (times.length > 0) {
    line();
    for (const l of table(times, made)) line(l);
  }
  line();
  line(`${all.seconds.toFixed(0)} s. Log, pictures: ${folder}`);
  if (status === 3)
    line("README.md says what to look for in the kernel's log now.", RED);
  line(rule);
  return {
    plain: lines.map(([l]) => l).join("\n"),
    colored: lines
      .map(([l, c]) => (c === null ? l : `\x1b[${c}m${l}\x1b[0m`))
      .join("\n"),
  };
}
