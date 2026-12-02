// The scripted session `make test` boots into (QEMU passes -fw_cfg
// opt/jsos/script): it uses the desktop through the same input path as the
// keyboard and mouse, finding things by testID, on the virtual clock, and
// logs what it sees, so the serial output shows the shell works.
import { allDevices, root } from "@/hw/device";
import { allDisks } from "@/block/disk";
import { setTimeout } from "@/globals";
import { keyInfo } from "@/input";
import {
  dispatchKey,
  dispatchPointer,
  findByTestId,
  textByTestId,
} from "@/react-fb";
import { APPS } from "./apps";
import { log } from "./log";
import { blockerOf, isShown, wmReducer } from "./wm";
import { defaultMixer, systemSession } from "@/aud/mixer";
import type { WMAction, WMState } from "./wm";

const APP_IDS = APPS.map((a) => a.id);

type Step = () => void;

let pointer = { x: 0, y: 0 };

/** The scratch disk's partition (make test's disk with the serial JSOS-SCRATCH): sdb1, or nvme0n1p1 on x86-64. */
function scratch(): string {
  return (
    allDisks().find((d) => d.parent !== null && d.serial === "JSOS-SCRATCH")
      ?.name ?? "sdb1"
  );
}

function center(id: string): { x: number; y: number } | null {
  const r = findByTestId(id);
  if (r === null) {
    log("script", `can't find ${id}`);
    return null;
  }
  return { x: r.x + Math.floor(r.w / 2), y: r.y + Math.floor(r.h / 2) };
}

function moveTo(x: number, y: number, buttons = 0): void {
  pointer = { x, y };
  dispatchPointer(x, y, buttons);
}

function click(id: string, button = 1): void {
  const c = center(id);
  if (c === null) return;
  moveTo(c.x, c.y);
  dispatchPointer(c.x, c.y, button);
  dispatchPointer(c.x, c.y, 0);
}

/** Clicks (x, y) from the top left of `id`. */
function clickAt(id: string, x: number, y: number, button = 1): void {
  const r = findByTestId(id);
  if (r === null) return void log("script", `can't find ${id}`);
  moveTo(r.x + x, r.y + y);
  dispatchPointer(r.x + x, r.y + y, button);
  dispatchPointer(r.x + x, r.y + y, 0);
}

function doubleClick(id: string): void {
  click(id);
  click(id);
}

/** Presses on `id`, moves by (dx, dy) in steps, releases. */
function drag(id: string, dx: number, dy: number): void {
  const c = center(id);
  if (c === null) return;
  moveTo(c.x, c.y);
  dispatchPointer(c.x, c.y, 1);
  for (let i = 1; i <= 4; i++)
    moveTo(c.x + Math.round((dx * i) / 4), c.y + Math.round((dy * i) / 4), 1);
  dispatchPointer(pointer.x, pointer.y, 0);
}

// What US-layout key types each character (with Shift for the second of each pair).
const KEYS: Record<string, [string, boolean]> = {
  " ": ["Space", false],
  "\n": ["Enter", false],
};
const PAIRS: [string, string, string][] = [
  ["Digit1", "1", "!"],
  ["Digit2", "2", "@"],
  ["Digit3", "3", "#"],
  ["Digit4", "4", "$"],
  ["Digit5", "5", "%"],
  ["Digit6", "6", "^"],
  ["Digit7", "7", "&"],
  ["Digit8", "8", "*"],
  ["Digit9", "9", "("],
  ["Digit0", "0", ")"],
  ["Minus", "-", "_"],
  ["Equal", "=", "+"],
  ["Comma", ",", "<"],
  ["Period", ".", ">"],
  ["Slash", "/", "?"],
  ["Semicolon", ";", ":"],
  ["Quote", "'", '"'],
  ["Backquote", "`", "~"],
];
for (const [code, plain, shifted] of PAIRS) {
  KEYS[plain] = [code, false];
  KEYS[shifted] = [code, true];
}
for (const c of "abcdefghijklmnopqrstuvwxyz") {
  KEYS[c] = ["Key" + c.toUpperCase(), false];
  KEYS[c.toUpperCase()] = ["Key" + c.toUpperCase(), true];
}

function key(code: string): void {
  dispatchKey(true, keyInfo(code, true));
  dispatchKey(false, keyInfo(code, false));
}

/** A key with another held. */
function chord(held: string, code: string): void {
  dispatchKey(true, keyInfo(held, true));
  key(code);
  dispatchKey(false, keyInfo(held, false));
}
const ctrl = (code: string): void => chord("ControlLeft", code);
const meta = (code: string): void => chord("MetaLeft", code);

function type(text: string): void {
  for (const ch of text) {
    const k = KEYS[ch];
    if (k === undefined) continue;
    if (k[1]) dispatchKey(true, keyInfo("ShiftLeft", true));
    key(k[0]);
    if (k[1]) dispatchKey(false, keyInfo("ShiftLeft", false));
  }
}

/** Brings an app's window to the front with its taskbar button (which minimizes it if it already was). */
function raise(app: string): Step[] {
  return [
    () => click(`task-${app}`),
    () => {
      if (findByTestId(`win-${app}`) === null) click(`task-${app}`);
    },
  ];
}

function closeAll(apps: string[]): Step[] {
  const steps: Step[] = [];
  for (const a of apps) steps.push(...raise(a), () => click(`win-${a}-close`));
  return steps;
}

/** Opens an app from the start menu (in the classic look, through Programs). */
function fromMenu(app: string): Step[] {
  return [
    () => click("start"),
    () => {
      if (findByTestId("menu-programs") !== null) click("menu-programs");
    },
    () => click(`menu-${app}`),
  ];
}

function where(id: string): string {
  const r = findByTestId(id);
  return r === null ? "not on screen" : `${r.w}x${r.h} at ${r.x},${r.y}`;
}

const LOOK_PASS = [
  "monitor",
  "devices",
  "packages",
  "fonts",
  "about",
  "minesweeper",
  "chess",
];

/** Every app in a look, so verify checks their layout in it. */
function lookPass(look: string): Step[] {
  return [
    ...([] as Step[]).concat(...LOOK_PASS.map(fromMenu)),
    () =>
      log(
        "script",
        `${look} look: ${LOOK_PASS.filter((a) => findByTestId(`win-${a}`) !== null).length} more windows`,
      ),
    ...closeAll(LOOK_PASS),
  ];
}

// Async functions in the kernel itself, built the way the kernel is (LLVM
// coroutines through llvm-split and ThinLTO): an await on a timer, a
// rejection caught after resuming, an await in finally.
async function asyncSelfTest(): Promise<string> {
  const steps: string[] = [];
  const timer = (v: string) =>
    new Promise<string>((resolve) => setTimeout(() => resolve(v), 10));
  try {
    steps.push(await timer("timer"));
    await Promise.reject(new Error("rejection"));
    steps.push("not reached");
  } catch (e) {
    steps.push(`caught ${(e as Error).message}`);
  } finally {
    steps.push(await Promise.resolve("finally"));
  }
  return steps.join(", ");
}

// The window manager's rules for owned windows, on its reducer: a modal
// dialog takes the focus and keeps it from its owner, is raised with it,
// hides with it and closes with it; a popup stays on top without the focus.
function wmSelfTest(): string {
  let s: WMState = {
    wins: [],
    focus: null,
    nextId: 1,
    area: { w: 1024, h: 700 },
    flash: null,
  };
  const out: string[] = [];
  const go = (a: WMAction) => (s = wmReducer(s, a));
  const order = () => s.wins.map((w) => w.id).join(",");
  const open = (app: string) =>
    go({ type: "open", app, title: app, w: 300, h: 200, single: false });
  open("a"); // 1
  go({
    type: "open-owned",
    owner: 1,
    kind: "dialog",
    modal: true,
    key: 1,
    title: "d",
    x: 50,
    y: 50,
    w: 200,
    h: 100,
  }); // 2
  out.push(`dialog focused ${s.focus}, blocks 1: ${blockerOf(s.wins, 1)}`);
  open("b"); // 3
  go({ type: "focus", id: 1 });
  out.push(`focus 1 -> ${s.focus}, order ${order()}`);
  go({
    type: "open-owned",
    owner: 1,
    kind: "popup",
    modal: false,
    key: 2,
    title: "",
    x: 2000,
    y: 10,
    w: 100,
    h: 80,
  }); // 4
  go({ type: "focus", id: 3 });
  out.push(
    `popup at x ${s.wins.find((w) => w.id === 4)?.x}, order ${order()}, focus ${s.focus}`,
  );
  go({ type: "minimize", id: 2 });
  out.push(
    `minimized: shown ${s.wins
      .filter((w) => isShown(s.wins, w))
      .map((w) => w.id)
      .join(",")}, focus ${s.focus}`,
  );
  go({ type: "flash", id: 2 });
  go({ type: "close", id: 1 });
  out.push(
    `closed 1: left ${order()}, flash ${s.flash === null ? "none" : s.flash.id}`,
  );
  return out.join("; ");
}

const STEPS: Step[] = [
  () =>
    log(
      "script",
      `desktop up, ${findByTestId("desktop") === null ? "no" : "a"} desktop`,
    ),
  () => log("script", `wm: ${wmSelfTest()}`),
  () => void asyncSelfTest().then((r) => log("script", `async: ${r}`)),
  // A terminal from its desktop icon, and some commands.
  () => doubleClick("icon-terminal"),
  () => type("echo hello from React in ring 0\n"),
  () => type("calc 2^10 + sqrt(16) * 3\n"),
  () => type("ls /etc\n"),
  () => type("cat /etc/os-release\n"),
  () => type("fib 20\n"),
  () => type("nope\n"),
  // The calculator from the start menu, by mouse and by keyboard.
  ...fromMenu("calculator"),
  () => ["7", "×", "6", "="].forEach((k) => click(`calc-${k}`)),
  () => log("script", `calculator shows ${textByTestId("calc-display")}`),
  () => type("1.5*4="),
  () => log("script", `calculator shows ${textByTestId("calc-display")}`),
  // Notes: typing, moving the caret, editing.
  ...fromMenu("notes"),
  () => type("\nHello from the kernel!\n"),
  () => key("ArrowUp"),
  () => key("End"),
  () => type(" :)"),
  () => log("script", `notes: ${textByTestId("notes-3")}`),
  // Notepad's Edit menu, its clipboard and undo, and Find.
  () => click("notepad-menu-edit"),
  () =>
    log(
      "script",
      `notepad's edit menu: a window ${where("notepad-menu-edit-popup")}`,
    ),
  // Sliding along the menu bar opens each menu under its own name.
  () => {
    const c = center("notepad-menu-file");
    if (c !== null) moveTo(c.x, c.y);
  },
  () =>
    log(
      "script",
      `slid to notepad's file menu: a window ${where("notepad-menu-file-popup")}, under its name at ${where("notepad-menu-file")}`,
    ),
  () => {
    const c = center("notepad-menu-edit");
    if (c !== null) moveTo(c.x, c.y);
  },
  () => click("notepad-selectall"),
  () => ctrl("KeyX"),
  () => log("script", `notepad after cut: "${textByTestId("notes-3")}"`),
  () => ctrl("KeyV"),
  () => ctrl("KeyV"),
  () => ctrl("KeyZ"),
  () =>
    log(
      "script",
      `notepad after paste, paste, undo: ${textByTestId("notes-3")}`,
    ),
  () => ctrl("Home"),
  () => click("notepad-menu-search"),
  () => click("notepad-find"),
  // One key a step: the field updates between them.
  ...[..."kernel"].map((c) => () => type(c)),
  () => click("notepad-findnext"),
  () => key("Escape"),
  () => type("OS"),
  () => log("script", `notepad after find: ${textByTestId("notes-3")}`),
  // About Notepad: a modal dialog in a window of its own over Notepad, which
  // it greys out; a press on Notepad dings and flashes it; Enter closes it.
  () => click("notepad-menu-help"),
  () => click("notepad-about-item"),
  () =>
    log(
      "script",
      `about notepad: window ${where("notepad-about")}, notepad ${findByTestId("win-notes-veil") === null ? "not " : ""}greyed, says ${textByTestId("notepad-about")}`,
    ),
  () => clickAt("win-notes", 6, 40),
  () => key("Enter"),
  () =>
    log(
      "script",
      `about closed: ${findByTestId("notepad-about") === null}, notepad ${findByTestId("win-notes-veil") === null ? "not " : ""}greyed`,
    ),
  // Moving, minimizing, maximizing.
  () => log("script", `terminal window ${where("win-terminal")}`),
  () => drag("win-terminal-title", 120, 60),
  () => log("script", `dragged: terminal window ${where("win-terminal")}`),
  () => click("win-calculator-min"),
  () =>
    log("script", `minimized: calculator window ${where("win-calculator")}`),
  () => click("task-calculator"),
  () => log("script", `restored: calculator window ${where("win-calculator")}`),
  () => log("script", `calculator still shows ${textByTestId("calc-display")}`),
  () => click("win-terminal-max"),
  () => log("script", `maximized: terminal window ${where("win-terminal")}`),
  () => doubleClick("win-terminal-title"),
  () => log("script", `restored: terminal window ${where("win-terminal")}`),
  // To the screen's left edge, and away from there again; the other half by Meta and an arrow key.
  () => drag("win-terminal-title", -580, 100),
  () =>
    log("script", `at the left edge: terminal window ${where("win-terminal")}`),
  () => drag("win-terminal-title", 260, 100),
  () => log("script", `dragged away: terminal window ${where("win-terminal")}`),
  () => meta("ArrowRight"),
  () =>
    log("script", `Meta and right: terminal window ${where("win-terminal")}`),
  () => meta("ArrowLeft"),
  () => log("script", `and left: terminal window ${where("win-terminal")}`),
  ...raise("notes"),
  () => drag("win-notes-grip", 60, 40),
  () => log("script", `resized: notes window ${where("win-notes")}`),
  // Apps opened from the terminal (raising a window gives its app the
  // keyboard); settings change the theme.
  ...raise("terminal"),
  () => type("open settings\n"),
  () => click("accent-1"),
  () => click("wallpaper-Ocean"),
  // The other looks and back (each starts from its own theme).
  () => click("look-original"),
  () =>
    log("script", `original look: terminal window ${where("win-terminal")}`),
  ...lookPass("original"),
  ...raise("settings"),
  () => click("look-modern"),
  () => log("script", `modern look: terminal window ${where("win-terminal")}`),
  // Windows 11's frame maximized (no border, a shorter title bar) and back.
  ...raise("terminal"),
  () => click("win-terminal-max"),
  () =>
    log(
      "script",
      `modern look: maximized terminal window ${where("win-terminal")}, title bar ${where("win-terminal-title")}`,
    ),
  () => click("win-terminal-max"),
  () =>
    log(
      "script",
      `modern look: restored terminal window ${where("win-terminal")}, title bar ${where("win-terminal-title")}`,
    ),
  ...lookPass("modern"),
  ...raise("settings"),
  () => click("look-classic"),
  () => click("wallpaper-Ocean"),
  ...raise("terminal"),
  () => type("open minesweeper\n"),
  // The middle square, then a right click on the top left one (squares are 16 pixels, from 12,55).
  () => clickAt("mines-field", 12 + 4 * 16 + 8, 55 + 4 * 16 + 8),
  () => clickAt("mines-field", 12 + 8, 55 + 8, 2),
  () => log("script", `minesweeper: window ${where("win-minesweeper")}`),
  // Its menus and dialogs are windows of their own, bigger than its own.
  () => click("mines-menu-game"),
  () =>
    log(
      "script",
      `minesweeper's game menu: a window ${where("mines-menu-game-popup")}`,
    ),
  () => click("mines-best"),
  () =>
    log(
      "script",
      `minesweeper's best times: a window ${where("mines-bestdlg")}, says ${textByTestId("mines-bestdlg")}`,
    ),
  () => click("mines-best-ok"),
  // Chess: a move of yours, the engine's reply, and Undo.
  ...raise("terminal"),
  () => type("open chess\n"),
  () => click("chess-E2"),
  () => click("chess-E4"),
  () => log("script", `chess: ${textByTestId("chess-status")}`),
  () => click("chess-G1"),
  () => click("chess-F3"),
  () => click("chess-undo"),
  () => log("script", `chess after undo: ${textByTestId("chess-status")}`),
  // An app that hangs, in its own agent: the desktop goes on, the window
  // says it's not responding, and Task Manager's End Task ends it.
  ...raise("terminal"),
  () => type("open busyloop\n"),
  () => click("busyloop-spin"),
  ...Array.from({ length: 28 }, (): Step => () => {}),
  () => log("script", `busy loop: ${textByTestId("win-busyloop-title")}`),
  ...fromMenu("taskmgr"),
  () => click("tm-tab-Applications"),
  () => log("script", `task manager: ${textByTestId("tm-apps")}`),
  () => {
    for (let i = 1; i < 100; i++)
      if (textByTestId(`tm-apps-${i}`)?.startsWith("Busy Loop"))
        return click(`tm-apps-${i}`);
    log("script", "can't find Busy Loop in Task Manager");
  },
  () => click("tm-endtask"),
  () =>
    log("script", `after End Task: busy loop window ${where("win-busyloop")}`),
  () => click("win-taskmgr-close"),
  // Paint: shapes, a fill, a selection flipped, zoom, dialogs, and Exit without saving.
  ...fromMenu("paint"),
  () => log("script", `paint: ${textByTestId("paint-status")}`),
  () => click("paint-tool-rect"),
  () => drag("paint-canvas", 80, 50),
  () => click("paint-color-16"),
  () => click("paint-tool-ellipse"),
  () => click("paint-fill-1"),
  () => drag("paint-canvas", -70, -40),
  () => click("paint-tool-fill"),
  () => click("paint-color-20"),
  () => click("paint-canvas"),
  () => click("paint-tool-line"),
  () => click("paint-width-3"),
  () => drag("paint-canvas", 120, -60),
  () => click("paint-tool-select"),
  () => drag("paint-canvas", 50, 40),
  () => log("script", `paint selection ${where("paint-selection")}`),
  () => click("paint-menu-image"),
  () => click("paint-fliprotate-item"),
  () => click("paint-flip-v"),
  () => click("paint-dlg-ok"),
  () => drag("paint-selection", 30, 20),
  () => log("script", `paint moved selection ${where("paint-selection")}`),
  () => click("paint-menu-view"),
  () => click("paint-zoom"),
  () => click("paint-zoom-large"),
  () =>
    log(
      "script",
      `paint zoomed: ${findByTestId("paint-hscroll") === null ? "no" : "a"} horizontal scroll bar`,
    ),
  () => click("paint-menu-view"),
  () => click("paint-zoom"),
  () => click("paint-grid"),
  () => click("paint-menu-image"),
  () => click("paint-attributes-item"),
  () => log("script", `paint attributes dialog ${where("paint-attributes")}`),
  () => click("paint-dlg-cancel"),
  () => click("paint-menu-file"),
  () => click("paint-exit"),
  () => log("script", `paint asks: ${textByTestId("paint-message")}`),
  () => click("paint-msg-No"),
  () => log("script", `paint closed: ${findByTestId("win-paint") === null}`),
  // (Out of the way of the icons.)
  ...raise("notes"),
  () => click("win-notes-min"),
  ...raise("calculator"),
  () => click("win-calculator-min"),
  // A picture on the desktop, opened in the image viewer (decoded by fast-png).
  () => doubleClick("icon-file-czapek.png"),
  () =>
    log(
      "script",
      `image viewer: picture ${where("imageview-picture")}, ${textByTestId("imageview-status")}`,
    ),
  () => click("win-imageview-close"),
  // A JPEG (decoded by jpeg-js).
  () => doubleClick("icon-file-qwinci.jpg"),
  () =>
    log(
      "script",
      `image viewer: picture ${where("imageview-picture")}, ${textByTestId("imageview-status")}`,
    ),
  () => click("win-imageview-close"),
  // A GIF that's 171 frames (omggif), in three viewers at once: each decodes a frame at a time.
  () => doubleClick("icon-file-catflare.gif"),
  () => doubleClick("icon-file-catflare.gif"),
  () => doubleClick("icon-file-catflare.gif"),
  () =>
    log(
      "script",
      `image viewer: picture ${where("imageview-picture")}, ${textByTestId("imageview-status")}`,
    ),
  () => chord("AltLeft", "F4"),
  () => chord("AltLeft", "F4"),
  () => chord("AltLeft", "F4"),
  () =>
    log(
      "script",
      `image viewers closed: ${findByTestId("win-imageview") === null}`,
    ),
  // What's on the other disk is mounted from its icon, on /mnt/ and its name.
  () =>
    log(
      "script",
      `drives: ${["sda1", "sda2", scratch()].map((d) => `${d} ${textByTestId(`icon-drive-${d}`) ?? "-"}`).join(", ")}`,
    ),
  () => doubleClick(`icon-drive-${scratch()}`),
  () => log("script", `drive: ${where("win-files")}`),
  () => click("win-files-close"),
  // Files: the terminal's are the system's...
  ...raise("terminal"),
  () => type("whoami\n"),
  () => type("pwd\n"),
  () => type("mount\n"),
  () => type("mkdir /tmp/one\n"),
  () => type("echo what the terminal wrote > /tmp/one/a.txt\n"),
  () => type("cp -r /tmp/one /tmp/two\n"),
  () => type("ln -s a.txt /tmp/two/link\n"),
  () => type("cat /tmp/two/link\n"),
  () => type("rm /tmp/one\n"),
  () => type("touch /etc/mine\n"),
  () => type("cd /tmp/two\n"),
  () => type("ls\n"),
  // ...and the file manager's.
  ...fromMenu("files"),
  () =>
    log(
      "script",
      `files: ${where("win-files")}, ${textByTestId("files-status")}`,
    ),
  () => click("files-address"),
  () => ctrl("KeyA"),
  () => type("/tmp/two"),
  () => key("Enter"),
  () =>
    log(
      "script",
      `files shows ${textByTestId("files-status")}: a.txt ${where("files-item-a.txt")}, link ${where("files-item-link")}`,
    ),
  () => click("files-item-a.txt"),
  () => key("F2"),
  () => type("b.txt"),
  () => key("Enter"),
  () =>
    log(
      "script",
      `renamed: ${findByTestId("files-item-a.txt") === null}, b.txt ${where("files-item-b.txt")}`,
    ),
  () => ctrl("KeyC"),
  () => ctrl("KeyV"),
  () =>
    log(
      "script",
      `copied: ${textByTestId("files-status")}, ${findByTestId("files-item-Copy of b.txt") !== null}`,
    ),
  () => click("files-menu-view"),
  () =>
    log(
      "script",
      `its view menu ${where("files-menu-view-popup")}, under ${where("files-menu-view")}`,
    ),
  () => click("files-view-details"),
  () => log("script", `details: b.txt ${where("files-item-b.txt")}`),
  () => click("files-sort-size"),
  () => click("files-item-b.txt"),
  () => click("files-menu-file"),
  () => click("files-properties"),
  () =>
    log(
      "script",
      `properties of ${textByTestId("files-props-name")}: ${where("files-props")}`,
    ),
  () => click("files-mode-2"),
  () => click("files-props-ok"),
  () => click("files-item-b.txt"),
  () => key("Delete"),
  () => click("paint-msg-Yes"),
  () => log("script", `deleted: ${findByTestId("files-item-b.txt") === null}`),
  () => click("files-tree-/usr"),
  () => click("files-menu-view"),
  () => click("files-view-list"),
  () => log("script", `files shows ${textByTestId("files-status")}`),
  () => click("files-back"),
  () => click("files-menu-view"),
  () => click("files-view-icons"),
  () => click("win-files-close"),
  // Users: somebody new, whom POSIX programs would find in the same files.
  ...fromMenu("users"),
  () => log("script", `users: ${textByTestId("users-status")}`),
  () => click("users-unlock-button"),
  () => click("unlock-ok"),
  () => log("script", `users: ${textByTestId("users-status")}`),
  () => click("users-menu-user"),
  () => click("users-new"),
  () => type("anna"),
  () => key("Tab"),
  () => type("Anna Example"),
  () => key("Tab"),
  () => type("secret"),
  () => key("Tab"),
  () => type("secre"),
  () => click("users-newuser-ok"),
  () => log("script", `new user: ${textByTestId("users-newuser-error")}`),
  () => click("users-newuser-confirm"),
  () => key("End"),
  () => type("t"),
  () => click("users-newuser-ok"),
  () =>
    log(
      "script",
      `new user: dialog gone: ${findByTestId("users-newuser") === null}, listed: ${textByTestId("users-list-anna")}`,
    ),
  ...raise("terminal"),
  () => type("id anna\n"),
  () => type("ls /home\n"),
  () => type("cat /etc/passwd\n"),
  ...raise("users"),
  () => click("users-list-anna"),
  () => key("Enter"),
  () => log("script", `user properties: ${where("users-props")}`),
  () => click("users-props-disabled"),
  () => click("users-props-ok"),
  () => log("script", `disabled: ${textByTestId("users-list-anna")}`),
  () => click("users-list-anna"),
  () => key("Delete"),
  () => click("users-delete-dialog-ok"),
  () => log("script", `deleted: ${findByTestId("users-list-anna") === null}`),
  () => click("win-users-close"),
  // Every npm package in the kernel, from the start menu, by name (their
  // sizes, which order the window, change with every build).
  // Its Kernel and Build tabs, paged through, list them all.
  ...fromMenu("packages"),
  () => log("script", `packages pie: ${findByTestId("pkg-pie") !== null}`),
  ...((): Step[] => {
    const all = [...__JSOS_PACKAGES__.bundled, ...__JSOS_PACKAGES__.build]
      .map((p) => p.name)
      .sort();
    const seen = new Set<string>();
    const look: Step = () =>
      all.forEach((n) => findByTestId(`pkg-${n}`) !== null && seen.add(n));
    const page = (tab: string, list: string): Step[] => [
      () => click(`pkg-tabs-${tab}`),
      look,
      () => click(list),
      ...([] as Step[]).concat(
        ...[0, 1, 2, 3].map((): Step[] => [() => key("PageDown"), look]),
      ),
    ];
    return [
      ...page("Kernel", "pkg-kernel-list"),
      ...page("Build", "pkg-build-list"),
      () =>
        log(
          "script",
          `packages window lists ${all.filter((n) => seen.has(n)).join(", ")}`,
        ),
    ];
  })(),
  // The hardware, as the TypeScript drivers found it.
  ...fromMenu("devices"),
  () => {
    const classes = [
      "cdrom",
      "disk",
      "display",
      "floppy",
      "hdc",
      "hid",
      "infrared",
      "keyboard",
      "modem",
      "monitor",
      "mouse",
      "network",
      "other",
      "pcmcia",
      "ports",
      "printer",
      "processor",
      "scsi",
      "sound",
      "system",
      "usb",
    ];
    log(
      "script",
      `device manager lists ${classes.filter((c) => findByTestId(`dm-class:${c}`) !== null).join(", ")}`,
    );
  },
  () => click("dm-class:mouse-toggle"),
  () => click("dm-computer"),
  () => click("dm-properties-button"),
  () => log("script", `computer properties: ${where("dm-computer-props")}`),
  () => click("dm-computer-ok"),
  () => click("dm-byconnection"),
  () =>
    log(
      "script",
      `device manager by connection: ${allDevices().filter((d) => d.parent === root && findByTestId(`dm-dev:${d.path()}`) !== null).length} of ${root.children.length} top-level devices`,
    ),
  ...raise("terminal"),
  () => type("lspci\n"),
  () => type("lsdev -v\n"),
  () => type("lsusb -v\n"),
  // The disks (AHCI's and NVMe's) and their partitions.
  () => type("lsblk\n"),
  // The root is on one, and stays (make test looks, and runs e2fsck).
  () => type("echo kept on the root > /home/user/note.txt\n"),
  // The other's FAT32 partition is mounted: a long name, an 8.3 one, a move, an 8.3 alias, case.
  // (The session's end unmounts it; make test then runs fsck.fat on the image and reads the files back with mtools.)
  () => type("ls /mnt\n"),
  () => type(`mkdir "/mnt/${scratch()}/My Documents"\n`),
  () =>
    type(
      `echo written by JSOS > "/mnt/${scratch()}/My Documents/A long file name.txt"\n`,
    ),
  () => type(`echo short > /mnt/${scratch()}/readme.txt\n`),
  () =>
    type(
      `mv /mnt/${scratch()}/readme.txt "/mnt/${scratch()}/my documents/Read Me.txt"\n`,
    ),
  () => type(`ls /mnt/${scratch()}/MYDOCU~1\n`),
  () => type(`cat "/mnt/${scratch()}/MY DOCUMENTS/a long file name.TXT"\n`),
  // The network: DHCP configured it before the desktop started.
  () => type("ipconfig /all\n"),
  // Sound: the HDA codec's output, idle (nothing has played).
  () => type("audio\n"),
  // The rest of the apps, so verify checks their layout too.
  ...fromMenu("monitor"),
  ...fromMenu("fonts"),
  ...fromMenu("about"),
  () =>
    log(
      "script",
      `monitor, fonts and about: ${["monitor", "fonts", "about"].filter((a) => findByTestId(`win-${a}`) !== null).length} windows`,
    ),
  // Task Manager: every tab, and End Task on a window.
  ...fromMenu("taskmgr"),
  () => log("script", `task manager: ${textByTestId("tm-status-procs")}`),
  () => click("tm-tab-Applications"),
  () => click("tm-apps-1"),
  () => click("tm-tab-Processes"),
  () => click("tm-tab-Networking"),
  () => click("tm-tab-Users"),
  () => click("tm-menu-View"),
  () => click("tm-refresh"),
  () => click("tm-tab-Performance"),
  () =>
    log(
      "script",
      `task manager performance: ${textByTestId("tm-cpu") === null ? "no" : "a"} CPU meter`,
    ),
  // Closing everything, each brought to the front first.
  // The tray's volume applet: its flyout sets the master volume; a double click opens Volume Control.
  () => click("tray-volume"),
  () => log("script", `volume flyout ${where("tray-volume-flyout")}`),
  () => clickAt("tray-volume-slider", 11, 50),
  () =>
    log(
      "script",
      `master volume ${Math.round((defaultMixer()?.volume ?? -1) * 100)}%`,
    ),
  () => clickAt("tray-volume-slider", 11, 0),
  () =>
    log(
      "script",
      `master volume ${Math.round((defaultMixer()?.volume ?? -1) * 100)}%`,
    ),
  () => click("tray-volume-mute"),
  () => log("script", `muted: ${defaultMixer()?.muted}`),
  () => click("tray-volume-mute"),
  () => clickAt("desktop", 400, 300),
  () =>
    log(
      "script",
      `flyout closed: ${findByTestId("tray-volume-flyout") === null}`,
    ),
  () => doubleClick("tray-volume"),
  () => log("script", `volume control: ${textByTestId("volume")}`),
  () => click("volume-mute-System Sounds"),
  () => log("script", `system sounds muted: ${systemSession.muted}`),
  () => click("volume-mute-System Sounds"),
  () => click("win-volume-close"),
  ...closeAll([
    "taskmgr",
    "about",
    "fonts",
    "monitor",
    "devices",
    "packages",
    "chess",
    "minesweeper",
    "settings",
    "notes",
    "calculator",
    "terminal",
  ]),
  () =>
    log(
      "script",
      `windows left: ${APP_IDS.filter((a) => findByTestId(`win-${a}`) !== null).length}`,
    ),
  // Off, and on as somebody else.
  () => click("start"),
  () => click("menu-logoff"),
  () => log("script", `the end: ${where("end-dialog")}`),
  () => click("end-ok"),
  () =>
    log(
      "script",
      `logon screen: ${where("logon")}, desktop ${findByTestId("desktop") === null ? "gone" : "there"}`,
    ),
  () => click("logon-users-root"),
  () => key("Enter"),
  () =>
    log(
      "script",
      `desktop ${findByTestId("desktop") === null ? "gone" : "there"}`,
    ),
  ...fromMenu("terminal"),
  () => type("whoami\n"),
  () => type("pwd\n"),
  () => click("win-terminal-close"),
];

/** Runs the steps 250 virtual ms apart, then calls `done`. */
export function runScript(done: () => void): void {
  STEPS.forEach((step, i) => setTimeout(step, 250 * (i + 1)));
  setTimeout(done, 250 * (STEPS.length + 1));
}
