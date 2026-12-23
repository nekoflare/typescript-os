// A driver that uses all that a driver's compiled code has of the kernel
// (packages/driver-sdk/abi.txt: every function and variable of interface 1), and
// says what came of it. ../../sdkcompat.mjs runs it as it was built once
// (../1/language.sys) on the runtime of today, and compares what it says with
// what node said of the same code. It has no hardware; in a kernel it takes
// QEMU's `-device edu`.
import { defineDriver, kernelInterface, log } from "tsos:driver";
import { missing } from "./missing";

declare const nobodyHasThis: unknown;

// (What the compiler can't see through.)
const opaque = <T>(v: T): T => (Number(kernelInterface) > 0 ? v : (0 as T));
const any = (v: unknown): any => opaque(v); // eslint-disable-line
const show = (v: unknown): string =>
  typeof v === "bigint"
    ? `${v}n`
    : typeof v === "symbol"
      ? v.toString()
      : typeof v === "function"
        ? `function ${v.name}`
        : v === undefined
          ? "undefined"
          : Object.is(v, -0)
            ? "-0"
            : typeof v === "number"
              ? String(v)
              : JSON.stringify(v);
const say = (what: string, ...values: unknown[]): void =>
  log(`${what}: ${values.map(show).join(" ")}`);
/** What `f` throws. */
function thrown(f: () => unknown): string {
  try {
    return `nothing, but ${show(f())}`;
  } catch (e) {
    return e instanceof Error ? `${e.name}: ${e.message}` : show(e);
  }
}

function operators(): void {
  const values = [7, -2.5, "3", 10n, null, undefined, true, "x"].map(any);
  const ops: Record<string, (a: any, b: any) => unknown> = {
    "+": (a, b) => a + b,
    "-": (a, b) => a - b,
    "*": (a, b) => a * b,
    "/": (a, b) => a / b,
    "%": (a, b) => a % b,
    "**": (a, b) => a ** b,
    "<": (a, b) => a < b,
    ">": (a, b) => a > b,
    "<=": (a, b) => a <= b,
    ">=": (a, b) => a >= b,
    "===": (a, b) => a === b,
    "!==": (a, b) => a !== b,
    "==": (a, b) => a == b,
    "!=": (a, b) => a != b,
    "&": (a, b) => a & b,
    "|": (a, b) => a | b,
    "^": (a, b) => a ^ b,
    "<<": (a, b) => a << b,
    ">>": (a, b) => a >> b,
    ">>>": (a, b) => a >>> b,
  };
  for (const [name, f] of Object.entries(ops)) {
    say(`7 ${name} -2.5`, f(any(7), any(-2.5)));
    say(`"3" ${name} 7`, f(any("3"), any(7)));
    say(
      name,
      ...values.map((v) => {
        try {
          // (`10n >>> 4`: node's error isn't the kernel's. TODO.md)
          return f(v, any(name === ">>>" && typeof v === "bigint" ? 4n : 4));
        } catch (e) {
          return (e as Error).message;
        }
      }),
    );
  }
  for (const v of values) {
    let up = v;
    let down = v;
    const after = [up++, down--];
    say(
      "one",
      typeof v,
      typeof v === "bigint" ? -v : +v,
      -v,
      ~v,
      !v,
      up,
      down,
      ...after,
      v ? 1 : 0,
      v ?? "nullish",
      `${v}`,
    );
  }
  // Numbers as numbers, and mixed ones.
  let n = 0;
  for (let i = 0; i < 100; i++) {
    n = (n * 31 + i) % 1000003;
    n = Math.floor(n / 3) ^ (i << 2);
    n = Math.max(n, any(i)) >>> (any("1") as number);
  }
  say(
    "numbers",
    n,
    any(n) * any("2") + 0.5,
    2 ** 0.5,
    (any(5.5) as number) % 2,
  );
  let mixed: any = opaque("12");
  mixed = mixed * 2;
  let bits = mixed >>> 1;
  bits += mixed;
  say("mixed", mixed, bits);
  const shifted: any = opaque({ valueOf: () => -8 });
  say("shifted", shifted >>> any(1), shifted >> any(1), any(null) >>> any("0"));
  const field: any = { n: "-8" };
  field.n >>>= any(28);
  field.n **= 2;
  say("a field", field.n);
  say("math", Math.sin(any(1)), Math.hypot(3, any(4)), Math.trunc(any(-2.5)));
  say("in", "a" in any({ a: 1 }), any({}) instanceof Object);
  say(
    "in a number",
    thrown(() => "a" in any(1)),
  );
  say("bigints", 123456789012345678901234567890n * any(-3n), 2n ** any(100n));
}

function objects(): void {
  const key = any("computed");
  let kept = 1;
  const o: any = {
    a: 1,
    "b c": "two",
    3: null,
    [key]: [1, 2],
    get kept() {
      return kept;
    },
    set kept(v) {
      kept = v * 2;
    },
    method() {
      return this.a;
    },
    __proto__: { inherited: "yes" },
  };
  o.kept = 21;
  o.later = o.kept + 1;
  o[any("k" + 1)] = "keyed";
  say("object", o, o.inherited, o.method(), o[key][1]);
  say("delete", delete o.a, delete o["b c"], "a" in o, Object.keys(o));
  const { later, ...rest } = o;
  say("rest", later, rest);
  say("spread", { ...rest, x: 1, ...any(null), ...any("hi") });
  const names: string[] = [];
  for (const name in any({ ...rest, y: 2 })) names.push(name);
  say("for in", names);
  say(
    "frozen",
    thrown(() => (any(Object.freeze({ a: 1 })).a = 2)),
  );
  say(
    "of nothing",
    thrown(() => any(null).a),
    thrown(() => any(undefined).a.b),
  );
  const one = any({ a: 1 });
  say(
    "no function",
    thrown(() => one.a()),
  );
  say("optional", any(null)?.a.b.c, any({ a: null }).a?.[0]?.(), any({}).f?.());
  const isError = (f: () => unknown) => thrown(f).startsWith("TypeError: ");
  say(
    "nothing of nothing",
    isError(() => {
      const { a } = any(null);
      return a;
    }),
  );
  // A property read in one place of objects of many shapes.
  let sum = 0;
  for (let i = 0; i < 60; i++) {
    const p: any = {};
    for (let j = 0; j <= i % 6; j++) p[`p${j}`] = j;
    p.value = i;
    p.value += 1;
    sum += p.value + "four".length + [1, 2, 3].length;
  }
  say("shapes", sum);
  say("json", JSON.parse('{"a":[1,{"b":null}],"c":"\\u00e9\\ud83d\\ude00"}'));
}

function arrays(): void {
  const a: any[] = [1, , 3, ...any([4, 5]), ...any(new Set(["six"]))];
  a.push(7);
  say("array", a, a.length, 1 in a);
  const [first, , third = "default", ...others] = a;
  const [x = "none", y] = any(new Map([["k", "v"]]));
  say("patterns", first, third, others, x, y);
  let [p, q] = [1, 2];
  [p, q] = [q, p];
  say("swapped", p, q);
  const length = any({ length: 3 });
  say(
    "from",
    Array.from(length, (_, i) => i * i),
    a.slice(-2),
  );
  say(
    "sorted",
    [5, 1, 10, 2].sort(),
    [5, 1, 10, 2].sort((l, r) => l - r),
  );
  const five = any(5);
  say(
    "spread of a number",
    thrown(() => [...five]),
  );
  // Views of memory, in loops: directly, and of what isn't what it seems.
  const sum = (v: Uint8Array | Float64Array): number => {
    let n = 0;
    for (let i = 0; i < v.length; i++) {
      v[i] = v[i] * 3 + i;
      n += v[i];
    }
    return n;
  };
  const bytes = new Uint8Array(300);
  const doubles = new Float64Array(20).fill(0.5);
  const shorts = new Int16Array(4);
  const words = new Uint32Array(shorts.buffer);
  shorts[1] = -1;
  shorts[9] = 5;
  words[1] = 0xfffffffe;
  say("views", sum(bytes), sum(doubles), sum(any([1, 2, 3])), bytes[299]);
  say("one memory", [...shorts], [...words], shorts[9]);
  const clamped = new Uint8ClampedArray([300, -5, 1.5, 2.5]);
  const floats = new Float32Array([0.1, 1e40]);
  say("kinds", [...clamped], floats[0], floats[1], new Int8Array([200])[0]);
}

function functions(): void {
  function many(this: unknown, a: any, b = a + 1, ...rest: any[]): unknown {
    return [this, a, b, rest, arguments.length];
  }
  say("call", many.call("self", 1), many.apply(null, [1, 2, 3, 4] as any));
  say("spread", (many as any)(...any([1, 2]), 3), Math.max(...any([1, 9, 3])));
  say("described", many.name, many.length, (() => {}).name);
  const counters = [1, 2, 3].map((by) => {
    let n = 0;
    return () => (n += by);
  });
  for (const f of counters) f();
  say("closures", ...counters.map((f) => f()));
  const each: (() => number)[] = [];
  for (let i = 0; i < 3; i++) each.push(() => i++);
  say("a loop's", ...each.map((f) => f() + f()));
  const tag = (s: TemplateStringsArray, ...v: unknown[]) => [s, s.raw, v];
  const site = () => tag`a${1}\n${"b"}`;
  say("template", site(), site()[0] === site()[0]);
  say(
    "not yet",
    thrown(() => {
      const f = () => late;
      f();
      const late = 1;
      return late;
    }),
  );
  let depth = 0;
  const deep = (): number => (depth++, deep() + 1);
  say("too deep", thrown(deep), depth > 100);
  say("matched", /(?<y>\d+)-(\d+)/u.exec("on 2024-12")?.groups?.y);
  say(
    "replaced",
    "a-b-c".replace(/-(\w)/g, (_, c: string) => c.toUpperCase()),
  );
  say(
    "global",
    typeof nobodyHasThis,
    typeof any(globalThis).nothing,
    isNaN(any("x")),
  );
  const array = Array;
  Array = any(Object); // (a global can be written to)
  const written = (globalThis as any).Array === Object;
  Array = array;
  say("written", written, Array === array);
  const global = any(globalThis);
  say(
    "no global",
    thrown(() => global.nowhere()),
  );
}

function classes(): void {
  class Base {
    static made = 0;
    static #secret = "static";
    static secret(o: any): string {
      return o.#secret;
    }
    #hidden: number;
    field = "field";
    constructor(n: number) {
      this.#hidden = n;
      Base.made++;
    }
    get hidden(): number {
      return this.#hidden;
    }
    set hidden(v: number) {
      this.#hidden = v;
    }
    #twice(): number {
      return this.#hidden * 2;
    }
    get #thrice(): number {
      return this.#hidden * 3;
    }
    more(): number {
      return this.#twice() + this.#thrice;
    }
    static #own(): string {
      return "own";
    }
    static own(o: any): string {
      return o.#own();
    }
    static is(o: any): boolean {
      return #hidden in o;
    }
    whose(): string {
      return "Base";
    }
  }
  class Derived extends Base {
    own = this.field + "'s";
    constructor(...args: [number]) {
      super(...args);
    }
    override whose(): string {
      const f = () => super.whose();
      return `Derived of ${f()}`;
    }
    override get hidden(): number {
      return super.hidden + 1000;
    }
    override set hidden(v: number) {
      this.own = `set to ${v}`;
    }
  }
  class Third extends Derived {
    constructor(n: number) {
      super(n + 1);
    }
  }
  const d = new Third(4);
  d.hidden = 6;
  say("class", d, d.hidden, d.more(), d.whose(), Base.made);
  say("private", Base.is(d), Base.is({}), Base.secret(Base), Base.own(Base));
  say(
    "no method",
    thrown(() => Base.own({})),
  );
  say(
    "another's",
    thrown(() => Base.secret({})),
    thrown(() => (d.more as any).call({})),
  );
  say(
    "not new",
    thrown(() => (Base as any)(1)),
  );
  say(
    "no super",
    thrown(
      () =>
        new (class extends Base {
          constructor() {
            if (any(0)) super(1);
          }
        })(),
    ),
  );
  say(
    "no class",
    thrown(() => class extends any(5) {}),
  );
  say(
    "spread new",
    new (any(Array))(...[1, 2, 3]),
    new Date(any(0)).toISOString(),
  );
  class Oops extends Error {
    override name = "Oops";
  }
  say(
    "error",
    thrown(() => {
      throw new Oops("own", { cause: 1 });
    }),
  );
}

function iterators(): void {
  const events: string[] = [];
  const counting = (to: number, close: () => any = () => ({})) => ({
    [Symbol.iterator]() {
      let i = 0;
      return {
        next: () => ({ done: i >= to, value: i++ }),
        return: () => (events.push(`closed at ${i}`), close()),
      };
    },
  });
  for (const i of counting(9)) if (i === 2) break;
  say(
    "closed",
    thrown(() => {
      for (const i of counting(5)) if (i === 1) throw "mine";
    }),
  );
  say(
    "closing throws",
    thrown(() => {
      for (const _ of counting(5, () => {
        throw new Error("close");
      }))
        break;
    }),
  );
  say(
    "mine first",
    thrown(() => {
      for (const _ of counting(5, () => {
        throw new Error("close");
      }))
        throw "mine";
    }),
  );
  const [a, b] = counting(7) as any;
  say("pattern", a, b, ...any(counting(3)));
  const five = any(5);
  say(
    "no iterator",
    thrown(() => {
      for (const _ of five) return;
    }),
  );
  say("closes", events);
  function* inner(): Generator<unknown, string, unknown> {
    try {
      const got = yield "in";
      yield `got ${show(got)}`;
      return "result";
    } finally {
      events.push("inner done");
    }
  }
  function* outer(): Generator<unknown, unknown, unknown> {
    const r = yield* inner();
    yield* any([1, 2]);
    try {
      yield r;
    } catch (e) {
      yield `caught ${show(e)}`;
    }
    return "end";
  }
  const g = outer();
  say(
    "generator",
    g.next(),
    g.next("sent"),
    g.next(),
    g.next(),
    g.next(),
    g.throw("t"),
    g.next(),
    g.next(),
  );
  const h = outer();
  h.next();
  say("returned", h.return("early"), h.next(), events.at(-1));
  say(
    "thrown in",
    thrown(() => {
      const i = outer();
      i.next();
      i.throw(new Error("in"));
    }),
  );
  // One that has no throw method: it's closed, and the delegate's TypeError thrown.
  function* plain() {
    yield* any(counting(3));
  }
  say(
    "no throw",
    thrown(() => {
      const i = plain();
      i.next();
      i.throw("x");
    }),
  );
}

function exceptions(): void {
  const steps: string[] = [];
  const f = (how: number): unknown => {
    for (let i = 0; ; i++)
      try {
        if (how === 0) return "returned";
        if (how === 1) throw new RangeError("thrown");
        if (i === 1) break;
        continue;
      } catch (e) {
        steps.push((e as Error).message);
        if (how === 1) return "caught";
      } finally {
        steps.push(`finally ${how}`);
      }
    return "broke";
  };
  say("try", f(0), f(1), f(2), steps);
  say(
    "nested",
    thrown(() => {
      try {
        try {
          throw 1;
        } finally {
          steps.length = 0;
        }
      } catch (e) {
        throw [e, "again"];
      }
    }),
  );
  say(
    "through natives",
    thrown(() =>
      [1, 2].forEach((n) => {
        throw n;
      }),
    ),
  );
}

async function coroutines(): Promise<void> {
  const order: string[] = [];
  const later = <T>(v: T): Promise<T> => Promise.resolve(v);
  const work = async (name: string, n: number): Promise<number> => {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      try {
        sum += await later(i);
        if (i === 1) await Promise.reject(new Error(name));
      } catch (e) {
        order.push((e as Error).message);
      }
    }
    return sum;
  };
  const all = Promise.all([work("one", 4), work("two", 3)]);
  order.push("started");
  say("await", await all, order);
  say(
    "rejected",
    await (async () => {
      throw new TypeError("no");
    })().catch(String),
  );
  say("settled", await Promise.allSettled([later(1), Promise.reject(2)]));
  async function* numbers() {
    try {
      for (let i = 0; i < 5; i++) yield later(i);
    } finally {
      order.push("ended");
    }
  }
  const got: number[] = [];
  for await (const n of numbers()) if (got.push(n) === 3) break;
  say("for await", got, order.at(-1));
  // Memory that only a coroutine's frame, a closure and a map know, while much is made and let go.
  const kept = new Map<object, string>();
  const held = { text: "held".repeat(3) };
  kept.set(held, held.text + "!");
  let garbage: unknown[] = [];
  for (let round = 0; round < 20; round++) {
    for (let i = 0; i < 500; i++)
      garbage.push({ i, s: `${i}` + round, a: [i] });
    garbage = garbage.slice(-10);
    await null;
  }
  say("kept", kept.get(held), garbage.length, garbage.at(-1));
}

async function everything(): Promise<void> {
  say("interface", kernelInterface >= 1);
  say("missing", missing());
  operators();
  objects();
  arrays();
  functions();
  classes();
  iterators();
  exceptions();
  await coroutines();
  log("done");
}

defineDriver({
  name: "language",
  title: "What compiled drivers have of the kernel",
  manufacturer: "TypeScriptOS",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  start: () => everything().then(() => ({})),
});
