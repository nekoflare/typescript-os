// await in every kind of expression, and the order things are evaluated in.
import { print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);
const log = [];
const note = (label, v) => {
  log.push(label);
  return v;
};
const flush = (name) => {
  print(`${name}: ${log.join(" ")}`);
  log.length = 0;
};

(async () => {
  // Arithmetic and evaluation order: the left side is evaluated (and read) before the await.
  let x = 1;
  x += await tick(10);
  print(`x += await: ${x}`);
  let y = 1;
  const bumpY = async () => {
    y = 100;
    return 5;
  };
  y += await bumpY();
  print(`y read before the await, so the 100 is lost: ${y}`);
  const sum = note("a", 1) + (await tick(note("b", 2))) + note("c", 3);
  print(`sum ${sum}`);
  flush("order of operands");

  // Calls: arguments in order, the callee read first.
  const target = {
    method(...a) {
      return `method(${a.join(",")}) this ok: ${this === target}`;
    },
  };
  print(await target.method(note("1", 1), await tick(note("2", 2)), note("3", 3)));
  flush("arguments");
  print((await tick(target)).method("after an awaited receiver"));
  const fn = await tick((a, b) => `called with ${a} ${b}`);
  print(fn(await tick("x"), "y"));
  print(`${(await tick({ f: () => "member call on an awaited object" })).f()}`);

  // Conditionals and short circuits: only the branch taken is awaited.
  const pick = async (c) => (c ? await tick(note("then", "T")) : await tick(note("else", "F")));
  print(`${await pick(true)} ${await pick(false)}`);
  flush("conditional");
  const and = (await tick(0)) && (await tick(note("not evaluated", 1)));
  const or = (await tick(0)) || (await tick(note("or right", "R")));
  const nullish = (await tick(null)) ?? (await tick(note("nullish right", "N")));
  print(`&& ${and}, || ${or}, ?? ${nullish}`);
  flush("short circuits");
  let maybe = null;
  maybe ??= await tick("assigned by ??=");
  let keep = "kept";
  keep ||= await tick(note("not evaluated", "x"));
  print(`??= ${maybe}, ||= ${keep}`);
  flush("logical assignment");

  // Literals.
  const arr = [note("e0", 0), await tick(note("e1", 1)), note("e2", 2), ...(await tick([3, 4]))];
  print(`array ${arr}`);
  flush("array literal");
  const o = { a: await tick("A"), [await tick("computed")]: "C", ...(await tick({ spread: true })), b: note("b", "B") };
  print(`object ${Object.keys(o).join(",")} ${o.a} ${o.computed} ${o.spread} ${o.b}`);
  flush("object literal");
  print(`template ${await tick("in")} the ${await tick("middle")}`);

  // Member access and assignment targets.
  const box = { inner: { v: "deep" } };
  print(`member ${(await tick(box)).inner.v} ${(await tick(box))["inner"].v}`);
  const target2 = {};
  target2[await tick("key")] = await tick("value");
  print(`computed assignment: ${target2.key}`);
  const arr2 = [0, 0];
  arr2[note("index", 1)] = await tick(note("rhs", "set"));
  print(`element assignment: ${arr2}`);
  flush("assignment order");

  // Destructuring.
  const { p, q = await tick("default q") } = await tick({ p: "P" });
  const [first, , third = await tick("default third"), ...rest] = await tick([1, 2, undefined, 4, 5]);
  print(`destructuring ${p} ${q} ${first} ${third} [${rest}]`);
  let s1, s2;
  [s1, s2] = await tick(["swap a", "swap b"]);
  [s1, s2] = [s2, await tick(s1)];
  print(`swapped ${s1} ${s2}`);

  // Unary, typeof, delete, comparison, new, comma.
  print(`unary ${-(await tick(5))} ${!(await tick(0))} ${typeof (await tick("s"))} ${void (await tick(1))}`);
  print(`compare ${(await tick(2)) > 1} ${(await tick("a")) === "a"} ${(await tick(3)) instanceof Object}`);
  class Made {
    constructor(v) {
      this.v = v;
    }
  }
  print(`new ${new (await tick(Made))(await tick("constructed")).v}`);
  print(`comma ${(note("c1", 1), await tick(note("c2", 2)), note("c3", 3))}`);
  flush("comma");

  // Nested awaits and awaits of awaits.
  print(`nested ${await tick(await tick(await tick("three deep")))}`);
  print(`await await ${await await tick("twice")}`);
  const promiseOfPromise = tick(tick("flattened"));
  print(`a promise of a promise: ${await promiseOfPromise}`);

  // Loops with await in the condition and the update.
  let n = 0;
  while (await tick(n < 3)) n++;
  print(`while condition: ${n}`);
  let m = 0;
  for (let i = 0; i < (await tick(4)); i = await tick(i + 1)) m += i;
  print(`for: ${m}`);
  let k = 0;
  do k++;
  while ((await tick(k)) < 5);
  print(`do-while: ${k}`);
  const keys = [];
  for (const key in await tick({ a: 1, b: 2 })) keys.push(await tick(key));
  print(`for-in: ${keys}`);

  // switch
  const sw = async (v) => {
    switch (await tick(v)) {
      case await tick(1):
        return "one";
      case 2:
        await tick();
        return "two";
      default:
        return "other";
    }
  };
  print(`switch ${await sw(1)} ${await sw(2)} ${await sw(3)}`);

  // Exceptions inside expressions.
  try {
    const r = note("before", 1) + (await Promise.reject(note("reason", "R"))) + note("after (not evaluated)", 2);
    print(`not reached ${r}`);
  } catch (e) {
    print(`rejection inside an expression: ${e}`);
  }
  flush("partial evaluation");
  print("done");
})();
