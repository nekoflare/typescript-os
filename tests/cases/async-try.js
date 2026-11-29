// Async functions: try/catch/finally with awaits everywhere, nested, in
// loops; the handlers must be right after every resume.
import { print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);
const fail = (e) => Promise.reject(e);
const later = async (v, n) => {
  for (let i = 0; i < n; i++) await null;
  return v;
};
const laterFail = async (e, n) => {
  for (let i = 0; i < n; i++) await null;
  throw e;
};

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("await in try, rejection caught", async (log) => {
  try {
    log("before");
    await fail("r1");
    log("not reached");
  } catch (e) {
    log(`caught ${e}`);
  }
});
test("throw after an await, caught", async (log) => {
  try {
    await tick();
    throw new Error("thrown after resuming");
  } catch (e) {
    log(`caught ${e.message}`);
  }
});
test("await in catch", async (log) => {
  try {
    throw "first";
  } catch (e) {
    log(`caught ${e}, awaiting`);
    const v = await later("in catch", 2);
    log(`catch resumed with ${v}`);
  }
});
test("a throw from a catch after an await goes to the outer try", async (log) => {
  try {
    try {
      throw "inner";
    } catch (e) {
      await tick();
      throw `rethrown ${e}`;
    }
  } catch (e) {
    log(`outer caught ${e}`);
  }
});
test("await in finally (normal completion)", async (log) => {
  try {
    log("try");
  } finally {
    log("finally starts");
    await later(null, 2);
    log("finally resumed");
  }
  log("after");
});
test("await in finally keeps the exception going", async (log) => {
  try {
    try {
      throw "kept";
    } finally {
      await tick();
      log("finally resumed");
    }
  } catch (e) {
    log(`still thrown: ${e}`);
  }
});
test("await in finally keeps the return value", async (log) => {
  const f = async () => {
    try {
      return "returned from try";
    } finally {
      await later(null, 2);
      log("finally after the return");
    }
  };
  log(`f gives: ${await f()}`);
});
test("a return in finally overrides, after an await", async (log) => {
  const f = async () => {
    try {
      throw "lost";
    } finally {
      await tick();
      return "from finally";
    }
  };
  log(`f gives: ${await f()}`);
});
test("a throw in finally after an await replaces the return", async (log) => {
  const f = async () => {
    try {
      return "lost";
    } finally {
      await tick();
      throw "from finally";
    }
  };
  try {
    await f();
  } catch (e) {
    log(`f threw: ${e}`);
  }
});
test("nested tries, the inner one rethrows after awaiting", async (log) => {
  try {
    try {
      await later(null, 1);
      try {
        await laterFail("deep", 2);
      } catch (e) {
        log(`innermost caught ${e}`);
        await tick();
        throw "up one";
      } finally {
        log("innermost finally");
        await tick();
      }
    } catch (e) {
      log(`middle caught ${e}`);
      await tick();
      throw "up two";
    }
  } catch (e) {
    log(`outer caught ${e}`);
  }
});
test("try/catch in a loop with awaits", async (log) => {
  const results = [];
  for (let i = 0; i < 6; i++) {
    try {
      if (i % 2) await fail(`odd ${i}`);
      else results.push(await tick(`even ${i}`));
    } catch (e) {
      results.push(`caught ${e}`);
    }
  }
  log(results.join(", "));
});
test("break and continue out of try/finally with awaits", async (log) => {
  const seen = [];
  outer: for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      try {
        await null;
        if (j === 1) continue;
        if (j === 2) continue outer;
        if (i === 2) break outer;
        seen.push(`${i}${j}`);
      } finally {
        await null;
        seen.push(`f${i}${j}`);
      }
    }
  }
  log(seen.join(" "));
});
test("an error in an awaited call several frames deep", async (log) => {
  const a = async () => {
    await tick();
    return b();
  };
  const b = async () => {
    await tick();
    return c();
  };
  const c = async () => {
    await tick();
    null.x;
  };
  try {
    await a();
  } catch (e) {
    log(`caught ${e.constructor.name}: ${e.message}`);
  }
});
test("catch without a binding, and finally only", async (log) => {
  try {
    await fail("ignored");
  } catch {
    log("caught without a binding");
  }
  let ran = false;
  try {
    await tick();
  } finally {
    ran = true;
  }
  log(`finally ran: ${ran}`);
});
test("variables assigned in try, read in catch, after awaits", async (log) => {
  let x = 0;
  let y = "start";
  try {
    x = 1;
    await tick();
    x = 2;
    y = await tick("set after an await");
    x = 3;
    await fail("now");
    x = 4;
  } catch (e) {
    log(`x ${x}, y ${y}, caught ${e}`);
  }
});
test("an exception thrown synchronously before the first await", async (log) => {
  const f = async () => {
    throw "sync throw";
  };
  const p = f();
  log(`call returned a promise: ${p instanceof Promise}`);
  try {
    await p;
  } catch (e) {
    log(`awaited: ${e}`);
  }
});
test("a try inside the body of a for...of with awaits", async (log) => {
  const items = [tick(1), fail(2), tick(3), fail(4)];
  const out = [];
  for (const item of items) {
    try {
      out.push(await item);
    } catch (e) {
      out.push(`!${e}`);
    }
  }
  log(out.join(" "));
});
test("many sequential try blocks with awaits", async (log) => {
  let caught = 0;
  for (let i = 0; i < 200; i++) {
    try {
      await (i % 3 === 0 ? fail(i) : tick(i));
    } catch (e) {
      caught++;
    }
  }
  log(`caught ${caught}`);
});

(async () => {
  for (const [name, f] of tests) {
    const lines = [];
    try {
      await f((s) => lines.push(s));
    } catch (e) {
      lines.push(`escaped: ${e}`);
    }
    print(`${name}:`);
    for (const l of lines) print(`  ${l}`);
  }
  print("done");
})();
