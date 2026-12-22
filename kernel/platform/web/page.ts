// The page: the machine the agents run on. It starts agent 0 (src/main.ts)
// and every worker an agent asks for, ends them, shows agent 0's
// framebuffer on a canvas, draws the pointer, and gives agent 0 the
// keyboard and the mouse, as the input drivers' news ("input", which
// src/hw/input/inputdev.ts takes) in its mailbox. It never blocks, so it
// is the one that can be given things by postMessage.
import classicAgent from "virtual:jsos-classic-agent";
import { serialize } from "@/clone";
import type { InputEvent } from "@/hw/input/inputdev";
import {
  Agents,
  LOGICAL,
  PRESENTED,
  SCREEN_INTS,
  lockScreen,
  makeShared,
  unlockScreen,
} from "./shared";
import type { Init, Screen, ToPage } from "./shared";
import { PageSound, canPlay } from "./sound";

const canvas = document.getElementById("screen") as HTMLCanvasElement;
const log = document.getElementById("log") as HTMLPreElement;
const pointer = document.getElementById("pointer") as HTMLCanvasElement;
const pointerXor = document.getElementById("pointer-xor") as HTMLCanvasElement;
const ctx = canvas.getContext("2d", { alpha: false })!;

const origin = performance.timeOrigin + performance.now();
const options = Object.fromEntries(new URLSearchParams(location.search));
const dpr = window.devicePixelRatio || 1;
const shared = makeShared();
const agents = new Agents(shared, false);

const screenW = Math.round(window.innerWidth * dpr);
const screenH = Math.round(window.innerHeight * dpr);
const screen: Screen = {
  width: screenW,
  height: screenH,
  scale: Math.max(100, Math.min(400, Math.round(dpr * 100))),
  back: new SharedArrayBuffer(screenW * screenH * 4),
  front: new SharedArrayBuffer(screenW * screenH * 4),
  control: new SharedArrayBuffer(SCREEN_INTS * 4),
};
const screenCtl = new Int32Array(screen.control);
const front = new Uint32Array(screen.front);

// ---------------------------------------------------------------- console

let shown = false;
/** The desktop has started: what's to come may be nothing more. */
let started = false;
function print(agent: number, text: string): void {
  if (agent === 0 && text.includes("desktop (interactive)")) {
    started = true;
    settle();
  }
  const line = agent === 0 ? text : `[agent ${agent}] ${text}`;
  console.log(line);
  log.textContent += `${line}\n`;
  if (text.startsWith("Uncaught") && agent === 0) log.hidden = false;
}

// ---------------------------------------------------------------- downloads

// What the page and the agents download (the system's modules, as they're
// first imported, and the embedded files), shown as it comes: how far along
// it is until the desktop's first frame, and then, while there's more, what
// comes, in a corner. The build says what files there are, how long they
// are, and which a boot takes (vite.config.ts `sizes`; the dev server
// doesn't, and there's no bar then).
const el = (id: string) => document.getElementById(id) as HTMLElement;
const loading = el("loading");
const FROM = `Downloading TypeScriptOS from ${location.host || "this computer"}`;
el("loading-from").textContent = FROM;
type Sizes = { files: Record<string, [number, string?]>; boot: string[] };
const sizes = JSON.parse(el("sizes").textContent || "null") as Sizes | null;
/** What a boot takes, as far as is known: the build's list, and what else came before the desktop. */
const wanted = new Set(sizes?.boot);
/** Whether workers can be modules: older engines (Pale Moon's, Firefox's before 114) take no notice of that they're to be. */
const modules = ((): boolean => {
  let asked = false;
  const nothing = URL.createObjectURL(new Blob([""]));
  try {
    new Worker(nothing, {
      get type() {
        asked = true;
        return "module" as const;
      },
    }).terminate();
  } catch {
    // (It asked, or it didn't.)
  }
  URL.revokeObjectURL(nothing);
  return asked;
})();
/** What agents' workers are then, if there is one: one script of everything. */
const classic = modules ? null : classicAgent;
if (classic !== null) {
  for (const f of wanted) if (/^assets\/(?!index-)/.test(f)) wanted.delete(f);
  wanted.add(classic);
}
/** URLs already counted: every agent's worker imports the same modules. */
const seen = new Set<string>();
let bytes = 0;
let quiet: ReturnType<typeof setTimeout> | undefined;
let last = "";
/** What an agent waits for now, and since when. */
let current: { file: string; since: number } | null = null;
const began = performance.now();
/** All a boot takes is here (or the desktop is, and nothing more came for a while). */
let booted = sizes === null;

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function time(s: number): string {
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** A file by its place next to the page (null: it isn't one of the system's). */
function fileOf(url: string): string | null {
  const base = new URL(".", location.href).href;
  return url.startsWith(base) ? url.slice(base.length).split(/[?#]/)[0] : null;
}
const lengthOf = (file: string): number => sizes?.files[file]?.[0] ?? 0;
function nameOf(file: string): string {
  const name = sizes?.files[file]?.[1] ?? file.split("/").pop() ?? file;
  return decodeURIComponent(name).replace(/-[\w-]{8}\.js$/, ".js");
}

function progress(): void {
  const s = (performance.now() - began) / 1000;
  const now = current;
  el("loading-file").textContent =
    now === null
      ? last
      : `${nameOf(now.file)}${lengthOf(now.file) > 0 ? ` (${size(lengthOf(now.file))})` : ""}: ` +
        time((performance.now() - now.since) / 1000);
  if (booted) {
    el("loading-count").textContent = `${seen.size} files, ${size(bytes)}`;
    return;
  }
  let all = 0;
  let done = 0;
  let here = 0;
  for (const f of wanted) {
    all += lengthOf(f);
    if (!seen.has(f)) continue;
    here++;
    done += lengthOf(f);
  }
  const part = all === 0 ? 0 : done / all;
  el("loading-done").style.width = `${(part * 100).toFixed(1)}%`;
  el("loading-count").textContent =
    `${Math.floor(part * 100)}%: ${size(done)} of ${size(all)}, ${here} of ${wanted.size} files`;
  // (A guess is worth something once there's something to go by.)
  el("loading-time").textContent =
    s < 5 || part < 0.05 || part === 1
      ? `${time(s)} so far`
      : `${time(s)} so far, about ${time((s * (1 - part)) / part)} to go (${size(done / s)}/s)`;
}
const ticking = setInterval(() => {
  if (sizes === null ? !shown : !booted) progress();
  else clearInterval(ticking);
}, 1000);

/** The desktop's there, or something more came: the box goes after a while. */
function settle(): void {
  clearTimeout(quiet);
  if (!started || !shown || current !== null) return;
  const here = [...wanted].every((f) => seen.has(f));
  quiet = setTimeout(
    () => {
      loading.hidden = booted = true;
      loading.className = "more";
    },
    here ? 500 : 3000,
  );
}

function fetched(url: string, n: number): void {
  const file = fileOf(url);
  if (current !== null && current.file === file) current = null;
  if (file === null || seen.has(file)) return;
  seen.add(file);
  if (!booted) wanted.add(file);
  bytes += n;
  last = nameOf(file);
  progress();
  loading.hidden = false;
  settle();
}

new PerformanceObserver((list) => {
  for (const e of list.getEntries() as PerformanceResourceTiming[])
    fetched(e.name, e.encodedBodySize);
}).observe({ type: "resource", buffered: true });

// ---------------------------------------------------------------- agents

const workers = new Map<number, Worker>();
/** Buffers given to agents whose workers the page hasn't started yet. */
const gives = new Map<number, [number, SharedArrayBuffer][]>();

function spawn(agent: number, parent: number, entry: string): void {
  const name = `agent ${agent}`;
  const w =
    classic === null
      ? new Worker(new URL("./agent.ts", import.meta.url), {
          type: "module",
          name,
        })
      : new Worker(new URL(classic, location.href), { name });
  w.onmessage = (e: MessageEvent<ToPage>) => fromAgent(e.data);
  w.onerror = (e) => print(agent, `Uncaught ${e.message}`);
  workers.set(agent, w);
  const init: Init = {
    agent,
    parent,
    entry,
    shared,
    screen: agent === 0 ? screen : null,
    options,
    base: new URL(".", location.href).href,
    modules,
    sound: sound !== null,
    origin,
  };
  w.postMessage(init);
  const early = gives.get(agent);
  gives.delete(agent);
  if (early) w.postMessage({ type: "give", handles: early });
}

function fromAgent(m: ToPage): void {
  switch (m.type) {
    case "print":
      print(m.agent, m.text);
      break;
    case "spawn":
      spawn(m.agent, m.parent, m.entry);
      break;
    case "give": {
      // To the worker, once it's there.
      const w = workers.get(m.to);
      if (w) w.postMessage({ type: "give", handles: m.handles });
      else gives.set(m.to, [...(gives.get(m.to) ?? []), ...m.handles]);
      break;
    }
    case "fetching":
      current = { file: fileOf(m.name) ?? "", since: performance.now() };
      progress();
      break;
    case "fetched":
      fetched(m.name, m.bytes);
      break;
    case "sandbox":
      void sandbox(m.id, m.port);
      break;
    case "sandboxEnd":
      sandboxes.get(m.id)?.remove();
      sandboxes.delete(m.id);
      break;
    case "soundStart":
      sound?.start(m.start);
      break;
    case "soundStop":
      sound?.stop();
      break;
    case "soundVolume":
      sound?.volume(m.volume, m.muted);
      break;
    case "kill":
      workers.get(m.agent)?.terminate();
      workers.delete(m.agent);
      break;
    case "cursor":
      cursor.x = m.x;
      cursor.y = m.y;
      cursor.shown = m.shown;
      placePointer();
      break;
    case "cursorImage":
      setPointerImage(m.pixels, m.w, m.h, m.hx, m.hy);
      break;
  }
}

// ---------------------------------------------------------------- sandboxes

// Where a web page's scripts run (page-world.ts), for Internet Explorer: a
// worker in a frame that's nobody's. The frame is sandboxed without an
// origin of its own, so that nothing of this site's (its storage, its
// cookies, this page) is in reach, and its policy, which the worker has
// too, lets nothing be loaded or connected to but what's made in it. The
// scripts have one line out, the port, to agent 0. Taking the frame away
// ends them, whatever they're doing.
const sandboxes = new Map<number, HTMLIFrameElement>();
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:";
const FRAME = `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<script>
addEventListener("message", (e) => {
  if (e.source !== parent) return;
  const code = new Blob([e.data.code], { type: "text/javascript" });
  new Worker(URL.createObjectURL(code)).postMessage(e.data.port, [e.data.port]);
}, { once: true });
</script>`;

async function sandbox(id: number, port: MessagePort): Promise<void> {
  const frame = document.createElement("iframe");
  sandboxes.set(id, frame);
  frame.setAttribute("sandbox", "allow-scripts");
  // (Shared memory, for workers that wait and pages that may have it.)
  frame.setAttribute("allow", "cross-origin-isolated");
  frame.style.display = "none";
  frame.srcdoc = FRAME;
  const there = new Promise((done) => (frame.onload = done));
  const { default: code } = await import("virtual:jsos-page-world");
  // (Ended already.)
  if (sandboxes.get(id) !== frame) return;
  document.body.append(frame);
  await there;
  frame.contentWindow?.postMessage({ code, port }, "*", [port]);
}

// ---------------------------------------------------------------- the screen

let logicalW = 0;
let logicalH = 0;

function frame(): void {
  requestAnimationFrame(frame);
  lockScreen(screenCtl);
  const w = screenCtl[LOGICAL];
  const h = screenCtl[LOGICAL + 1];
  let x0 = screenCtl[PRESENTED];
  let y0 = screenCtl[PRESENTED + 1];
  let x1 = screenCtl[PRESENTED + 2];
  let y1 = screenCtl[PRESENTED + 3];
  screenCtl[PRESENTED] = screenCtl[PRESENTED + 2] = 0;
  unlockScreen(screenCtl);
  if (w === 0 || h === 0) return;
  if (w !== logicalW || h !== logicalH) {
    logicalW = canvas.width = w;
    logicalH = canvas.height = h;
    [x0, y0, x1, y1] = [0, 0, w, h];
    placePointer();
  }
  x1 = Math.min(x1, w);
  y1 = Math.min(y1, h);
  if (x0 >= x1 || y0 >= y1) return;
  if (!shown) {
    shown = true;
    log.hidden = true;
    settle();
  }
  const rw = x1 - x0;
  const img = ctx.createImageData(rw, y1 - y0);
  const out = new Uint32Array(img.data.buffer);
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    const o = (y - y0) * rw - x0;
    for (let x = x0; x < x1; x++) {
      // 0xAARRGGBB to the canvas's RGBA bytes (a little-endian 0xAABBGGRR).
      const p = front[row + x];
      out[o + x] =
        0xff000000 | ((p & 0xff) << 16) | (p & 0xff00) | ((p >> 16) & 0xff);
    }
  }
  ctx.putImageData(img, x0, y0);
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- the pointer

// The browser's arrow, unless the desktop gave the pointer an image: then
// that, over the canvas, with what it XORs onto the screen in a canvas of
// its own that blends by difference.
const cursor = { x: 0, y: 0, shown: true, image: false, hx: 0, hy: 0 };

function setPointerImage(
  pixels: Uint32Array | null,
  w: number,
  h: number,
  hx: number,
  hy: number,
): void {
  cursor.image = pixels !== null && w > 0 && h > 0;
  if (cursor.image) {
    const normal = new ImageData(w, h);
    const xor = new ImageData(w, h);
    const n = new Uint32Array(normal.data.buffer);
    const x = new Uint32Array(xor.data.buffer);
    for (let i = 0; i < w * h; i++) {
      const p = pixels![i];
      const a = p >>> 24;
      const r = (p >> 16) & 0xff;
      const g = (p >> 8) & 0xff;
      const b = p & 0xff;
      if (a === 0) {
        if (r | g | b) x[i] = 0xff000000 | (b << 16) | (g << 8) | r;
        continue;
      }
      // Premultiplied: back to straight alpha.
      const un = (c: number): number =>
        Math.min(255, Math.round((c * 255) / a));
      n[i] = (a << 24) | (un(b) << 16) | (un(g) << 8) | un(r);
    }
    for (const [c, data] of [
      [pointer, normal],
      [pointerXor, xor],
    ] as const) {
      c.width = w;
      c.height = h;
      c.getContext("2d")!.putImageData(data, 0, 0);
    }
    cursor.hx = hx;
    cursor.hy = hy;
  }
  placePointer();
}

function placePointer(): void {
  const drawn = cursor.shown && cursor.image;
  canvas.style.cursor = cursor.shown && !cursor.image ? "default" : "none";
  pointer.hidden = pointerXor.hidden = !drawn;
  if (!drawn || logicalW === 0) return;
  const k = canvas.clientWidth / logicalW;
  for (const c of [pointer, pointerXor]) {
    c.style.left = `${(cursor.x - cursor.hx) * k}px`;
    c.style.top = `${(cursor.y - cursor.hy) * k}px`;
    c.style.width = `${c.width * k}px`;
    c.style.height = `${c.height * k}px`;
  }
}

// ---------------------------------------------------------------- input

// (kernel/src/hw/link.ts's.)
const NEWS = 42;

function send(events: InputEvent[]): void {
  agents.post(0, -1, NEWS, serialize(["input", [events]]));
}

let buttons = 0;
function position(e: MouseEvent, wheel = 0, pan = 0): InputEvent {
  const r = canvas.getBoundingClientRect();
  const fx = (e.clientX - r.left) / r.width;
  const fy = (e.clientY - r.top) / r.height;
  const clamp = (f: number): number => Math.max(0, Math.min(0.99999, f));
  return { type: "position", x: clamp(fx), y: clamp(fy), buttons, wheel, pan };
}

function pointerEvent(e: PointerEvent): void {
  buttons = e.buttons & 7;
  send([position(e)]);
  e.preventDefault();
}
canvas.addEventListener("pointermove", pointerEvent);
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointerEvent(e);
});
canvas.addEventListener("pointerup", pointerEvent);
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    send([position(e, Math.sign(e.deltaY), Math.sign(e.deltaX))]);
  },
  { passive: false },
);

// Keys the browser keeps: reloading, full screen, its developer tools.
const BROWSER = new Set(["F5", "F11", "F12"]);
const held = new Set<string>();

function key(e: KeyboardEvent, down: boolean): void {
  if (BROWSER.has(e.code) || e.code === "") return;
  e.preventDefault();
  if (down && e.repeat) return; // input.ts repeats what's held itself
  if (down) held.add(e.code);
  else if (!held.delete(e.code)) return;
  send([{ type: "key", code: e.code, down }]);
}
window.addEventListener("keydown", (e) => key(e, true));
window.addEventListener("keyup", (e) => key(e, false));
// Keys let go of while the page didn't have the keyboard are let go of now.
window.addEventListener("blur", () => {
  const up = [...held].map((code): InputEvent => ({
    type: "key",
    code,
    down: false,
  }));
  held.clear();
  if (up.length) send(up);
});

// ---------------------------------------------------------------- sound

const sound = canPlay()
  ? new PageSound(() =>
      agents.post(0, -1, NEWS, serialize(["sound.elapsed", []])),
    )
  : null;

// ---------------------------------------------------------------- start

const zero = agents.allocate(-1);
spawn(zero, -1, "src/main.ts");
