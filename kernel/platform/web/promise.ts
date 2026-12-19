// Promises whose jobs are a queue of our own, as the kernel's runtime has
// them (runtime/src/promise.c): the kernel drains it when it says
// (runMicrotasks), in the middle of a synchronous wait (hw/wait.ts
// waitFor) as much as between tasks. The browser's own microtasks run only
// once the stack is empty, which an agent's never is. Vite lowers async
// functions and generators to generators driven by these (vite.config.ts),
// so `await` goes through this queue too. As ECMA-262 has them (jobs,
// thenables, the combinators), but without species.

type Job = () => void;
const jobs: Job[] = [];
let first = 0;

export function queueMicrotask(job: Job): void {
  if (typeof job !== "function")
    throw new TypeError(
      "The callback provided as parameter 1 is not a function.",
    );
  jobs.push(job);
}

/** Runs the queued jobs and those they queue: one that throws ends it there (the rest stay queued). */
export function runMicrotasks(): void {
  while (first < jobs.length) {
    const job = jobs[first];
    jobs[first++] = undefined as unknown as Job;
    if (first > 1024 && first * 2 > jobs.length) {
      jobs.splice(0, first);
      first = 0;
    }
    job();
  }
  jobs.length = 0;
  first = 0;
}

const PENDING = 0;
const FULFILLED = 1;
const REJECTED = 2;

type Reaction = {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  onFulfilled: unknown;
  onRejected: unknown;
};

/** Rejected promises nobody has handled yet (takeUnhandledRejections). */
const unhandled = new Set<JsPromise<unknown>>();

export function takeUnhandledRejections(): unknown[] {
  const out = [...unhandled].map((p) => p._value);
  unhandled.clear();
  return out;
}

const isObject = (x: unknown): x is object =>
  (typeof x === "object" && x !== null) || typeof x === "function";

function react(r: Reaction, state: number, value: unknown): void {
  const handler = state === FULFILLED ? r.onFulfilled : r.onRejected;
  jobs.push(() => {
    if (typeof handler !== "function") {
      (state === FULFILLED ? r.resolve : r.reject)(value);
      return;
    }
    let result: unknown;
    try {
      result = handler(value);
    } catch (e) {
      r.reject(e);
      return;
    }
    r.resolve(result);
  });
}

type Capability<T> = {
  promise: T;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

function capability(C: unknown): Capability<any> {
  if (typeof C !== "function")
    throw new TypeError("Promise resolve or reject function is not callable");
  let resolve: ((v: unknown) => void) | undefined;
  let reject: ((e: unknown) => void) | undefined;
  const promise = new (C as new (ex: (a: any, b: any) => void) => unknown)(
    (a, b) => {
      if (resolve !== undefined || reject !== undefined)
        throw new TypeError(
          "Promise executor has already been invoked with non-undefined arguments",
        );
      resolve = a;
      reject = b;
    },
  );
  if (typeof resolve !== "function" || typeof reject !== "function")
    throw new TypeError("Promise resolve or reject function is not callable");
  return { promise, resolve, reject };
}

export class JsPromise<T> {
  /** @internal */ _state = PENDING;
  /** @internal */ _value: unknown = undefined;
  /** @internal */ _reactions: Reaction[] = [];
  /** @internal */ _handled = false;

  constructor(
    executor: (
      resolve: (v?: T | PromiseLike<T>) => void,
      reject: (e?: unknown) => void,
    ) => void,
  ) {
    if (typeof executor !== "function")
      throw new TypeError(
        `Promise resolver ${String(executor)} is not a function`,
      );
    const [resolve, reject] = this._resolvers();
    try {
      executor(resolve, reject);
    } catch (e) {
      reject(e);
    }
  }

  /** @internal The resolving functions (ECMA-262 CreateResolvingFunctions). */
  _resolvers(): [(v?: any) => void, (e?: unknown) => void] {
    let done = false;
    const resolve = (x: unknown): void => {
      if (done) return;
      done = true;
      this._resolve(x);
    };
    const reject = (e: unknown): void => {
      if (done) return;
      done = true;
      this._settle(REJECTED, e);
    };
    return [resolve, reject];
  }

  /** @internal */
  _resolve(x: unknown): void {
    if (x === this) {
      this._settle(
        REJECTED,
        new TypeError("Chaining cycle detected for promise #<Promise>"),
      );
      return;
    }
    if (!isObject(x)) {
      this._settle(FULFILLED, x);
      return;
    }
    let then: unknown;
    try {
      then = (x as { then?: unknown }).then;
    } catch (e) {
      this._settle(REJECTED, e);
      return;
    }
    if (typeof then !== "function") {
      this._settle(FULFILLED, x);
      return;
    }
    // NewPromiseResolveThenableJob.
    jobs.push(() => {
      const [resolve, reject] = this._resolvers();
      try {
        (then as Function).call(x, resolve, reject);
      } catch (e) {
        reject(e);
      }
    });
  }

  /** @internal */
  _settle(state: number, value: unknown): void {
    if (this._state !== PENDING) return;
    this._state = state;
    this._value = value;
    const reactions = this._reactions;
    this._reactions = [];
    if (state === REJECTED && !this._handled) unhandled.add(this);
    for (const r of reactions) react(r, state, value);
  }

  then<R1 = T, R2 = never>(
    onFulfilled?: ((v: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((e: any) => R2 | PromiseLike<R2>) | null,
  ): JsPromise<R1 | R2> {
    if (!(this instanceof JsPromise))
      throw new TypeError(
        "Method Promise.prototype.then called on incompatible receiver",
      );
    const ctor = (this as { constructor?: unknown }).constructor;
    const cap = capability(typeof ctor === "function" ? ctor : JsPromise);
    const r: Reaction = {
      resolve: cap.resolve,
      reject: cap.reject,
      onFulfilled,
      onRejected,
    };
    if (this._state === PENDING) this._reactions.push(r);
    else {
      if (this._state === REJECTED && !this._handled) unhandled.delete(this);
      react(r, this._state, this._value);
    }
    this._handled = true;
    return cap.promise;
  }

  catch<R = never>(
    onRejected?: ((e: any) => R | PromiseLike<R>) | null,
  ): JsPromise<T | R> {
    return (this as any).then(undefined, onRejected);
  }

  finally(onFinally?: (() => void) | null): JsPromise<T> {
    if (typeof onFinally !== "function")
      return (this as any).then(onFinally, onFinally);
    const C = ((this as { constructor?: unknown }).constructor ??
      JsPromise) as typeof JsPromise;
    return (this as any).then(
      (v: T) => C.resolve(onFinally()).then(() => v),
      (e: unknown) =>
        C.resolve(onFinally()).then(() => {
          throw e;
        }),
    );
  }

  static resolve<U>(this: unknown, x?: U): JsPromise<Awaited<U>> {
    if (
      x instanceof JsPromise &&
      (x as { constructor?: unknown }).constructor === this
    )
      return x as any;
    const cap = capability(this);
    cap.resolve(x);
    return cap.promise;
  }

  static reject(this: unknown, e?: unknown): JsPromise<never> {
    const cap = capability(this);
    cap.reject(e);
    return cap.promise;
  }

  static withResolvers(this: unknown): Capability<JsPromise<unknown>> {
    return capability(this);
  }

  static try(
    this: unknown,
    f: (...a: unknown[]) => unknown,
    ...args: unknown[]
  ): JsPromise<unknown> {
    const cap = capability(this);
    try {
      cap.resolve(f(...args));
    } catch (e) {
      cap.reject(e);
    }
    return cap.promise;
  }

  /** Each of an iterable's values, resolved by C, with `each(promise, index)`; `done(count)` once there are no more. */
  private static combine(
    C: unknown,
    iterable: Iterable<unknown>,
    cap: Capability<unknown>,
    each: (p: JsPromise<unknown>, i: number) => void,
    done: (count: number) => void,
  ): void {
    try {
      const resolve = (C as { resolve?: unknown }).resolve;
      if (typeof resolve !== "function")
        throw new TypeError(
          "Promise resolve or reject function is not callable",
        );
      let i = 0;
      for (const x of iterable) each(resolve.call(C, x), i++);
      done(i);
    } catch (e) {
      cap.reject(e);
    }
  }

  static all(this: unknown, iterable: Iterable<unknown>): JsPromise<unknown[]> {
    const cap = capability(this);
    const values: unknown[] = [];
    let left = 1;
    JsPromise.combine(
      this,
      iterable,
      cap,
      (p, i) => {
        values[i] = undefined;
        left++;
        let called = false;
        p.then((v) => {
          if (called) return;
          called = true;
          values[i] = v;
          if (--left === 0) cap.resolve(values);
        }, cap.reject);
      },
      () => {
        if (--left === 0) cap.resolve(values);
      },
    );
    return cap.promise;
  }

  static allSettled(
    this: unknown,
    iterable: Iterable<unknown>,
  ): JsPromise<unknown[]> {
    const cap = capability(this);
    const values: unknown[] = [];
    let left = 1;
    JsPromise.combine(
      this,
      iterable,
      cap,
      (p, i) => {
        values[i] = undefined;
        left++;
        let called = false;
        const settle = (r: object): void => {
          if (called) return;
          called = true;
          values[i] = r;
          if (--left === 0) cap.resolve(values);
        };
        p.then(
          (value) => settle({ status: "fulfilled", value }),
          (reason) => settle({ status: "rejected", reason }),
        );
      },
      () => {
        if (--left === 0) cap.resolve(values);
      },
    );
    return cap.promise;
  }

  static race(this: unknown, iterable: Iterable<unknown>): JsPromise<unknown> {
    const cap = capability(this);
    JsPromise.combine(
      this,
      iterable,
      cap,
      (p) => void p.then(cap.resolve, cap.reject),
      () => {},
    );
    return cap.promise;
  }

  static any(this: unknown, iterable: Iterable<unknown>): JsPromise<unknown> {
    const cap = capability(this);
    const errors: unknown[] = [];
    let left = 1;
    const fail = (): void =>
      cap.reject(new AggregateError(errors, "All promises were rejected"));
    JsPromise.combine(
      this,
      iterable,
      cap,
      (p, i) => {
        errors[i] = undefined;
        left++;
        let called = false;
        p.then(cap.resolve, (e) => {
          if (called) return;
          called = true;
          errors[i] = e;
          if (--left === 0) fail();
        });
      },
      () => {
        if (--left === 0) fail();
      },
    );
    return cap.promise;
  }
}

Object.defineProperty(JsPromise.prototype, Symbol.toStringTag, {
  value: "Promise",
  configurable: true,
});
Object.defineProperty(JsPromise, "name", { value: "Promise" });
