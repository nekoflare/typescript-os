// Async generators and for await under the collector.
import { gc, print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);
async function* holder(i) {
  const data = { id: i, list: new Array(30).fill(i) };
  yield data.id;
  await tick();
  yield data.list[29];
}
(async () => {
  const gens = [];
  for (let i = 0; i < 1000; i++) {
    const g = holder(i);
    await g.next();
    gens.push(g);
  }
  gc();
  for (let i = 0; i < 50; i++) new Array(1000).fill("garbage");
  gc();
  let ok = 0;
  for (let i = 0; i < gens.length; i++) if ((await gens[i].next()).value === i) ok++;
  print(`suspended async generators kept their data: ${ok} of 1000`);
  for (let i = 0; i < 2000; i++) holder(i).next();
  gc();
  async function* many(n) {
    for (let i = 0; i < n; i++) {
      if (i % 3 === 0) await null;
      yield i;
    }
  }
  let sum = 0;
  let n = 0;
  for await (const v of many(100000)) {
    sum += v;
    if (++n % 25000 === 0) gc();
  }
  print(`100000 values through for await: ${sum}`);
  const all = [];
  for (let k = 0; k < 300; k++) {
    all.push((async () => {
      let s = 0;
      for await (const v of many(30)) s += v;
      return s;
    })());
  }
  const sums = await Promise.all(all);
  print(`300 concurrent loops: ${sums.every((s) => s === 435)}`);
})();
