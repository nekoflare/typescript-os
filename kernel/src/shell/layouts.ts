// Keyboard layouts as files (../keyboard.ts says what's in them): the
// system's, in /usr/share/tsos/keyboard, and anybody's own, in
// ~/.config/tsos/keyboard (taken over the system's of the same name), read
// when somebody logs on. The store says which of them are theirs and which
// one keys are typed with (Meta+Space goes to the next); that one is the
// desktop's (../input.ts) and Wayland clients' (../wayland/keymap.ts).
import { print } from "jsos:intrinsics";
import { join } from "@/fs/client";
import type { Files } from "@/fs/client";
import {
  LAYOUT_FILE_MAX,
  US,
  onLayout,
  parseLayout,
  setLayout,
} from "@/keyboard";
import type { Layout } from "@/keyboard";
import { LAYOUTS } from "@/layout-files";
import { toWayland } from "@/posix/service";
import { useSystem } from "@/store";
import { log } from "./log";

/** Where somebody's own are, in their home. */
const OWN = ".config/tsos/keyboard";
/** How many there may be, and what their names (the files', without .json) are like. */
const MAX = 64;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

let loaded = new Map<string, Layout>([[US.id, US]]);

async function readFolder(
  files: Files,
  dir: string,
  into: Map<string, Layout>,
): Promise<void> {
  let names: string[];
  try {
    names = (await files.list(dir)).map((e) => e.name).sort();
  } catch {
    return; // (Nobody has to have one.)
  }
  for (const name of names) {
    const id = name.slice(0, -".json".length);
    if (
      !name.endsWith(".json") ||
      !ID.test(id) ||
      (into.size >= MAX && !into.has(id))
    )
      continue;
    const path = join(dir, name);
    try {
      into.set(
        id,
        parseLayout(id, await files.readText(path, LAYOUT_FILE_MAX)),
      );
    } catch (e) {
      print(`keyboard: ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Reads the layouts there are: the system's, and those of whoever's home that is. */
export async function loadLayouts(
  files: Files,
  home: string | null,
): Promise<void> {
  const found = new Map<string, Layout>([[US.id, US]]);
  await readFolder(files, LAYOUTS, found);
  if (home !== null) await readFolder(files, join(home, OWN), found);
  loaded = found;
  const infos = [...found.values()]
    .map(({ id, name, short }) => ({ id, name, short }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  useSystem.getState().setLayouts(infos);
}

/** What's kept of whose layouts: those that are there, and one of them typed with (at least US's). */
export function chooseKeyboards(ids: unknown, current: unknown): void {
  const list = Array.isArray(ids)
    ? [
        ...new Set(
          ids.filter(
            (id): id is string => typeof id === "string" && loaded.has(id),
          ),
        ),
      ]
    : [];
  if (list.length === 0) list.push(US.id);
  const now =
    typeof current === "string" && list.includes(current) ? current : list[0];
  const { keyboards, keyboard, setKeyboards } = useSystem.getState();
  if (
    now !== keyboard ||
    list.length !== keyboards.length ||
    list.some((id, i) => id !== keyboards[i])
  )
    setKeyboards(list, now);
}

/** Keys are typed with the next of who's logged on's layouts. */
export function nextKeyboard(): void {
  const { keyboards, keyboard, setKeyboards } = useSystem.getState();
  if (keyboards.length < 2) return;
  setKeyboards(
    keyboards,
    keyboards[(keyboards.indexOf(keyboard) + 1) % keyboards.length],
  );
}

useSystem.subscribe((s, was) => {
  if (s.keyboard === was.keyboard && s.layouts === was.layouts) return;
  const l = loaded.get(s.keyboard) ?? US;
  if (s.keyboard !== was.keyboard) log("keyboard", `layout ${l.id}`);
  setLayout(l);
});
onLayout((layout) => toWayland({ type: "wl-keymap", layout }));
