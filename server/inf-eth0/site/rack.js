// The rack's page (DESIGN.md, The ISP): the daemon's model of the rack,
// drawn live, in 2D: each rack's front and back, the devices as they look,
// their ports, the cables between them, and their lights as they are.
// Who builds the rack logs in and asks for changes; the daemon decides
// (view.py), and every page is sent what it came to.
//
// Drawing is in inches (a group scaled by P), so that a face is laid out
// as the real one is measured: a rack unit is 1.75", a rack 19" wide. The
// view pans and zooms by the SVG's viewBox.

"use strict";

const P = 24; // pixels to the inch, at 100%
const UNIT = 1.75;
const NS = "http://www.w3.org/2000/svg";
const WALL_W = 15; // the wall, where the demarc and the uplink are
const VIEW_W = 21; // a rack seen from one side: its posts and 19" between
const MGR_W = 2; // a vertical cable manager, either side of a rack's view
const GAP = 6; // between a rack's front and its back
const RACK_GAP = 7; // between racks
const TOP = 5; // above a rack: its name, and the ladder rack
const LADDER = [2.3, 3.75]; // the ladder rack's rails, overhead
const RACEWAY = 13.6; // the middle of the wall's raceway
const ZOOM_MIN = 0.12;
const ZOOM_MAX = 4;

const GREEN = "#3cff3c";
const AMBER = "#ffb000";
const RED = "#ff3030";
const DARK = "#1f2a1f";

const CABLE_COLORS = {
  straight: "#2b5fc4",
  crossover: "#d8302a",
  rollover: "#7fd3ff",
  telephone: "#cfc8a8",
  power: "#141414",
};

// ------------------------------------------------------------ state

let catalogue = null; // models and cables (view.catalogue)
let state = null; // the rack as it is (view.Hub.state)
let structure = ""; // what the drawing was made from
let user = null; // who's logged in, if they build the rack
let mode = { kind: "select" }; // or rack, cable, plug
let selection = null; // {kind: "device"|"cable"|"port"|"rack", ...}
let ws = null;
let nextN = 1;
const pending = {};

let devById = {};
let cableAt = {}; // "dev\0port": [cable, end index]
let linkAt = {}; // "dev\0port": link
let portPos = {}; // "dev\0port": {x, y, el} (inches, in the drawing)
let leds = []; // {el, f}: f() gives [color, flickers]
let racks = []; // laid out: {name, units, fx, bx, top, bottom}
let size = { w: 0, h: 0 }; // the drawing's, in inches
let svg = null;
let ghost = null;
let firstEnd = null; // the first port of a cable being run
let camera = null; // {scale, cx, cy}: drawing pixels at the centre
let dragModel = null; // what's being dragged in from the catalogue
let at0 = { x: 0, y: 0 }; // where what's being drawn is, in the drawing
// What a port being drawn is on: its box, and the managers its cables
// are dressed through (their middles), or the wall's raceway.
let box = null;

const $ = (id) => document.getElementById(id);
// Jacks' sizes (inches): width, height.
const SIZES = { rj45: [0.46, 0.4], rj11: [0.38, 0.32], c13: [0.62, 0.46], c14: [0.62, 0.46] };
const key = (dev, port) => dev + "\0" + port;

function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

function text(g, x, y, s, size, attrs) {
  const t = el("text", Object.assign({
    x, y, "font-size": size, "font-family": "Arial, Helvetica, sans-serif", fill: "#ffffff", "pointer-events": "none",
  }, attrs || {}), g);
  t.textContent = s;
  return t;
}

function natural(a, b) {
  return a.localeCompare(b, undefined, { numeric: true });
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// ------------------------------------------------------------ talking

function connect() {
  const q = new URLSearchParams(location.search).get("ws");
  const url = q || (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/inf-eth0/rack";
  pill("Connecting", "");
  ws = new WebSocket(url);
  ws.onopen = () => pill("Live", "live");
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch (_) { return; }
    if (m.catalogue) {
      catalogue = m.catalogue;
      fillCatalogue();
    }
    if (m.state) {
      state = m.state;
      render();
    }
    if (m.login) loggedIn(m.login);
    if ("done" in m) {
      const f = pending[m.done];
      delete pending[m.done];
      if (m.error) toast(m.error, "bad");
      else if (m.out) toast(m.out, "good");
      if (f) f(m);
    }
  };
  ws.onclose = () => {
    pill("Reconnecting", "lost");
    if (user) toast("The connection was lost: log in again once it's back.", "bad");
    setUser(null);
    setTimeout(connect, 4000);
  };
}

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function ask(words, then) {
  const n = nextN++;
  if (then) pending[n] = then;
  send({ do: words, n });
}

function pill(s, cls) {
  $("conn").className = "pill " + cls;
  $("conn").querySelector("b").textContent = s;
}

function toast(s, kind) {
  const t = document.createElement("div");
  t.className = "toast " + (kind || "");
  t.textContent = s;
  $("toasts").appendChild(t);
  while ($("toasts").children.length > 4) $("toasts").firstChild.remove();
  setTimeout(() => t.remove(), kind === "bad" ? 6000 : 3500);
}

// A question in a dialog: resolves to true, the text typed, or null.
function dialog(title, body, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    $("asktitle").textContent = title;
    $("asktext").textContent = body || "";
    $("askfield").hidden = !("input" in opts);
    $("asklabel").textContent = opts.label || "";
    $("askinput").value = opts.input || "";
    $("askyes").textContent = opts.ok || "OK";
    $("askyes").className = opts.danger ? "danger" : "primary";
    const d = $("ask");
    const done = (v) => {
      d.close();
      $("askform").onsubmit = null;
      $("askno").onclick = null;
      resolve(v);
    };
    $("askform").onsubmit = (e) => {
      e.preventDefault();
      done("input" in opts ? $("askinput").value.trim() || null : true);
    };
    $("askno").onclick = () => done(null);
    d.onclose = () => resolve(null);
    d.showModal();
    if ("input" in opts) $("askinput").select();
  });
}

// ------------------------------------------------------------ logging in

function setUser(u) {
  user = u;
  $("account").textContent = u ? u + " · Log out" : "Log in";
  $("account").className = u ? "ghost" : "primary";
  for (const s of document.querySelectorAll(".builder")) s.hidden = !u;
  if (!u) setMode({ kind: "select" });
  renderSide();
  renderInspector();
}

function loggedIn(r) {
  if (r.ok) {
    $("login").close();
    setUser(r.user);
    toast("Logged in as " + r.user + ": you can build the rack.", "good");
  } else {
    $("loginerr").textContent = r.error;
  }
}

$("account").onclick = () => {
  if (user) {
    // The daemon forgets who it was with the connection.
    user = null;
    ws.close();
    return;
  }
  $("loginerr").textContent = "";
  $("password").value = "";
  $("login").showModal();
};
$("logincancel").onclick = () => $("login").close();
$("loginform").onsubmit = (e) => {
  e.preventDefault();
  $("loginerr").textContent = "Checking…";
  send({ login: { user: $("user").value, password: $("password").value } });
};

// ------------------------------------------------------------ the side panel

function fillCatalogue() {
  const ul = $("catalogue");
  ul.innerHTML = "";
  for (const [k, m] of Object.entries(catalogue.models)) {
    if (m.fixed) continue;
    const li = document.createElement("li");
    li.draggable = true;
    li.dataset.model = k;
    li.innerHTML = "<b>" + esc(m.name) + "</b><small>" + m.units + "U · " + esc(m.kind.replace("-", " ")) + "</small>";
    li.onclick = () => setMode(mode.kind === "rack" && mode.model === k ? { kind: "select" } : { kind: "rack", model: k });
    li.ondragstart = (e) => {
      dragModel = k;
      e.dataTransfer.setData("text/plain", k);
      e.dataTransfer.effectAllowed = "copy";
    };
    li.ondragend = () => {
      dragModel = null;
      if (ghost) ghost.setAttribute("visibility", "hidden");
    };
    ul.appendChild(li);
  }
  const cb = $("cables");
  cb.innerHTML = "";
  for (const [k, c] of Object.entries(catalogue.cables)) {
    const b = document.createElement("button");
    b.dataset.cable = k;
    b.innerHTML = "<i style=\"background:" + (CABLE_COLORS[k] === "#141414" ? "#555" : CABLE_COLORS[k]) + "\"></i>" + esc(c.name.replace(" cable", ""));
    b.onclick = () => setMode(mode.kind === "cable" && mode.type === k ? { kind: "select" } : { kind: "cable", type: k });
    cb.appendChild(b);
  }
}

function setMode(m) {
  mode = m;
  firstEnd = null;
  for (const li of $("catalogue").children) li.classList.toggle("on", m.kind === "rack" && li.dataset.model === m.model);
  for (const b of $("cables").children) b.classList.toggle("on", m.kind === "cable" && b.dataset.cable === m.type);
  if (ghost) ghost.setAttribute("visibility", "hidden");
  let t = "";
  if (m.kind === "rack") t = "Placing a " + catalogue.models[m.model].name + ": click a slot in a rack (its top unit).";
  else if (m.kind === "cable") t = "Running a " + catalogue.cables[m.type].name + ": click the port for one end.";
  else if (m.kind === "plug") t = "Click the port to plug end " + (m.end + 1) + " of " + m.cable + " into.";
  modeText(t);
}

function modeText(t) {
  $("mode").hidden = !t;
  $("modetext").textContent = t;
}

$("modecancel").onclick = () => setMode({ kind: "select" });
$("find").oninput = renderSide;
$("newrack").onclick = async () => {
  const name = await dialog("Add a rack", "A 42U rack, next to the others.", { input: nextRackName(), label: "Its name", ok: "Add" });
  if (name) ask(["new-rack", name]);
};
$("sidetoggle").onclick = () => document.body.classList.toggle("panels");

function nextRackName() {
  for (let c = 65; c < 91; c++) {
    const n = String.fromCharCode(c);
    if (!(n in state.racks)) return n;
  }
  return "";
}

function stateDot(d) {
  return "<span class=\"dot " + esc(d.state) + "\"></span>";
}

function renderSide() {
  if (!state || !catalogue) return;
  const q = $("find").value.trim().toLowerCase();
  let html = "";
  const sel = selection || {};
  for (const d of state.devices) {
    const m = catalogue.models[d.model];
    if (q && !(d.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))) continue;
    const where = m.fixed ? "wall" : d.rack + " U" + d.u;
    html += "<li data-dev=\"" + esc(d.id) + "\"" + (sel.kind === "device" && sel.id === d.id ? " class=\"sel\"" : "") + ">" +
      stateDot(d) + "<span>" + esc(d.id) + "</span><small>" + esc(where) + "</small></li>";
  }
  if (q) {
    for (const c of state.cables) {
      const ends = c.ends.map((e) => (e ? e.join(" ") : "")).join(" ").toLowerCase();
      if (!c.id.toLowerCase().includes(q) && !ends.includes(q)) continue;
      html += "<li data-cable=\"" + esc(c.id) + "\"><span class=\"dot\" style=\"background:" + CABLE_COLORS[c.type] + "\"></span><span>" +
        esc(c.id) + "</span><small>" + esc(catalogue.cables[c.type].name) + "</small></li>";
    }
  }
  if (!html) html = "<li class=\"muted\">Nothing matches.</li>";
  setHTML($("devices"), html);
  let rh = "";
  for (const name of Object.keys(state.racks).sort(natural)) {
    const n = state.devices.filter((d) => d.rack === name).length;
    rh += "<li data-rack=\"" + esc(name) + "\"><span>Rack " + esc(name) + "</span><small>" + state.racks[name] + "U · " + n + " device" + (n === 1 ? "" : "s") + "</small></li>";
  }
  setHTML($("racks"), rh);
  const up = state.devices.filter((d) => d.state === "up").length;
  const calls = Object.values(state.modems).reduce((a, s) => a + (s.match(/C/g) || []).length, 0);
  $("summary").textContent = state.devices.length + " devices · " + up + " up · " + calls + " call" + (calls === 1 ? "" : "s") + " in progress";
}

function setHTML(e, html) {
  if (e.dataset.html !== html) {
    e.dataset.html = html;
    e.innerHTML = html;
  }
}

$("devices").onclick = (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  if (li.dataset.dev) {
    select({ kind: "device", id: li.dataset.dev });
    focusDevice(li.dataset.dev);
  } else if (li.dataset.cable) {
    select({ kind: "cable", id: li.dataset.cable });
  }
  document.body.classList.remove("panels");
};
$("racks").onclick = (e) => {
  const li = e.target.closest("li");
  if (li && li.dataset.rack) {
    select({ kind: "rack", name: li.dataset.rack });
    const r = racks.find((x) => x.name === li.dataset.rack);
    if (r) lookAt((r.fx + r.bx + VIEW_W) / 2 * P, (r.top + r.bottom) / 2 * P);
  }
};

// ------------------------------------------------------------ drawing: parts

// A jack, its top left at (x, y): registered as the port's, clickable.
function jack(g, d, name, x, y, kind, label) {
  const w = SIZES[kind][0], h = SIZES[kind][1];
  const j = el("g", {}, g);
  if (kind === "rj45" || kind === "rj11") {
    // The housing, its opening (the latch's notch at the bottom), and the
    // contacts at its top.
    el("rect", { x, y, width: w, height: h, rx: 0.025, fill: "#1a1a1a", stroke: "#000", "stroke-width": 0.015 }, j);
    el("line", { x1: x + 0.02, y1: y + 0.012, x2: x + w - 0.02, y2: y + 0.012, stroke: "#4a4a4a", "stroke-width": 0.012 }, j);
    const ox = x + 0.045, ow = w - 0.09, top = y + 0.045, mid = y + h - 0.13, bot = y + h - 0.045;
    const nw = w * 0.38, nx = x + (w - nw) / 2;
    el("path", {
      d: "M" + ox + " " + top + "H" + (ox + ow) + "V" + mid + "H" + (nx + nw) + "V" + bot + "H" + nx + "V" + mid + "H" + ox + "Z",
      fill: "#030303", stroke: "#2c2c2c", "stroke-width": 0.01,
    }, j);
    el("rect", { x: ox, y: top, width: ow, height: 0.05, fill: "#111" }, j);
    const pins = kind === "rj45" ? 8 : 6;
    for (let i = 0; i < pins; i++) {
      const px = ox + 0.035 + i * (ow - 0.07) / (pins - 1);
      el("line", { x1: px, y1: top + 0.02, x2: px, y2: top + 0.13, stroke: "#d9b44a", "stroke-width": 0.016, "stroke-linecap": "round" }, j);
    }
  } else {
    // IEC 60320: a C13 socket (a PDU's outlet) or a C14 inlet (a
    // device's), its outline with the two corners cut, and three contacts.
    el("rect", { x, y, width: w, height: h, rx: 0.06, fill: "#141414", stroke: "#000", "stroke-width": 0.015 }, j);
    const ix = x + 0.07, iy = y + 0.06, iw = w - 0.14, ih = h - 0.12, c = 0.09;
    el("path", {
      d: "M" + ix + " " + iy + "H" + (ix + iw) + "V" + (iy + ih - c) + "L" + (ix + iw - c) + " " + (iy + ih) + "H" + (ix + c) + "L" + ix + " " + (iy + ih - c) + "Z",
      fill: kind === "c14" ? "#050505" : "#262626", stroke: "#3a3a3a", "stroke-width": 0.012,
    }, j);
    const pin = kind === "c14" ? "#c8c8c8" : "#050505";
    for (const dx of [0.2, 0.42]) el("rect", { x: x + dx - 0.025, y: iy + 0.07, width: 0.05, height: 0.12, rx: 0.01, fill: pin }, j);
    el("rect", { x: x + w / 2 - 0.025, y: iy + ih - 0.13, width: 0.05, height: 0.1, rx: 0.01, fill: pin }, j);
  }
  if (label != null) text(g, x + w / 2, y - 0.06, label, 0.13, { "text-anchor": "middle", fill: "#e8e8e8" });
  const hit = el("rect", { x: x - 0.03, y: y - 0.03, width: w + 0.06, height: h + 0.06, fill: "transparent", class: "hit" }, j);
  hit.dataset.dev = d.id;
  hit.dataset.port = name;
  const tip = el("title", {}, hit);
  tip.textContent = d.id + " " + name;
  portPos[key(d.id, name)] = { x: at0.x + x, y: at0.y + y, w, h, kind, el: hit, box };
  return { x: x + w / 2, y };
}

// A light at (cx, cy), what f() says it shows.
function led(g, cx, cy, f, label, r) {
  const c = el("circle", { cx, cy, r: r || 0.055, fill: DARK, stroke: "#000", "stroke-width": 0.01, "pointer-events": "none" }, g);
  leds.push({ el: c, f });
  if (label) text(g, cx, cy + 0.2, label, 0.1, { "text-anchor": "middle", fill: "#e0e0e0" });
  return c;
}

function screw(g, cx, cy) {
  el("circle", { cx, cy, r: 0.09, fill: "#9a9a9a", stroke: "#444", "stroke-width": 0.02 }, g);
  el("line", { x1: cx - 0.06, y1: cy, x2: cx + 0.06, y2: cy, stroke: "#444", "stroke-width": 0.02 }, g);
}

// A device's front: its body, and ears with their screws, 19" wide.
function front(g, h, color) {
  el("rect", { x: 0, y: 0.02, width: 19, height: h - 0.04, fill: color, stroke: "#000", "stroke-width": 0.02 }, g);
  for (const x of [0.45, 18.55]) {
    screw(g, x, 0.35);
    if (h > 2) screw(g, x, h - 0.35);
  }
  el("line", { x1: 0.9, y1: 0.05, x2: 0.9, y2: h - 0.05, stroke: "rgba(0,0,0,0.4)", "stroke-width": 0.02 }, g);
  el("line", { x1: 18.1, y1: 0.05, x2: 18.1, y2: h - 0.05, stroke: "rgba(0,0,0,0.4)", "stroke-width": 0.02 }, g);
}

// Its back: the chassis between the posts.
function back(g, h, color) {
  el("rect", { x: 0.85, y: 0.02, width: 17.3, height: h - 0.04, fill: color, stroke: "#000", "stroke-width": 0.02 }, g);
}

function vents(g, x, y, w, h, color) {
  for (let i = 0; x + i * 0.18 < x + w; i++) {
    el("rect", { x: x + i * 0.18, y, width: 0.08, height: h, rx: 0.03, fill: color || "rgba(0,0,0,0.45)" }, g);
  }
}

// The name of the device on a white asset label.
function sticker(g, x, y, id) {
  el("rect", { x, y, width: 1.5, height: 0.42, fill: "#f4f4ec", stroke: "#888", "stroke-width": 0.02 }, g);
  text(g, x + 0.75, y + 0.31, id, 0.28, { "text-anchor": "middle", fill: "#000", "font-family": "Courier New, monospace", "font-weight": "bold" });
}

function cisco(g, x, y, color, series) {
  text(g, x, y, "CISCO SYSTEMS", 0.16, { fill: color, "font-weight": "bold", "letter-spacing": 0.02 });
  if (series) text(g, x, y + 0.3, series, 0.2, { fill: color, "font-weight": "bold" });
}

function powerSwitch(g, d, x, y) {
  el("rect", { x, y, width: 0.42, height: 0.6, fill: "#111", stroke: "#666", "stroke-width": 0.02 }, g);
  const on = d.on !== false;
  el("rect", { x: x + 0.07, y: on ? y + 0.07 : y + 0.3, width: 0.28, height: 0.23, fill: on ? "#d02020" : "#444" }, g);
  text(g, x + 0.21, y - 0.06, "I/O", 0.12, { "text-anchor": "middle", fill: "#ddd" });
}

// ------------------------------------------------------------ lights

function dev(id) { return devById[id]; }
function flags(id, port) { return (state.ports[id] || {})[port] || ""; }
const L = {
  power: (id) => () => [dev(id).state !== "off" ? GREEN : DARK, false],
  ok: (id) => () => [{ up: GREEN, booting: AMBER }[dev(id).state] || DARK, dev(id).state === "booting"],
  link: (id, port) => () => {
    const f = flags(id, port);
    if (f.includes("B")) return [AMBER, false];
    if (f.includes("L")) return [GREEN, f.includes("A")];
    return [DARK, false];
  },
  fast: (id, port) => () => [flags(id, port).includes("1") ? GREEN : DARK, false],
  fdx: (id, port) => () => [flags(id, port).includes("F") ? GREEN : DARK, false],
  activity: (id) => () => {
    const any = Object.values(state.ports[id] || {}).some((f) => f.includes("A"));
    return [any ? GREEN : DARK, any];
  },
  alarm: (id, port) => () => {
    const plugged = key(id, port) in cableAt;
    return [plugged && !flags(id, port).includes("L") && dev(id).state !== "off" ? RED : DARK, false];
  },
  modem: (id, i) => () => {
    const c = (state.modems[id] || "")[i];
    if (c === "C") return [GREEN, false];
    if (c === "R") return [AMBER, true];
    return [DARK, false];
  },
  outlet: (id, port) => () => {
    const c = cableAt[key(id, port)];
    if (!c) return [DARK, false];
    const far = c[0].ends[1 - c[1]];
    return [far && dev(far[0]) && dev(far[0]).state !== "off" && dev(far[0]).state !== "passive" ? GREEN : DARK, false];
  },
};

// ------------------------------------------------------------ drawing: faces

// Each model's faces: front(g, d, h) and back(g, d, h), in inches, the
// device's top left at 0, 0. Ports are drawn where the real one has them.
const FACES = {
  as5300: {
    front(g, d, h) {
      front(g, h, "#c9c6ba");
      vents(g, 9.5, 0.4, 8, h - 0.8, "rgba(0,0,0,0.25)");
      cisco(g, 1.4, 0.7, "#1c3d6b", "AS5300 SERIES");
      led(g, 1.6, 2.2, L.power(d.id), "POWER");
      led(g, 2.4, 2.2, () => [DARK, false], "RPS");
      led(g, 3.2, 2.2, L.ok(d.id), "MISC");
      sticker(g, 5.5, 2.4, d.id);
    },
    back(g, d, h) {
      back(g, h, "#8c9196");
      powerSwitch(g, d, 1.3, 1.3);
      jack(g, d, "Power", 2.0, 1.4, "c14", "100-240V~");
      // The motherboard's: the Ethernets, the console and aux.
      const e0 = jack(g, d, "Ethernet0", 3.4, 2.3, "rj45", "10BT");
      led(g, e0.x, 2.05, L.link(d.id, "Ethernet0"));
      const f0 = jack(g, d, "FastEthernet0", 4.3, 2.3, "rj45", "100BT");
      led(g, f0.x - 0.1, 2.05, L.link(d.id, "FastEthernet0"));
      led(g, f0.x + 0.1, 2.05, L.fast(d.id, "FastEthernet0"));
      jack(g, d, "Console", 5.4, 2.3, "rj45", "CON");
      jack(g, d, "Aux", 6.2, 2.3, "rj45", "AUX");
      // Three slots: the quad T1 card, and two of MICA modems.
      const sx = 7.4, sw = 10.4, sh = (h - 0.3) / 3;
      for (let s = 0; s < 3; s++) {
        el("rect", { x: sx, y: 0.15 + s * sh, width: sw, height: sh - 0.06, fill: "#6d7278", stroke: "#222", "stroke-width": 0.02 }, g);
        screw(g, sx + 0.2, 0.15 + s * sh + sh / 2);
        screw(g, sx + sw - 0.2, 0.15 + s * sh + sh / 2);
      }
      text(g, sx + 0.5, 0.15 + sh * 0.8, "4CT1", 0.16, { fill: "#fff" });
      for (let i = 0; i < 4; i++) {
        const x = sx + 1.6 + i * 1.4;
        const p = jack(g, d, "T1 " + i, x, 0.3, "rj45", null);
        text(g, x - 0.12, 0.62, String(i), 0.14, { fill: "#fff", "text-anchor": "end" });
        led(g, x + 0.65, 0.38, L.link(d.id, "T1 " + i), null, 0.045);
        led(g, x + 0.65, 0.58, L.alarm(d.id, "T1 " + i), null, 0.045);
      }
      for (let s = 1; s < 3; s++) {
        const y0 = 0.15 + s * sh;
        text(g, sx + 0.5, y0 + sh * 0.6, "MICA 48", 0.14, { fill: "#fff" });
        for (let i = 0; i < 48; i++) {
          const n = (s - 1) * 48 + i;
          const x = sx + 1.8 + (i % 24) * 0.33, y = y0 + 0.28 + Math.floor(i / 24) * 0.36;
          led(g, x, y, L.modem(d.id, n), null, 0.05);
        }
      }
    },
  },
  "c2950-24": {
    front(g, d, h) {
      front(g, h, "#3b5566");
      cisco(g, 1.2, 0.45, "#ffffff", "Catalyst 2950 SERIES");
      led(g, 1.4, 1.2, L.ok(d.id), "SYST");
      led(g, 2.0, 1.2, () => [DARK, false], "RPS");
      for (const [i, n] of ["STAT", "UTIL", "DUPLX", "SPEED"].entries()) {
        led(g, 2.8 + i * 0.55, 1.2, i === 0 ? L.ok(d.id) : () => [DARK, false], n, 0.045);
      }
      el("rect", { x: 5.0, y: 1.05, width: 0.35, height: 0.25, rx: 0.05, fill: "#ccc" }, g);
      text(g, 5.17, 1.48, "MODE", 0.1, { "text-anchor": "middle", fill: "#ddd" });
      sticker(g, 3.2, 0.12, d.id);
      for (let i = 1; i <= 24; i++) {
        const col = Math.floor((i - 1) / 2), top = i % 2 === 1;
        const x = 6.0 + col * 0.62 + Math.floor(col / 6) * 0.3;
        const y = top ? 0.34 : 0.92;
        jack(g, d, "FastEthernet0/" + i, x, y, "rj45", null);
        led(g, x + 0.23, top ? 0.2 : 1.47, L.link(d.id, "FastEthernet0/" + i), null, 0.045);
        if (top) text(g, x + 0.23, 0.12, String(i) + "x", 0.09, { "text-anchor": "middle", fill: "#ddd" });
      }
      jack(g, d, "Console", 16.9, 0.75, "rj45", "CONSOLE");
    },
    back(g, d, h) {
      back(g, h, "#4a4f55");
      vents(g, 6, 0.3, 9, h - 0.6);
      jack(g, d, "Power", 16.6, 0.6, "c14", "AC");
    },
  },
  c2620: router(1),
  c2621: router(2),
  "c2511-rj": {
    front(g, d, h) {
      front(g, h, "#cfcbbd");
      vents(g, 10, 0.35, 7.5, h - 0.7, "rgba(0,0,0,0.25)");
      cisco(g, 1.4, 0.6, "#1c3d6b", "Cisco 2500 SERIES");
      led(g, 6.0, 0.9, L.power(d.id), "POWER");
      led(g, 6.8, 0.9, L.ok(d.id), "OK");
      sticker(g, 7.8, 0.65, d.id);
    },
    back(g, d, h) {
      back(g, h, "#9a9ea3");
      powerSwitch(g, d, 1.3, 0.75);
      jack(g, d, "Power", 2.0, 0.85, "c14", null);
      const e0 = jack(g, d, "Ethernet0", 3.3, 0.95, "rj45", "ETHERNET 0");
      led(g, e0.x + 0.38, 1.15, L.link(d.id, "Ethernet0"));
      jack(g, d, "Console", 4.6, 0.95, "rj45", "CON");
      jack(g, d, "Aux", 5.3, 0.95, "rj45", "AUX");
      for (let i = 1; i <= 16; i++) {
        const x = 6.4 + (i - 1) * 0.6 + (i > 8 ? 0.35 : 0);
        jack(g, d, "Line " + i, x, 0.95, "rj45", String(i));
      }
      text(g, 6.4, 0.3, "ASYNC 1-8", 0.13, { fill: "#fff" });
      text(g, 11.55, 0.3, "ASYNC 9-16", 0.13, { fill: "#fff" });
    },
  },
  "patch-24": {
    front(g, d, h) {
      front(g, h, "#1d1d1d");
      sticker(g, 1.3, 0.65, d.id);
      for (let i = 1; i <= 24; i++) {
        const x = 3.4 + (i - 1) * 0.56 + Math.floor((i - 1) / 6) * 0.3;
        jack(g, d, "Front " + i, x, 0.85, "rj45", String(i));
      }
    },
    back(g, d, h) {
      back(g, h, "#2a2a2a");
      // Seen from behind, port 1 is at the right.
      for (let i = 1; i <= 24; i++) {
        const fx = 3.4 + (i - 1) * 0.56 + Math.floor((i - 1) / 6) * 0.3;
        jack(g, d, "Back " + i, 19 - fx - 0.46, 0.85, "rj45", String(i));
      }
    },
  },
  "pdu-8": {
    front(g, d, h) {
      front(g, h, "#1d1e20");
      for (let k = 0; k < 7; k++) el("line", { x1: 1, y1: 0.2 + k * 0.22, x2: 18, y2: 0.2 + k * 0.22, stroke: "rgba(255,255,255,0.025)", "stroke-width": 0.06 }, g);
      // The vents.
      for (let r = 0; r < 4; r++) for (let c = 0; c < 16; c++) {
        el("circle", { cx: 1.4 + c * 0.24 + (r % 2) * 0.12, cy: 0.45 + r * 0.28, r: 0.075, fill: "#060606" }, g);
      }
      text(g, 5.6, 0.72, "RACK PDU", 0.3, { fill: "#e8e8e8", "font-weight": "bold", "letter-spacing": 0.03 });
      text(g, 5.6, 1.0, "8 OUTLETS · 120V~ 15A", 0.13, { fill: "#9a9a9a" });
      text(g, 5.6, 1.22, "METERED", 0.13, { fill: "#9a9a9a" });
      // The ammeter: the load, in amps.
      el("rect", { x: 9.0, y: 0.32, width: 2.5, height: 1.1, rx: 0.06, fill: "#0a0a0a", stroke: "#3a3a3a", "stroke-width": 0.02 }, g);
      el("rect", { x: 9.12, y: 0.42, width: 2.26, height: 0.9, rx: 0.03, fill: "#1a0303" }, g);
      sevenSegments(g, d, 9.32, 0.54, 0.36);
      text(g, 11.2, 1.25, "A", 0.14, { fill: "#b03030", "text-anchor": "middle", "font-weight": "bold" });
      text(g, 10.25, 1.62, "LOAD", 0.1, { fill: "#9a9a9a", "text-anchor": "middle" });
      led(g, 12.3, 0.8, L.power(d.id), null, 0.06);
      text(g, 12.3, 1.12, "ON", 0.1, { fill: "#c8c8c8", "text-anchor": "middle" });
      // The breaker's reset button.
      el("circle", { cx: 13.6, cy: 0.82, r: 0.34, fill: "#0b0b0b", stroke: "#4a4a4a", "stroke-width": 0.03 }, g);
      el("circle", { cx: 13.6, cy: 0.82, r: 0.24, fill: "#262626", stroke: "#000", "stroke-width": 0.02 }, g);
      el("circle", { cx: 13.56, cy: 0.77, r: 0.1, fill: "rgba(255,255,255,0.12)" }, g);
      text(g, 13.6, 0.86, "15A", 0.1, { fill: "#d8d8d8", "text-anchor": "middle", "font-weight": "bold" });
      text(g, 13.6, 1.4, "CIRCUIT BREAKER", 0.08, { fill: "#9a9a9a", "text-anchor": "middle" });
      text(g, 13.6, 1.52, "PUSH TO RESET", 0.08, { fill: "#9a9a9a", "text-anchor": "middle" });
      sticker(g, 15.0, 0.65, d.id);
    },
    back(g, d, h) {
      back(g, h, "#1d1e20");
      // The input: a hard-wired cord, through its gland, to the floor.
      el("path", { d: "M1.6 0.9 C1.6 1.5 1.2 1.7 1.2 " + (h + 0.6), fill: "none", stroke: "#0c0c0c", "stroke-width": 0.26, "stroke-linecap": "round" }, g);
      el("path", { d: "M1.6 0.9 C1.6 1.5 1.2 1.7 1.2 " + (h + 0.6), fill: "none", stroke: "rgba(255,255,255,0.1)", "stroke-width": 0.06, transform: "translate(-0.05 0)" }, g);
      el("polygon", { points: [0, 1, 2, 3, 4, 5].map((k) => (1.6 + Math.cos(k * Math.PI / 3 + 0.5) * 0.3) + "," + (0.9 + Math.sin(k * Math.PI / 3 + 0.5) * 0.3)).join(" "), fill: "#2a2a2a", stroke: "#000", "stroke-width": 0.02 }, g);
      el("circle", { cx: 1.6, cy: 0.9, r: 0.18, fill: "#111", stroke: "#000", "stroke-width": 0.02 }, g);
      text(g, 2.15, 0.55, "INPUT", 0.1, { fill: "#c8c8c8", "font-weight": "bold" });
      text(g, 2.15, 0.7, "120V~ 15A", 0.09, { fill: "#9a9a9a" });
      text(g, 2.15, 0.84, "NEMA 5-15P", 0.09, { fill: "#9a9a9a" });
      // The ground stud.
      el("polygon", { points: [0, 1, 2, 3, 4, 5].map((k) => (2.5 + Math.cos(k * Math.PI / 3) * 0.13) + "," + (1.3 + Math.sin(k * Math.PI / 3) * 0.13)).join(" "), fill: "#a8a8a8", stroke: "#444", "stroke-width": 0.015 }, g);
      el("circle", { cx: 2.5, cy: 1.3, r: 0.05, fill: "#666" }, g);
      text(g, 2.8, 1.35, "⏚", 0.18, { fill: "#c8c8c8" });
      // The outlets, in two moulded banks of four.
      for (let bank = 0; bank < 2; bank++) {
        const bx = 3.6 + bank * 5.3;
        el("rect", { x: bx, y: 0.18, width: 4.9, height: 1.4, rx: 0.12, fill: "#121212", stroke: "#000", "stroke-width": 0.03 }, g);
        el("rect", { x: bx + 0.05, y: 0.2, width: 4.8, height: 0.08, rx: 0.04, fill: "rgba(255,255,255,0.08)" }, g);
        text(g, bx + 4.8, 1.52, "BANK " + "AB"[bank], 0.09, { fill: "#8a8a8a", "text-anchor": "end" });
        for (let k = 0; k < 4; k++) {
          const i = bank * 4 + k + 1, ox = bx + 0.3 + k * 1.15;
          text(g, ox + 0.31, 0.4, String(i), 0.13, { fill: "#d8d8d8", "text-anchor": "middle", "font-weight": "bold" });
          jack(g, d, "Outlet " + i, ox, 0.5, "c13", null);
          led(g, ox + 0.31, 1.22, L.outlet(d.id, "Outlet " + i), null, 0.045);
        }
      }
      // What it's rated for, and whose it is.
      el("rect", { x: 14.4, y: 0.3, width: 3.4, height: 1.15, rx: 0.04, fill: "#d9d9d2", stroke: "#888", "stroke-width": 0.015 }, g);
      const lines = ["MODEL PDU-8", "120V~ 50/60Hz", "15A MAX TOTAL", "UL LISTED  ·  E123456", "SER. NO. PD9" + String(d.id).toUpperCase().padStart(4, "0")];
      lines.forEach((t, k) => text(g, 14.55, 0.52 + k * 0.2, t, 0.11, { fill: "#222", "font-weight": k ? "normal" : "bold" }));
    },
  },
};

// The PDU's ammeter: what the devices powered from it draw, in tenths of
// an amp, on three seven-segment digits (the second with its point).
const DRAW = { as5300: 2.6, "c2950-24": 0.4, c2620: 0.5, c2621: 0.5, "c2511-rj": 0.3 };
function amps(id) {
  let a = 0;
  for (let i = 1; i <= 8; i++) {
    const c = cableAt[key(id, "Outlet " + i)];
    const far = c && c[0].ends[1 - c[1]];
    const d = far && dev(far[0]);
    if (d && d.state !== "off" && d.state !== "passive") a += DRAW[d.model] || 0.4;
  }
  return dev(id).state === "off" ? null : Math.min(Math.round(a * 10), 999);
}
const SEGS = { 0: "abcdef", 1: "bc", 2: "abdeg", 3: "abcdg", 4: "bcfg", 5: "acdfg", 6: "acdefg", 7: "abc", 8: "abcdefg", 9: "abcdfg" };
function sevenSegments(g, d, x, y, w) {
  const H = w * 1.8, t = w * 0.24, gap = t * 0.18, lean = 0.1;
  // A segment from p to q (a digit's corners), pointed at both ends.
  const seg = (dx, [x0, y0], [x1, y1]) => {
    const horiz = y0 === y1, h = t / 2;
    const pts = horiz
      ? [[x0 + gap, y0], [x0 + gap + h, y0 - h], [x1 - gap - h, y0 - h], [x1 - gap, y0], [x1 - gap - h, y0 + h], [x0 + gap + h, y0 + h]]
      : [[x0, y0 + gap], [x0 + h, y0 + gap + h], [x0 + h, y1 - gap - h], [x0, y1 - gap], [x0 - h, y1 - gap - h], [x0 - h, y0 + gap + h]];
    return pts.map(([px, py]) => (dx + px + (H - py) * lean) + "," + (y + py)).join(" ");
  };
  const C = { tl: [0, 0], tr: [w, 0], ml: [0, H / 2], mr: [w, H / 2], bl: [0, H], br: [w, H] };
  const SEG = { a: ["tl", "tr"], b: ["tr", "mr"], c: ["mr", "br"], d: ["bl", "br"], e: ["ml", "bl"], f: ["tl", "ml"], g: ["ml", "mr"] };
  const OFF = "#200404", ON = "#ff3b26";
  for (let k = 0; k < 3; k++) {
    const dx = x + k * (w + 0.2);
    for (const name of "abcdefg") {
      const r = el("polygon", { points: seg(dx, C[SEG[name][0]], C[SEG[name][1]]), fill: OFF }, g);
      leds.push({ el: r, f: () => {
        const n = amps(d.id);
        if (n == null) return [OFF, false];
        const ch = k === 0 && n < 100 ? " " : String(n).padStart(3, "0")[k];
        return [ch !== " " && SEGS[ch].includes(name) ? ON : OFF, false];
      } });
    }
    if (k === 1) {
      const p = el("circle", { cx: dx + w + 0.1, cy: y + H, r: t * 0.55, fill: OFF }, g);
      leds.push({ el: p, f: () => [amps(d.id) == null ? OFF : ON, false] });
    }
  }
}

// The 2600s: a plain front, and the ports at the back.
function router(n) {
  return {
    front(g, d, h) {
      front(g, h, "#46606f");
      cisco(g, 1.3, 0.6, "#ffffff", "Cisco 2600 SERIES");
      led(g, 15.2, 0.9, L.power(d.id), "POWER");
      led(g, 15.9, 0.9, () => [DARK, false], "RPS");
      led(g, 16.6, 0.9, L.activity(d.id), "ACTIVITY");
      sticker(g, 6.5, 0.65, d.id);
    },
    back(g, d, h) {
      back(g, h, "#8f969c");
      powerSwitch(g, d, 1.3, 0.75);
      jack(g, d, "Power", 2.0, 0.85, "c14", null);
      // The network module's slot and two WAN interface card slots, blank.
      el("rect", { x: 3.2, y: 0.18, width: 6.2, height: 1.4, fill: "#7d848a", stroke: "#333", "stroke-width": 0.02 }, g);
      text(g, 3.4, 0.45, "NETWORK MODULE", 0.11, { fill: "#222" });
      for (const x of [9.8, 12.0]) {
        el("rect", { x, y: 0.25, width: 2.0, height: 0.7, fill: "#7d848a", stroke: "#333", "stroke-width": 0.02 }, g);
        text(g, x + 0.1, 0.45, "WIC", 0.1, { fill: "#222" });
      }
      for (let i = 0; i < n; i++) {
        const name = "FastEthernet0/" + i;
        const x = 9.9 + i * 1.5;
        jack(g, d, name, x, 1.15, "rj45", null);
        led(g, x + 0.62, 1.2, L.link(d.id, name), null, 0.045);
        led(g, x + 0.62, 1.42, L.fast(d.id, name), null, 0.045);
        text(g, x, 1.12, "FE 0/" + i, 0.1, { fill: "#111" });
      }
      jack(g, d, "Console", 14.6, 1.15, "rj45", null);
      text(g, 14.6, 1.12, "CON", 0.1, { fill: "#111" });
      jack(g, d, "Aux", 15.4, 1.15, "rj45", null);
      text(g, 15.4, 1.12, "AUX", 0.1, { fill: "#111" });
    },
  };
}

// A model the page doesn't know: its ports in a row, on their side.
function plain(g, d, h, side) {
  (side === "front" ? front : back)(g, h, "#666");
  const m = catalogue.models[d.model];
  let x = 2;
  for (const p of m.ports) {
    if (p.side !== side) continue;
    jack(g, d, p.name, x, h / 2 - 0.2, p.connector, p.name);
    x += 0.9;
  }
  if (side === "front") sticker(g, 1.1, 0.1, d.id);
}

// The wall: the telephone company's demarc and the uplink's handoff.
// The wall of the room the racks are in: a plywood backboard, where the
// telephone company ends (the demarc) and the upstream provider hands
// off (the uplink).
function wall(g) {
  const demarc = devById.demarc, uplink = devById.uplink;
  const top = TOP - 0.5, bottom = 30;
  text(g, WALL_W / 2, 1.2, "Wall · backboard", 0.55, { "text-anchor": "middle", "font-weight": "bold", fill: "#c9d1d9" });
  plywood(g, 0, top, WALL_W, bottom - top);
  // The raceway the wall's cables go up in, to the ladder.
  el("rect", { x: RACEWAY - 0.5, y: top, width: 1, height: 19, fill: "#d6d4cc", stroke: "#8a877c", "stroke-width": 0.03 }, g);
  el("rect", { x: RACEWAY - 0.5, y: top, width: 0.12, height: 19, fill: "rgba(255,255,255,0.4)" }, g);
  el("rect", { x: RACEWAY - 0.6, y: top + 19, width: 1.2, height: 0.25, rx: 0.05, fill: "#bdbab0", stroke: "#8a877c", "stroke-width": 0.03 }, g);
  if (demarc) nid(g, demarc, 0.7, top + 1.4);
  if (demarc) niu(g, demarc, 0.7, top + 10.2);
  if (uplink) handoff(g, uplink, 8.45, top + 10.2);
  // The building's ground, which what's on the wall is bonded to.
  const gy = top + 18.2;
  el("path", { d: "M1.2 " + (top + 9.0) + "V" + (top + 9.5) + "H0.35V" + (gy + 0.25) + "H0.8", fill: "none", stroke: "#2f8f3a", "stroke-width": 0.09, "stroke-linejoin": "round" }, g);
  el("rect", { x: 0.7, y: gy, width: 4.4, height: 0.5, rx: 0.04, fill: "#c07a43", stroke: "#6b3d1c", "stroke-width": 0.02 }, g);
  el("rect", { x: 0.7, y: gy, width: 4.4, height: 0.16, rx: 0.04, fill: "rgba(255,230,190,0.35)" }, g);
  for (let k = 0; k < 9; k++) el("circle", { cx: 1.1 + k * 0.45, cy: gy + 0.25, r: 0.07, fill: "#5a3417" }, g);
  for (const x of [0.85, 4.95]) screw(g, x, gy + 0.25);
  text(g, 0.75, gy + 0.85, "TELECOM MAIN GROUNDING BUSBAR", 0.14, { fill: "#4a3418", "font-weight": "bold" });
}

// A sheet of fire-rated plywood, its grain and its stamp.
function plywood(g, x, y, w, h) {
  el("rect", { x, y, width: w, height: h, fill: "#b48d58", stroke: "#6e5431", "stroke-width": 0.05 }, g);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let gy = y + 0.3; gy < y + h; gy += 0.35 + rnd() * 0.5) {
    let d = "M" + x + " " + gy;
    const amp = 0.08 + rnd() * 0.25, ph = rnd() * 6;
    for (let gx = x; gx <= x + w; gx += 0.5) d += " L" + gx + " " + (gy + Math.sin(gx * 0.45 + ph) * amp + Math.sin(gx * 1.3 + ph * 2) * amp * 0.3);
    el("path", { d, fill: "none", stroke: rnd() < 0.5 ? "rgba(110,72,30,0.28)" : "rgba(235,200,140,0.22)", "stroke-width": 0.03 + rnd() * 0.05 }, g);
  }
  for (let k = 0; k < 4; k++) {
    const kx = x + 1 + rnd() * (w - 2), ky = y + 1 + rnd() * (h - 2);
    el("ellipse", { cx: kx, cy: ky, rx: 0.35 + rnd() * 0.3, ry: 0.15 + rnd() * 0.1, fill: "rgba(95,60,25,0.35)" }, g);
    el("ellipse", { cx: kx, cy: ky, rx: 0.12, ry: 0.06, fill: "rgba(70,40,15,0.5)" }, g);
  }
  const st = el("g", { transform: "translate(" + (x + 6.5) + " " + (y + h - 4.5) + ") rotate(-4)", opacity: 0.55 }, g);
  el("rect", { x: -3.2, y: -0.6, width: 6.4, height: 2.1, rx: 0.1, fill: "none", stroke: "#7a1c12", "stroke-width": 0.05 }, st);
  text(st, 0, 0, "FIRE-RETARDANT TREATED", 0.36, { "text-anchor": "middle", fill: "#7a1c12", "font-weight": "bold" });
  text(st, 0, 0.5, "APA RATED SHEATHING 48/24", 0.26, { "text-anchor": "middle", fill: "#7a1c12" });
  text(st, 0, 0.95, "EXPOSURE 1  ·  23/32 INCH", 0.26, { "text-anchor": "middle", fill: "#7a1c12" });
}

// The telephone company's network interface device: its compartment,
// shut with a security screw, and the customer's, open, with a bridge
// module for each line (its terminals and its test jack).
function nid(g, d, x, y) {
  const m = catalogue.models.demarc;
  const lines = m.ports.filter((p) => p.family === "phone");
  const W = 11.6, H = 7.6;
  box = { top: y, bottom: y + H, left: RACEWAY, right: RACEWAY, view: "wall" };
  // The drop, out of the ceiling and into the top of the box.
  el("path", { d: "M2.4 " + (TOP - 0.5) + " C2.4 " + (y - 0.6) + " 2.1 " + (y - 0.4) + " 2.1 " + (y + 0.1), fill: "none", stroke: "#3b3b3b", "stroke-width": 0.32, "stroke-linecap": "round" }, g);
  el("path", { d: "M2.4 " + (TOP - 0.5) + " C2.4 " + (y - 0.6) + " 2.1 " + (y - 0.4) + " 2.1 " + (y + 0.1), fill: "none", stroke: "rgba(255,255,255,0.12)", "stroke-width": 0.08, transform: "translate(-0.06 0)" }, g);
  const n = el("g", { transform: "translate(" + x + " " + y + ")" }, g);
  at0 = { x, y };
  el("rect", { x: 0.12, y: 0.15, width: W, height: H, rx: 0.25, fill: "rgba(0,0,0,0.35)" }, n);
  el("rect", { x: 0, y: 0, width: W, height: H, rx: 0.25, fill: "#a7aaa6", stroke: "#4d4f4c", "stroke-width": 0.04 }, n);
  el("rect", { x: 0.05, y: 0.05, width: W - 0.1, height: 0.25, rx: 0.2, fill: "rgba(255,255,255,0.25)" }, n);
  for (const [sx, sy] of [[0.35, 0.35], [W - 0.35, 0.35], [0.35, H - 0.35], [W - 0.35, H - 0.35]]) screw(n, sx, sy);
  // The telephone company's side: shut.
  el("rect", { x: 0.7, y: 0.7, width: 3.6, height: H - 1.4, rx: 0.12, fill: "#8f938f", stroke: "#555", "stroke-width": 0.03 }, n);
  for (let k = 0; k < 7; k++) el("line", { x1: 1.0, y1: 3.4 + k * 0.32, x2: 4.0, y2: 3.4 + k * 0.32, stroke: "rgba(0,0,0,0.12)", "stroke-width": 0.06 }, n);
  text(n, 2.5, 1.35, "TELEPHONE", 0.3, { "text-anchor": "middle", fill: "#3e403d", "font-weight": "bold" });
  text(n, 2.5, 1.7, "COMPANY", 0.3, { "text-anchor": "middle", fill: "#3e403d", "font-weight": "bold" });
  text(n, 2.5, 2.1, "ACCESS ONLY", 0.2, { "text-anchor": "middle", fill: "#3e403d" });
  text(n, 2.5, 2.45, "SUBSCRIBER DO NOT OPEN", 0.13, { "text-anchor": "middle", fill: "#3e403d" });
  el("circle", { cx: 2.5, cy: H - 1.3, r: 0.17, fill: "#6a6d69", stroke: "#333", "stroke-width": 0.02 }, n);
  el("polygon", { points: [0, 1, 2, 3, 4, 5].map((k) => (2.5 + Math.cos(k * Math.PI / 3) * 0.09) + "," + (H - 1.3 + Math.sin(k * Math.PI / 3) * 0.09)).join(" "), fill: "#2b2b2b" }, n);
  text(n, 2.5, H - 0.9, "SECURITY SCREW", 0.1, { "text-anchor": "middle", fill: "#3e403d" });
  // The customer's side: open, the modules on their tray.
  el("rect", { x: 4.6, y: 0.7, width: 6.3, height: H - 1.4, rx: 0.1, fill: "#5b5e5b", stroke: "#3a3c3a", "stroke-width": 0.03 }, n);
  text(n, 4.8, 1.05, "CUSTOMER ACCESS", 0.17, { fill: "#e2e2dc", "font-weight": "bold" });
  // The pairs, from the protectors to the modules, along the trough.
  el("rect", { x: 4.7, y: 1.2, width: 6.1, height: 0.32, rx: 0.06, fill: "#474a47" }, n);
  const cols = 4, mw = 1.42, mh = 2.45;
  const where = (i) => [4.8 + (i % cols) * 1.5, 1.75 + Math.floor(i / cols) * 2.6];
  // The pairs first, behind everything: from the protectors (left), along
  // the trough, and down behind the modules to their terminals.
  lines.forEach((p, i) => {
    const [mx, my] = where(i);
    [[0.45, "#c0392b"], [0.97, "#2e8b57"]].forEach(([tx, color], c) => {
      const ty = 1.25 + (i * 2 + c) * 0.016, wx = mx + tx;
      el("path", { d: "M4.6 " + ty + "H" + (wx - 0.12) + "Q" + wx + " " + ty + " " + wx + " " + (ty + 0.12) + "V" + (my + 0.38), fill: "none", stroke: color, "stroke-width": 0.04 }, n);
    });
  });
  lines.forEach((p, i) => {
    const [mx, my] = where(i);
    el("rect", { x: mx, y: my, width: mw, height: mh, rx: 0.08, fill: "#d9d3c1", stroke: "#6e6a5e", "stroke-width": 0.025 }, n);
    el("rect", { x: mx + 0.04, y: my + 0.04, width: mw - 0.08, height: 0.12, rx: 0.05, fill: "rgba(255,255,255,0.4)" }, n);
    [[0.45, "R", "#c0392b"], [0.97, "T", "#2e8b57"]].forEach(([tx, lab, color]) => {
      // The wire's end, bared and wrapped under the screw.
      el("line", { x1: mx + tx, y1: my, x2: mx + tx, y2: my + 0.3, stroke: color, "stroke-width": 0.04 }, n);
      el("circle", { cx: mx + tx, cy: my + 0.38, r: 0.15, fill: "none", stroke: "#b87333", "stroke-width": 0.03 }, n);
      el("circle", { cx: mx + tx, cy: my + 0.38, r: 0.12, fill: "#c9a24a", stroke: "#6d5520", "stroke-width": 0.02 }, n);
      el("line", { x1: mx + tx - 0.08, y1: my + 0.38, x2: mx + tx + 0.08, y2: my + 0.38, stroke: "#6d5520", "stroke-width": 0.025 }, n);
      text(n, mx + tx, my + 0.68, lab, 0.11, { "text-anchor": "middle", fill: "#555" });
    });
    text(n, mx + mw / 2, my + 0.95, "TEST", 0.11, { "text-anchor": "middle", fill: "#555", "font-weight": "bold" });
    jack(n, d, p.name, mx + (mw - SIZES.rj11[0]) / 2, my + 1.05, "rj11", null);
    // The line's number, in the telephone company's marker.
    el("rect", { x: mx + 0.3, y: my + 1.65, width: mw - 0.6, height: 0.55, rx: 0.04, fill: "#f6f3e4", stroke: "#a9a493", "stroke-width": 0.015 }, n);
    text(n, mx + mw / 2, my + 2.06, String(i + 1), 0.36, { "text-anchor": "middle", fill: "#1d2a6b", "font-family": "Comic Sans MS, Segoe Print, cursive" });
  });
}

// The T1s' smart jacks: a shelf of network interface units, a card each,
// what the customer plugs into at the bottom of it.
function niu(g, d, x, y) {
  const m = catalogue.models.demarc;
  const t1s = m.ports.filter((p) => p.family === "t1");
  const cw = 1.55, W = 0.5 + t1s.length * (cw + 0.1) + 0.4, H = 6.3;
  box = { top: y, bottom: y + H, left: RACEWAY, right: RACEWAY, view: "wall" };
  const n = el("g", { transform: "translate(" + x + " " + y + ")" }, g);
  at0 = { x, y };
  el("rect", { x: 0.12, y: 0.15, width: W, height: H, rx: 0.08, fill: "rgba(0,0,0,0.35)" }, n);
  el("rect", { x: 0, y: 0, width: W, height: H, rx: 0.08, fill: "#c4c0b2", stroke: "#5f5c52", "stroke-width": 0.04 }, n);
  for (const sy of [0.3, H - 0.3]) for (const sx of [0.3, W - 0.3]) screw(n, sx, sy);
  text(n, 0.6, 0.42, "T1 NETWORK INTERFACE UNIT", 0.18, { fill: "#3c3a33", "font-weight": "bold" });
  text(n, W - 0.6, 0.42, "SHELF 1", 0.14, { "text-anchor": "end", fill: "#3c3a33" });
  el("rect", { x: 0.45, y: 0.62, width: W - 0.9, height: H - 1.0, fill: "#2a2b2c" }, n);
  t1s.forEach((p, i) => {
    const cx = 0.5 + i * (cw + 0.1);
    const cy = 0.7, ch = H - 1.15;
    el("rect", { x: cx, y: cy, width: cw, height: ch, rx: 0.04, fill: "#46494d", stroke: "#1c1d1e", "stroke-width": 0.025 }, n);
    el("rect", { x: cx + 0.04, y: cy + 0.03, width: cw - 0.08, height: 0.08, fill: "rgba(255,255,255,0.12)" }, n);
    // The ejectors.
    for (const ey of [cy + 0.1, cy + ch - 0.38]) {
      el("rect", { x: cx + cw / 2 - 0.35, y: ey, width: 0.7, height: 0.28, rx: 0.06, fill: "#b8b8b4", stroke: "#555", "stroke-width": 0.02 }, n);
    }
    text(n, cx + cw / 2, cy + 0.72, "NIU", 0.2, { "text-anchor": "middle", fill: "#e6e6e0", "font-weight": "bold" });
    text(n, cx + cw / 2, cy + 0.95, "1.544 Mb/s", 0.11, { "text-anchor": "middle", fill: "#b9bbb6" });
    const lights = [
      ["PWR", L.power("demarc")],
      ["SIG", L.link("demarc", p.name)],
      ["LOS", L.alarm("demarc", p.name)],
      ["LPBK", () => [DARK, false]],
    ];
    lights.forEach(([lab, f], k) => {
      const ly = cy + 1.3 + k * 0.32;
      led(n, cx + 0.35, ly, f, null, 0.065);
      text(n, cx + 0.55, ly + 0.05, lab, 0.13, { fill: "#e6e6e0" });
    });
    // The circuit's tag, as the installer left it.
    el("rect", { x: cx + 0.12, y: cy + 2.62, width: cw - 0.24, height: 0.6, rx: 0.03, fill: "#f2d64b", stroke: "#8a7414", "stroke-width": 0.015, transform: "rotate(-3 " + (cx + cw / 2) + " " + (cy + 2.9) + ")" }, n);
    text(n, cx + cw / 2, cy + 2.85, "CKT ID", 0.1, { "text-anchor": "middle", fill: "#3a2f05", "font-weight": "bold" });
    text(n, cx + cw / 2, cy + 3.07, "40.DHZA." + (100451 + i) + "..TS", 0.1, { "text-anchor": "middle", fill: "#3a2f05", "font-family": "Courier New, monospace" });
    text(n, cx + cw / 2, cy + 3.55, "CUST", 0.12, { "text-anchor": "middle", fill: "#e6e6e0", "font-weight": "bold" });
    text(n, cx + cw / 2, cy + 3.72, "RJ48C", 0.09, { "text-anchor": "middle", fill: "#b9bbb6" });
    jack(n, d, p.name, cx + (cw - SIZES.rj45[0]) / 2, cy + 3.82, "rj45", null);
    text(n, cx + cw / 2, cy + ch - 0.5, p.name, 0.16, { "text-anchor": "middle", fill: "#e6e6e0", "font-weight": "bold" });
  });
}

// The upstream provider's handoff: its box, the fiber it's fed by out of
// the ceiling, and the port it gives us.
function handoff(g, d, x, y) {
  const W = 3.95, H = 2.6;
  box = { top: y, bottom: y + H, left: RACEWAY, right: RACEWAY, view: "wall" };
  el("path", { d: "M" + (WALL_W - 0.35) + " " + (TOP - 0.5) + " V" + (y + 0.6) + " C" + (WALL_W - 0.35) + " " + (y + 1.0) + " " + (x + W + 0.1) + " " + (y + 0.9) + " " + (x + W - 0.05) + " " + (y + 0.9), fill: "none", stroke: "#e8c21a", "stroke-width": 0.09, "stroke-linecap": "round" }, g);
  const n = el("g", { transform: "translate(" + x + " " + y + ")" }, g);
  at0 = { x, y };
  el("rect", { x: 0.1, y: 0.13, width: W, height: H, rx: 0.12, fill: "rgba(0,0,0,0.35)" }, n);
  el("rect", { x: 0, y: 0, width: W, height: H, rx: 0.12, fill: "#26292d", stroke: "#0c0d0e", "stroke-width": 0.04 }, n);
  el("rect", { x: 0.05, y: 0.05, width: W - 0.1, height: 0.15, rx: 0.08, fill: "rgba(255,255,255,0.1)" }, n);
  for (const sx of [0.25, W - 0.25]) screw(n, sx, H / 2);
  text(n, 0.5, 0.5, "ETHERNET HANDOFF", 0.2, { fill: "#e6e6e6", "font-weight": "bold" });
  text(n, 0.5, 0.75, "UPSTREAM PROVIDER", 0.13, { fill: "#a6a6a6" });
  // The fiber's connector, an SC, on the side.
  el("rect", { x: W - 0.25, y: 0.75, width: 0.3, height: 0.3, fill: "#1f4fb5", stroke: "#000", "stroke-width": 0.02 }, n);
  const lights = [["PWR", L.power("uplink")], ["FX", L.power("uplink")], ["LNK", L.link("uplink", "Internet")]];
  lights.forEach(([lab, f], k) => {
    led(n, 0.6 + k * 0.5, 1.2, f, null, 0.06);
    text(n, 0.6 + k * 0.5, 1.45, lab, 0.1, { "text-anchor": "middle", fill: "#cfcfcf" });
  });
  text(n, 2.85, 1.25, "CUSTOMER", 0.12, { "text-anchor": "middle", fill: "#cfcfcf", "font-weight": "bold" });
  jack(n, d, "Internet", 2.85 - SIZES.rj45[0] / 2, 1.38, "rj45", null);
  // Whose it is.
  el("rect", { x: 0.45, y: 1.75, width: 1.7, height: 0.55, fill: "#f4f4ec", stroke: "#888", "stroke-width": 0.015 }, n);
  text(n, 1.3, 1.95, "PROPERTY OF CARRIER", 0.09, { "text-anchor": "middle", fill: "#b01818", "font-weight": "bold" });
  text(n, 1.3, 2.12, "DO NOT UNPLUG", 0.12, { "text-anchor": "middle", fill: "#000", "font-weight": "bold" });
}

// ------------------------------------------------------------ drawing: the whole

function structureOf(s) {
  return JSON.stringify([s.racks, s.devices.map((d) => [d.id, d.model, d.rack, d.u, d.on]), s.cables]);
}

function render() {
  if (!catalogue) return;
  devById = {};
  for (const d of state.devices) devById[d.id] = d;
  linkAt = {};
  for (const l of state.links) {
    linkAt[key(...l.a)] = l;
    if (l.b) linkAt[key(...l.b)] = l;
  }
  cableAt = {};
  for (const c of state.cables) {
    c.ends.forEach((e, i) => { if (e) cableAt[key(...e)] = [c, i]; });
  }
  const s = structureOf(state);
  if (s !== structure || !svg) {
    structure = s;
    draw();
  }
  lights();
  renderSide();
  renderInspector();
}

function layout() {
  racks = [];
  let x = WALL_W + MGR_W + 2, h = 30;
  for (const name of Object.keys(state.racks).sort(natural)) {
    const units = state.racks[name];
    const bottom = TOP + 0.5 + units * UNIT;
    racks.push({ name, units, fx: x, bx: x + VIEW_W + GAP, top: TOP + 0.5, bottom });
    x += 2 * VIEW_W + GAP + RACK_GAP;
    h = Math.max(h, bottom + 2);
  }
  return { w: x, h };
}

function draw() {
  portPos = {};
  leds = [];
  size = layout();
  const view = $("view");
  view.innerHTML = "";
  svg = el("svg", {}, view);
  const defs = el("defs", {}, svg);
  const sheen = el("linearGradient", { id: "sheen", x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  el("stop", { offset: 0, "stop-color": "#fff", "stop-opacity": 0.35 }, sheen);
  el("stop", { offset: 0.35, "stop-color": "#fff", "stop-opacity": 0.05 }, sheen);
  el("stop", { offset: 1, "stop-color": "#000", "stop-opacity": 0.3 }, sheen);
  const root = el("g", { transform: "scale(" + P + ")" }, svg);
  wall(el("g", {}, root));
  for (const r of racks) {
    drawRack(root, r, r.fx, "front");
    drawRack(root, r, r.bx, "back");
  }
  ghost = el("rect", { fill: "rgba(76,141,255,0.25)", stroke: "#4c8dff", "stroke-width": 0.06, rx: 0.1, visibility: "hidden", "pointer-events": "none" }, root);
  ladder(root);
  const cg = el("g", { id: "cables", visibility: $("showcables").checked ? "visible" : "hidden" }, root);
  drawCables(cg);
  if (!camera) {
    fit();
    // rack.html#ID opens on that device.
    // (rack.html#ID/back, its back.)
    const [id, side] = decodeURIComponent(location.hash.slice(1)).split("/");
    if (devById[id]) {
      selection = { kind: "device", id };
      focusDevice(id, 1.6, side === "back");
    }
  } else {
    applyCamera();
  }
  highlight();
}

function drawRack(root, r, x, side) {
  const g = el("g", { transform: "translate(" + x + " 0)" }, root);
  const title = el("rect", { x: 0.3, y: 0.3, width: VIEW_W - 0.6, height: 1.3, fill: "transparent", class: "racktitle" }, g);
  title.dataset.rackname = r.name;
  text(g, VIEW_W / 2, 1.2, "Rack " + r.name + " · " + side, 0.55, { "text-anchor": "middle", "font-weight": "bold", fill: "#c9d1d9" });
  el("rect", { x: 0.3, y: r.top - 0.5, width: VIEW_W - 0.6, height: r.bottom - r.top + 1, rx: 0.15, fill: "#111", stroke: "#000", "stroke-width": 0.05 }, g);
  el("rect", { x: 1, y: r.top, width: 19, height: r.bottom - r.top, fill: "#191919" }, g);
  // The vertical cable managers: finger ducts either side.
  for (const mx of [-MGR_W - 0.2, VIEW_W + 0.2]) {
    el("rect", { x: mx, y: r.top - 0.5, width: MGR_W, height: r.bottom - r.top + 1, rx: 0.08, fill: "#0e0e0e", stroke: "#000", "stroke-width": 0.04 }, g);
    for (let u = 0; u < r.units; u++) {
      const fy = r.top + u * UNIT + 0.35;
      for (const fx of [mx + 0.08, mx + MGR_W - 0.38]) el("rect", { x: fx, y: fy, width: 0.3, height: UNIT - 0.7, rx: 0.06, fill: "#232323", stroke: "#000", "stroke-width": 0.02 }, g);
    }
  }
  for (const px of [0.6, 19.3]) {
    el("rect", { x: px, y: r.top, width: 1.1, height: r.bottom - r.top, fill: "#3a3a3a", stroke: "#000", "stroke-width": 0.02 }, g);
  }
  for (let u = 1; u <= r.units; u++) {
    const y = r.bottom - u * UNIT;
    el("line", { x1: 0.6, y1: y, x2: 1.7, y2: y, stroke: "#222", "stroke-width": 0.02 }, g);
    el("line", { x1: 19.3, y1: y, x2: 20.4, y2: y, stroke: "#222", "stroke-width": 0.02 }, g);
    for (const hy of [0.25, 0.875, 1.5]) {
      el("rect", { x: 1.2, y: y + hy - 0.07, width: 0.14, height: 0.14, fill: "#111" }, g);
      el("rect", { x: 19.66, y: y + hy - 0.07, width: 0.14, height: 0.14, fill: "#111" }, g);
    }
    text(g, side === "front" ? 0.72 : 20.3, y + 1.05, String(u), 0.32, { fill: "#999", "text-anchor": side === "front" ? "start" : "end" });
  }
  for (const d of state.devices) {
    if (d.rack !== r.name) continue;
    const m = catalogue.models[d.model];
    const h = m.units * UNIT;
    const y = r.bottom - (d.u + m.units - 1) * UNIT;
    const dg = el("g", { transform: "translate(1 " + y + ")", class: "device" }, g);
    at0 = { x: x + 1, y };
    box = { top: y, bottom: y + h, left: x - MGR_W / 2 - 0.2, right: x + VIEW_W + MGR_W / 2 + 0.2, view: x };
    dg.dataset.dev = d.id;
    const face = FACES[d.model];
    if (face) face[side](dg, d, h);
    else plain(dg, d, h, side);
    // What grabs the device (under its ports, which take their own clicks).
    const body = el("rect", { x: 0, y: 0, width: 19, height: h, fill: "transparent", class: "body" }, dg);
    body.dataset.dev = d.id;
    dg.insertBefore(body, dg.firstChild.nextSibling);
    const tip = el("title", {}, body);
    tip.textContent = d.id + ": " + m.name;
  }
}

// A plug in port `p` (its portPos), of a cable of `color`, seen from the
// front: plugs go straight in, so what shows is the back of its boot and,
// end on, the strain relief the cable comes out of toward us. Where the
// cable starts (inches).
function plug(g, p, color, c) {
  const pg = el("g", { class: "hit" }, g);
  pg.dataset.cable = c.id;
  const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
  let r;
  if (p.kind === "rj45" || p.kind === "rj11") {
    const bx = p.x - 0.03, by = p.y - 0.03, bw = p.w + 0.06, bh = p.h + 0.06;
    const boot = el("rect", { x: bx, y: by, width: bw, height: bh, rx: 0.07, fill: color, stroke: "#000", "stroke-width": 0.018 }, pg);
    boot.dataset.cable = c.id;
    el("rect", { x: bx, y: by, width: bw, height: bh, rx: 0.07, fill: "url(#sheen)", "pointer-events": "none" }, pg);
    r = Math.min(bw, bh) * 0.36;
    // The relief's taper, ring by ring, darker toward its end.
    el("circle", { cx, cy, r, fill: color, stroke: "rgba(0,0,0,0.45)", "stroke-width": 0.015, "pointer-events": "none" }, pg);
    el("circle", { cx, cy, r: r * 0.75, fill: "none", stroke: "rgba(0,0,0,0.3)", "stroke-width": 0.012, "pointer-events": "none" }, pg);
    el("circle", { cx, cy, r: r * 0.55, fill: "none", stroke: "rgba(0,0,0,0.3)", "stroke-width": 0.012, "pointer-events": "none" }, pg);
  } else {
    // An IEC plug: a black body bigger than the socket, gripped.
    const bx = p.x - 0.06, by = p.y - 0.06, bw = p.w + 0.12, bh = p.h + 0.12;
    const body = el("rect", { x: bx, y: by, width: bw, height: bh, rx: 0.1, fill: "#1b1b1b", stroke: "#000", "stroke-width": 0.02 }, pg);
    body.dataset.cable = c.id;
    el("rect", { x: bx, y: by, width: bw, height: bh, rx: 0.1, fill: "url(#sheen)", "pointer-events": "none" }, pg);
    r = 0.16;
    el("circle", { cx, cy, r, fill: "#232323", stroke: "#000", "stroke-width": 0.02, "pointer-events": "none" }, pg);
    el("circle", { cx, cy, r: r * 0.7, fill: "none", stroke: "#3a3a3a", "stroke-width": 0.015, "pointer-events": "none" }, pg);
  }
  return { x: cx, y: cy };
}

function drawCables(g) {
  // Lower plugs first: what hangs from a higher port lies over them.
  const top = (c) => Math.min(...c.ends.map((e) => (e && portPos[key(...e)] ? portPos[key(...e)].y : Infinity)));
  const cables = state.cables.slice().sort((a, b) => top(b) - top(a));
  runs = [];
  for (const c of cables) drawCable(g, c);
  zipTies(g);
}

// The straight runs of the cables drawn, for strapping.
let runs = [];

// Cables that run together are strapped, every so often, with zip ties:
// wherever two or more of them lie side by side, in a manager, on the
// ladder or under a device.
function zipTies(g) {
  const tg = el("g", { "pointer-events": "none" }, g);
  for (const vertical of [true, false]) {
    // A run: where it is across, and from and to along.
    const list = runs.filter((r) => r.vertical === vertical).sort((a, b) => a.across - b.across);
    const groups = [];
    for (const r of list) {
      const last = groups[groups.length - 1];
      if (last && r.across - last[last.length - 1].across < 0.45) last.push(r);
      else groups.push([r]);
    }
    const every = vertical ? UNIT : 1.5;
    for (const grp of groups) {
      if (grp.length < 2) continue;
      const lo = Math.min(...grp.map((r) => r.from)), hi = Math.max(...grp.map((r) => r.to));
      for (let at = Math.ceil(lo / every) * every + every / 2; at < hi; at += every) {
        // Only what's there, clear of the corners.
        const here = grp.filter((r) => at > r.from + 0.45 && at < r.to - 0.45);
        if (here.length < 2) continue;
        const a = Math.min(...here.map((r) => r.across - r.width / 2)) - 0.04;
        const b = Math.max(...here.map((r) => r.across + r.width / 2)) + 0.04;
        tie(tg, vertical, at, a, b);
      }
    }
  }
}

// A tie across a bundle, from a to b, at `at` along it.
function tie(g, vertical, at, a, b) {
  const t = 0.07, head = 0.16;
  const strap = vertical
    ? { x: a, y: at - t / 2, width: b - a, height: t }
    : { x: at - t / 2, y: a, width: t, height: b - a };
  el("rect", Object.assign({ rx: 0.02, fill: "#141414", stroke: "#000", "stroke-width": 0.012 }, strap), g);
  // Its ridges, catching the light.
  el("rect", Object.assign({}, strap, vertical ? { height: t / 3 } : { width: t / 3 }, { fill: "rgba(255,255,255,0.18)" }), g);
  // The head it locks in, at one end, and the tail cut off past it.
  const hx = vertical ? b : at - head / 2, hy = vertical ? at - head / 2 : b;
  el("rect", { x: hx, y: hy, width: head, height: head, rx: 0.03, fill: "#1c1c1c", stroke: "#000", "stroke-width": 0.015 }, g);
  el("rect", { x: hx + 0.03, y: hy + 0.03, width: head - 0.06, height: 0.04, fill: "rgba(255,255,255,0.15)" }, g);
  if (vertical) el("rect", { x: b + head, y: at - t / 2, width: 0.08, height: t, fill: "#141414" }, g);
  else el("rect", { x: at - t / 2, y: b + head, width: t, height: 0.08, fill: "#141414" }, g);
}

// Overhead, from the wall's raceway across every rack.
function ladder(g) {
  const x0 = RACEWAY - 0.8, x1 = size.w - RACK_GAP + MGR_W + 1;
  for (let x = x0 + 0.4; x < x1; x += 1.0) {
    el("rect", { x, y: LADDER[0], width: 0.14, height: LADDER[1] - LADDER[0] + 0.15, fill: "#5d636b", stroke: "#2a2d31", "stroke-width": 0.015 }, g);
  }
  for (const y of LADDER) {
    el("rect", { x: x0, y, width: x1 - x0, height: 0.15, fill: "#7a8189", stroke: "#2a2d31", "stroke-width": 0.02 }, g);
  }
}

// A path through points, its corners rounded.
function rounded(pts, r) {
  const q = pts.filter((p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) > 0.01);
  let d = "M" + q[0].x + " " + q[0].y;
  for (let i = 1; i < q.length - 1; i++) {
    const a = q[i - 1], b = q[i], c = q[i + 1];
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const k = Math.min(r, l1 / 2, l2 / 2);
    d += " L" + (b.x + (a.x - b.x) * k / l1) + " " + (b.y + (a.y - b.y) * k / l1);
    d += " Q" + b.x + " " + b.y + " " + (b.x + (c.x - b.x) * k / l2) + " " + (b.y + (c.y - b.y) * k / l2);
  }
  const z = q[q.length - 1];
  return d + " L" + z.x + " " + z.y;
}

// How a cable between plugs a and b (ports pa and pb) is dressed: down off
// its port and along under its device to a manager (the wall's raceway),
// then through that to the other end, or up to the ladder and across.
function route(a, pa, b, pb, lane) {
  const offX = ((lane % 6) - 2.5) * 0.22, offY = (lane % 4) * 0.06;
  const run = (p, port) => {
    const bx = port.box;
    return bx.view === "wall" ? bx.bottom + 0.3 + offY : Math.max(bx.bottom - 0.14 - offY, p.y + 0.35);
  };
  const centre = (bx) => (bx.view === "wall" ? RACEWAY : bx.view + VIEW_W / 2);
  const ya = run(a, pa), yb = run(b, pb);
  const ca = centre(pa.box), cb = centre(pb.box);
  const wallX = RACEWAY + offX * 0.35;
  let ma, mb;
  if (pa.box.view === pb.box.view) {
    const left = pa.box.view !== "wall" && (a.x + b.x) / 2 < ca;
    ma = mb = pa.box.view === "wall" ? wallX : (left ? pa.box.left : pa.box.right) + offX;
    return [a, { x: a.x, y: ya }, { x: ma, y: ya }, { x: mb, y: yb }, { x: b.x, y: yb }, b];
  }
  ma = pa.box.view === "wall" ? wallX : (cb > ca ? pa.box.right : pa.box.left) + offX;
  mb = pb.box.view === "wall" ? wallX : (ca > cb ? pb.box.right : pb.box.left) + offX;
  const ly = LADDER[0] + 0.3 + (lane % 8) * 0.14;
  return [a, { x: a.x, y: ya }, { x: ma, y: ya }, { x: ma, y: ly }, { x: mb, y: ly }, { x: mb, y: yb }, { x: b.x, y: yb }, b];
}

function drawCable(g, c) {
  const color = CABLE_COLORS[c.type] || "#888";
  const width = c.type === "power" ? 0.17 : c.type === "rollover" ? 0.1 : 0.11;
  const pa = c.ends[0] && portPos[key(...c.ends[0])], pb = c.ends[1] && portPos[key(...c.ends[1])];
  if (!pa && !pb) return;
  const cg = el("g", { class: "cable" }, g);
  cg.dataset.cable = c.id;
  // The plugs first: the cable comes out of them toward us, and falls
  // over them.
  const plugs = el("g", {}, cg);
  const a = pa && plug(plugs, pa, color, c), b = pb && plug(plugs, pb, color, c);
  let d;
  if (a && b) {
    const pts = route(a, pa, b, pb, state.cables.indexOf(c));
    d = rounded(pts, 0.35);
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1], q = pts[i];
      if (Math.abs(p.x - q.x) < 0.01 && Math.abs(p.y - q.y) > 0.01) {
        runs.push({ vertical: true, across: p.x, from: Math.min(p.y, q.y), to: Math.max(p.y, q.y), width });
      } else if (Math.abs(p.y - q.y) < 0.01 && Math.abs(p.x - q.x) > 0.01) {
        runs.push({ vertical: false, across: p.y, from: Math.min(p.x, q.x), to: Math.max(p.x, q.x), width });
      }
    }
  } else {
    // An end that isn't plugged in hangs, its plug at the bottom.
    const p = a || b;
    d = "M" + p.x + " " + p.y + " C" + p.x + " " + (p.y + 1.4) + " " + (p.x + 0.7) + " " + (p.y + 1.8) + " " + (p.x + 0.8) + " " + (p.y + 2.3);
  }
  el("path", { d, fill: "none", stroke: "rgba(0,0,0,0.55)", "stroke-width": width + 0.05, "stroke-linecap": "round", "pointer-events": "none" }, cg);
  const path = el("path", { d, fill: "none", stroke: color, "stroke-width": width, "stroke-linecap": "round", "pointer-events": "none" }, cg);
  path.dataset.cable = c.id;
  el("path", { d, fill: "none", stroke: "rgba(255,255,255,0.18)", "stroke-width": width * 0.3, "stroke-linecap": "round", transform: "translate(-0.02 -0.02)", "pointer-events": "none" }, cg);
  const hit = el("path", { d, fill: "none", stroke: "transparent", "stroke-width": 0.4, class: "hit" }, cg);
  hit.dataset.cable = c.id;
  const tip = el("title", {}, hit);
  tip.textContent = cableText(c);
  if (!(a && b)) {
    const p = a || b;
    const loose = el("rect", { x: p.x + 0.64, y: p.y + 2.25, width: 0.32, height: 0.48, rx: 0.05, fill: c.type === "power" ? "#1b1b1b" : color, stroke: "#000", "stroke-width": 0.018, class: "hit" }, cg);
    loose.dataset.cable = c.id;
  }
}

// ------------------------------------------------------------ telling

function linkText(l) {
  if (!l) return "nothing's plugged in";
  if (!l.up) return "down: " + l.why;
  if (l.speed) {
    const [a, b] = l.duplex;
    return "up, " + l.speed + " Mb/s, " + (a === b ? a + " duplex" : "duplex mismatch (" + a + ", " + b + ")");
  }
  return "up";
}

function endText(e) {
  return e ? e[0] + " " + e[1] : "(not plugged in)";
}

function cableText(c) {
  const l = (c.ends[0] && linkAt[key(...c.ends[0])]) || (c.ends[1] && linkAt[key(...c.ends[1])]);
  return c.id + ", " + catalogue.cables[c.type].name + ": " + endText(c.ends[0]) + " - " + endText(c.ends[1]) +
    (l ? "\n" + linkText(l) : "");
}

function stateText(d) {
  if (d.state === "booting") return "booting (" + Math.round((d.boot || 0) * 100) + "%)";
  if (d.state === "passive") return "passive (needs no power)";
  return d.state;
}


// ------------------------------------------------------------ the camera

// The viewBox from the camera: `scale` screen pixels to a drawing pixel,
// (cx, cy) the drawing's point at the stage's centre.
function applyCamera() {
  if (!svg) return;
  const v = $("view");
  const w = v.clientWidth / camera.scale, h = v.clientHeight / camera.scale;
  svg.setAttribute("viewBox", (camera.cx - w / 2) + " " + (camera.cy - h / 2) + " " + w + " " + h);
  $("zoomlevel").textContent = Math.round(camera.scale * 100) + "%";
}

function fit() {
  const v = $("view");
  const W = size.w * P, H = size.h * P;
  const scale = Math.min(v.clientWidth / W, v.clientHeight / H) * 0.96 || 0.5;
  camera = { scale: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, scale)), cx: W / 2, cy: H / 2 };
  applyCamera();
}

// Zooms by `f` about the stage's point (sx, sy) (client pixels).
function zoomBy(f, sx, sy) {
  const v = $("view").getBoundingClientRect();
  if (sx === undefined) { sx = v.left + v.width / 2; sy = v.top + v.height / 2; }
  const s = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, camera.scale * f));
  const dx = sx - (v.left + v.width / 2), dy = sy - (v.top + v.height / 2);
  // Keep what's under the point there.
  const px = camera.cx + dx / camera.scale, py = camera.cy + dy / camera.scale;
  camera = { scale: s, cx: px - dx / s, cy: py - dy / s };
  applyCamera();
}

function lookAt(x, y, scale) {
  camera = { scale: scale ? Math.max(camera.scale, scale) : camera.scale, cx: x, cy: y };
  applyCamera();
}

function focusDevice(id, zoom, back) {
  const d = devById[id];
  if (!d) return;
  if (!d.rack) {
    // Where it is on the wall: the demarc's NID and smart jacks, or the
    // handoff.
    const at = id === "uplink" ? [10.4, 16] : [WALL_W / 2 - 1, 12.5];
    lookAt(at[0] * P, at[1] * P, zoom || 0.9);
    return;
  }
  const r = racks.find((x) => x.name === d.rack);
  const m = catalogue.models[d.model];
  const y = r.bottom - (d.u + m.units / 2 - 1) * UNIT;
  lookAt((r.fx + VIEW_W + GAP / 2) * P, y * P, zoom || 0.7);
  if (zoom) {
    // Close enough to see it: its front.
    lookAt(((back ? r.bx : r.fx) + VIEW_W / 2) * P, y * P, zoom);
  }
}

$("zoomin").onclick = () => zoomBy(1.25);
$("zoomout").onclick = () => zoomBy(0.8);
$("fit").onclick = fit;
$("showcables").onchange = () => {
  const g = svg && svg.querySelector("#cables");
  if (g) g.setAttribute("visibility", $("showcables").checked ? "visible" : "hidden");
};
window.addEventListener("resize", applyCamera);
$("view").addEventListener("wheel", (e) => {
  if (!camera) return;
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  zoomBy(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY);
}, { passive: false });

// ------------------------------------------------------------ lights' flicker

setInterval(() => {
  for (const l of leds) {
    if (l.flick) l.el.setAttribute("fill", Math.random() < 0.55 ? l.color : DARK);
  }
}, 90);

function lights() {
  for (const l of leds) {
    let r;
    try { r = l.f(); } catch (_) { r = [DARK, false]; }
    l.color = r[0];
    l.flick = r[1];
    if (!l.flick) l.el.setAttribute("fill", l.color);
  }
}

// ------------------------------------------------------------ the inspector

function badge(s) {
  const cls = { up: "up", booting: "booting", off: "off", passive: "" }[s] || "";
  return "<span class=\"badge " + cls + "\">" + esc(s) + "</span>";
}

function linkOf(c) {
  return (c.ends[0] && linkAt[key(...c.ends[0])]) || (c.ends[1] && linkAt[key(...c.ends[1])]);
}

function renderInspector() {
  const box = $("inspector");
  let html = "<div class=\"empty\"><h2>Nothing selected</h2><p>Click a device, a port or a cable to see what it's doing. " +
    "Drag the background to pan; scroll or pinch to zoom.</p>";
  const s = selection;
  if (state && catalogue) {
    const loose = state.cables.filter((c) => !c.ends[0] && !c.ends[1]);
    if (loose.length) {
      html += "<h2>Loose cables</h2><ul class=\"list\">" + loose.map((c) => "<li data-cable=\"" + esc(c.id) + "\"><span class=\"dot\" style=\"background:" +
        CABLE_COLORS[c.type] + "\"></span>" + esc(c.id) + "<small>" + esc(catalogue.cables[c.type].name) + "</small></li>").join("") + "</ul>";
    }
  }
  html += "</div>";
  if (s && state && s.kind === "device" && devById[s.id]) html = deviceHTML(devById[s.id]);
  else if (s && state && s.kind === "cable" && state.cables.some((c) => c.id === s.id)) html = cableHTML(state.cables.find((c) => c.id === s.id));
  else if (s && state && s.kind === "port") html = portHTML(s);
  else if (s && state && s.kind === "rack" && s.name in state.racks) html = rackHTML(s.name);
  setHTML(box, html);
}

function deviceHTML(d) {
  const m = catalogue.models[d.model];
  let h = "<div class=\"inspect\"><header><h3>" + esc(d.id) + "</h3>" + badge(d.state) + "</header><p class=\"model\">" + esc(m.name) + "</p><dl class=\"kv\">";
  h += "<dt>Where</dt><dd>" + (m.fixed ? "On the wall" : "Rack " + esc(d.rack) + ", U" + d.u + (m.units > 1 ? "–" + (d.u + m.units - 1) : "")) + "</dd>";
  if (m.switch) h += "<dt>Switch</dt><dd>" + (d.on ? "on" : "off") + "</dd>";
  if (d.state === "booting") h += "<dt>Booting</dt><dd>" + Math.round((d.boot || 0) * 100) + "%<div class=\"bar\"><i style=\"width:" + Math.round((d.boot || 0) * 100) + "%\"></i></div></dd>";
  if (state.modems[d.id]) {
    const s = state.modems[d.id];
    h += "<dt>Modems</dt><dd>" + (s.match(/C/g) || []).length + " connected, " + (s.match(/R/g) || []).length + " answering, of " + s.length + "</dd>";
  }
  h += "</dl>";
  if (user && !m.fixed) {
    h += "<div class=\"actions\">";
    if (m.switch) h += "<button data-do=\"power\">" + (d.on ? "Switch off" : "Switch on") + "</button>";
    h += "<button class=\"danger\" data-do=\"remove\">Remove</button></div><p class=\"hint\">Drag it in the drawing to move it.</p>";
  }
  h += "<h2>Ports</h2><table class=\"ports\">";
  for (const p of m.ports) {
    const k = key(d.id, p.name), c = cableAt[k];
    let st = "<span class=\"muted\">empty</span>";
    if (c && (p.family === "power" || p.family === "pass")) {
      st = esc(c[0].id) + " <span class=\"muted\">" + esc(catalogue.cables[c[0].type].name) + "</span>";
    } else if (c) {
      const l = linkAt[k];
      st = "<span class=\"" + (l && l.up ? "good" : "bad") + "\">" + esc(l && l.up ? linkText(l) : "down") + "</span> <span class=\"muted\">" + esc(c[0].id) + "</span>" +
        (l && !l.up ? "<div class=\"why\">" + esc(l.why) + "</div>" : "");
    }
    h += "<tr data-port=\"" + esc(p.name) + "\"><td>" + esc(p.name) + "</td><td>" + st + "</td></tr>";
  }
  return h + "</table></div>";
}

function cableHTML(c) {
  const l = linkOf(c);
  let h = "<div class=\"inspect\"><header><h3>" + esc(c.id) + "</h3>" + (c.type === "power" ? "" : badge(l && l.up ? "up" : "down")) + "</header>" +
    "<p class=\"model\">" + esc(catalogue.cables[c.type].name) + "</p><dl class=\"kv\">" +
    "<dt>End 1</dt><dd>" + esc(endText(c.ends[0])) + "</dd><dt>End 2</dt><dd>" + esc(endText(c.ends[1])) + "</dd>";
  if (c.type !== "power") h += "<dt>Link</dt><dd>" + esc(l ? linkText(l) : "none") + "</dd>";
  h += "</dl>";
  if (user) {
    h += "<div class=\"actions\">";
    for (const i of [0, 1]) {
      h += c.ends[i] ? "<button data-do=\"unplug\" data-end=\"" + i + "\">Unplug end " + (i + 1) + "</button>"
        : "<button data-do=\"plug\" data-end=\"" + i + "\">Plug end " + (i + 1) + " in…</button>";
    }
    h += "<button class=\"danger\" data-do=\"discard\">Throw away</button></div>";
  }
  return h + "</div>";
}

function portHTML(s) {
  return "<div class=\"inspect\"><header><h3>" + esc(s.dev + " " + s.port) + "</h3></header><p class=\"model\">Nothing's plugged in.</p>" +
    (user ? "<p class=\"hint\">Pick a cable on the left, then click this port and the other end's.</p>" : "") + "</div>";
}

function rackHTML(name) {
  const n = state.devices.filter((d) => d.rack === name).length;
  let h = "<div class=\"inspect\"><header><h3>Rack " + esc(name) + "</h3></header><p class=\"model\">" + state.racks[name] + "U, " + n + " device" + (n === 1 ? "" : "s") + "</p>";
  if (user) h += "<div class=\"actions\"><button class=\"danger\" data-do=\"removerack\"" + (n ? " disabled title=\"Take its devices out first\"" : "") + ">Remove rack</button></div>";
  return h + "</div>";
}

$("inspector").addEventListener("click", async (e) => {
  const li = e.target.closest("li[data-cable]");
  if (li) {
    select({ kind: "cable", id: li.dataset.cable });
    return;
  }
  const s = selection;
  const tr = e.target.closest("tr[data-port]");
  if (tr && s && s.kind === "device") {
    const c = cableAt[key(s.id, tr.dataset.port)];
    select(c ? { kind: "cable", id: c[0].id } : { kind: "port", dev: s.id, port: tr.dataset.port });
    return;
  }
  const b = e.target.closest("button[data-do]");
  if (!b || !s) return;
  const what = b.dataset.do;
  if (s.kind === "device") {
    const d = devById[s.id];
    if (what === "power") ask(["power", d.id, d.on ? "off" : "on"]);
    if (what === "remove") removeDevice(d.id);
  } else if (s.kind === "cable") {
    const end = parseInt(b.dataset.end, 10);
    if (what === "unplug") ask(["unplug", s.id, String(end + 1)]);
    if (what === "plug") setMode({ kind: "plug", cable: s.id, end });
    if (what === "discard") discardCable(s.id);
  } else if (s.kind === "rack" && what === "removerack") {
    if (await dialog("Remove rack " + s.name + "?", "It's empty; it goes.", { ok: "Remove", danger: true })) {
      ask(["remove-rack", s.name], (m) => { if (m.ok) select(null); });
    }
  }
});

async function removeDevice(id) {
  if (await dialog("Remove " + id + "?", "It comes out of the rack, and its configuration with it. Unplug its cables first.", { ok: "Remove", danger: true })) {
    ask(["remove", id], (m) => { if (m.ok) select(null); });
  }
}

async function discardCable(id) {
  if (await dialog("Throw away " + id + "?", "Both ends are unplugged, and it's gone.", { ok: "Throw away", danger: true })) {
    ask(["discard", id], (m) => { if (m.ok) select(null); });
  }
}

// ------------------------------------------------------------ pointing

function point(e) {
  const p = svg.createSVGPoint();
  p.x = e.clientX;
  p.y = e.clientY;
  const q = p.matrixTransform(svg.getScreenCTM().inverse());
  return { x: q.x / P, y: q.y / P };
}

// The rack and unit for a device of `units` whose top is at a point:
// {rack, u, x0} or null.
function slotAt(pt, units) {
  for (const r of racks) {
    for (const x0 of [r.fx, r.bx]) {
      if (pt.x < x0 + 1 || pt.x > x0 + 20 || pt.y < r.top || pt.y > r.bottom) continue;
      const top = r.units - Math.floor((pt.y - r.top) / UNIT);
      const u = Math.max(1, Math.min(top - units + 1, r.units - units + 1));
      return { rack: r, u, x0 };
    }
  }
  return null;
}

function showGhost(slot, units) {
  if (!slot) {
    ghost.setAttribute("visibility", "hidden");
    return;
  }
  const r = slot.rack;
  ghost.setAttribute("x", slot.x0 + 1);
  ghost.setAttribute("y", r.bottom - (slot.u + units - 1) * UNIT);
  ghost.setAttribute("width", 19);
  ghost.setAttribute("height", units * UNIT);
  ghost.setAttribute("visibility", "visible");
}

const view = $("view");
const pointers = new Map();
let gesture = null; // {kind: "pan"|"move"|"pinch", ...}
let suppressClick = false;

view.addEventListener("pointerdown", (e) => {
  if (!svg || e.button > 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  view.setPointerCapture(e.pointerId);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { kind: "pinch", dist: Math.hypot(a.x - b.x, a.y - b.y) };
    return;
  }
  const t = e.target;
  suppressClick = false;
  if (user && mode.kind === "select" && t.classList && t.classList.contains("body")) {
    const d = devById[t.dataset.dev];
    gesture = { kind: "move", id: d.id, units: catalogue.models[d.model].units, sx: e.clientX, sy: e.clientY, moved: false, slot: null };
  } else {
    gesture = { kind: "pan", sx: e.clientX, sy: e.clientY, cx: camera.cx, cy: camera.cy, moved: false };
  }
});

view.addEventListener("pointermove", (e) => {
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const g = gesture;
  if (!g) {
    if (mode.kind === "rack" && svg) {
      const units = catalogue.models[mode.model].units;
      showGhost(slotAt(point(e), units), units);
    }
    return;
  }
  if (g.kind === "pinch" && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    zoomBy(dist / g.dist, (a.x + b.x) / 2, (a.y + b.y) / 2);
    g.dist = dist;
    return;
  }
  const far = Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > 4;
  if (!g.moved && !far) return;
  g.moved = true;
  if (g.kind === "pan") {
    view.classList.add("panning");
    camera.cx = g.cx - (e.clientX - g.sx) / camera.scale;
    camera.cy = g.cy - (e.clientY - g.sy) / camera.scale;
    applyCamera();
  } else if (g.kind === "move") {
    g.slot = slotAt(point(e), g.units);
    showGhost(g.slot, g.units);
  }
});

function endGesture(e) {
  pointers.delete(e.pointerId);
  const g = gesture;
  if (!g) return;
  if (g.kind === "pinch") {
    if (pointers.size < 2) gesture = null;
    suppressClick = true;
    return;
  }
  gesture = null;
  view.classList.remove("panning");
  if (g.moved) suppressClick = true;
  if (g.kind === "move" && g.moved) {
    ghost.setAttribute("visibility", "hidden");
    const d = devById[g.id];
    if (g.slot && (g.slot.rack.name !== d.rack || g.slot.u !== d.u)) ask(["move", g.id, g.slot.rack.name, String(g.slot.u)]);
  }
}
view.addEventListener("pointerup", endGesture);
view.addEventListener("pointercancel", endGesture);

// Dragged in from the catalogue.
view.addEventListener("dragover", (e) => {
  if (!dragModel || !svg) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  const units = catalogue.models[dragModel].units;
  showGhost(slotAt(point(e), units), units);
});
view.addEventListener("dragleave", () => { if (ghost) ghost.setAttribute("visibility", "hidden"); });
view.addEventListener("drop", (e) => {
  if (!dragModel) return;
  e.preventDefault();
  const k = dragModel;
  const slot = slotAt(point(e), catalogue.models[k].units);
  ghost.setAttribute("visibility", "hidden");
  if (slot) ask(["add", k, slot.rack.name, String(slot.u)]);
  else toast("Drop it in a rack.", "bad");
});

view.addEventListener("click", (e) => {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (!svg) return;
  const t = e.target;
  if (mode.kind === "rack") {
    const slot = slotAt(point(e), catalogue.models[mode.model].units);
    if (slot) ask(["add", mode.model, slot.rack.name, String(slot.u)]);
    return;
  }
  if (t.dataset && t.dataset.port) {
    clickPort([t.dataset.dev, t.dataset.port]);
    return;
  }
  if (t.dataset && t.dataset.cable) return select({ kind: "cable", id: t.dataset.cable });
  if (t.dataset && t.dataset.rackname) return select({ kind: "rack", name: t.dataset.rackname });
  const g = t.closest && t.closest("[data-dev]");
  if (g) return select({ kind: "device", id: g.dataset.dev });
  select(null);
});

function clickPort(end) {
  const spec = end[0] + ":" + end[1];
  if (mode.kind === "cable") {
    if (!firstEnd) {
      firstEnd = end;
      modeText("Running a " + catalogue.cables[mode.type].name + " from " + end[0] + " " + end[1] + ": now click the other end's port.");
    } else {
      const a = firstEnd[0] + ":" + firstEnd[1];
      const type = mode.type;
      firstEnd = null;
      ask(["connect", type, a, spec], () => setMode({ kind: "cable", type }));
    }
    return;
  }
  if (mode.kind === "plug") {
    const m = mode;
    ask(["plug", m.cable, String(m.end + 1), spec], (r) => { if (r.ok) setMode({ kind: "select" }); });
    return;
  }
  const c = cableAt[key(...end)];
  select(c ? { kind: "cable", id: c[0].id } : { kind: "port", dev: end[0], port: end[1] });
}

function select(s) {
  selection = s;
  highlight();
  renderSide();
  renderInspector();
  if (s && window.matchMedia("(max-width: 900px)").matches) document.body.classList.add("panels");
}

function highlight() {
  if (!svg) return;
  for (const e of svg.querySelectorAll(".selected")) e.classList.remove("selected");
  const s = selection;
  if (!s) return;
  if (s.kind === "cable") {
    for (const e of svg.querySelectorAll("path[data-cable]")) {
      if (e.dataset.cable === s.id && !e.classList.contains("hit")) e.classList.add("selected");
    }
  } else if (s.kind === "device") {
    for (const e of svg.querySelectorAll("rect.body")) if (e.dataset.dev === s.id) e.classList.add("selected");
  } else if (s.kind === "port") {
    const p = portPos[key(s.dev, s.port)];
    if (p) p.el.classList.add("selected");
  }
}

document.addEventListener("keydown", (e) => {
  if (e.target.closest && e.target.closest("input, dialog")) return;
  if (e.key === "Escape") {
    setMode({ kind: "select" });
    select(null);
  } else if ((e.key === "Delete" || e.key === "Backspace") && user && selection) {
    if (selection.kind === "device" && !catalogue.models[devById[selection.id].model].fixed) removeDevice(selection.id);
    if (selection.kind === "cable") discardCable(selection.id);
  } else if (e.key === "+" || e.key === "=") zoomBy(1.25);
  else if (e.key === "-") zoomBy(0.8);
  else if (e.key === "0") fit();
});

connect();
