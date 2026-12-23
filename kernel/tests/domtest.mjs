// Pages with scripts on the host: the world they run in
// (src/shell/apps/ie/dom, bundled as the web's build does, in a thread of
// its own), and IE's side of it (html/): loading, the tree's copy, layout,
// clicks and keys, and what a page's let have of the network, which is a
// table of answers here.
//
//   node tests/domtest.mjs [-v]     (from kernel/; -v prints each check)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { MessageChannel, Worker } from "worker_threads";

const VERBOSE = process.argv.includes("-v");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the world

const world = (
  await esbuild.build({
    entryPoints: ["platform/web/page-world.ts"],
    bundle: true,
    format: "iife",
    write: false,
    logLevel: "error",
    alias: {
      "@/shell/log": path.resolve("platform/web/page-world-stubs.ts"),
      "jsos:intrinsics": path.resolve("platform/web/page-world-stubs.ts"),
    },
  })
).outputFiles[0].text;

/** What a browser's worker has that a thread of node's doesn't. */
const SHELL = `{
  const { workerData, parentPort } = require("worker_threads");
  const vm = require("vm");
  const NodeBlob = globalThis.Blob;
  // (A blob's address here has what's in it, so that every thread has it.)
  let n = 0;
  const inBlob = (b) => b.parts.map((p) => p instanceof NodeBlob ? inBlob(p) : ArrayBuffer.isView(p) ? new TextDecoder().decode(p) : String(p)).join("");
  globalThis.Blob = class Blob extends NodeBlob {
    constructor(parts, o) { super(parts, o); this.parts = parts; }
  };
  URL.createObjectURL = (b) => "blob:" + ++n + ":" + encodeURIComponent(inBlob(b));
  URL.revokeObjectURL = () => {};
  const inside = (u) => decodeURIComponent(u.replace(/^blob:\\d+:/, ""));
  const run = (code) => vm.runInThisContext(code, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  globalThis.importScripts = (u) => { run(inside(u)); };
  require("module").registerHooks({
    resolve: (u, c, next) => u.startsWith("blob:") ? { url: u, format: "module", shortCircuit: true } : next(u, c),
    load: (u, c, next) => u.startsWith("blob:") ? { format: "module", source: inside(u), shortCircuit: true } : next(u, c),
  });
  // A canvas of rectangles, one color at a time.
  globalThis.OffscreenCanvasRenderingContext2D = class OffscreenCanvasRenderingContext2D {
    fillStyle = [0, 0, 0, 255];
    constructor(c) { this.c = c; }
    putImageData({ data, width, height }, x, y) {
      for (let r = 0; r < height; r++)
        this.c.px.set(data.subarray(r * width * 4, (r + 1) * width * 4), ((y + r) * this.c.width + x) * 4);
    }
    getImageData(x, y, width, height) {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let r = 0; r < height; r++) {
        const at = ((y + r) * this.c.width + x) * 4;
        data.set(this.c.px.subarray(at, at + width * 4), r * width * 4);
      }
      return { data, width, height };
    }
    createImageData(width, height) {
      return { data: new Uint8ClampedArray(width * height * 4), width, height };
    }
    fillRect(x, y, w, h) {
      const i = this.createImageData(w, h);
      for (let k = 0; k < w * h; k++) i.data.set(this.fillStyle, k * 4);
      OffscreenCanvasRenderingContext2D.prototype.putImageData.call(this, i, x, y);
    }
  };
  globalThis.OffscreenCanvas = class OffscreenCanvas {
    #w; #h;
    constructor(w, h) { this.#w = w; this.#h = h; this.clear(); }
    clear() { this.px = new Uint8ClampedArray(this.#w * this.#h * 4); }
    get width() { return this.#w; }
    set width(v) { this.#w = v; this.clear(); }
    get height() { return this.#h; }
    set height(v) { this.#h = v; this.clear(); }
    getContext() { return (this.g ??= new OffscreenCanvasRenderingContext2D(this)); }
  };
  const real = console.error;
  console.error = () => {};
  let hear = null;
  globalThis.location = { href: "blob:self" };
  // (Node makes its own of node's Event, the first time it's asked for.)
  void globalThis.MessageEvent;
  // Events of the engine's, which are trusted; those scripts make aren't.
  class Happening {
    constructor(type, o = {}) { Object.assign(this, { isTrusted: false }, o, { type }); }
    preventDefault() {}
    stopImmediatePropagation() { this.over = true; }
  }
  class Message extends Happening {
    constructor(type, o = {}) { super(type, { data: null, origin: "", source: null, ports: [], ...o, isTrusted: false }); }
  }
  const trusted = (e) => Object.assign(e, { isTrusted: true });
  class Target {
    #all = [];
    addEventListener(type, f, o) { this.#all.push({ type, f, once: o?.once }); }
    removeEventListener(type, f) { this.#all = this.#all.filter((l) => l.type !== type || l.f !== f); }
    dispatchEvent(e) {
      // (A handler that's set meanwhile doesn't hear of this one.)
      const on = (this === all ? globalThis : this)["on" + e.type];
      for (const l of [...this.#all]) {
        if (l.type !== e.type) continue;
        if (l.once) this.removeEventListener(l.type, l.f);
        l.f(e);
        if (e.over) return true;
      }
      on?.(e);
      return true;
    }
  }
  const all = new Target();
  globalThis.Event = Happening;
  globalThis.MessageEvent = Message;
  globalThis.Worker = class Worker extends Target {
    constructor(_, o) {
      super();
      this.w = new (require("worker_threads").Worker)(workerData.shell, {
        eval: true, workerData: { ...workerData, port: null } });
      this.w.on("message", (data) => this.dispatchEvent(trusted(new Message("message", { data }))));
      this.w.on("error", (e) => this.dispatchEvent(trusted(new Happening("error", { message: "Uncaught " + e }))));
    }
    postMessage(m, l) { this.w.postMessage(m, l); }
    terminate() { void this.w.terminate(); }
  };
  if (!workerData.port) {
    globalThis.self = globalThis;
    globalThis.name = "";
    globalThis.onmessage = null;
    globalThis.postMessage = (m, l) => parentPort.postMessage(m, l);
    for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"])
      globalThis[k] = all[k].bind(all);
    parentPort.on("message", (data) => all.dispatchEvent(trusted(new Message("message", { data }))));
  } else globalThis.addEventListener = (type, f) => {
    if (type === "message") hear = f;
    if (type === "unhandledrejection")
      process.on("unhandledRejection", (reason) => f({ reason, preventDefault() {} }));
  };
  const port = workerData.port;
  run(workerData.code);
  if (port) hear({ data: port });
}`;
class PageSandbox {
  constructor(heard) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    port1.on("message", heard);
    this.worker = new Worker(SHELL, {
      eval: true,
      workerData: { port: port2, code: world, shell: SHELL },
      transferList: [port2],
    });
    this.worker.on("error", (e) => console.log("the world's error:", e));
  }
  post(m) {
    this.port.postMessage(m);
  }
  close() {
    this.port.close();
    void this.worker.terminate();
  }
}

// ---------------------------------------------------------------- IE

/** The network: what's at an address, or a function of the request. */
const net = { sites: new Map(), asked: [] };
globalThis.__domtest = { net, verbose: VERBOSE };
const shims = {
  name: "shims",
  setup(b) {
    const T = "globalThis.__domtest";
    const contents = {
      "jsos:intrinsics": `
        export const agentId = () => 0;
        export const print = () => {};
        export const timeNow = () => performance.now();`,
      "@/shell/log": `export const log = (...s) => { if (${T}.verbose) console.log("  | " + s.join(" ")); };`,
      "@/globals": `
        export const { setTimeout, clearTimeout, setInterval, clearInterval } = globalThis;`,
      "@/hw/link": `
        const handlers = new Map();
        export const isDriverAgent = () => false;
        export const onAgentEnded = () => {};
        export const askNow = () => { throw new Error("no agents here"); };
        export const handle = (k, f) => handlers.set(k, f);
        export const tell = (_, k) => setImmediate(() => handlers.get(k)());`,
      "@/fb": `
        export const font = (f, bold, italic) => (bold ? 1 : 0) + (italic ? 2 : 0);
        export const textWidth = (s, size = 16) => String(s).length * Math.round(size / 2);`,
      "@/text": `
        export const metrics = (_, size) => ({ face: 0, drawn: size, baseline: size, lineHeight: Math.round(size * 1.2), pixel: false });`,
      "@/shell/apps/paint/widgets": `export const FONT = 11;`,
      "@/image": `export const readImage = async () => null;`,
      "@/net/http": `
        export * from ${JSON.stringify(path.resolve("src/net/http.ts"))};
        import { HttpResponse, formatUrl, parseUrl, resolveUrl } from ${JSON.stringify(path.resolve("src/net/http.ts"))};
        const net = ${T}.net;
        export async function request(o) {
          const url = typeof o.url === "string" ? parseUrl(o.url) : o.url;
          const at = formatUrl(url);
          const r = { method: o.method ?? "GET", headers: o.headers ?? [], body: o.body };
          net.asked.push({ url: at, ...r });
          await new Promise((f) => setImmediate(f));
          let a = net.sites.get(at);
          if (typeof a === "function") a = a(r);
          if (a === undefined) a = { status: 404, body: "" };
          if (typeof a === "string") a = { body: a };
          const body = new TextEncoder().encode(a.body ?? "");
          return new HttpResponse(url, "HTTP/1.1", a.status ?? 200, "OK",
            Object.entries({ "content-type": "text/html", ...a.headers })
              .flatMap(([k, v]) => [v].flat().map((x) => [k, x])),
            (async function* () { yield body; })(), { close() {}, abort() {} }, a.upgraded ?? null);
        }
        export async function get(u, o = {}) {
          let at = typeof u === "string" ? parseUrl(u) : u;
          for (;;) {
            const r = await request({ ...o, url: at });
            const to = r.header("location");
            if (to === null) return r;
            at = resolveUrl(at, to);
          }
        }`,
    };
    b.onResolve({ filter: /.*/ }, (a) =>
      a.path in contents ? { path: a.path, namespace: "shim" } : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
      resolveDir: process.cwd(),
    }));
    // The real network's own needs.
    b.onResolve({ filter: /^@\/hw\/(wait|device)$/ }, (a) => ({
      path: a.path,
      namespace: "none",
    }));
    b.onLoad({ filter: /.*/, namespace: "none" }, () => ({
      contents: `
        export const sleep = () => new Promise(() => {});
        export const root = { path: () => "/" };
        export const deviceAt = () => root;`,
      loader: "js",
    }));
  },
};
const out = path.join(os.tmpdir(), `jsos-domtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export * from "./src/shell/apps/ie/html/load";
      export * from "./src/shell/apps/ie/html/layout";
      export { formStateOf } from "./src/shell/apps/ie/html/form";
      export { Jar, cookieDate, jar } from "./src/shell/apps/ie/html/jar";
      export { Mirror } from "./src/shell/apps/ie/html/mirror";
      export { PageScripts } from "./src/shell/apps/ie/html/scripts";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"web"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
  logOverride: { "import-is-undefined": "silent" },
});
const ie = await import(pathToFileURL(out));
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
  check(
    what,
    JSON.stringify(got) === JSON.stringify(expected),
    `${JSON.stringify(got)}, not ${JSON.stringify(expected)}`,
  );

const NONE = { shiftKey: false, ctrlKey: false, altKey: false };

/** A page in a window of IE's, without the window. */
class Page {
  static async open(url, html, frame = null, place = undefined) {
    if (html !== undefined) net.sites.set(url, html);
    const p = new Page();
    p.doc = await ie.loadPage(url, new ie.Download(), () => {}, null, frame);
    p.told = [];
    p.errors = [];
    p.pictures = [];
    const say =
      (what) =>
      (...a) =>
        p.told.push([what, ...a]);
    p.scripts =
      p.doc.source === null
        ? null
        : new ie.PageScripts(
            p.doc,
            {
              changed: () => p.draw(),
              title: (t) => (p.title = t),
              alert: say("alert"),
              stuck: say("stuck"),
              navigate: say("navigate"),
              history: say("history"),
              open: say("open"),
              address: say("address"),
              scrollTo: say("scrollTo"),
              status: say("status"),
              failed: (t) => p.errors.push(t),
              picture: (u) => p.pictures.push(u),
              loaded: say("loaded"),
            },
            { width: 640, height: 480 },
            () => performance.now(),
            place,
          );
    if (p.scripts !== null) await p.until(() => p.scripts.live);
    p.draw();
    return p;
  }
  draw() {
    this.laid = ie.layoutPage(
      this.doc.document,
      this.doc.sheets,
      640,
      (r) => new URL(r, this.doc.base).href,
      () => null,
      1,
      480,
      true,
    );
    this.scripts?.laidOut(this.laid);
  }
  async until(f, ms = 10000) {
    const end = performance.now() + ms;
    while (!f()) {
      if (performance.now() > end) return false;
      await sleep(5);
    }
    return true;
  }
  find(id) {
    const look = (n) => {
      if (n.attrs?.some((a) => a.name === "id" && a.value === id)) return n;
      for (const c of n.childNodes ?? []) {
        const r = look(c);
        if (r !== null) return r;
      }
      return null;
    };
    return look(this.doc.document);
  }
  text(id) {
    const n = this.find(id);
    return n === null ? null : ie.textOf(n);
  }
  /** Waits for what element `id` says. */
  async says(what, id, expected) {
    await this.until(() => this.text(id) === expected, 5000);
    same(what, this.text(id), expected);
  }
  async heard(what, ms = 5000) {
    await this.until(() => this.told.some((t) => t[0] === what), ms);
    const i = this.told.findIndex((t) => t[0] === what);
    return i < 0 ? null : this.told.splice(i, 1)[0].slice(1);
  }
  click(id) {
    const b = ie.boxesOf(this.laid).get(this.find(id));
    if (b === undefined) return check(`${id} is drawn`, false);
    const [x, y] = [b.x + Math.min(b.w / 2, 5), b.y + b.h / 2];
    const el = ie.elementAt(this.laid, x, y);
    for (const t of ["mousedown", "mouseup", "click"])
      this.scripts.mouse(t, el, x, y, { button: 0, buttons: 0, ...NONE });
  }
  key(key, id = null) {
    return new Promise((r) => {
      const e = { type: "keydown", key, code: "", repeat: false, ...NONE };
      setTimeout(() => r(false), 1000);
      this.scripts.key(e, id === null ? null : this.find(id), () => r(true));
    });
  }
  close() {
    this.scripts?.end();
  }
}

const HOME = "http://a.test/";

// ---------------------------------------------------------------- without scripts

{
  const p = await Page.open(
    HOME,
    "<noscript><p id=x>none</p></noscript><script>document.write('no')</script>",
  );
  check("natively a page's scripts aren't run", p.doc.source === null);
  same("and <noscript> is shown", p.text("x"), "none");
}
globalThis.PageSandbox = PageSandbox;
{
  const p = await Page.open(HOME, "<p id=x>plain");
  check("a page without scripts has no world", p.scripts === null);
}

{
  const p = await Page.open(
    HOME,
    "<p id=o></p><script>o.textContent = navigator.userAgent</script>",
  );
  const said = net.asked.at(-1).headers.find(([k]) => k === "User-Agent")[1];
  await p.says("scripts are told the browser sites are told", "o", said);
  p.close();
}

// ---------------------------------------------------------------- the page as it's parsed

{
  net.sites.set("http://a.test/one.js", {
    headers: { "content-type": "text/javascript" },
    body: "var order = ['ext']; let shared = 5;",
  });
  net.sites.set("http://a.test/late.js", {
    headers: { "content-type": "text/javascript" },
    body: "order.push('defer ' + document.readyState);",
  });
  const p = await Page.open(
    HOME,
    `<title>was</title><script src=late.js defer></script><script src=one.js></script>
     <script>order.push(shared, typeof later, document.getElementById("after"));
     document.write("<b id=w>wri" + "tten</b><script>order.push('nested')<\\/script>");
     </script>
     <noscript>not shown</noscript><p id=after></p>
     <script>document.addEventListener("DOMContentLoaded", () => order.push("dcl"));
     onload = () => { order.push("load"); document.title = "is";
       after.textContent = order.join(); }</script>
     <script type=module>order.push("module")</script>
     <script nomodule>order.push("nomodule")</script><p id=body>`,
  );
  await p.says(
    "scripts run in order, and what they write is parsed",
    "after",
    "ext,5,undefined,,nested,defer interactive,module,dcl,load",
  );
  same("document.write's is there", p.text("w"), "written");
  await p.until(() => p.title === "is");
  same("the title", p.title, "is");
  same("no errors", p.errors, []);
  p.close();
}

// ---------------------------------------------------------------- the DOM, and events

{
  const p = await Page.open(
    HOME,
    `<style>.on{color:red} #hid{display:none}</style>
     <ul id=l><li>1<li class=k>2</ul><p id=out>-</p>
     <p><button id=b onclick="n++; out.innerHTML = '<i>' + n + '</i>'">Go</button>
     <p><a id=a href="/next?x=1#h">next</a>
     <p><a id=stop href="/no" onclick="return false">stop</a>
     <p><a id=js href="javascript:out.textContent='js'">js</a>
     <form id=f action=/find><input id=q name=q value=abc><input type=checkbox id=c name=c>
     <input type=submit id=s name=s value=ok></form><div id=hid>x</div><div id=log></div>
     <script>var n = 0;
     const o = document.getElementById("out");
     const li = document.createElement("li"); li.appendChild(document.createTextNode("3"));
     l.insertBefore(li, l.firstChild);
     document.querySelector(".k").classList.add("on");
     const r = [l.children.length, [...document.querySelectorAll("li")].map((e) => e.textContent).join(""),
       getComputedStyle(document.querySelector(".k")).color, getComputedStyle(hid).display,
       document.forms.f.elements.q.value, o instanceof HTMLElement, o.tagName];
     o.textContent = r.join("|");
     c.onchange = () => log.textContent += "c" + c.checked;
     q.addEventListener("input", (e) => log.textContent += "i" + e.target.value);
     document.addEventListener("keydown", (e) => { if (e.key === "x") e.preventDefault(); });
     f.onsubmit = () => { log.textContent += "s"; };
     </script>`,
  );
  await p.says(
    "elements found, made and changed",
    "out",
    "3|312|rgb(255, 0, 0)|none|abc|true|P",
  );
  p.click("b");
  await p.says("a click's handler", "out", "1");
  p.click("b");
  await p.says("and again", "out", "2");
  p.click("js");
  await p.says("a javascript: link", "out", "js");
  p.click("stop");
  p.click("a");
  same(
    "a link is followed, unless its handler says no",
    await p.heard("navigate"),
    ["http://a.test/next?x=1#h", false, null, ""],
  );
  p.click("c");
  await p.says("a checkbox's change", "log", "ctrue");
  check(
    "and IE shows it checked",
    ie.formStateOf(p.doc.document).checked(p.find("c")),
  );
  ie.formStateOf(p.doc.document).setValue(p.find("q"), "a b");
  p.scripts.typed(p.find("q"), "a b");
  await p.says("typing", "log", "ctrueia b");
  check("a key", await p.key("y", "q"));
  check("a key that's prevented", !(await p.key("x", "q")));
  p.click("s");
  same("a form sent", await p.heard("navigate"), [
    "http://a.test/find?q=a+b&c=on&s=ok",
    false,
    null,
    "",
  ]);
  same("nothing else was gone to", await p.heard("navigate", 100), null);
  same("no errors", p.errors, []);
  p.close();
}

// ---------------------------------------------------------------- timers, message boxes, errors

{
  const p = await Page.open(
    HOME,
    `<p id=o></p><script>
     setTimeout(() => { alert("one"); o.textContent += "a"; }, 5);
     setTimeout(() => o.textContent += "b", 20);
     let k = 0; const i = setInterval(() => { if (++k === 3) { clearInterval(i); o.textContent += "c"; } }, 5);
     setTimeout(() => nothing(), 1);
     localStorage.setItem("k", "v" + (localStorage.getItem("k") ?? ""));
     history.pushState(1, "", "/other");
     </script><p id=e>`,
  );
  const [text, done] = (await p.heard("alert")) ?? [];
  same("a message box", text, "one");
  await sleep(100);
  same("what follows waits for it", p.text("o"), "a");
  done?.();
  await p.says("and goes on once it's closed", "o", "abc");
  same("an error", p.errors, ["ReferenceError: nothing is not defined"]);
  same("an address of its own site's", await p.heard("address"), [
    "http://a.test/other",
  ]);
  p.close();
  const q = await Page.open(
    HOME + "2",
    `<p id=o></p><script>o.textContent = localStorage.k</script>`,
  );
  await q.says("what a site stored is there on its next page", "o", "v");
  q.close();
}

// ---------------------------------------------------------------- the network

{
  const cors = (o) => ({ "access-control-allow-origin": o });
  net.sites.set(
    "http://a.test/data",
    (r) => `${r.method} ${r.body ? new TextDecoder().decode(r.body) : ""}`,
  );
  net.sites.set("http://b.test/open", { headers: cors("*"), body: "open" });
  net.sites.set("http://b.test/shut", "secret");
  net.sites.set("http://b.test/wrong", {
    headers: cors("http://c.test"),
    body: "secret",
  });
  net.sites.set("http://a.test/away", {
    status: 302,
    headers: { location: "http://b.test/shut" },
  });
  net.sites.set("http://b.test/put", {
    headers: cors("http://a.test"),
    body: "put",
  });
  net.sites.set("http://b.test/page.js", "secret()");
  const p = await Page.open(
    HOME,
    `<p id=o></p><p id=x></p><script>
     const get = (u, i) => fetch(u, i).then((r) => r.text(), (e) => e.name);
     (async () => { o.textContent = [await get("/data"), await get("data", {method: "POST", body: "hi"}),
       await get("http://b.test/open"), await get("http://b.test/shut"), await get("http://b.test/wrong"),
       await get("/away"), await get("http://b.test/put", {method: "PUT"}), (await fetch("/none")).status].join("|"); })();
     const r = new XMLHttpRequest(); r.open("GET", "/data");
     r.onreadystatechange = () => { if (r.readyState === 4) x.textContent = r.status + r.responseText; }; r.send();
     const s = document.createElement("script"); s.src = "http://b.test/page.js";
     s.onerror = () => document.title = "kept"; document.body.append(s);
     </script>`,
  );
  await p.says(
    "a page has its own site's, and another's if it's let",
    "o",
    "GET |POST hi|open|TypeError|TypeError|TypeError|TypeError|404",
  );
  await p.says("XMLHttpRequest", "x", "200GET ");
  await p.until(() => p.title === "kept");
  same("another site's page isn't had as a script", p.title, "kept");
  check(
    "a PUT to another site was asked about, and not sent",
    net.asked
      .filter((a) => a.url === "http://b.test/put")
      .every((a) => a.method === "OPTIONS"),
  );
  p.close();
}

// ---------------------------------------------------------------- frames

{
  const p = await Page.open(
    HOME,
    `<iframe id=f name=kid src="http://b.test/kid" width=200 height=100 style="border:0"></iframe><p id=o></p><p id=x></p>
     <script>const w = f.contentWindow;
     onmessage = (e) => { o.textContent += [e.data.n, e.origin, e.source === w, kid === w, frames[0] === w, length].join() + ";"; };
     f.onload = () => { w.postMessage("lost", "http://c.test"); w.postMessage({ hi: 1 }, "*"); w.postMessage({ hi: 2 }, "http://b.test"); };
     x.textContent = [parent === window, top === window, f.contentDocument].join();</script>`,
  );
  await p.says("a page that's in no frame", "x", "true,true,");
  const el = p.find("f");
  same(
    "a frame's place",
    p.laid.items
      .filter((i) => i.t === "frame")
      .map((i) => [i.w, i.h, i.el === el]),
    [[200, 100, true]],
  );
  const place = {
    framed: true,
    parent: p.scripts,
    el,
    from: { url: p.doc.url, origin: p.doc.origin },
  };
  const kid = `<p id=o></p><script>
    onmessage = (e) => { o.textContent += e.data.hi + e.origin + (e.source === parent) + ";"; e.source.postMessage({ n: e.data.hi }, e.origin); };
    document.title = [parent === window, top === parent, window.name, document.referrer, origin].join();
    try { localStorage.x = 1; } catch (e) { document.title += e.name; }
    top.location = "http://b.test/bust";</script>`;
  const frame = (tokens) => ({
    above: [p.doc.origin],
    sandbox: tokens && new Set(tokens),
  });
  const q = await Page.open("http://b.test/kid", kid, frame(null), place);
  await q.until(() => q.title !== undefined);
  same(
    "a page in a frame",
    q.title,
    "false,true,kid,http://a.test/,http://b.test",
  );
  same("it says it's loaded", await q.heard("loaded"), []);
  p.scripts.frameLoaded(el);
  await q.says(
    "messages, for whom they're meant",
    "o",
    "1http://a.testtrue;2http://a.testtrue;",
  );
  await p.says(
    "and answers",
    "o",
    "1,http://b.test,true,true,true,1;2,http://b.test,true,true,true,1;",
  );
  same(
    "it doesn't send the page it's in elsewhere by itself",
    await q.heard("navigate", 100),
    null,
  );
  q.close();
  const s = await Page.open(
    "http://b.test/kid",
    undefined,
    frame(["allow-scripts"]),
    place,
  );
  await s.until(() => s.title !== undefined);
  same(
    "sandboxed, it's nobody's",
    s.title,
    "false,true,kid,http://a.test/,nullSecurityError",
  );
  s.close();
  const t = await Page.open("http://b.test/kid", undefined, frame([]), place);
  check("or has no scripts", t.scripts === null);
  p.close();
  const res = (headers) => ({
    url: { scheme: "http", host: "b.test", port: 80, path: "/" },
    header: (n) => headers[n] ?? null,
  });
  const may = (h, ...above) => ie.mayFrame(res(h), above);
  const csp = (s) => ({
    "content-security-policy": `x 'none'; frame-ancestors ${s}`,
  });
  same(
    "who lets itself be framed",
    [
      may({}, "http://a.test"),
      may({ "x-frame-options": "DENY" }, "http://b.test"),
      may({ "x-frame-options": "SAMEORIGIN" }, "http://b.test"),
      may(
        { "x-frame-options": "SAMEORIGIN" },
        "http://b.test",
        "http://a.test",
      ),
      may(csp("'none'"), "http://b.test"),
      may(csp("'self' *.a.test"), "http://x.a.test", "http://b.test"),
      may(csp("*.a.test"), "http://a.test"),
      may(csp("http://a.test:81"), "http://a.test"),
      may({ ...csp("*"), "x-frame-options": "DENY" }, "http://a.test"),
      may(csp("*"), "null"),
    ],
    [true, false, true, false, false, true, false, false, true, false],
  );
}

// ---------------------------------------------------------------- shadow trees and walking

{
  const p = await Page.open(
    HOME,
    `<style>b { color: red }</style><div id=h><i slot=x>one</i><u>two</u></div><p id=t>a<b>b<s>c</s></b><!--d-->e</p>
<script>
const h = document.getElementById("h"), log = [];
const r = h.attachShadow({ mode: "open" });
r.innerHTML = "<style>:host { display: block } b { color: blue }</style><b id=in>in</b><slot name=x></slot><slot>empty</slot>";
const b = r.getElementById("in");
const col = (e) => getComputedStyle(e).color;
log.push(h.shadowRoot === r, document.getElementById("in") === null, b.getRootNode() === r, b.isConnected);
const heard = (n, e) => log.push(n + ":" + (e.target.id || e.target.nodeName));
h.addEventListener("x", (e) => heard("host", e));
r.addEventListener("x", (e) => heard("root", e));
b.dispatchEvent(new Event("x", { bubbles: true, composed: true }));
b.dispatchEvent(new Event("x", { bubbles: true }));
const w = document.createTreeWalker(document.getElementById("t"), NodeFilter.SHOW_TEXT);
let s = ""; while (w.nextNode()) s += w.currentNode.data;
while (w.previousNode()) s += w.currentNode.data;
const no = document.createTreeWalker(document.getElementById("t"), NodeFilter.SHOW_ALL, (n) => n.nodeName === "B" ? NodeFilter.FILTER_REJECT : 1);
s += "|"; while (no.nextNode()) s += no.currentNode.data;
const it = document.createNodeIterator(document.getElementById("t"), NodeFilter.SHOW_ELEMENT);
s += "|"; for (let n; (n = it.nextNode()); ) s += n.nodeName;
for (let n; (n = it.previousNode()); ) s += n.nodeName;
log.push(s);
const closed = document.createElement("div").attachShadow({ mode: "closed" });
log.push(closed.host.shadowRoot === null);
onload = () => setTimeout(() => { log.push(col(b), col(document.querySelector("#t b"))); document.title = log.join(); }, 500);
onclick = (e) => { document.title = "trusted " + e.isTrusted; if (e.isTrusted) h.click(); };
</script>`,
  );
  await p.until(() => p.title?.includes("rgb"), 3000);
  same(
    "shadow trees are apart, and walkers walk",
    p.title,
    "true,true,true,true,root:in,host:h,root:in,abcecba|ade|PBSSBP,true,rgb(0, 0, 255),rgb(255, 0, 0)",
  );
  await p.until(() => /in\s*one/.test(p.text("h")), 3000);
  check(
    "a shadow tree is shown, what's in its element in its slots",
    /in\s*one\s*two/.test(p.text("h")) && !p.text("h").includes("empty"),
  );
}
{
  const p = await Page.open(
    HOME,
    `<p id=o>here</p><button id=k>k</button><script>
const l = []; k.onclick = (e) => { l.push(e.isTrusted); document.title = l.join(); };
o.onclick = () => k.click();</script>`,
  );
  p.click("k");
  p.click("o");
  await p.until(() => p.title === "true,false");
  same("the mouse's clicks are told from scripts'", p.title, "true,false");
}

// ---------------------------------------------------------------- modules

{
  const JS = { "content-type": "text/javascript" };
  const js = (url, body, headers = {}) =>
    net.sites.set(url, { body, headers: { ...JS, ...headers } });
  js(
    "http://a.test/m/main.js",
    `import { a, up } from "./a.js"; import d, * as all from "../m/b.js"; import "./side.js";
export * from "./b.js";
up(); say("main " + [a, d, Object.keys(all).join("+"), import.meta.url, import.meta.resolve("./q.js")].join(" "));
const c = await import("./late.js"); say("late " + c.default + " " + (c === await import("./late.js")));
import("./none.js").catch((e) => say("none " + e.name));
import("bare").catch((e) => say("bare " + e.message.slice(0, 41)));`,
  );
  js("http://a.test/m/a.js", `export let a = 1; export const up = () => a++;`);
  js(
    "http://a.test/m/b.js",
    `export { a as b } from "./a.js"; export default "dee";`,
  );
  js(
    "http://a.test/m/side.js",
    `globalThis.sides = (globalThis.sides ?? 0) + 1;`,
  );
  js(
    "http://a.test/m/late.js",
    `import "./side.js"; export default "L" + sides;`,
  );
  js(
    "http://a.test/m/r1.js",
    `import { two } from "./r2.js"; export const one = () => "one"; export default 5; say("ring " + two());`,
  );
  js(
    "http://a.test/m/r2.js",
    `import five, { one } from "./r1.js"; export const two = () => typeof one + five; setTimeout(() => say("after " + one() + two()));`,
  );
  net.sites.set("http://b.test/x.js", { body: "say('no')", headers: JS });
  js("http://b.test/y.js", `say("lent")`, {
    "access-control-allow-origin": "*",
  });
  net.sites.set("http://a.test/m/html.js", "<p>");
  const p = await Page.open(
    HOME,
    `<ul id=log></ul><script>
window.say = (s) => { const l = document.createElement("li"); l.textContent = s; document.getElementById("log").append(l); };
say("first"); import("./m/late.js").then((m) => say("classic " + m.default));</script>
<script type=module src=m/main.js></script>
<script type=module>import { a } from "./m/a.js"; say("inline " + a + " " + (this === undefined) + " " + document.readyState);</script>
<script type=module src=m/r1.js></script>
<script type=module src=http://b.test/x.js onerror="say('kept out')"></script>
<script type=module src=http://b.test/y.js></script>
<script type=module src=m/html.js onerror="say('not js')"></script>
<script nomodule>say("old")</script><script>say("second"); addEventListener("load", () => say("load"));</script>`,
  );
  const lines = () =>
    p.find("log").childNodes.map((l) => l.childNodes[0]?.value ?? "");
  await p.until(() => lines().includes("load") && lines().length >= 15, 6000);
  const l = lines();
  same("modules run after the page's scripts", l.slice(0, 2), [
    "first",
    "second",
  ]);
  for (const want of [
    "main 2 dee b+default http://a.test/m/main.js http://a.test/m/q.js",
    "late L1 true",
    "none TypeError",
    'bare Failed to resolve module specifier "bare"',
    "classic L1",
    "inline 2 true interactive",
    "ring undefinedundefined",
    "after onefunction5",
    "kept out",
    "lent",
    "not js",
  ])
    check(`a module: ${want}`, l.includes(want), JSON.stringify(l));
  check("nomodule isn't run", !l.includes("old"));
  same(
    "pages that aren't kept apart don't share memory",
    net.asked.filter((r) => r.url.endsWith("/m/a.js")).length,
    1,
  );
  p.close();
}

{
  // A page that's kept apart, whose workers share memory and wait.
  const apart = {
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
  };
  const js = (url, body) =>
    net.sites.set(url, {
      body,
      headers: { "content-type": "text/javascript" },
    });
  js(
    "https://s.test/w.js",
    `import { n } from "./n.js";
onmessage = async (e) => {
  const x = new XMLHttpRequest(); x.open("GET", "bytes", false); x.responseType = "arraybuffer"; x.send();
  const y = new XMLHttpRequest(); y.open("GET", "nothing", false); y.send();
  const m = await import("./n.js");
  const c = new Int32Array(e.data); Atomics.store(c, 0, n + 1); Atomics.notify(c, 0);
  postMessage([crossOriginIsolated, x.status, new Uint8Array(x.response).length, y.status, m.n === n, import.meta.url, location.pathname].join());
};`,
  );
  js("https://s.test/n.js", "export const n = 41;");
  js(
    "https://s.test/old.js",
    `importScripts("lib.js"); postMessage(lib + typeof SharedArrayBuffer);`,
  );
  js("https://s.test/lib.js", "var lib = 'lib ';");
  js("https://s.test/bad.js", `import "./n.js"; throw new Error("broken");`);
  net.sites.set("https://s.test/bytes", {
    body: "x".repeat(100000),
    headers: {},
  });
  const html = `<p id=p></p><script type=module>
const say = (s) => p.textContent += s + ";";
say(crossOriginIsolated + " " + typeof SharedArrayBuffer);
if (crossOriginIsolated) {
  const m = new SharedArrayBuffer(4);
  const w = new Worker(new URL("w.js", import.meta.url), { type: "module" });
  w.onmessage = (e) => { say(e.data + " " + new Int32Array(m)[0]); };
  w.postMessage(m);
}
new Worker("old.js").onmessage = (e) => say(e.data);
new Worker("bad.js", { type: "module" }).onerror = (e) => { say("bad"); };
</script>`;
  for (const [headers, first, old] of [
    [apart, "true function", "lib function"],
    [{}, "false undefined", "lib undefined"],
  ]) {
    net.sites.set("https://s.test/", { body: html, headers });
    const p = await Page.open("https://s.test/");
    const said = () => p.text("p").split(";");
    const want = [first, old, "bad"];
    if (headers === apart)
      want.push("true,200,100000,404,true,https://s.test/w.js,/w.js 42");
    await p.until(() => want.every((w) => said().includes(w)), 5000);
    for (const w of want)
      check(
        `workers, ${first}: ${w}`,
        said().includes(w),
        JSON.stringify(said()),
      );
    p.close();
  }
}

// ---------------------------------------------------------------- workers

{
  net.sites.set("http://a.test/w.js", {
    body: `onmessage = async (e) => {
      const r = await fetch("data.txt");
      const no = await fetch("http://b.test/data").then(() => "got", () => "kept");
      postMessage([e.data.n + 1, await r.text(), no, typeof document, typeof Worker, self.name, location.pathname].join());
    };`,
    headers: { "content-type": "text/javascript" },
  });
  net.sites.set("http://a.test/data.txt", "data");
  net.sites.set("http://b.test/data", "theirs");
  const p = await Page.open(
    HOME,
    `<script>
const l = [];
const say = (s) => { l.push(s); if (l.length === 4) document.title = l.sort().join("|"); };
const w = new Worker("w.js", { name: "" });
w.onmessage = (e) => say("a " + e.data + " " + (w instanceof Worker && w.constructor === Worker));
w.postMessage({ n: 1 });
const u = URL.createObjectURL(new Blob(["onmessage = (e) => { postMessage([e.data.length, e.isTrusted, e.origin === '', e.source === null].join()); throw new Error('oh') }"]));
const b = new Worker(u);
URL.revokeObjectURL(u);
b.addEventListener("message", (e) => say("b " + e.data));
b.onerror = (e) => say("c " + e.message);
b.postMessage("four");
try { new Worker("http://b.test/w.js"); } catch (e) { say("d " + e.name); }
</script>`,
  );
  await p.until(() => p.title?.includes("|"), 5000);
  same(
    "workers run, and fetch as their page does",
    p.title,
    "a 2,data,kept,undefined,undefined,,/w.js true|b 4,true,true,true|c Uncaught Error: oh|d SecurityError",
  );
  p.close();
}

// ---------------------------------------------------------------- messages to oneself, and data

{
  const p = await Page.open(
    HOME,
    `<script>
const l = [];
onmessage = (e) => l.push([JSON.stringify(e.data), e.origin, e.source === window, e.ports.length].join(" "));
const was = { a: 1 };
postMessage(was, "*"); was.a = 2;
postMessage(null, "http://b.test"); postMessage("mine", location.origin); postMessage("opts", { targetOrigin: "/" });
const { port1 } = new MessageChannel(); postMessage("port", "*", [port1]);
for (const f of [() => postMessage(1, "nowhere"), () => postMessage(() => {}, "*"), () => postMessage()])
  try { f(); l.push("no"); } catch (e) { l.push(e.name); }
history.replaceState(5, ""); try { history.replaceState(6, "", "http://b.test/"); } catch (e) { l.push(e.name + history.state); }
(async () => {
  const r = await fetch("data:text/x;charset=utf-8,a%20%c3%a9%zz"), got = [r.status + r.headers.get("content-type") + await r.text()];
  got.push(await (await fetch("data:;base64,aGk=")).text(), await (await fetch(URL.createObjectURL(new Blob(["blob"])))).text());
  got.push(await fetch("data:;base64,*").then(() => "no", (e) => e.name));
  setTimeout(() => (document.title = [...l, ...got].join("|") + "!"), 50);
})();
</script>`,
  );
  await p.until(() => p.title?.endsWith("!"), 5000);
  same(
    "messages to oneself are copies, for whom they say; data: and blob: are fetched",
    p.title,
    'SyntaxError|DataCloneError|TypeError|SecurityError5|{"a":1} http://a.test true 0|"mine" http://a.test true 0|"opts" http://a.test true 0|"port" http://a.test true 1|200text/x;charset=utf-8a é%zz|hi|blob|TypeError!',
  );
  p.close();
}

// ---------------------------------------------------------------- ranges, observers, pointers

{
  const p = await Page.open(
    HOME,
    `<body><p id=r>one <b>two</b> three</p><div id=a style="height: 1000px">a</div><p id=b>b</p><script>
const l = [], el = document.getElementById("r"), range = document.createRange();
range.setStart(el.firstChild, 1); range.setEnd(el.lastChild, 3);
l.push(range.toString(), range.commonAncestorContainer === el, range.intersectsNode(el.children[0]), range.comparePoint(el.firstChild, 0));
const f = document.createElement("div"); f.appendChild(range.cloneContents()); l.push(f.innerHTML);
getSelection().addRange(range); l.push(getSelection().type, String(getSelection()));
range.extractContents(); l.push(el.textContent, range.collapsed);
range.insertNode(document.createElement("i")); l.push(el.innerHTML);
l.push(String(document.createRange()) === "", String(el.attributes), el.attributes.id.value, el.attributes === el.attributes);
let n = 0; const done = () => { if (++n === 2) document.title = l.join("|") + "!"; };
new IntersectionObserver((e) => { l.push(e.map((x) => x.target.id + x.isIntersecting).join()); done(); }).observe(document.getElementById("b"));
new ResizeObserver((e) => { l.push(e[0].target.id + e[0].contentRect.height); done(); }).observe(document.getElementById("a"));
const heard = []; for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
  document.getElementById("a").addEventListener(t, (e) => { heard.push(t + e.isTrusted + (e.pointerType ?? "")); if (t === "click") document.title = heard.join(); });
</script>`,
  );
  await p.until(() => p.title?.endsWith("!"), 5000);
  const [ranges, seen] = [p.title.slice(0, -1).split("|"), []];
  seen.push(...ranges.splice(-2).sort());
  same(
    "ranges, the selection and attributes are as they should be",
    ranges.join("|"),
    "ne two th|true|true|-1|ne <b>two</b> th|Range|ne two th|oree|true|o<i></i>ree|true|[object NamedNodeMap]|r|true",
  );
  same("observers are told of what's laid out", seen, ["a1000", "bfalse"]);
  p.click("a");
  await p.until(() => p.title?.includes("click"), 5000);
  same(
    "the mouse is a pointer too",
    p.title,
    "pointerdowntruemouse,mousedowntrue,pointeruptruemouse,mouseuptrue,clicktrue",
  );
  p.close();
}

// ---------------------------------------------------------------- empty frames

{
  const p = await Page.open(
    HOME,
    `<body><script>
const l = [];
window.mine = 1; const was = window.fetch; window.fetch = 7;
const f = document.createElement("iframe");
l.push(f.contentWindow === null, f.contentDocument === null);
document.body.appendChild(f);
const w = f.contentWindow, d = f.contentDocument;
l.push(w === f.contentWindow, w.document === d, d.defaultView === w, w.parent === window, w.top === window, w.frameElement === f);
l.push(w !== window, w.mine === undefined, w.fetch === was, typeof w.Array, String(w), d !== document, d.body.childNodes.length);
const b = d.createElement("b"); l.push(b.ownerDocument === d, b.isConnected);
d.body.appendChild(b); b.id = "in";
l.push(b.isConnected, d.getElementById("in") === b, document.getElementById("in") === null, b.getRootNode() === d);
w.onclick = (e) => l.push("click " + (e.target === b)); b.click();
d.open(); d.write("<title>t</title><p id=x>1"); d.write("2</p>"); d.close();
l.push(d.title, d.getElementById("x").textContent, document.title === "t", d.URL, w.eval === eval, w.atob("YQ=="));
const s = document.createElement("iframe"); s.setAttribute("sandbox", ""); document.body.appendChild(s);
const o = document.createElement("iframe"); o.src = "http://b.test/none"; document.body.appendChild(o);
l.push(s.contentDocument === null, o.contentDocument === null, new DOMParser().parseFromString("<i>x</i>", "text/html").querySelector("i").textContent);
w.addEventListener("message", (e) => { l.push(e.data); f.remove(); l.push(f.contentWindow === null); document.title = l.join() + "!"; });
w.postMessage("hi");
</script>`,
  );
  await p.until(() => p.title?.endsWith("!"), 5000);
  same(
    "an empty frame has a window and a document of its own",
    [p.title, p.errors],
    [
      "true,true," +
        "true,".repeat(6) +
        "true,true,true,function,[object Window],true,0," +
        "true,false,true,true,true,true,click true," +
        "t,12,false,about:blank,true,a,true,true,x,hi,true!",
      [],
    ],
  );
  p.close();
}

// ---------------------------------------------------------------- cookies

{
  const at = (s) => {
    const u = new URL(s);
    const scheme = u.protocol.slice(0, -1);
    return { scheme, host: u.hostname, port: 443, path: u.pathname + u.search };
  };
  const user = { from: null, above: [], nav: true };
  const page = (o, ...above) => ({ from: o, above });
  const A = "https://www.a.test";
  /** What's sent to `to` once `from` gave `cookies`. */
  const gives = (cookies, from, to, who = user, by = user, method = "GET") => {
    const jar = new ie.Jar();
    const l = [cookies].flat().map((c) => ["Set-Cookie", c]);
    jar.take(at(from), l, by);
    return jar.header(at(to), who, method);
  };
  same("a cookie goes back", gives("a=1", A, `${A}/x`), "a=1");
  same("a host's own", gives("a=1", A, "https://b.a.test"), "");
  const all = "a=1; Domain=.a.test";
  same("or its domain's", gives(all, A, "https://b.a.test"), "a=1");
  same("not another's", gives(all, A, "https://ba.test"), "");
  same(
    "nor given for one",
    gives("a=1; Domain=b.test", A, "https://b.test"),
    "",
  );
  same(
    "nor for a suffix",
    [
      gives("a=1; Domain=co.uk", "https://x.co.uk", "https://y.co.uk"),
      gives(
        "a=1; Domain=github.io",
        "https://x.github.io",
        "https://y.github.io",
      ),
      gives("a=1; Domain=0.0.1", "https://127.0.0.1", "https://127.0.0.1"),
    ],
    ["", "", ""],
  );
  same(
    "paths",
    ["/", "/d", "/d/", "/d/e", "/de"].map((p) =>
      gives("a=1; Path=/d", A, A + p),
    ),
    ["", "a=1", "a=1", "a=1", ""],
  );
  same("a path of its own", gives("a=1", `${A}/d/e?f`, `${A}/x`), "");
  same(
    "the longest path first",
    gives(["a=1; Path=/", "b=2; Path=/d", "c=3; Path=/"], A, `${A}/d`),
    "b=2; a=1; c=3",
  );
  same("secure ones", gives("a=1; Secure", A, "http://www.a.test"), "");
  same(
    "aren't given in the open",
    gives("a=1; Secure", "http://a.test", "https://a.test"),
    "",
  );
  same("nor put aside", gives(["a=1; Secure"], A, A), "a=1");
  {
    const jar = new ie.Jar();
    jar.take(at(A), [["set-cookie", "a=1; Secure; HttpOnly; Path=/"]], user);
    jar.take(at("http://www.a.test"), [["set-cookie", "a=2; Path=/"]], user);
    jar.set("a=3; Path=/", at(A), page(A));
    jar.set("b=4; HttpOnly", at(A), page(A));
    jar.set("c=5", at(A), page(A));
    same(
      "by the open, or a script",
      jar.header(at(A), user, "GET"),
      "a=1; c=5",
    );
    same("which doesn't see it", jar.text(at(A), page(A)), "c=5");
  }
  same("over ones go", gives(["a=1", "b=2", "a=; Max-Age=0"], A, A), "b=2");
  same(
    "by a date",
    gives("a=1; Expires=Thu, 01-Jan-70 00:00:01 GMT", A, A),
    "",
  );
  same(
    "Max-Age first",
    gives("a=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=9", A, A),
    "a=1",
  );
  same(
    "dates",
    [
      "Wed, 21 Oct 2015 07:28:00 GMT",
      "Wednesday, 21-Oct-15 07:28:00 GMT",
      "Wed Oct 21 07:28:00 2015",
      "soon",
      "Wed, 21 Oct 2015 27:28:00 GMT",
    ].map(ie.cookieDate),
    [1445412480000, 1445412480000, 1445412480000, null, null],
  );
  same(
    "names that promise",
    gives(
      [
        "__Host-a=1; Secure; Path=/",
        "__Host-b=1; Secure; Path=/; Domain=www.a.test",
        "__Secure-c=1",
        "__secure-d=1; Secure",
      ],
      A,
      A,
    ),
    "__Host-a=1; __secure-d=1",
  );
  same("no more in one", gives("a=1\x01b", A, A), "");
  same("nor too long a one", gives(`a=${"x".repeat(5000)}`, A, A), "");

  const kinds = [
    "l=1",
    "s=1; SameSite=Strict",
    "n=1; SameSite=None; Secure",
    "m=1; SameSite=None",
  ];
  const B = "https://b.test";
  const from = (who, method) => gives(kinds, A, A, who, user, method);
  same(
    "SameSite: the user, its own page, a link, a form of another's",
    [
      from(user),
      from(page(A)),
      from({ from: B, above: [], nav: true }),
      from({ from: B, above: [], nav: true }, "POST"),
      from(page(B)),
      from({ from: A, above: [B], nav: true }),
    ],
    ["l=1; s=1; n=1", "l=1; s=1; n=1", "l=1; n=1", "n=1", "", ""],
  );
  const n = "n=1; SameSite=None; Secure";
  const inside = (o) => ({ from: o, above: [o], nav: true });
  same(
    "in another's page it's kept for that one",
    [
      gives(n, A, A, inside(B), inside(B)),
      gives(n, A, A, page(A, B), inside(B)),
      gives(n, A, A, inside("https://c.test"), inside(B)),
      gives(n, A, A, user, inside(B)),
      gives("l=1", A, A, inside(B), inside(B)),
      gives(n, A, A, inside("https://x.a.test"), user),
    ],
    ["n=1", "n=1", "", "", "", "n=1"],
  );
  {
    const jar = new ie.Jar();
    for (let i = 0; i < 400; i++)
      jar.take(at(A), [["set-cookie", `c${i}=1`]], user);
    same(
      "so many of a site's",
      jar.header(at(A), user, "GET").split("; ").length,
      180,
    );
    jar.take(
      at(A),
      [["set-cookie", "k=1; Max-Age=99; Secure; HttpOnly"]],
      user,
    );
    const next = new ie.Jar();
    next.load(JSON.parse(JSON.stringify(jar.save())));
    same("those with a date are saved", next.header(at(A), user, "GET"), "k=1");
    same("as they were", next.text(at(A), page(A)), "");
    next.load([null, 7, { name: "a" }, { ...jar.save()[0], value: "x\r\ny" }]);
    same("and what's wrong isn't", next.header(at(A), user, "GET"), "");
  }
}
{
  const cookieOf = (r) => r.headers.find(([k]) => k === "Cookie")?.[1] ?? "";
  const said = (url) =>
    net.asked
      .filter((r) => r.url === url)
      .map((r) => `${r.method} ${cookieOf(r)}`);
  ie.jar.clear();
  net.sites.set("http://a.test/login", (r) => ({
    status: 302,
    headers: { location: "/in", "set-cookie": ["sid=7; HttpOnly", "who=me"] },
  }));
  net.sites.set("http://a.test/in", {
    body: `<img src=p.gif><script>
document.cookie = "js=1"; document.cookie = "no=1; Domain=b.test"; document.cookie = "x=1; HttpOnly";
const now = document.cookie;
(async () => {
  await fetch("same"); await fetch("same", { credentials: "omit" });
  const star = await fetch("http://b.test/star", { credentials: "include" }).then(() => "got", () => "kept");
  const mine = await fetch("http://b.test/mine", { credentials: "include" }).then((r) => r.headers.get("set-cookie"), () => "kept");
  await fetch("http://b.test/mine").catch(() => {});
  document.cookie = "who=; Max-Age=0";
  document.title = [now, star, mine, document.cookie].join("|");
})();
</script>`,
    headers: { "set-cookie": "in=1" },
  });
  net.sites.set("http://a.test/same", { headers: { "set-cookie": "late=1" } });
  net.sites.set("http://b.test/star", {
    headers: { "access-control-allow-origin": "*" },
  });
  net.sites.set("http://b.test/mine", {
    headers: {
      "access-control-allow-origin": "http://a.test",
      "access-control-allow-credentials": "true",
      "set-cookie": "b=1",
    },
  });
  net.asked.length = 0;
  const doc = await ie.loadPage(
    "http://a.test/login",
    new ie.Download(),
    () => {},
    "u=me",
  );
  same("a login's cookies go where it sends on to", said("http://a.test/in"), [
    "GET sid=7; who=me",
  ]);
  net.asked.length = 0;
  const p = await Page.open("http://a.test/in");
  await p.until(() => p.title?.includes("|"), 5000);
  same(
    "a page's scripts have those that are theirs",
    p.title,
    "who=me; in=1; js=1|kept||in=1; js=1; late=1",
  );
  same(
    "which go with what they ask of their site",
    said("http://a.test/same"),
    ["GET sid=7; who=me; in=1; js=1", "GET "],
  );
  same(
    "and not to another's",
    [...said("http://b.test/star"), ...said("http://b.test/mine")],
    ["GET ", "GET ", "GET "],
  );
  p.close();
  const f = await Page.open(
    "http://a.test/f",
    "<script>let r; try { r = document.cookie } catch (e) { r = e.name } document.title = r + '!'</script>",
    { above: ["http://c.test"], sandbox: null },
    {
      framed: true,
      parent: null,
      el: null,
      from: { url: "http://c.test/", origin: "http://c.test" },
    },
  );
  await f.until(() => f.title?.endsWith("!"), 5000);
  same("in another site's page it's nobody known", f.title, "!");
  f.close();
  ie.jar.clear();
}

// ---------------------------------------------------------------- canvases

{
  const p = await Page.open(
    HOME,
    `<style>html, body { margin: 0; height: 100%; overflow: hidden }
     #view { position: fixed; inset: 0; width: 100vw; height: 100vh }</style>
     <canvas id=view></canvas><p id=o><script>
     const g = view.getContext("2d", { alpha: false });
     o.textContent = [g === view.getContext("2d"), g.canvas === view, view.getContext("webgl"),
       g instanceof CanvasRenderingContext2D, view.width, view.height].join();
     requestAnimationFrame(() => {
       view.width = 4; view.height = 2;
       const i = g.createImageData(2, 1); i.data.set([1, 2, 3, 255, 255, 255, 255, 0]);
       g.putImageData(i, 1, 1);
       o.title = view.toDataURL().slice(0, 26);
       setTimeout(() => { g.fillStyle = [9, 9, 9, 255]; g.fillRect(0, 0, 1, 1); o.textContent = "again"; }, 50);
     });</script>`,
  );
  const parts = [];
  p.scripts.onCanvas = (el, part) => parts.push(part);
  await p.says("a canvas's context", "o", "again");
  const el = p.find("view");
  await p.until(() => p.scripts.canvas(el)?.pixels[0] === 0xff090909);
  const s = p.scripts.canvas(el);
  same(
    "what's drawn on it is IE's",
    s && [s.width, s.height, [...s.pixels].map((x) => x.toString(16)).join()],
    [4, 2, "ff090909,0,0,0,0,ff010203,0,0"],
  );
  same(
    "a PNG of it",
    p.find("o").attrs.find((a) => a.name === "title")?.value,
    "data:image/png;base64,iVBO",
  );
  const it = p.laid.items.find((i) => i.t === "canvas");
  same("it fills the window", it && [it.x, it.y, it.w, it.h], [0, 0, 640, 480]);
  p.close();
}

// ---------------------------------------------------------------- WebSockets

{
  const { createHash } = await import("crypto");
  const log = [];
  /** A server that says hello, sends back what it's sent, and closes at "bye". */
  const server = (r) => {
    const h = Object.fromEntries(
      r.headers.map(([k, v]) => [k.toLowerCase(), v]),
    );
    log.push([h.origin, h.upgrade, h["sec-websocket-protocol"] ?? ""].join());
    const out = [];
    let wake = null;
    const push = (b) => (out.push(b), wake?.());
    const frame = (op, data, fin = true) => {
      const n = data.length;
      const head = n < 126 ? [n] : [126, n >> 8, n & 255];
      return new Uint8Array([(fin ? 0x80 : 0) | op, ...head, ...data]);
    };
    const enc = (s) => new TextEncoder().encode(s);
    // In pieces, with a ping between, and two frames in one read.
    push(
      new Uint8Array([...frame(1, enc("hel"), false), ...frame(9, enc("?"))]),
    );
    push(frame(0, enc("lo")));
    return {
      status: 101,
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-protocol": "b",
        "sec-websocket-accept": createHash("sha1")
          .update(
            h["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
          )
          .digest("base64"),
      },
      upgraded: {
        async read() {
          while (out.length === 0) await new Promise((f) => (wake = f));
          return out.shift();
        },
        async write(b) {
          const op = b[0] & 15;
          const wide = (b[1] & 127) === 126 ? 2 : 0;
          const mask = b.subarray(2 + wide, 6 + wide);
          const data = b.slice(6 + wide).map((x, i) => x ^ mask[i & 3]);
          log.push((b[1] & 0x80 ? "" : "unmasked ") + op + ":" + data.length);
          if (op === 8) push(null);
          else if (op !== 10)
            push(
              new TextDecoder().decode(data) === "bye"
                ? frame(8, new Uint8Array([15, 160, ...enc("so long")]))
                : frame(op, data),
            );
        },
        close() {},
        abort() {
          log.push("dropped");
          push(null);
        },
      },
    };
  };
  net.sites.set("http://a.test/ws", server);
  const uses = `const l = [];
    const w = new WebSocket("ws://a.test/ws", ["a", "b"]);
    w.binaryType = "arraybuffer";
    w.onopen = () => { l.push("open " + w.protocol + w.readyState); w.send(new Uint8Array(300).fill(7)); };
    w.onmessage = (e) => {
      if (e.data === "hello") return l.push(e.data);
      l.push(e.data.byteLength + ":" + new Uint8Array(e.data)[299]); w.send("bye");
    };
    w.onclose = (e) => { l.push([e.code, e.reason, e.wasClean, w.bufferedAmount].join()); done(l.join("|")); };`;
  const said = "open b1|hello|300:7|4000,so long,true,0";
  net.sites.set("http://a.test/ws.js", {
    headers: { "content-type": "text/javascript" },
    body: `const done = postMessage; ${uses}`,
  });
  const p = await Page.open(
    HOME,
    `<p id=o></p><p id=k></p><p id=n></p><script>{ const done = (t) => (o.textContent = t); ${uses} }
     new Worker("/ws.js").onmessage = (e) => (k.textContent = e.data);
     const x = new WebSocket("ws://a.test/none");
     x.onclose = (e) => { n.textContent = [e.code, e.wasClean, x.readyState, had].join(); };
     let had = ""; x.onerror = () => (had = "error");</script>`,
  );
  await p.says("a page's WebSocket", "o", said);
  await p.says("a worker's", "k", said);
  await p.says("one that nobody answers", "n", "1006,false,3,error");
  same(
    "the server's told whose it is",
    log.filter((s) => s.startsWith("http")),
    ["http://a.test,websocket,a, b", "http://a.test,websocket,a, b"],
  );
  check(
    "a ping's answered",
    log.filter((s) => s === "10:1").length === 2,
    log.join(" "),
  );
  check("all of it masked", !log.some((s) => s.startsWith("unmasked")));
  p.close();

  log.length = 0;
  const q = await Page.open(
    HOME,
    `<p id=o></p><script>new WebSocket("ws://a.test/ws", "b").onopen = () => (o.textContent = "open")</script>`,
  );
  await q.says("another", "o", "open");
  q.close();
  check("a page's end drops its WebSockets", log.includes("dropped"));
  const s = await Page.open(
    "https://s.test/",
    `<p id=o></p><script>new WebSocket("ws://a.test/ws").onclose = (e) => (o.textContent = e.code)</script>`,
  );
  await s.says("a page that came by TLS has them by TLS alone", "o", "1006");
  s.close();
}

// ---------------------------------------------------------------- strangers

{
  const p = await Page.open(
    HOME,
    `<p id=o>here</p><script>onclick = () => { for (;;); }</script>`,
  );
  const t0 = performance.now();
  p.click("o");
  const [answer] = (await p.heard("stuck", 9000)) ?? [];
  check(
    "a script that's stuck is asked about",
    answer !== undefined && performance.now() - t0 > 4000,
  );
  answer?.(true);
  check("and ended", p.scripts.over);
}
{
  const { document } = {
    document: { nodeName: "#document", childNodes: [], parentNode: null },
  };
  const m = new ie.Mirror(document);
  m.apply(null);
  m.apply({
    root: 1,
    nodes: [
      [2, "html", [], [3, 2, 1, 3, 99]],
      [3, "b", [], [2, 4]],
      [4, "text"],
      [5, "<bad", 7, 7],
    ],
    kids: [[1, [2, 5]]],
  });
  const seen = new Set();
  const look = (n) => {
    check("a node is in one place", !seen.has(n));
    seen.add(n);
    for (const c of n.childNodes ?? []) if (!seen.has(c)) look(c);
  };
  look(document);
  same("what's wrong in a patch is left out", seen.size, 5);
}

console.log(`${checks - failures} of ${checks} checks passed`);
process.exit(failures > 0 ? 1 : 0);
