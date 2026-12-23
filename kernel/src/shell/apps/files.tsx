// Files: the system's files, as a window on them: folders in a tree, what's in one as
// icons, a list or with details, and all that's done with files: opened with what they're
// for, copied, moved, renamed, removed, linked, described. What's there is what the POSIX
// programs have (fs/): paths, links, owners and permissions are theirs.
import {
  HEADER_TEXT,
  ProgressBar,
  rowStyle,
  SEVEN_FONT,
  SevenHeader,
  Triangle,
  useControlColors,
  useSeven,
} from "@/shell/aero/controls";
import {
  COMMAND_H,
  CommandBar,
  DETAILS_H,
  DetailsPane,
  SheetPage,
  NAV_H,
  NavBar,
  NavPane,
  PAGE,
  PANE_W,
} from "@/shell/aero/controls-explorer";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAccounts } from "@/accounts";
import { FsError, basename, dirname, join, newJob } from "@/fs/client";
import type { Entry, Job } from "@/fs/client";
import type { MountInfo, Stat } from "@/fs/protocol";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent, Style } from "@/react-fb";
import { hasUserland } from "@/fs/service";
import { mountDrive, useDrives } from "@/drives";
import type { IconName, Surface } from "@/fb";
import { thumbOf } from "@/shell/desktop-folder";
import { currentUser, sessionFiles } from "@/session";
import type { Group7, Place7 } from "@/shell/aero/controls-explorer";
import { useGlassTop } from "@/shell/aero/windows";
import type { AppProps } from "@/shell/app-list";
import {
  DISC,
  DISK,
  FILE,
  FOLDER,
  FOLDER_OPEN,
  HOME,
  RECYCLE_EMPTY,
  RECYCLE_FULL,
} from "@/shell/art";
import type { Art } from "@/shell/art";
import { fileTime } from "@/shell/clock";
import { homeFolder } from "@/shell/file-dialog";
import {
  artOf,
  byName,
  describeKind,
  isLinkEntry,
  kindOf,
  looksLikeText,
  modeText,
  sizeText,
  typeLetter,
} from "@/shell/filetypes";
import { FormView, TextInput, useForm } from "@/shell/form";
import type { Form } from "@/shell/form";
import { log } from "@/shell/log";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { runArg } from "./bash";
import { SharingDialog } from "./sharing";
import {
  BLACK,
  CheckBox,
  Etched,
  FACE,
  justDismissed,
  FONT,
  Group,
  MenuBar,
  MenuPopup,
  MessageBox,
  NAVY,
  PushButton,
  SHADOW,
  ScrollBar,
  WHITE,
} from "./paint/widgets";
import type { Menu, MenuItem, MessageSpec } from "./paint/widgets";
import { openShortcut } from "@/shell/internet-shortcut";
import { fileClipboard } from "@/shell/file-clipboard";
import {
  binFiles,
  binnable,
  binned,
  emptyBin,
  purge,
  recycle,
  restore,
} from "@/shell/recycle";

type ViewKind = "icons" | "list" | "details";
type Sort = "name" | "size" | "type" | "date" | "from";

const MENU_H = 19;
const TOOL_H = 30;
const ADDRESS_H = 26;
const STATUS_H = 22;
/** How big things are: a row, an icon with its name under it, a column of the list, the columns' titles. */
const SIZES_95 = { ROW: 17, ICON_W: 78, ICON_H: 74, LIST_W: 170, HEAD_H: 18 };
/** In the aero look the icons are 48 pixels, and the rest has more room, as Windows 7's Explorer. */
const SIZES_7 = { ROW: 21, ICON_W: 90, ICON_H: 90, LIST_W: 180, HEAD_H: 23 };
const useSizes = () => (useSeven() ? SIZES_7 : SIZES_95);
const COLUMNS: { sort: Sort; title: string; width: number }[] = [
  { sort: "name", title: "Name", width: 190 },
  { sort: "size", title: "Size", width: 66 },
  { sort: "type", title: "Type", width: 120 },
  { sort: "date", title: "Modified", width: 112 },
];
/** The Recycle Bin's: where each was, and when it was deleted. */
const BIN_COLUMNS: { sort: Sort; title: string; width: number }[] = [
  { sort: "name", title: "Name", width: 160 },
  { sort: "from", title: "Original Location", width: 150 },
  { sort: "date", title: "Date Deleted", width: 112 },
  { sort: "type", title: "Type", width: 100 },
  { sort: "size", title: "Size", width: 66 },
];

export function FileManager({ id, arg, width, height }: AppProps) {
  const { WHITE, SHADOW, BLACK, NAVY, FONT, FACE, FAMILY, SUNKEN, RAISED } =
    useControlColors();
  const seven = useSeven();
  const { ROW, ICON_W, ICON_H, LIST_W, HEAD_H } = useSizes();
  const wm = useWM();
  const users = useAccounts((s) => s.users);
  const groups = useAccounts((s) => s.groups);
  const [path, setPath] = useState(arg ?? homeFolder());
  const history = useRef<{ back: string[]; forward: string[] }>({
    back: [],
    forward: [],
  });
  const [entries, setEntries] = useState<Entry[]>([]);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [view, setView] = useState<ViewKind>("icons");
  const [sort, setSort] = useState<{ by: Sort; down: boolean }>({
    by: "name",
    down: false,
  });
  const [hidden, setHidden] = useState(false);
  const [showTree, setShowTree] = useState(true);
  /** The aero look's preview pane, on the right: what's selected, as far as it can be shown. */
  const [preview, setPreview] = useState(false);
  const [treeW, setTreeW] = useState(seven ? PANE_W : 170);
  const [homes, setHomes] = useState<ReadonlySet<string>>(new Set());
  const drives = useDrives((s) => s.drives);
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const address = useForm(["none", "path", "find"], "none");
  /** What's looked for in the folder's names (the aero look has a box for it). */
  const [find, setFind] = useState("");
  useEffect(() => setFind(""), [path]);
  const [scroll, setScroll] = useState(0);
  const [free, setFree] = useState("");
  const [mounts, setMounts] = useState<MountInfo[]>([]);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuBar, setMenuBar] = useState(false);
  useGlassTop(id, NAV_H);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [context, setContext] = useState<{ x: number; y: number } | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const [props, setProps] = useState<string[] | null>(null);
  const [linking, setLinking] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);
  const [work, setWork] = useState<{
    title: string;
    text: string;
    done: number;
    total: number;
    job: Job;
  } | null>(null);
  const [, setTick] = useState(0);
  // The folders of theirs that the aero look's navigation pane has.
  useEffect(() => {
    if (!seven) return;
    sessionFiles()
      .list(homeFolder())
      .then((all) => {
        if (alive.current)
          setHomes(
            new Set(
              all.filter((e) => kindOf(e) === "folder").map((e) => e.name),
            ),
          );
      })
      .catch(() => {});
  }, [seven, entries]);
  /** In the Recycle Bin: where each thing was, and when it was deleted (ms), by its name there. */
  const [binInfo, setBinInfo] = useState<
    ReadonlyMap<string, { from: string; when: number }>
  >(new Map());
  const bin = path === binFiles();
  const columns = bin ? BIN_COLUMNS : COLUMNS;
  const alive = useRef(true);
  const files = sessionFiles();

  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  // ---- What's shown

  const load = (p: string): void => {
    files
      .list(p)
      .then(async (all) => {
        const space = await files.space(p);
        const m = await files.mounts();
        const info =
          p === binFiles()
            ? new Map(
                (await binned()).map((b) => [
                  b.name,
                  { from: b.from, when: b.when },
                ]),
              )
            : new Map();
        if (!alive.current || current.current !== p) return;
        setBinInfo(info);
        setEntries(all);
        setTrouble(null);
        setMounts(m);
        setFree(`${sizeText(space.available * 4096)} free`);
      })
      .catch((e: unknown) => {
        if (!alive.current || current.current !== p) return;
        if (!(e instanceof FsError)) throw e;
        // (It's no more: what it was in is shown.)
        if (e.code === "ENOENT" && p !== "/") return go(dirname(p), false);
        setEntries([]);
        setTrouble(e.message);
      });
  };
  const current = useRef(path);
  current.current = path;
  useEffect(() => {
    wm.setTitle(
      id,
      path === binFiles() ? "Recycle Bin" : path === "/" ? "/" : basename(path),
    );
    load(path);
    let stop: (() => void) | null = null;
    let gone = false;
    files
      .watch(path, () => load(path))
      .then((s) => {
        if (gone) s();
        else stop = s;
      })
      .catch(() => {});
    return () => {
      gone = true;
      stop?.();
    };
  }, [path]);

  const go = (p: string, remember = true): void => {
    if (p === current.current) return;
    if (remember) {
      history.current.back.push(current.current);
      history.current.forward = [];
    }
    setPath(p);
    setSel(new Set());
    setCursor(null);
    anchor.current = null;
    setRenaming(null);
    setScroll(0);
    log("files", `shows ${p}`);
  };
  const back = (): void => {
    const p = history.current.back.pop();
    if (p === undefined) return;
    history.current.forward.push(path);
    go(p, false);
  };
  const forward = (): void => {
    const p = history.current.forward.pop();
    if (p === undefined) return;
    history.current.back.push(path);
    go(p, false);
  };
  const up = (): void => {
    if (path !== "/") go(dirname(path));
  };

  /** When it was changed; in the Recycle Bin, when it was deleted. */
  const whenOf = (e: Entry): number =>
    bin ? (binInfo.get(e.name)?.when ?? 0) : e.stat.mtime;
  const fromOf = (e: Entry): string => binInfo.get(e.name)?.from ?? "";
  const shown = useMemo(() => {
    const sought = seven ? find.trim().toLowerCase() : "";
    const list = entries.filter(
      (e) =>
        (hidden || !e.name.startsWith(".")) &&
        (sought === "" || e.name.toLowerCase().includes(sought)),
    );
    const compare: Record<Sort, (a: Entry, b: Entry) => number> = {
      name: byName,
      size: (a, b) => a.stat.size - b.stat.size || byName(a, b),
      type: (a, b) =>
        describeKind(a) < describeKind(b)
          ? -1
          : describeKind(a) > describeKind(b)
            ? 1
            : byName(a, b),
      date: (a, b) => whenOf(a) - whenOf(b) || byName(a, b),
      from: (a, b) =>
        fromOf(a) < fromOf(b) ? -1 : fromOf(a) > fromOf(b) ? 1 : byName(a, b),
    };
    const folder = (e: Entry): number => (kindOf(e) === "folder" ? 0 : 1);
    return list.sort(
      (a, b) =>
        folder(a) - folder(b) || (sort.down ? -1 : 1) * compare[sort.by](a, b),
    );
  }, [entries, hidden, sort, binInfo, seven, find]);
  const chosen = shown.filter((e) => sel.has(e.name));
  const art = (e: Entry): Art =>
    mounts.some((m) => m.path === join(path, e.name)) ? DISK : artOf(e);

  // ---- Saying what went wrong, and asking

  const say = (text: string, icon: MessageSpec["icon"] = "error"): void => {
    if (alive.current)
      setMessage({
        title: "Files",
        text,
        icon,
        buttons: [{ label: "OK", onClick: () => {} }],
      });
  };
  const failed = (e: unknown): void => {
    if (!(e instanceof FsError)) throw e;
    if (e.code !== "ECANCELED") say(e.message);
  };
  /** What closing a question without an answer is. */
  const unanswered = useRef<(() => void) | null>(null);
  const ask = (text: string, buttons: string[]): Promise<string> =>
    new Promise((resolve) => {
      if (!alive.current) return resolve(buttons[buttons.length - 1]);
      unanswered.current = () => resolve(buttons[buttons.length - 1]);
      setMessage({
        title: "Files",
        text,
        icon: "warning",
        buttons: buttons.map((label) => ({
          label,
          onClick: () => resolve(label),
        })),
      });
    });
  const then = (p: Promise<unknown>): void => {
    p.then(() => {
      if (alive.current) load(current.current);
    }).catch((e: unknown) => {
      if (alive.current) load(current.current);
      failed(e);
    });
  };

  // ---- Opening

  const open = (
    e: Entry,
    how: "open" | "notes" | "paint" | "imageview" | "run" = "open",
  ): void => {
    const p = join(path, e.name);
    const kind = kindOf(e);
    if (how === "open" && kind === "folder") return go(p);
    log("files", `opens ${p}`);
    const run = (): void => {
      if (hasUserland()) wm.open("bash", runArg({ argv: [p, p], cwd: path }));
      else
        say("This system has no POSIX programs, so it can't run one.", "info");
    };
    if (how === "run") return run();
    if (how !== "open") return wm.open(how, p);
    switch (kind) {
      case "broken":
        return say(
          `${e.name} leads to ${e.target}, which is not there.`,
          "warning",
        );
      case "other":
        return say(`${e.name} is not something that can be opened.`, "info");
      case "picture":
        return wm.open("imageview", p);
      case "video":
        return wm.open("video", p);
      case "sound":
        return wm.open("audio", p);
      case "shortcut":
        return openShortcut(wm, p, (why) => say(why, "warning"));
      case "program":
        return run();
      case "text":
        return wm.open("notes", p);
      case "file":
        files
          .read(p, 0, 4096)
          .then(({ data }) => {
            if (looksLikeText(data)) wm.open("notes", p);
            else
              say(
                `There is no program for ${e.name}.\nChoose one with Open With in its menu.`,
                "info",
              );
          })
          .catch(failed);
    }
  };

  // ---- Changing

  /** Deletes what's chosen: to the Recycle Bin where it can go there (not `forGood`: Shift+Delete), else for good. */
  const remove = async (forGood = false): Promise<void> => {
    const list = chosen.map((e) => join(path, e.name));
    if (list.length === 0) return;
    const what =
      list.length === 1
        ? `'${basename(list[0])}'`
        : `these ${list.length} items`;
    let toBin = false;
    if (!forGood && !bin)
      try {
        toBin = (await Promise.all(list.map(binnable))).every((b) => b);
      } catch (e) {
        return failed(e);
      }
    if (toBin) {
      if (
        (await ask(
          `Are you sure you want to send ${what} to the Recycle Bin?`,
          ["&Yes", "&No"],
        )) !== "&Yes"
      )
        return;
      try {
        for (const p of list) await recycle(p);
        log("files", `sent ${list.join(", ")} to the Recycle Bin`);
      } catch (e) {
        failed(e);
      } finally {
        if (alive.current) load(current.current);
      }
      return;
    }
    if (
      (await ask(
        `Are you sure you want to delete ${what}?\nWhat is deleted can't be brought back.`,
        ["&Yes", "&No"],
      )) !== "&Yes"
    )
      return;
    if (bin) {
      try {
        for (const e of chosen) await purge(e.name);
        log("files", `deleted ${list.join(", ")} from the Recycle Bin`);
      } catch (e) {
        failed(e);
      } finally {
        if (alive.current) load(current.current);
      }
      return;
    }
    const job = newJob();
    let count = 0;
    job.progress = (p) => {
      count++;
      if ((count & 15) === 0 && alive.current)
        setWork({ title: "Deleting", text: p, done: 0, total: 0, job });
    };
    try {
      for (const p of list) await files.remove(p, job);
      log("files", `deleted ${list.join(", ")}`);
    } catch (e) {
      failed(e);
    } finally {
      if (alive.current) {
        setWork(null);
        load(current.current);
      }
    }
  };
  /** In the Recycle Bin: what's chosen put back where it was. */
  const putBack = (): void =>
    then(
      (async () => {
        for (const e of chosen)
          log("files", `restored ${await restore(e.name)}`);
      })(),
    );
  const emptyAll = async (): Promise<void> => {
    if (entries.length === 0) return;
    const what =
      entries.length === 1
        ? `'${entries[0].name}'`
        : `these ${entries.length} items`;
    if (
      (await ask(`Are you sure you want to delete ${what}?`, [
        "&Yes",
        "&No",
      ])) !== "&Yes"
    )
      return;
    then(emptyBin().then(() => log("files", "emptied the Recycle Bin")));
  };
  const take = (cut: boolean): void => {
    if (chosen.length === 0) return;
    fileClipboard.current = {
      paths: chosen.map((e) => join(path, e.name)),
      cut,
    };
    setTick((t) => t + 1);
  };
  const paste = async (): Promise<void> => {
    if (fileClipboard.current === null) return;
    const { paths, cut } = fileClipboard.current;
    const to = path;
    if (cut) fileClipboard.current = null;
    const job = newJob();
    let all = false;
    job.conflict = async (p) => {
      if (all) return "replace";
      const a = await ask(
        `${p}\nis there already. Do you want to replace it?`,
        paths.length > 1
          ? ["&Yes", "Yes to &All", "&No", "Cancel"]
          : ["&Yes", "&No"],
      );
      if (a === "Cancel") job.cancelled = true;
      if (a === "Yes to &All") all = true;
      return a === "&Yes" || a === "Yes to &All" ? "replace" : "skip";
    };
    let done = 0;
    let total = 0;
    let drawn = 0;
    job.progress = (p, bytes) => {
      done += bytes;
      const now = performance.now();
      if (now - drawn < 60 || !alive.current) return;
      drawn = now;
      setWork({ title: cut ? "Moving" : "Copying", text: p, done, total, job });
    };
    try {
      if (!cut)
        for (const p of paths) total += (await files.measure(p, job)).bytes;
      for (const p of paths) {
        const here = dirname(p) === to;
        if (cut && here) continue;
        // (A copy beside it has another name.)
        const target = here
          ? await files.freeName(to, copyName(basename(p)))
          : join(to, basename(p));
        if (cut) await files.move(p, target, job);
        else await files.copy(p, target, job);
      }
      log("files", `${cut ? "moved" : "copied"} ${paths.join(", ")} to ${to}`);
    } catch (e) {
      failed(e);
    } finally {
      if (alive.current) {
        setWork(null);
        load(current.current);
      }
    }
  };
  const rename = (name: string, to: string): void => {
    setRenaming(null);
    if (to === "" || to === name) return;
    if (to.includes("/") || to === "." || to === "..")
      return say("A name can't have a slash in it.", "warning");
    then(
      (async () => {
        const target = join(path, to);
        const old = await files.find(target, false);
        const me = await files.stat(join(path, name), false);
        if (
          old !== null &&
          old.id !== me.id &&
          (await ask(`${to} is there already. Do you want to replace it?`, [
            "&Yes",
            "&No",
          ])) !== "&Yes"
        )
          return;
        await files.rename(join(path, name), target);
        log("files", `renamed ${join(path, name)} to ${target}`);
        setSel(new Set([to]));
        setCursor(to);
      })(),
    );
  };
  const make = (name: string, f: (p: string) => Promise<void>): void =>
    then(
      (async () => {
        const p = await files.freeName(path, name);
        await f(p);
        log("files", `made ${p}`);
        setSel(new Set([basename(p)]));
        setCursor(basename(p));
        setRenaming(basename(p));
      })(),
    );
  const newFolder = (): void => make("New Folder", (p) => files.mkdir(p));
  const newText = (): void =>
    make("New Text Document.txt", (p) =>
      files.writeFile(p, "", { exclusive: true }),
    );

  // ---- Menus

  const none = chosen.length === 0;
  const one = chosen.length === 1 ? chosen[0] : null;
  const openItems: MenuItem[] = bin
    ? [
        {
          label: "R&estore",
          onClick: putBack,
          disabled: none,
          testID: "files-restore",
        },
      ]
    : [
        {
          label: "&Open",
          onClick: () => chosen.forEach((e) => open(e)),
          disabled: none,
          testID: "files-open",
        },
        {
          label: "Open &With",
          disabled: one === null || kindOf(one) === "folder",
          submenu:
            one === null
              ? []
              : [
                  {
                    label: "&Notepad",
                    onClick: () => open(one, "notes"),
                    testID: "files-with-notepad",
                  },
                  { label: "&Paint", onClick: () => open(one, "paint") },
                  {
                    label: "&Image Viewer",
                    onClick: () => open(one, "imageview"),
                  },
                  { label: "&Run in Bash", onClick: () => open(one, "run") },
                ],
        },
      ];
  const newItems: MenuItem[] = [
    { label: "&Folder", onClick: newFolder, testID: "files-new-folder" },
    { label: "&Text Document", onClick: newText, testID: "files-new-text" },
    {
      label: "&Link...",
      onClick: () => setLinking(true),
      testID: "files-new-link",
    },
  ];
  // (What's in the Recycle Bin is put back with Restore, not cut, copied or pasted: its records would be left behind.)
  const editItems: MenuItem[] = [
    {
      label: "Cu&t",
      shortcut: "Ctrl+X",
      onClick: () => take(true),
      disabled: none || bin,
      testID: "files-cut",
    },
    {
      label: "&Copy",
      shortcut: "Ctrl+C",
      onClick: () => take(false),
      disabled: none || bin,
      testID: "files-copy",
    },
    {
      label: "&Paste",
      shortcut: "Ctrl+V",
      onClick: () => void paste(),
      disabled: fileClipboard.current === null || bin,
      testID: "files-paste",
    },
  ];
  const itemItems: MenuItem[] = [
    {
      label: "&Delete",
      shortcut: "Del",
      onClick: () => void remove(),
      disabled: none,
      testID: "files-delete",
    },
    {
      label: "Rena&me",
      shortcut: "F2",
      onClick: () => one !== null && setRenaming(one.name),
      disabled: one === null || bin,
      testID: "files-rename",
    },
    {
      label: "S&haring...",
      testID: "files-sharing",
      disabled:
        bin ||
        currentUser() === null ||
        !(none || (one !== null && kindOf(one) === "folder")),
      onClick: () => setSharing(one !== null ? join(path, one.name) : path),
    },
    {
      label: "P&roperties",
      shortcut: "Alt+Enter",
      onClick: () =>
        setProps(none ? [path] : chosen.map((e) => join(path, e.name))),
      testID: "files-properties",
    },
  ];
  const line: MenuItem = { label: "", separator: true };
  const viewItems: MenuItem[] = [
    {
      label: seven ? "&Medium Icons" : "Lar&ge Icons",
      checked: view === "icons",
      onClick: () => setViewKind("icons"),
      testID: "files-view-icons",
    },
    {
      label: "&List",
      checked: view === "list",
      onClick: () => setViewKind("list"),
      testID: "files-view-list",
    },
    {
      label: "&Details",
      checked: view === "details",
      onClick: () => setViewKind("details"),
      testID: "files-view-details",
    },
    line,
    ...(["name", "type", "size", "date"] as const).map((by): MenuItem => ({
      label: `Sort by &${by === "date" ? "Modified" : by[0].toUpperCase() + by.slice(1)}`,
      checked: sort.by === by,
      onClick: () => setSort({ by, down: sort.by === by && !sort.down }),
    })),
    line,
    {
      label: "&Hidden Files",
      checked: hidden,
      onClick: () => setHidden(!hidden),
      testID: "files-hidden",
    },
    {
      label: seven ? "&Navigation Pane" : "&Folder Tree",
      checked: showTree,
      onClick: () => setShowTree(!showTree),
    },
    line,
    { label: "&Refresh", shortcut: "F5", onClick: () => load(path) },
  ];
  const setViewKind = (v: ViewKind): void => {
    setView(v);
    setScroll(0);
  };
  const home = homeFolder();
  const menus: Menu[] = [
    {
      name: "&File",
      testID: "files-menu-file",
      items: [
        ...openItems,
        bin
          ? {
              label: "Empty Recycle &Bin",
              onClick: () => void emptyAll(),
              disabled: entries.length === 0,
              testID: "files-empty-bin",
            }
          : { label: "&New", submenu: newItems },
        line,
        ...itemItems,
        line,
        { label: "&Close", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Edit",
      testID: "files-menu-edit",
      items: [
        ...editItems,
        line,
        {
          label: "Select &All",
          shortcut: "Ctrl+A",
          onClick: () => selectAll(),
        },
      ],
    },
    { name: "&View", testID: "files-menu-view", items: viewItems },
    {
      name: "&Go",
      testID: "files-menu-go",
      items: [
        {
          label: "&Back",
          shortcut: "Alt+Left",
          onClick: back,
          disabled: history.current.back.length === 0,
        },
        {
          label: "&Forward",
          shortcut: "Alt+Right",
          onClick: forward,
          disabled: history.current.forward.length === 0,
        },
        {
          label: "&Up",
          shortcut: "Backspace",
          onClick: up,
          disabled: path === "/",
        },
        line,
        { label: "&Home", onClick: () => go(home) },
        {
          label: "&Recycle Bin",
          onClick: () => binFiles() !== null && go(binFiles() as string),
          disabled: binFiles() === null,
          testID: "files-go-bin",
        },
        ...mounts.map((m): MenuItem => ({
          label: m.path,
          onClick: () => go(m.path),
        })),
      ],
    },
  ];
  /** The aero look's navigation pane: folders of one's own that are there, the disks, and other computers' shares. */
  const spot = (label: string, to: string, icon: IconName | Art): Place7 => ({
    key: to,
    label,
    icon,
    on: to === path,
    open: () => go(to),
  });
  const own = (list: [string, IconName][]): Place7[] =>
    list
      .filter(([name]) => homes.has(name))
      .map(([name, icon]) => spot(name, join(home, name), icon));
  const head = (
    label: string,
    icon: IconName,
    open: (() => void) | null = null,
  ): Place7 => ({
    key: label,
    label,
    icon,
    open,
    on: false,
  });
  const libraries = own([
    ["Documents", "aero_library_documents"],
    ["Music", "aero_library_music"],
    ["Pictures", "aero_library_pictures"],
    ["Videos", "aero_library_videos"],
  ]);
  const places: Group7[] = [
    {
      head: head("Favorites", "aero_star"),
      places: [
        ...own([
          ["Desktop", "aero_desktop"],
          ["Downloads", "aero_downloads"],
        ]),
        spot(basename(home), home, HOME),
      ],
    },
    ...(libraries.length === 0
      ? []
      : [{ head: head("Libraries", "aero_explorer"), places: libraries }]),
    {
      head: head("Computer", "aero_computer"),
      places: [
        spot("Local Disk (/)", "/", "aero_system_disk"),
        ...drives.map((d): Place7 => {
          const name = d.label || d.name;
          return {
            key: `drive-${d.name}`,
            label: d.mounted === null ? name : `${name} (${d.mounted})`,
            icon: d.name.startsWith("sr") ? DISC : DISK,
            on: d.mounted === path,
            open: () => void mountDrive(d).then((p) => go(p), failed),
          };
        }),
      ],
    },
    {
      head: head("Network", "aero_network", () => wm.open("network")),
      places: mounts
        .filter((m) => m.path.startsWith("/net/"))
        .map((m) => spot(m.path.slice(5), m.path, DISK)),
    },
  ];
  const selectAll = (): void => setSel(new Set(shown.map((e) => e.name)));
  const openMenu = menus.find((m) => m.name === menu);

  // ---- Where things are in the pane

  const previewW =
    seven && preview ? Math.min(260, Math.round(width * 0.36)) : 0;
  const paneW = Math.max(40, width - (showTree ? treeW + 4 : 0) - previewW);
  /** What's above the folder's things, and below them. */
  const above = seven
    ? NAV_H + (menuBar ? MENU_H : 0) + COMMAND_H
    : MENU_H + 2 + TOOL_H + ADDRESS_H;
  const paneH = Math.max(40, height - above - (seven ? DETAILS_H : STATUS_H));
  const inW = paneW - 4;
  const inH = paneH - 4;
  const n = shown.length;
  /** How far the first is from the corner: the aero look leaves some room. */
  const [fromX, fromY] = seven ? (view === "list" ? [13, 5] : [6, 0]) : [0, 0];
  type Place = { x: number; y: number; w: number; h: number };
  let place: (i: number) => Place;
  let length: number; // along the scroll bar
  let across = false; // it scrolls to the right
  let room: number;
  let perLine: number;
  if (view === "icons") {
    const bar =
      Math.ceil(n / Math.max(1, Math.floor((inW - fromX) / ICON_W))) * ICON_H +
        4 >
      inH;
    perLine = Math.max(1, Math.floor((inW - fromX - (bar ? 16 : 0)) / ICON_W));
    place = (i) => ({
      x: fromX + (i % perLine) * ICON_W,
      y: 4 + Math.floor(i / perLine) * ICON_H,
      w: ICON_W,
      h: ICON_H,
    });
    length = Math.ceil(n / perLine) * ICON_H + 4;
    room = inH;
  } else if (view === "list") {
    across = true;
    const bar =
      Math.ceil(n / Math.max(1, Math.floor((inH - fromY) / ROW))) * LIST_W +
        fromX >
      inW;
    perLine = Math.max(1, Math.floor((inH - fromY - (bar ? 16 : 0)) / ROW));
    place = (i) => ({
      x: fromX + Math.floor(i / perLine) * LIST_W,
      y: fromY + (i % perLine) * ROW,
      w: LIST_W,
      h: ROW,
    });
    length = fromX + Math.ceil(n / perLine) * LIST_W;
    room = inW;
  } else {
    perLine = 1;
    room = inH - HEAD_H;
    place = (i) => ({
      x: 0,
      y: i * ROW,
      w: columns.reduce((a, c) => a + c.width, 0),
      h: ROW,
    });
    length = n * ROW;
  }
  const most = Math.max(0, length - room);
  const at = Math.min(scroll, most);
  const bar = most > 0;
  const top = view === "details" ? HEAD_H : 0;
  /** The entry under a point of the pane. */
  const entryAt = (x: number, y: number): Entry | null => {
    const px = x - 2 + (across ? at : 0);
    const py = y - 2 - top + (across ? 0 : at);
    for (let i = 0; i < n; i++) {
      const p = place(i);
      if (px >= p.x && py >= p.y && px < p.x + p.w && py < p.y + p.h)
        return shown[i];
    }
    return null;
  };
  const reveal = (i: number): void => {
    const p = place(i);
    const [from, size] = across ? [p.x, p.w] : [p.y, p.h];
    if (from < at) setScroll(from);
    else if (from + size > at + room) setScroll(from + size - room);
  };

  // ---- The pointer and the keyboard

  const select = (
    name: string,
    e: { ctrlKey: boolean; shiftKey: boolean },
  ): void => {
    if (e.shiftKey && anchor.current !== null) {
      const a = shown.findIndex((x) => x.name === anchor.current);
      const b = shown.findIndex((x) => x.name === name);
      setSel(
        new Set(
          shown.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.name),
        ),
      );
    } else if (e.ctrlKey) {
      const next = new Set(sel);
      if (!next.delete(name)) next.add(name);
      setSel(next);
      anchor.current = name;
    } else {
      setSel(new Set([name]));
      anchor.current = name;
    }
    setCursor(name);
  };
  const modifiers = useRef({ ctrlKey: false, shiftKey: false });
  /** What was pressed for a menu: its items are made of what's selected then. */
  const contextItems = useRef<
    "pane" | "item" | "organize" | "views" | "recent"
  >("pane");
  const press = (e: PointerEvent): void => {
    setRenaming(null);
    const hit = entryAt(e.localX, e.localY);
    if (e.button === 2) {
      if (hit !== null && !sel.has(hit.name))
        select(hit.name, { ctrlKey: false, shiftKey: false });
      if (hit === null) setSel(new Set());
      contextItems.current = hit === null ? "pane" : "item";
      setContext({
        x: e.localX + (showTree ? treeW + 4 : 0),
        y: e.localY + above,
      });
      return;
    }
    if (e.button !== 0) return;
    if (hit === null) {
      if (!modifiers.current.ctrlKey) setSel(new Set());
      return;
    }
    select(hit.name, modifiers.current);
  };
  /** One of the command bar's menus, under its button. */
  const openFrom = (which: "organize" | "views") => (): void => {
    if (justDismissed("context")) return;
    contextItems.current = which;
    // (The button's place in the window: the bar's is the tree's.)
    setContext({ x: which === "organize" ? 6 : width - 142, y: above - 4 });
  };
  /** Where it has been, the last first. */
  const wasIn = [
    ...new Set([
      ...history.current.forward,
      path,
      ...[...history.current.back].reverse(),
    ]),
  ].slice(0, 12);
  const contextMenu: MenuItem[] =
    contextItems.current === "recent"
      ? wasIn.map((p): MenuItem => ({
          label: p,
          checked: p === path,
          onClick: () => go(p),
        }))
      : contextItems.current === "views"
        ? viewItems
        : contextItems.current === "organize"
          ? [
              ...editItems,
              { label: "Select &all", shortcut: "Ctrl+A", onClick: selectAll },
              line,
              { label: "Layout", submenu: viewItems.slice(-4, -2) },
              line,
              ...itemItems,
              line,
              { label: "&Close", onClick: () => wm.close(id) },
            ]
          : contextItems.current === "pane"
            ? bin
              ? [
                  { label: "&View", submenu: viewItems.slice(0, 3) },
                  line,
                  {
                    label: "Empty Recycle &Bin",
                    onClick: () => void emptyAll(),
                    disabled: entries.length === 0,
                  },
                  line,
                  itemItems[3],
                ]
              : [
                  { label: "&View", submenu: viewItems.slice(0, 3) },
                  { label: "&New", submenu: newItems },
                  line,
                  editItems[2],
                  line,
                  itemItems[2],
                  itemItems[3],
                ]
            : [
                ...openItems,
                line,
                ...editItems.slice(0, 2),
                line,
                ...itemItems,
              ];
  const typed = useRef({ text: "", at: 0 });
  /** Alt went down and nothing else since: letting it go shows the menu bar, or hides it (the aero look's). */
  const alone = useRef(false);
  const onKeyUp = (e: KeyEvent): void => {
    if (e.key === "Alt" && alone.current && seven) {
      setMenuBar((b) => !b);
      setMenu(null);
    }
    alone.current = false;
    modifiers.current = { ctrlKey: e.ctrlKey, shiftKey: e.shiftKey };
  };
  const onKeyDown = (e: KeyEvent): void => {
    if (!e.repeat) alone.current = e.key === "Alt";
    modifiers.current = {
      ctrlKey: e.ctrlKey || e.key === "Control",
      shiftKey: e.shiftKey || e.key === "Shift",
    };
    if (renaming !== null || address.focus !== "none") return;
    const i = shown.findIndex((x) => x.name === cursor);
    const move = (to: number): void => {
      const k = Math.max(0, Math.min(n - 1, i < 0 ? 0 : to));
      if (n === 0) return;
      select(shown[k].name, { ctrlKey: false, shiftKey: e.shiftKey });
      reveal(k);
    };
    const step =
      view === "icons"
        ? { left: -1, right: 1, up: -perLine, down: perLine }
        : view === "list"
          ? { left: -perLine, right: perLine, up: -1, down: 1 }
          : { left: 0, right: 0, up: -1, down: 1 };
    const page =
      Math.max(
        1,
        Math.floor(
          room / (view === "icons" ? ICON_H : view === "list" ? LIST_W : ROW),
        ),
      ) * (view === "details" ? 1 : perLine);
    const k = e.key;
    if (e.altKey && k === "ArrowLeft") back();
    else if (e.altKey && k === "ArrowRight") forward();
    else if (e.altKey && k === "ArrowUp") up();
    else if (e.altKey && k === "Enter") itemItems[3].onClick?.();
    else if (e.altKey || e.metaKey) return;
    else if (e.ctrlKey && k.toLowerCase() === "a") selectAll();
    else if (e.ctrlKey && k.toLowerCase() === "c") take(false);
    else if (e.ctrlKey && k.toLowerCase() === "x") take(true);
    else if (e.ctrlKey && k.toLowerCase() === "v") void paste();
    else if (e.ctrlKey && k.toLowerCase() === "l") address.setFocus("path");
    else if (e.ctrlKey) return;
    else if (k === "ArrowLeft") move(i + step.left);
    else if (k === "ArrowRight") move(i + step.right);
    else if (k === "ArrowUp") move(i + step.up);
    else if (k === "ArrowDown") move(i + step.down);
    else if (k === "PageUp") move(i - page);
    else if (k === "PageDown") move(i + page);
    else if (k === "Home") move(0);
    else if (k === "End") move(n - 1);
    else if (k === "Enter" && !bin) chosen.forEach((x) => open(x));
    else if (k === "Backspace") up();
    else if (k === "Delete") void remove(e.shiftKey);
    else if (k === "F2") one !== null && setRenaming(one.name);
    else if (k === "F5") load(path);
    else if (k === "Escape") setSel(new Set());
    else if (k.length === 1) {
      const t = typed.current;
      t.text =
        performance.now() - t.at < 900
          ? t.text + k.toLowerCase()
          : k.toLowerCase();
      t.at = performance.now();
      const found = shown.findIndex((x) =>
        x.name.toLowerCase().startsWith(t.text),
      );
      if (found >= 0) {
        select(shown[found].name, { ctrlKey: false, shiftKey: false });
        reveal(found);
      }
    } else return;
    e.stopPropagation();
  };

  // ---- What's drawn

  const dim = (e: Entry): boolean =>
    e.name.startsWith(".") ||
    (fileClipboard.current !== null &&
      fileClipboard.current.cut &&
      fileClipboard.current.paths.includes(join(path, e.name)));
  const item = (e: Entry, i: number): ReactNode => {
    const p = place(i);
    const [x, y] = across ? [p.x - at, p.y] : [p.x, p.y - at];
    if (across ? x + p.w < 0 || x > inW : y + p.h < 0 || y > room) return null;
    const on = sel.has(e.name);
    const color = on ? WHITE : dim(e) ? SHADOW : BLACK;
    const label = (w: number, lines: number): ReactNode =>
      renaming === e.name ? (
        <Rename
          name={e.name}
          width={w}
          onDone={(to) => rename(e.name, to)}
          onCancel={() => setRenaming(null)}
        />
      ) : (
        <View
          style={{
            backgroundColor: on ? NAVY : undefined,
            paddingX: 2,
            maxWidth: w,
            flexShrink: 1,
          }}
        >
          <Text numberOfLines={lines} style={{ fontSize: FONT, color }}>
            {e.name}
          </Text>
        </View>
      );
    const cell = (c: Sort): string =>
      c === "size"
        ? kindOf(e) === "folder"
          ? ""
          : sizeText(e.stat.size)
        : c === "type"
          ? mounts.some((m) => m.path === join(path, e.name))
            ? "Filesystem"
            : describeKind(e)
          : c === "from"
            ? dirname(fromOf(e) || "/")
            : c === "date"
              ? whenOf(e) === 0
                ? ""
                : fileTime(whenOf(e))
              : "";
    const tid = `files-item-${e.name}`;
    if (seven)
      return (
        <Item7
          key={e.name}
          testID={tid}
          place={{ x, y, w: view === "details" ? inW - 16 : p.w, h: p.h }}
          icon={art(e)}
          picture={
            view === "icons" && kindOf(e) === "picture"
              ? { path: join(path, e.name), entry: e }
              : undefined
          }
          on={on}
          dim={dim(e)}
          name={e.name}
          big={view === "icons"}
          cells={
            view === "details"
              ? columns.map((c) => ({
                  width: c.width,
                  text: c.sort === "name" ? e.name : cell(c.sort),
                  right: c.sort === "size",
                }))
              : undefined
          }
          renaming={
            renaming === e.name
              ? {
                  done: (to) => rename(e.name, to),
                  cancel: () => setRenaming(null),
                }
              : null
          }
        />
      );
    if (view === "icons")
      return (
        <View
          key={e.name}
          testID={tid}
          style={{
            position: "absolute",
            left: x,
            top: y,
            width: p.w,
            height: p.h,
            alignItems: "center",
            gap: 3,
            paddingTop: 2,
          }}
        >
          <AppIcon icon={art(e)} size={32} />
          {label(p.w - 4, 2)}
        </View>
      );
    if (view === "list")
      return (
        <View
          key={e.name}
          testID={tid}
          style={{
            position: "absolute",
            left: x,
            top: y,
            width: p.w,
            height: p.h,
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            paddingLeft: 3,
          }}
        >
          <AppIcon icon={art(e)} size={16} />
          {label(p.w - 26, 1)}
        </View>
      );
    return (
      <View
        key={e.name}
        testID={tid}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: p.w,
          height: p.h,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        {columns.map((c, k) => (
          <View
            key={c.sort}
            style={{
              width: c.width,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingX: 3,
              justifyContent: c.sort === "size" ? "end" : "start",
              flexShrink: 0,
            }}
          >
            {k === 0 ? (
              <>
                <AppIcon icon={art(e)} size={16} />
                {label(c.width - 26, 1)}
              </>
            ) : (
              <Text
                numberOfLines={1}
                style={{ fontSize: FONT, color: BLACK, flexShrink: 1 }}
              >
                {cell(c.sort)}
              </Text>
            )}
          </View>
        ))}
      </View>
    );
  };
  const tool = (
    label: string,
    tid: string,
    onClick: () => void,
    disabled = false,
  ): ReactNode => (
    <PushButton
      label={label}
      width={54}
      onClick={onClick}
      disabled={disabled}
      testID={tid}
    />
  );
  const bytes = chosen
    .filter((e) => kindOf(e) !== "folder")
    .reduce((a, e) => a + e.stat.size, 0);
  return (
    <View
      testID={`files-${id}`}
      style={{
        flexGrow: 1,
        // (In the aero look what's at the top is on the window's glass.)
        backgroundColor: seven ? undefined : FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
      }}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      autoFocus={
        renaming === null &&
        message === null &&
        props === null &&
        !linking &&
        address.focus === "none"
      }
      onMouseDown={() => address.setFocus("none")}
    >
      {seven ? (
        <SevenAddress
          form={address}
          path={path}
          go={go}
          failed={failed}
          width={width}
          icon={bin ? RECYCLE_EMPTY : path === home ? HOME : FOLDER}
          find={find}
          setFind={setFind}
          back={history.current.back.length === 0 ? null : back}
          forward={history.current.forward.length === 0 ? null : forward}
          refresh={() => load(path)}
          recent={(x) => {
            if (justDismissed("context")) return;
            contextItems.current = "recent";
            setContext({ x, y: 27 });
          }}
        />
      ) : null}
      {seven && !menuBar ? null : (
        <MenuBar
          menus={menus}
          open={menu}
          setOpen={setMenu}
          onPlace={(name, x) =>
            setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
          }
        />
      )}
      {seven ? (
        <CommandBar
          commands={[
            {
              label: "Organize",
              menu: true,
              onClick: openFrom("organize"),
              testID: "files-organize",
            },
            ...(bin
              ? [
                  {
                    label: "Empty the Recycle Bin",
                    onClick: () => {
                      if (entries.length > 0) void emptyAll();
                    },
                  },
                  ...(none
                    ? []
                    : [
                        {
                          label: "Restore this item",
                          onClick: () => openItems[0].onClick?.(),
                        },
                      ]),
                ]
              : [
                  ...(none
                    ? []
                    : [
                        {
                          label: "Open",
                          icon: art(chosen[0]),
                          onClick: () => chosen.forEach((e) => open(e)),
                          testID: "files-tool-open",
                        },
                      ]),
                  ...(itemItems[2].disabled
                    ? []
                    : [
                        {
                          label: "Share with",
                          menu: true,
                          onClick: () => itemItems[2].onClick?.(),
                          testID: "files-tool-share",
                        },
                      ]),
                  {
                    label: "New folder",
                    onClick: () => newFolder(),
                    testID: "files-tool-newfolder",
                  },
                ]),
          ]}
          right={[
            {
              label: "",
              icon:
                view === "icons"
                  ? "aero_view_icons"
                  : view === "list"
                    ? "aero_view_list"
                    : "aero_view_details",
              menu: true,
              onClick: openFrom("views"),
              testID: "files-tool-views",
            },
            {
              label: "",
              icon: "aero_preview_pane",
              on: preview,
              onClick: () => setPreview(!preview),
              testID: "files-tool-preview",
            },
            {
              label: "",
              icon: "aero_help",
              onClick: () => wm.open("about"),
              testID: "files-tool-help",
            },
          ]}
        />
      ) : (
        <>
          <Etched />
          <View
            style={{
              height: TOOL_H,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingX: 4,
              flexShrink: 0,
            }}
          >
            {tool(
              "Back",
              "files-back",
              back,
              history.current.back.length === 0,
            )}
            {tool(
              "Forward",
              "files-forward",
              forward,
              history.current.forward.length === 0,
            )}
            {tool("Up", "files-up", up, path === "/")}
            <View style={{ width: 6 }} />
            {tool("Cut", "files-tool-cut", () => take(true), none)}
            {tool("Copy", "files-tool-copy", () => take(false), none)}
            {tool(
              "Paste",
              "files-tool-paste",
              () => void paste(),
              fileClipboard.current === null,
            )}
            {tool("Delete", "files-tool-delete", () => void remove(), none)}
            <View style={{ width: 6 }} />
            {tool("Views", "files-tool-views", () =>
              setViewKind(
                view === "icons"
                  ? "list"
                  : view === "list"
                    ? "details"
                    : "icons",
              ),
            )}
          </View>
          <Address
            form={address}
            path={path}
            width={width}
            go={go}
            failed={failed}
          />
        </>
      )}
      <View style={{ flexDirection: "row", height: paneH, flexShrink: 0 }}>
        {showTree ? (
          <>
            {seven ? (
              <NavPane groups={places} width={treeW} height={paneH} />
            ) : (
              <Tree
                width={treeW}
                height={paneH}
                path={path}
                home={home}
                mounts={mounts}
                hidden={hidden}
                go={go}
              />
            )}
            <Splitter
              onMove={(dx) =>
                setTreeW((w) => Math.max(80, Math.min(width - 160, w + dx)))
              }
            />
          </>
        ) : null}
        <View
          testID="files-pane"
          style={{
            width: paneW,
            height: paneH,
            backgroundColor: seven ? PAGE : WHITE,
            ...(seven ? { padding: 2 } : SUNKEN),
          }}
          onMouseDown={press}
          onDoubleClick={(e) => {
            const hit = entryAt(e.localX, e.localY);
            // (What's in the Recycle Bin isn't opened: it's described.)
            if (hit !== null)
              bin ? setProps([join(path, hit.name)]) : open(hit);
          }}
          onWheel={(e) =>
            setScroll(
              Math.max(
                0,
                Math.min(
                  most,
                  at +
                    (e.deltaY > 0 ? 3 : -3) *
                      (view === "icons"
                        ? ICON_H / 2
                        : view === "list"
                          ? LIST_W / 3
                          : ROW),
                ),
              ),
            )
          }
        >
          <View
            style={{
              position: "absolute",
              left: 0,
              top,
              width: inW - (bar && !across ? 16 : 0),
              height: inH - top - (bar && across ? 16 : 0),
            }}
          >
            {shown.map(item)}
          </View>
          {view === "details" ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                height: HEAD_H,
                right: 0,
                ...(seven ? HEADERS : { backgroundColor: FACE }),
              }}
            >
              {columns.map((c, i) =>
                seven ? (
                  <SevenHeader
                    key={c.sort}
                    testID={`files-sort-${c.sort}`}
                    arrow={
                      sort.by === c.sort
                        ? sort.down
                          ? "down"
                          : "up"
                        : undefined
                    }
                    style={{
                      position: "absolute",
                      left: columns
                        .slice(0, i)
                        .reduce((a, x) => a + x.width, 0),
                      top: 0,
                      width: c.width,
                      height: HEAD_H,
                      paddingX: 6,
                    }}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setSort({
                        by: c.sort,
                        down: sort.by === c.sort && !sort.down,
                      });
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: FONT, color: HEADER_TEXT }}
                    >
                      {c.title}
                    </Text>
                  </SevenHeader>
                ) : (
                  <View
                    key={c.sort}
                    testID={`files-sort-${c.sort}`}
                    style={{
                      position: "absolute",
                      left: columns
                        .slice(0, i)
                        .reduce((a, x) => a + x.width, 0),
                      top: 0,
                      width: c.width,
                      height: 18,
                      ...RAISED,
                      paddingX: 5,
                      justifyContent: "center",
                    }}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setSort({
                        by: c.sort,
                        down: sort.by === c.sort && !sort.down,
                      });
                    }}
                  >
                    <Text
                      style={{ fontSize: FONT }}
                    >{`${c.title}${sort.by === c.sort ? (sort.down ? " ▾" : " ▴") : ""}`}</Text>
                  </View>
                ),
              )}
            </View>
          ) : null}
          {bar && !across ? (
            <View style={{ position: "absolute", right: 0, top }}>
              <ScrollBar
                vertical
                length={room}
                view={room}
                content={length}
                pos={at}
                onScroll={setScroll}
                line={view === "icons" ? ICON_H : ROW}
                testID="files-vscroll"
              />
            </View>
          ) : null}
          {bar && across ? (
            <View style={{ position: "absolute", left: 0, bottom: 0 }}>
              <ScrollBar
                vertical={false}
                length={room}
                view={room}
                content={length}
                pos={at}
                onScroll={setScroll}
                line={LIST_W}
                testID="files-hscroll"
              />
            </View>
          ) : null}
          {trouble !== null ? (
            <View
              style={{ position: "absolute", left: 14, top: 14, right: 14 }}
            >
              <Text
                testID="files-trouble"
                style={{ fontSize: FONT, color: 0x800000 }}
              >
                {trouble}
              </Text>
            </View>
          ) : null}
        </View>
        {previewW > 0 ? (
          <Preview
            path={one === null ? null : join(path, one.name)}
            entry={one}
            width={previewW}
          />
        ) : null}
      </View>
      {seven ? (
        <DetailsPane
          testID="files-status"
          icon={
            one !== null
              ? art(one)
              : bin
                ? entries.length > 0
                  ? RECYCLE_FULL
                  : RECYCLE_EMPTY
                : path === home
                  ? HOME
                  : none
                    ? FOLDER_OPEN
                    : FILE
          }
          title={
            one !== null
              ? one.name
              : none
                ? `${n} item${n === 1 ? "" : "s"}`
                : `${chosen.length} items selected`
          }
          kind={one !== null ? describeKind(one) : none ? free : ""}
          facts={
            one !== null
              ? [
                  ["Date modified:", fileTime(whenOf(one))],
                  ...(kindOf(one) === "folder"
                    ? []
                    : [["Size:", sizeText(one.stat.size)] as [string, string]]),
                  [
                    "Owner:",
                    String(
                      users.find((u) => u.uid === one.stat.uid)?.name ??
                        one.stat.uid,
                    ),
                  ],
                  [
                    "Permissions:",
                    typeLetter(one.stat.mode) + modeText(one.stat.mode),
                  ],
                ]
              : none
                ? []
                : [["Size:", sizeText(bytes)]]
          }
        />
      ) : (
        <View
          style={{
            height: STATUS_H,
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            paddingX: 2,
            flexShrink: 0,
          }}
        >
          <Pane
            grow
            testID="files-status"
            text={
              none
                ? `${n} item${n === 1 ? "" : "s"}${entries.length > n ? ` (and ${entries.length - n} hidden)` : ""}`
                : `${chosen.length} selected${bytes > 0 ? `, ${sizeText(bytes)}` : ""}`
            }
          />
          <Pane text={free} width={120} />
          <Pane
            text={
              one === null
                ? ""
                : `${typeLetter(one.stat.mode)}${modeText(one.stat.mode)} ${users.find((u) => u.uid === one.stat.uid)?.name ?? one.stat.uid}`
            }
            width={140}
          />
        </View>
      )}
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          y={seven ? NAV_H + MENU_H : MENU_H}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {context !== null ? (
        <MenuPopup
          menu={{
            name: "context",
            items: contextMenu,
            testID: "files-context",
          }}
          x={context.x}
          y={context.y}
          onClose={() => setContext(null)}
          onHelp={() => {}}
        />
      ) : null}
      {props !== null ? (
        <Properties
          paths={props}
          mounts={mounts}
          groups={groups}
          users={users}
          failed={failed}
          onClose={() => (setProps(null), load(path))}
        />
      ) : null}
      {sharing !== null ? (
        <SharingDialog
          path={sharing}
          onClose={() => setSharing(null)}
          failed={(why) => say(why)}
        />
      ) : null}
      {linking ? (
        <NewLink
          onClose={() => setLinking(false)}
          onOk={(name, to) => {
            setLinking(false);
            then(files.symlink(to, join(path, name)));
          }}
        />
      ) : null}
      {work !== null ? <Working {...work} /> : null}
      {message !== null ? (
        <MessageBox
          spec={message}
          area={{ w: width, h: height }}
          onClose={() => {
            setMessage(null);
            // (A button's answer comes first.)
            const none = unanswered.current;
            unanswered.current = null;
            if (none !== null) queueMicrotask(none);
          }}
        />
      ) : null}
    </View>
  );
}

/** "Copy of" what's copied beside itself. */
const copyName = (name: string): string =>
  name.startsWith("Copy of ") ? name : `Copy of ${name}`;

const HEADERS: Style = { backgroundColor: 0xffffff };

/** A file or a folder in the aero look: its row or its box lights up under the pointer, and stays lit when it's chosen. */
/** What an entry's picture looks like, no more than `size` pixels a side: undefined until it's read, and if it can't be. */
function useThumb(
  of: { path: string; entry: Entry } | undefined,
  size: number,
  framed: boolean,
): Surface | undefined {
  const [thumb, setThumb] = useState<Surface | undefined>(undefined);
  const key =
    of === undefined ? "" : `${of.path} ${of.entry.stat.mtime} ${size}`;
  useEffect(() => {
    let alive = true;
    setThumb(undefined);
    if (of !== undefined)
      void thumbOf(of.path, of.entry, size, framed).then((t) => {
        if (alive) setThumb(t);
      });
    return () => {
      alive = false;
    };
  }, [key]);
  return thumb;
}

/** How much of a text the preview pane reads. */
const PREVIEW_TEXT = 4096;
/** The preview pane: a picture, or the beginning of a text. */
function Preview({
  path,
  entry,
  width,
}: {
  path: string | null;
  entry: Entry | null;
  width: number;
}) {
  const kind = entry === null ? null : kindOf(entry);
  const thumb = useThumb(
    path !== null && entry !== null && kind === "picture"
      ? { path, entry }
      : undefined,
    width - 24,
    false,
  );
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setText(null);
    if (path !== null && kind === "text")
      sessionFiles()
        .readText(path, PREVIEW_TEXT)
        .then(
          (t) => alive && setText(t),
          () => {},
        );
    return () => {
      alive = false;
    };
  }, [path, kind, entry?.stat.mtime]);
  return (
    <View
      testID="files-preview"
      style={{
        width,
        flexShrink: 0,
        overflow: "hidden",
        backgroundColor: PAGE,
        padding: 12,
        ...(thumb === undefined && text === null
          ? { alignItems: "center", justifyContent: "center" }
          : thumb !== undefined
            ? { alignItems: "center" }
            : {}),
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          width: 1,
          backgroundColor: 0xd6e5f5,
        }}
      />
      {thumb !== undefined ? (
        <View
          image={thumb}
          style={{ width: thumb.width, height: thumb.height }}
        />
      ) : text !== null ? (
        <Text style={{ fontSize: SEVEN_FONT, color: 0x000000 }}>{text}</Text>
      ) : (
        <Text style={{ fontSize: SEVEN_FONT, color: 0x6d6d6d }}>
          {entry === null
            ? "Select a file to preview."
            : "No preview available."}
        </Text>
      )}
    </View>
  );
}

function Item7({
  place,
  icon,
  picture,
  name,
  on,
  dim,
  big,
  cells,
  renaming,
  testID,
}: {
  place: { x: number; y: number; w: number; h: number };
  icon: Art;
  /** It's a picture file, which is shown itself for its icon. */
  picture?: { path: string; entry: Entry };
  name: string;
  on: boolean;
  dim: boolean;
  /** Its name is under its icon, not beside it. */
  big: boolean;
  /** The details view's columns, the name first. */
  cells?: { width: number; text: string; right: boolean }[];
  renaming: { done: (to: string) => void; cancel: () => void } | null;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  const thumb = useThumb(picture, 48, true);
  const color = dim ? 0x6d6d6d : 0x000000;
  const label = (w: number, lines: number): ReactNode =>
    renaming !== null ? (
      <Rename
        name={name}
        width={w}
        onDone={renaming.done}
        onCancel={renaming.cancel}
      />
    ) : (
      <Text
        numberOfLines={lines}
        style={{
          fontSize: SEVEN_FONT,
          color,
          maxWidth: w,
          flexShrink: 1,
        }}
      >
        {name}
      </Text>
    );
  const [head, ...rest] = cells ?? [];
  return (
    <View
      testID={testID}
      style={{
        position: "absolute",
        left: place.x,
        top: place.y,
        width: place.w,
        height: place.h,
        ...(big
          ? { alignItems: "center", gap: 3, paddingTop: 4 }
          : {
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 3,
            }),
        ...rowStyle({ on, hover }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {thumb === undefined ? (
        <AppIcon icon={icon} size={big ? 48 : 16} />
      ) : (
        <View
          style={{
            width: 48,
            height: 48,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View
            image={thumb}
            style={{ width: thumb.width, height: thumb.height }}
          />
        </View>
      )}
      {label(
        big ? place.w - 6 : head === undefined ? place.w - 28 : head.width - 28,
        big ? 2 : 1,
      )}
      {rest.map((c, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left:
              head.width + rest.slice(0, i).reduce((a, x) => a + x.width, 0),
            top: 0,
            bottom: 0,
            width: c.width,
            paddingX: 6,
            justifyContent: "center",
            alignItems: c.right ? "end" : "start",
          }}
        >
          <Text
            numberOfLines={1}
            style={{ fontSize: SEVEN_FONT, color: 0x6d6d6d }}
          >
            {c.text}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A sunken piece of the status bar. */
function Pane({
  text,
  width,
  grow,
  testID,
}: {
  text: string;
  width?: number;
  grow?: boolean;
  testID?: string;
}) {
  const { STATUS, FONT } = useControlColors();
  return (
    <View
      style={{
        height: 18,
        ...(grow ? { flexGrow: 1, flexShrink: 1 } : { width, flexShrink: 0 }),
        ...STATUS,
        paddingX: 5,
        justifyContent: "center",
      }}
    >
      <Text testID={testID} numberOfLines={1} style={{ fontSize: FONT }}>
        {text}
      </Text>
    </View>
  );
}

function Splitter({ onMove }: { onMove: (dx: number) => void }) {
  const { FACE } = useControlColors();
  const seven = useSeven();
  const from = useRef<number | null>(null);
  return (
    <View
      style={{
        width: 4,
        flexShrink: 0,
        ...(seven ? { backgroundColor: PAGE } : { backgroundColor: FACE }),
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        from.current = e.x;
      }}
      onMouseMove={(e) => {
        if (from.current === null || !(e.buttons & 1)) return;
        onMove(e.x - from.current);
        from.current = e.x;
      }}
      onMouseUp={() => (from.current = null)}
    >
      {seven ? (
        <View style={{ width: 1, flexGrow: 1, backgroundColor: 0xd6e5f5 }} />
      ) : null}
    </View>
  );
}

/** An item's name, being typed. */
function Rename({
  name,
  width,
  onDone,
  onCancel,
}: {
  name: string;
  width: number;
  onDone: (to: string) => void;
  onCancel: () => void;
}) {
  const form = useForm(["name"]);
  const [text, setText] = useState(name);
  return (
    <FormView
      form={form}
      onEnter={() => onDone(text)}
      onEscape={onCancel}
      style={{ flexGrow: 0 }}
    >
      <TextInput
        form={form}
        name="name"
        value={text}
        onChange={setText}
        width={width}
        testID="files-rename-field"
      />
    </FormView>
  );
}

/** The folder's path while it's typed, and what Enter and Escape do with it. */
function useAddress(
  form: Form,
  path: string,
  go: (p: string) => void,
  failed: (e: unknown) => void,
): {
  text: string;
  setText: (t: string) => void;
  enter: () => void;
  escape: () => void;
} {
  const [text, setText] = useState(path);
  useEffect(() => {
    setText(path);
    form.setFocus("none");
  }, [path]);
  const enter = (): void => {
    const files = sessionFiles();
    const p = join(
      path,
      text === "~" || text.startsWith("~/")
        ? homeFolder() + text.slice(1)
        : text,
    );
    files
      .stat(p)
      .then((s) => ((s.mode & 0o170000) === 0o040000 ? go(p) : go(dirname(p))))
      .catch(failed);
    form.setFocus("none");
  };
  const escape = (): void => {
    setText(path);
    form.setFocus("none");
  };
  return { text, setText, enter, escape };
}

/** The same in the aero look: buttons, until it's pressed beside them, and what's looked for. */
function SevenAddress({
  form,
  path,
  go,
  failed,
  setFind,
  ...rest
}: {
  form: Form;
  path: string;
  width: number;
  icon: Art;
  go: (p: string) => void;
  failed: (e: unknown) => void;
  find: string;
  setFind: (t: string) => void;
  back: (() => void) | null;
  forward: (() => void) | null;
  refresh: () => void;
  recent: (x: number) => void;
}) {
  const { text, setText, enter, escape } = useAddress(form, path, go, failed);
  return (
    <FormView
      form={form}
      onEnter={() => (form.focus === "path" ? enter() : form.setFocus("none"))}
      onEscape={() => {
        if (form.focus === "find") setFind("");
        escape();
      }}
      style={{ flexGrow: 0, flexShrink: 0 }}
    >
      <NavBar
        form={form}
        path={path}
        go={go}
        text={text}
        setText={setText}
        setFind={setFind}
        {...rest}
      />
    </FormView>
  );
}

/** The folder's path, to be read and typed. */
function Address({
  form,
  path,
  width,
  go,
  failed,
}: {
  form: Form;
  path: string;
  width: number;
  go: (p: string) => void;
  failed: (e: unknown) => void;
}) {
  const { FONT } = useControlColors();
  const { text, setText, enter, escape } = useAddress(form, path, go, failed);
  return (
    <View style={{ height: ADDRESS_H, paddingX: 6, flexShrink: 0 }}>
      <FormView
        form={form}
        onEnter={enter}
        onEscape={escape}
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <Text style={{ fontSize: FONT }}>Address</Text>
        <TextInput
          form={form}
          name="path"
          value={text}
          onChange={setText}
          width={Math.max(60, width - 58)}
          testID="files-address"
        />
      </FormView>
    </View>
  );
}

// ------------------------------------------------------------ the tree

type Branch = {
  path: string;
  name: string;
  depth: number;
  open: boolean;
  leaf: boolean;
  icon: Art;
};

function Tree({
  width,
  height,
  path,
  home,
  mounts,
  hidden,
  go,
}: {
  width: number;
  height: number;
  path: string;
  home: string;
  mounts: MountInfo[];
  hidden: boolean;
  go: (p: string) => void;
}) {
  const { WHITE, SUNKEN, SHADOW, BLACK, NAVY, FONT } = useControlColors();
  const seven = useSeven();
  const { ROW } = useSizes();
  const [hover, setHover] = useState(-1);
  /** Folders in those that are open. */
  const [inside, setInside] = useState<Record<string, string[]>>({});
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set(["/"]));
  const [top, setTop] = useState(0);
  const watching = useRef(new Map<string, () => void>());
  const load = (p: string): void => {
    sessionFiles()
      .list(p)
      .then((all) =>
        setInside((i) => ({
          ...i,
          [p]: all
            .filter((e) => kindOf(e) === "folder" && !isLinkEntry(e))
            .sort(byName)
            .map((e) => e.name),
        })),
      )
      .catch(() => setInside((i) => ({ ...i, [p]: [] })));
  };
  const expand = (p: string): void => {
    if (watching.current.has(p)) return;
    watching.current.set(p, () => {});
    load(p);
    sessionFiles()
      .watch(p, () => load(p))
      .then((stop) => {
        if (watching.current.has(p)) watching.current.set(p, stop);
        else stop();
      })
      .catch(() => {});
  };
  useEffect(
    () => () => {
      for (const stop of watching.current.values()) stop();
      watching.current.clear();
    },
    [],
  );
  // What leads to the folder that's shown is open.
  useEffect(() => {
    const next = new Set(open);
    for (let p = path; p !== "/";) {
      p = dirname(p);
      next.add(p);
    }
    if (next.size !== open.size) setOpen(next);
  }, [path]);
  useEffect(() => {
    for (const p of open) expand(p);
    for (const [p, stop] of watching.current)
      if (!open.has(p)) {
        stop();
        watching.current.delete(p);
      }
  }, [open]);
  const toggle = (p: string): void => {
    const next = new Set(open);
    if (!next.delete(p)) next.add(p);
    setOpen(next);
  };

  const rows: Branch[] = [];
  const icon = (p: string): Art =>
    p === home
      ? HOME
      : mounts.some((m) => m.path === p)
        ? DISK
        : p === path
          ? FOLDER_OPEN
          : FOLDER;
  const add = (p: string, name: string, depth: number): void => {
    const is = open.has(p);
    const kids = inside[p]?.filter((k) => hidden || !k.startsWith("."));
    rows.push({
      path: p,
      name,
      depth,
      open: is,
      leaf: is && kids !== undefined && kids.length === 0,
      icon: icon(p),
    });
    if (is) for (const k of kids ?? []) add(join(p, k), k, depth + 1);
  };
  rows.push({
    path: home,
    name: "Home",
    depth: 0,
    open: false,
    leaf: true,
    icon: HOME,
  });
  add("/", "/", 0);
  const fit = Math.max(1, Math.floor((height - 4) / ROW));
  const most = Math.max(0, rows.length - fit);
  const first = Math.min(top, most);
  // (Home stands for it, unless the tree shows where it is.)
  const here = rows.findIndex((r, i) => r.path === path && i > 0);
  useEffect(() => {
    if (here < 0) return;
    if (here < first) setTop(here);
    else if (here >= first + fit) setTop(here - fit + 1);
  }, [here, path]);
  const bar = most > 0;
  return (
    <View
      style={{
        width,
        height,
        backgroundColor: WHITE,
        ...(seven ? { padding: 2 } : SUNKEN),
        flexShrink: 0,
      }}
      testID="files-tree"
      onWheel={(e) =>
        setTop(Math.max(0, Math.min(most, first + (e.deltaY > 0 ? 3 : -3))))
      }
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: width - 4 - (bar ? 16 : 0),
          bottom: 0,
        }}
      >
        {rows.slice(first, first + fit).map((r, i) => {
          const on = first + i === here || (here < 0 && r.path === path);
          return (
            <View
              key={`${r.path} ${first + i === 0}`}
              testID={`files-tree-${r.path}`}
              style={{
                height: ROW,
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingLeft: 3 + r.depth * 14,
                flexShrink: 0,
                ...(seven ? rowStyle({ on, hover: hover === first + i }) : {}),
              }}
              onMouseDown={(e) => {
                if (e.button === 0) go(r.path);
              }}
              onDoubleClick={() => r.leaf || toggle(r.path)}
              onMouseEnter={() => seven && setHover(first + i)}
              onMouseLeave={() => seven && setHover(-1)}
            >
              {seven && !r.leaf ? (
                <View
                  style={{
                    width: 11,
                    height: 15,
                    flexShrink: 0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    toggle(r.path);
                  }}
                >
                  <Triangle
                    way={r.open ? "down" : "right"}
                    color={r.open ? 0x595959 : 0xa6a6a6}
                  />
                </View>
              ) : r.leaf ? (
                <View style={{ width: 9, flexShrink: 0 }} />
              ) : (
                <View
                  style={{
                    width: 9,
                    height: 9,
                    borderWidth: 1,
                    borderColor: SHADOW,
                    backgroundColor: WHITE,
                    flexShrink: 0,
                  }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    toggle(r.path);
                  }}
                >
                  <View
                    style={{
                      position: "absolute",
                      left: 1,
                      top: 3,
                      width: 5,
                      height: 1,
                      backgroundColor: BLACK,
                    }}
                  />
                  {r.open ? null : (
                    <View
                      style={{
                        position: "absolute",
                        left: 3,
                        top: 1,
                        width: 1,
                        height: 5,
                        backgroundColor: BLACK,
                      }}
                    />
                  )}
                </View>
              )}
              <AppIcon icon={r.icon} size={16} />
              <View
                style={{
                  backgroundColor: on && !seven ? NAVY : undefined,
                  paddingX: 2,
                  flexShrink: 1,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: FONT,
                    color: on && !seven ? WHITE : BLACK,
                  }}
                >
                  {r.name}
                </Text>
              </View>
            </View>
          );
        })}
      </View>
      {bar ? (
        <View style={{ position: "absolute", right: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={height - 4}
            view={fit}
            content={rows.length}
            pos={first}
            onScroll={setTop}
            line={1}
          />
        </View>
      ) : null}
    </View>
  );
}

// ------------------------------------------------------------ dialogs

function Working({
  title,
  text,
  done,
  total,
  job,
}: {
  title: string;
  text: string;
  done: number;
  total: number;
  job: Job;
}) {
  const { FACE, FAMILY, BLACK, FONT, SUNKEN, WHITE, NAVY } = useControlColors();
  const seven = useSeven();
  const form = useForm(["cancel"]);
  const part = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <OwnedWindow
      title={title}
      width={340}
      height={104}
      onClose={() => (job.cancelled = true)}
      testID="files-working"
    >
      <FormView
        form={form}
        onEscape={() => (job.cancelled = true)}
        style={{
          padding: 12,
          gap: 10,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <Text numberOfLines={1} style={{ fontSize: FONT }}>
          {text}
        </Text>
        {seven ? (
          <ProgressBar part={part} width={316} />
        ) : (
          <View
            style={{
              height: 18,
              width: 316,
              ...SUNKEN,
              backgroundColor: WHITE,
            }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                bottom: 0,
                width: Math.round(312 * part),
                backgroundColor: NAVY,
              }}
            />
          </View>
        )}
        <View style={{ alignItems: "end" }}>
          <PushButton
            label="Cancel"
            onClick={() => (job.cancelled = true)}
            testID="files-working-cancel"
          />
        </View>
      </FormView>
    </OwnedWindow>
  );
}

function NewLink({
  onOk,
  onClose,
}: {
  onOk: (name: string, to: string) => void;
  onClose: () => void;
}) {
  const { FONT, FACE, FAMILY, BLACK } = useControlColors();
  const form = useForm(["name", "to"]);
  const [name, setName] = useState("Link");
  const [to, setTo] = useState("");
  const ok = (): void => {
    if (name !== "" && !name.includes("/") && to !== "") onOk(name, to);
  };
  const row = (label: string, field: ReactNode): ReactNode => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ width: 60 }}>
        <Text style={{ fontSize: FONT }}>{label}</Text>
      </View>
      {field}
    </View>
  );
  return (
    <OwnedWindow
      title="New Link"
      width={400}
      height={96}
      onClose={onClose}
      testID="files-link-dialog"
    >
      <FormView
        form={form}
        onEnter={ok}
        onEscape={onClose}
        style={{
          padding: 12,
          gap: 12,
          flexDirection: "row",
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <View style={{ gap: 8 }}>
          {row(
            "Name:",
            <TextInput
              form={form}
              name="name"
              value={name}
              onChange={setName}
              width={220}
              testID="files-link-name"
            />,
          )}
          {row(
            "Leads to:",
            <TextInput
              form={form}
              name="to"
              value={to}
              onChange={setTo}
              width={220}
              testID="files-link-to"
              placeholder="/path, or a path from here"
            />,
          )}
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={ok}
            testID="files-link-ok"
          />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </FormView>
    </OwnedWindow>
  );
}

type Named = { name: string };
function Properties({
  paths,
  mounts,
  users,
  groups,
  failed,
  onClose,
}: {
  paths: string[];
  mounts: MountInfo[];
  users: readonly (Named & { uid: number })[];
  groups: readonly (Named & { gid: number })[];
  failed: (e: unknown) => void;
  onClose: () => void;
}) {
  const { FONT, FACE, FAMILY, BLACK } = useControlColors();
  const seven = useSeven();
  const files = sessionFiles();
  const path = paths[0];
  const many = paths.length > 1;
  const form = useForm(["owner", "group"], "");
  const [stat, setStat] = useState<Stat | null>(null);
  const [target, setTarget] = useState("");
  const [leads, setLeads] = useState(0);
  const [size, setSize] = useState("");
  const [inside, setInside] = useState("");
  const [mode, setMode] = useState(0);
  const [owner, setOwner] = useState("");
  const [group, setGroup] = useState("");
  const nameOf = (uid: number): string =>
    users.find((u) => u.uid === uid)?.name ?? String(uid);
  const groupOf = (gid: number): string =>
    groups.find((g) => g.gid === gid)?.name ?? String(gid);
  const mount = many ? undefined : mounts.find((m) => m.path === path);
  useEffect(() => {
    const job = newJob();
    void (async () => {
      try {
        const s = await files.stat(path, false);
        const link = (s.mode & 0o170000) === 0o120000;
        if (link) {
          setTarget(await files.readlink(path));
          setLeads((await files.find(path))?.mode ?? 0);
        }
        setStat(s);
        setMode(s.mode & 0o7777);
        setOwner(nameOf(s.uid));
        setGroup(groupOf(s.gid));
        const sum = { bytes: 0, files: 0, folders: 0 };
        let drawn = 0;
        const draw = (): void => {
          setSize(`${sizeText(sum.bytes)} (${sum.bytes} bytes)`);
          setInside(
            `${sum.files} file${sum.files === 1 ? "" : "s"}, ${sum.folders} folder${sum.folders === 1 ? "" : "s"}`,
          );
        };
        for (const p of paths) {
          const m = await files.measure(p, job);
          sum.bytes += m.bytes;
          sum.files += m.files;
          sum.folders += m.folders;
          if (performance.now() - drawn > 100) {
            drawn = performance.now();
            draw();
          }
        }
        draw();
      } catch (e) {
        if (!job.cancelled) {
          onClose();
          failed(e);
        }
      }
    })();
    return () => {
      job.cancelled = true;
    };
  }, []);
  if (stat === null) return null;
  const me = currentUser();
  const mine = me !== null && (me.uid === 0 || me.uid === stat.uid);
  const link = (stat.mode & 0o170000) === 0o120000;
  const entry = { name: basename(path), stat, target, leads };
  const ok = (): void => {
    void (async () => {
      try {
        const uid =
          users.find((u) => u.name === owner)?.uid ??
          (/^\d+$/.test(owner) ? Number(owner) : null);
        const gid =
          groups.find((g) => g.name === group)?.gid ??
          (/^\d+$/.test(group) ? Number(group) : null);
        if (uid === null || gid === null)
          throw new FsError("EINVAL", uid === null ? owner : group);
        for (const p of paths) {
          const s = many ? await files.stat(p, false) : stat;
          if ((s.mode & 0o170000) === 0o120000) continue;
          if (!many && (uid !== s.uid || gid !== s.gid))
            await files.chown(
              p,
              uid !== s.uid ? uid : -1,
              gid !== s.gid ? gid : -1,
            );
          if ((s.mode & 0o7777) !== mode) await files.chmod(p, mode);
        }
        onClose();
      } catch (e) {
        failed(e);
        onClose();
      }
    })();
  };
  const row = (label: string, value: ReactNode): ReactNode => (
    <View
      style={{
        flexDirection: "row",
        gap: 6,
        minHeight: 15,
        alignItems: "center",
      }}
    >
      <View style={{ width: 70, flexShrink: 0 }}>
        <Text style={{ fontSize: FONT }}>{label}</Text>
      </View>
      {typeof value === "string" ? (
        <Text numberOfLines={2} style={{ fontSize: FONT, flexShrink: 1 }}>
          {value}
        </Text>
      ) : (
        value
      )}
    </View>
  );
  const bit = (b: number, label: string): ReactNode => (
    <View style={{ width: 74 }}>
      <CheckBox
        label={label}
        on={(mode & b) !== 0}
        onToggle={() => mine && setMode(mode ^ b)}
        testID={`files-mode-${b.toString(8)}`}
      />
    </View>
  );
  return (
    <OwnedWindow
      title={
        many
          ? `Properties of ${paths.length} items`
          : `Properties of ${basename(path)}`
      }
      width={seven ? 367 : 356}
      height={(link ? 300 : 398) + (seven ? 24 : 0)}
      onClose={onClose}
      testID="files-props"
    >
      <FormView
        form={form}
        onEnter={ok}
        onEscape={onClose}
        style={{
          padding: seven ? 7 : 12,
          gap: 6,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <SheetPage tab="General">
          <View style={{ flexDirection: "row", gap: 14, alignItems: "center" }}>
            <AppIcon
              icon={
                many
                  ? FILE
                  : mount !== undefined
                    ? DISK
                    : path === "/"
                      ? DISK
                      : artOf(entry)
              }
              size={32}
            />
            <Text
              testID="files-props-name"
              numberOfLines={1}
              style={{ fontSize: FONT, flexShrink: 1 }}
            >
              {many ? `${paths.length} items` : basename(path)}
            </Text>
          </View>
          <Etched />
          {many
            ? null
            : row(
                "Type:",
                mount !== undefined
                  ? `Filesystem (${mount.type})`
                  : describeKind(entry),
              )}
          {row("Location:", dirname(path))}
          {row("Size:", size)}
          {row("Contains:", inside)}
          {link ? row("Leads to:", target) : null}
          {mount !== undefined
            ? row(
                "Free:",
                `${sizeText(mount.available * 4096)} of ${sizeText(mount.total * 4096)}`,
              )
            : null}
          {many ? null : row("Modified:", fileTime(stat.mtime))}
          {many ? null : row("Accessed:", fileTime(stat.atime))}
          {many
            ? null
            : row(
                "Owner:",
                <View
                  style={{ flexDirection: "row", gap: 6, alignItems: "center" }}
                >
                  <TextInput
                    form={form}
                    name="owner"
                    value={owner}
                    onChange={setOwner}
                    width={96}
                    disabled={me?.uid !== 0 || link}
                    testID="files-props-owner"
                  />
                  <Text style={{ fontSize: FONT }}>Group:</Text>
                  <TextInput
                    form={form}
                    name="group"
                    value={group}
                    onChange={setGroup}
                    width={96}
                    disabled={!mine || link}
                    testID="files-props-group"
                  />
                </View>,
              )}
          {link ? null : (
            <Group label={`Permissions: ${modeText(mode)}`}>
              {(
                [
                  ["Owner", 0o100],
                  ["Group", 0o10],
                  ["Others", 0o1],
                ] as const
              ).map(([label, x]) => (
                <View
                  key={label}
                  style={{ flexDirection: "row", alignItems: "center" }}
                >
                  <View style={{ width: 58 }}>
                    <Text style={{ fontSize: FONT }}>{label}</Text>
                  </View>
                  {bit(4 * x, "Read")}
                  {bit(2 * x, "Write")}
                  {bit(x, kindOf(entry) === "folder" ? "Search" : "Execute")}
                </View>
              ))}
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <View style={{ width: 58 }}>
                  <Text style={{ fontSize: FONT }}>Special</Text>
                </View>
                {bit(0o4000, "Set-UID")}
                {bit(0o2000, "Set-GID")}
                {bit(0o1000, "Sticky")}
              </View>
            </Group>
          )}
        </SheetPage>
        {seven ? null : <View style={{ flexGrow: 1 }} />}
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={ok}
            testID="files-props-ok"
          />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </FormView>
    </OwnedWindow>
  );
}
