// Plays a video and compares every picture with what's expected, in a
// worker, so that a decoder that never ends can be ended.
import { readFileSync } from "node:fs";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { md5 } from "./judge.js";
import { play } from "./play.js";

/**
 * Play `file` (a path, or `options.samples`, if it's null) and compare with
 * `expected` (manifest.js's), or null: with nothing. `options` are play's,
 * `goOn`: H264Errors don't end it, but count as damage; and `seconds`, how
 * long it may take. Resolves to {
 *   ok
 *   count       how many pictures came
 *   ms          the time decoding took, the comparison's not included
 *   error       what was thrown (its stack), or "it hangs"
 *   damage      what onDamage was told
 *   wrong       the pictures that differ, in output order: { index, time,
 *               planes: names of those that differ, format, is }: `is`: the
 *               index of the expected picture that it is instead, or -1
 *   first       of those, the one that was coded first (the others may
 *               only follow from it), with its samples: play's picture, and
 *               `index`
 * }
 */
export function check(file, expected, options = {}) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { file, expected, options },
    });
    let done = false;
    const end = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      resolve({
        ok: false,
        count: 0,
        ms: 0,
        error: "",
        damage: [],
        wrong: [],
        first: null,
        ...result,
      });
    };
    const seconds = options.seconds ?? 20;
    const timer = setTimeout(
      () => end({ error: `it hangs, or takes more than ${seconds} s` }),
      seconds * 1000,
    );
    worker.on("message", end);
    worker.on("error", (e) => end({ error: e.stack ?? String(e) }));
    worker.on("exit", () => end({ error: "the worker ended" }));
  });
}

const PLANES = ["Y", "Cb", "Cr"];

async function work({ file, expected, options }) {
  const data = file === null ? null : readFileSync(file);
  const damage = [];
  const wrong = [];
  let first = null;
  let count = 0;
  let error = "";
  let comparing = 0;
  const all = (expected ?? []).map((e) => e.sums.join(" "));
  const onDamage = (m) => damage.length < 50 && damage.push(m);
  const start = performance.now();
  try {
    await play(
      data,
      {
        ...options,
        onDamage,
        onError: options.goOn ? (e) => onDamage(e.message) : undefined,
      },
      (picture) => {
        const t = performance.now();
        const index = count++;
        if (expected === null) return;
        const want = expected[index];
        const got = picture.planes.map(md5);
        const planes =
          want === undefined
            ? []
            : PLANES.filter((_, i) => want.sums[i] !== got[i]);
        const sameFormat =
          want !== undefined &&
          ["width", "height", "chroma", "depth"].every(
            (k) => want.format[k] === picture.format[k],
          );
        if (planes.length > 0 || !sameFormat) {
          wrong.push({
            index,
            time: picture.time,
            planes,
            format: picture.format,
            is: all.indexOf(got.join(" ")),
          });
          if (first === null || picture.time < first.time)
            first = { ...picture, index };
        }
        comparing += performance.now() - t;
      },
    );
  } catch (e) {
    error = e?.stack ?? String(e);
  }
  return {
    ok:
      error === "" &&
      damage.length === 0 &&
      wrong.length === 0 &&
      (expected === null || count === expected.length),
    count,
    ms: performance.now() - start - comparing,
    error,
    damage,
    wrong,
    first,
  };
}

if (!isMainThread && workerData?.file !== undefined)
  parentPort.postMessage(await work(workerData));
