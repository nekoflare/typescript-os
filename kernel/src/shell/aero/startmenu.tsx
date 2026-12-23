// The aero look's start menu, Windows 7's: a white pane in glass with the
// programs one uses, All Programs (which takes the pane's place), and a field
// that finds programs and files as one types; beside it, on darker glass, the
// places there are, whose it is on top, and Shut down with an arrow for the
// other ways to end.
//
// The menu doesn't have the keyboard (only windows do): while it's open the
// desktop gives it the keys that are for the field, by startKey().
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { create } from "zustand";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import type { IconName, Surface } from "@/fb";
import { isDirectory, join, modeOf } from "@/fs/client";
import type { Entry } from "@/fs/client";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "@/globals";
import { currentUser, sessionFiles, useSession } from "@/session";
import { findAccount } from "@/accounts";
import { MENU_APPS } from "../app-list";
import type { App } from "../app-list";
import type { MenuItem } from "../apps/paint/widgets";
import { artOf } from "../filetypes";
import { log } from "../log";
import { pictureOf } from "../logon";
import type { End } from "../logon";
import { useTheme } from "../theme";
import { AppIcon, ScrollView } from "../ui";
import type { WM } from "../wm";
import {
  CORNER,
  HOT,
  SELECTED,
  START,
  START_BUTTON,
  START_PLACE_HOT,
  START_SHADE,
  TASKBAR_H,
  glassOf,
} from "./glass";
import {
  AeroMenu,
  Arrow,
  MENU_SHADOW,
  MENU_SHADOW_LOOK,
  aeroMenuHeight,
} from "./menu";
import { UserTile } from "./user-tile";

/** What the pane has at first, from the top; the rest is under All Programs. */
const FAVORITES = [
  "terminal",
  "notes",
  "calculator",
  "paint",
  "video",
  "chess",
  "minesweeper",
  "chromeball",
  "doom",
];
const ROW_H = 38;
const SMALL_ROW_H = 22;

// ---- The search field ----

type Search = {
  text: string;
  /** Which of what was found Enter opens. */
  at: number;
};
const useSearch = create<Search>(() => ({ text: "", at: 0 }));
/** The chosen one is opened; set while the menu shows. */
let openChosen: () => void = () => {};

/** A key while the start menu is open: whether it was the menu's. */
export function startKey(e: KeyEvent): boolean {
  const { text, at } = useSearch.getState();
  if (e.key === "Backspace")
    useSearch.setState({ text: [...text].slice(0, -1).join(""), at: 0 });
  else if (e.key === "Escape" && text !== "")
    useSearch.setState({ text: "", at: 0 });
  else if (e.key === "ArrowDown" && text !== "")
    useSearch.setState({ at: at + 1 });
  else if (e.key === "ArrowUp" && text !== "")
    useSearch.setState({ at: Math.max(0, at - 1) });
  else if (e.key === "Enter") openChosen();
  else if ([...e.key].length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (text.length < 100) useSearch.setState({ text: text + e.key, at: 0 });
  } else return false;
  return true;
}

/** The files found, and where. */
type Found = { path: string; name: string; entry: Entry };
/** How many are shown, how many folders are looked into for them, and how deep. */
const FOUND_MAX = 8;
const FOLDERS_MAX = 400;
const DEPTH_MAX = 6;

/** Files of who's logged on with `text` in their names, the nearest to their home first; `alive` says whether anybody still wants them. */
async function findFiles(
  text: string,
  alive: () => boolean,
  tell: (found: Found[]) => void,
): Promise<void> {
  const home = currentUser()?.home;
  if (home === undefined) return;
  const files = sessionFiles();
  const found: Found[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: home, depth: 0 }];
  for (let i = 0; i < queue.length && i < FOLDERS_MAX; i++) {
    const { dir, depth } = queue[i];
    let list: Entry[];
    try {
      list = await files.list(dir);
    } catch {
      continue;
    }
    if (!alive()) return;
    let more = false;
    for (const entry of list) {
      // (Hidden ones aren't looked for.)
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase().includes(text)) {
        found.push({ path, name: entry.name, entry });
        more = true;
      }
      // (Not through links: they may lead back.)
      if (isDirectory(entry.stat.mode) && depth < DEPTH_MAX)
        queue.push({ dir: path, depth: depth + 1 });
    }
    if (more) tell(found.slice(0, FOUND_MAX));
    if (found.length >= FOUND_MAX) return;
  }
}

/** What's between the words of a title. (jsosc's runtime has no \p{L}.) */
const BETWEEN = /[\s!-/:-@[-`{-~]+/;

/** The program called `text` comes first, then those with words that start with it, then those with it anywhere. */
function findPrograms(text: string): App[] {
  const rank = (a: App): number => {
    const title = a.title.toLowerCase();
    if (title === text) return -1;
    if (title.startsWith(text)) return 0;
    if (title.split(BETWEEN).some((w) => w.startsWith(text))) return 1;
    if (title.includes(text) || a.blurb.toLowerCase().includes(text)) return 2;
    return 3;
  };
  return MENU_APPS()
    .map((a) => ({ a, r: rank(a) }))
    .filter(({ r }) => r < 3)
    .sort((x, y) => x.r - y.r)
    .map(({ a }) => a);
}

// ---- Parts ----

/** A row of the white pane: light blue under the pointer. */
function PaneRow({
  testID,
  icon,
  size,
  label,
  chosen,
  bold,
  onClick,
}: {
  testID: string;
  icon: IconName | Surface;
  size: 16 | 32;
  label: string;
  chosen?: boolean;
  bold?: boolean;
  onClick: () => void;
}) {
  const [hover, setHover] = useState(false);
  const lit = chosen ? SELECTED : hover ? HOT : null;
  return (
    <View
      testID={testID}
      style={{
        height: size === 32 ? ROW_H : SMALL_ROW_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingLeft: size === 32 ? 1 : 7,
        paddingRight: 6,
        borderWidth: 1,
        borderColor: lit?.edge ?? 0,
        borderAlpha: lit === null ? 0 : 255,
        borderRadius: 3,
        innerBorder: lit?.light,
        gradient: lit?.gradient,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <AppIcon icon={icon} size={size} />
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
        <Text
          numberOfLines={1}
          style={{
            // (It's a pixel above the middle, here and below, as Windows sets it.)
            marginBottom: 2,
            fontSize: 12,
            color: 0x000000,
            fontWeight: bold ? "bold" : "normal",
          }}
        >
          {label}
        </Text>
      </View>
    </View>
  );
}

/** All Programs, or Back. */
function Turn({ back, onClick }: { back: boolean; onClick: () => void }) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={back ? "menu-back" : "menu-programs"}
      style={{
        height: 28,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 8,
        gap: 23,
        borderWidth: 1,
        borderColor: HOT.edge,
        borderAlpha: hover ? 255 : 0,
        borderRadius: 3,
        innerBorder: hover ? HOT.light : undefined,
        gradient: hover ? HOT.gradient : undefined,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      {back ? (
        <View style={{ flexDirection: "row", alignItems: "center", height: 7 }}>
          {[1, 3, 5, 7].map((h) => (
            <View
              key={h}
              style={{ width: 1, height: h, backgroundColor: 0x000000 }}
            />
          ))}
        </View>
      ) : (
        <Arrow color={0x000000} rows={11} />
      )}
      <Text style={{ fontSize: 12, color: 0x000000 }}>
        {back ? "Back" : "All Programs"}
      </Text>
    </View>
  );
}

/** The search field, with a caret that blinks, for the desktop's keys go to it. */
function SearchField(): ReactNode {
  const text = useSearch((s) => s.text);
  const [on, setOn] = useState(true);
  useEffect(() => {
    setOn(true);
    const t = setInterval(() => setOn((v) => !v), 530);
    return () => clearInterval(t);
  }, [text]);
  const caret = (
    <View
      style={{
        width: 1,
        height: 15,
        backgroundColor: 0x000000,
        backgroundAlpha: on ? 255 : 0,
      }}
    />
  );
  return (
    <View
      testID="menu-search"
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 8,
        paddingRight: 4,
        borderWidth: 1,
        borderColor: 0x747575,
        backgroundColor: 0xffffff,
      }}
    >
      {/* (Its upper edge is darker.) */}
      <View
        style={{
          position: "absolute",
          left: -1,
          right: -1,
          top: -1,
          height: 1,
          backgroundColor: 0x3f4040,
        }}
      />
      {/* (Before the hint, and not in its way.) */}
      {text === "" ? (
        <View style={{ position: "absolute", left: 6, top: 3 }}>{caret}</View>
      ) : null}
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 0,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            marginBottom: 2,
            fontSize: 12,
            color: text === "" ? 0x707070 : 0x000000,
            fontStyle: text === "" ? "italic" : "normal",
          }}
        >
          {text === "" ? "Search programs and files" : text}
        </Text>
        {text === "" ? null : caret}
      </View>
      {text === "" ? (
        <Lens />
      ) : (
        <View
          testID="menu-search-clear"
          style={{ width: 16, alignItems: "center" }}
          onClick={() => useSearch.setState({ text: "", at: 0 })}
        >
          <Text style={{ fontSize: 14, color: 0x4a5a70 }}>×</Text>
        </View>
      )}
    </View>
  );
}
/** The field's lens. */
function Lens(): ReactNode {
  return (
    <View style={{ width: 14, height: 14 }}>
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          width: 10,
          height: 10,
          borderWidth: 2,
          borderColor: 0x3a7bbf,
          borderRadius: 5,
        }}
      />
      {[0, 1, 2, 3].map((i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: i,
            bottom: i,
            width: 2,
            height: 2,
            backgroundColor: 0x3a7bbf,
          }}
        />
      ))}
    </View>
  );
}

type Place = {
  id: string;
  label: string;
  icon: IconName | Surface;
  open: () => void;
};
/** A place in the right column: a pane of light under the pointer. */
function PlaceRow({
  place,
  onHover,
}: {
  place: Place;
  onHover: (on: boolean) => void;
}) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={`menu-${place.id}`}
      style={{
        height: 35,
        paddingBottom: 2,
        justifyContent: "center",
        paddingLeft: 8,
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: hover ? 190 : 0,
        borderRadius: 3,
        innerBorder: hover ? { color: 0xf5ffff, alpha: 80 } : undefined,
        gradient: hover ? START_PLACE_HOT : undefined,
      }}
      onMouseEnter={() => {
        setHover(true);
        onHover(true);
      }}
      onMouseLeave={() => {
        setHover(false);
        onHover(false);
      }}
      onClick={place.open}
    >
      <Text numberOfLines={1} style={{ fontSize: 12, color: 0xffffff }}>
        {place.label}
      </Text>
    </View>
  );
}

/** Shut down, or the arrow beside it. */
function EndButton({
  testID,
  width,
  corners,
  pressed,
  onClick,
  children,
}: {
  testID: string;
  width: number;
  corners: [number, number, number, number];
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const look =
    START_BUTTON[pressed || down ? "pressed" : hover ? "hover" : "rest"];
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 22,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: look.edge,
        borderRadius: corners,
        innerBorder: { color: 0xfcfcfc, alpha: look.light },
        gradient: look.gradient,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {children}
    </View>
  );
}

// ---- The menu ----

export function AeroStartMenu({
  wm,
  close,
  onEnd,
  openFile,
}: {
  wm: WM;
  close: () => void;
  onEnd: (what: End) => void;
  openFile: (f: Found) => void;
}) {
  const { theme } = useTheme();
  const user = useSession((s) => s.user);
  const account = user === null ? undefined : findAccount(user.name);
  const [all, setAll] = useState(false);
  const [ends, setEnds] = useState(false);
  const { text, at } = useSearch();
  const [files, setFiles] = useState<Found[]>([]);
  /** The place under the pointer: its picture takes the user's place. */
  const [place, setPlace] = useState<Place | null>(null);
  useEffect(() => {
    useSearch.setState({ text: "", at: 0 });
    return () => {
      openChosen = () => {};
    };
  }, []);
  const wanted = text.trim().toLowerCase();
  const programs = wanted === "" ? [] : findPrograms(wanted).slice(0, 10);
  const run = useRef(0);
  useEffect(() => {
    const n = ++run.current;
    setFiles([]);
    if (wanted === "") return;
    // (Once the typing pauses.)
    const t = setTimeout(
      () => void findFiles(wanted, () => run.current === n, setFiles),
      150,
    );
    return () => {
      clearTimeout(t);
      run.current++;
    };
  }, [wanted]);

  const launch = (id: string) => {
    close();
    wm.open(id);
  };
  const show = (f: Found) => {
    close();
    openFile(f);
  };
  const found = programs.length + files.length;
  const chosen = found === 0 ? -1 : Math.min(at, found - 1);
  openChosen = () => {
    if (chosen < 0) return;
    if (chosen < programs.length) launch(programs[chosen].id);
    else show(files[chosen - programs.length]);
  };

  /** One of the user's folders, made if it isn't there yet. */
  const folder = (name: string) => () => {
    close();
    if (user === null) return;
    const dir = join(user.home, name);
    void (async () => {
      try {
        if ((await sessionFiles().find(dir)) === null)
          await sessionFiles().mkdir(dir, 0o755);
        wm.open("files", dir);
      } catch (e) {
        log("shell", `${dir}: ${e instanceof Error ? e.message : String(e)}`);
        wm.open("files", user.home);
      }
    })();
  };
  const picture = account === undefined ? "user" : pictureOf(account);
  const places: (Place | null)[] = [
    {
      id: "home",
      label: account?.fullName || user?.name || "",
      icon: picture,
      open: () => (close(), wm.open("files", user?.home)),
    },
    {
      id: "documents",
      label: "Documents",
      icon: "text_file",
      open: folder("Documents"),
    },
    {
      id: "pictures",
      label: "Pictures",
      icon: "picture_file",
      open: folder("Pictures"),
    },
    { id: "music", label: "Music", icon: "sound_file", open: folder("Music") },
    null,
    {
      id: "computer",
      label: "Computer",
      icon: "dev_computer",
      open: () => (close(), wm.open("files", "/")),
    },
    {
      id: "network",
      label: "Network",
      icon: "dev_network",
      open: () => launch("network"),
    },
    null,
    {
      id: "settings",
      label: "Control Panel",
      icon: "settings",
      open: () => launch("settings"),
    },
    {
      id: "devices",
      label: "Devices",
      icon: "dev_system",
      open: () => launch("devices"),
    },
    {
      id: "about",
      label: "Help and Support",
      icon: "help",
      open: () => launch("about"),
    },
  ];
  const known = MENU_APPS();
  const favorites = FAVORITES.flatMap(
    (id) => known.find((a) => a.id === id) ?? [],
  );
  const everything = [...known].sort((a, b) =>
    a.title.toLowerCase() < b.title.toLowerCase() ? -1 : 1,
  );
  const ENDS: MenuItem[] = [
    { label: "Log off", testID: "menu-logoff", onClick: () => onEnd("logoff") },
    { separator: true, label: "" },
    {
      label: "Restart",
      testID: "menu-restart",
      onClick: () => onEnd("restart"),
    },
  ];
  const heading = (s: string, n: number) => (
    <View
      style={{
        height: 24,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 6,
      }}
    >
      <Text style={{ fontSize: 12, color: 0x1e3287 }}>{`${s} (${n})`}</Text>
      <View style={{ flexGrow: 1, height: 1, backgroundColor: 0xe1e8f2 }} />
    </View>
  );
  const { pane } = START;
  const column = START.width - pane.x - pane.width;
  // (The menu may be higher than a small screen has room for.)
  const height = Math.min(START.height, wm.state().area.h - 30);
  const paneH = height - START.height + pane.height;
  return (
    <>
      <View
        testID="start-menu"
        layer
        style={{
          position: "absolute",
          left: 0,
          bottom: TASKBAR_H,
          width: START.width,
          height,
          glass: glassOf(theme, { radius: CORNER }),
          borderWidth: 1,
          borderColor: 0x000000,
          borderAlpha: 180,
          borderRadius: [CORNER, CORNER, 0, 0],
          // (It has no shadow.)
          innerBorder: { color: 0xffffff, alpha: 64 },
          fontFamily: "segoe",
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          setEnds(false);
        }}
      >
        {/* The shade over the glass. */}
        <View
          style={{
            position: "absolute",
            left: 1,
            top: 1,
            right: 1,
            bottom: 1,
            borderRadius: [CORNER - 2, CORNER - 2, 0, 0],
            gradient: START_SHADE,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: pane.x - 2,
            top: pane.y - 2,
            width: pane.width + 4,
            height: paneH + 4,
            borderWidth: 1,
            borderColor: 0xf3f3f3,
            borderAlpha: 66,
            borderRadius: 5,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: pane.x - 1,
            top: pane.y - 1,
            width: pane.width + 2,
            height: paneH + 2,
            borderWidth: 1,
            borderColor: 0x414141,
            borderAlpha: 145,
            borderRadius: 4,
            backgroundColor: 0xffffff,
          }}
        >
          {wanted !== "" ? (
            <View style={{ flexGrow: 1, flexBasis: 0, padding: 5 }}>
              {programs.length > 0
                ? heading("Programs", programs.length)
                : null}
              {programs.map((a, i) => (
                <PaneRow
                  key={a.id}
                  testID={`found-${a.id}`}
                  icon={a.icon}
                  size={16}
                  label={a.title}
                  chosen={chosen === i}
                  onClick={() => launch(a.id)}
                />
              ))}
              {files.length > 0 ? heading("Files", files.length) : null}
              {files.map((f, i) => (
                <PaneRow
                  key={f.path}
                  testID={`found-file-${f.name}`}
                  icon={
                    isDirectory(modeOf(f.entry)) ? "folder" : artOf(f.entry)
                  }
                  size={16}
                  label={f.name}
                  chosen={chosen === programs.length + i}
                  onClick={() => show(f)}
                />
              ))}
              {found === 0 ? (
                <Text style={{ fontSize: 12, color: 0x6d6d6d, padding: 7 }}>
                  No items match your search.
                </Text>
              ) : null}
            </View>
          ) : (
            <>
              {all ? (
                <View
                  key="all"
                  testID="menu-programs-list"
                  style={{ flexGrow: 1, flexBasis: 0, padding: 4 }}
                >
                  <ScrollView>
                    {everything.map((a) => (
                      <PaneRow
                        key={a.id}
                        testID={`menu-${a.id}`}
                        icon={a.icon}
                        size={16}
                        label={a.title}
                        onClick={() => launch(a.id)}
                      />
                    ))}
                  </ScrollView>
                </View>
              ) : (
                <View
                  key="some"
                  style={{ flexGrow: 1, flexBasis: 0, paddingHorizontal: 2 }}
                >
                  {favorites
                    .slice(0, Math.floor((paneH - START.search - 48) / ROW_H))
                    .map((a) => (
                      <PaneRow
                        key={a.id}
                        testID={`menu-${a.id}`}
                        icon={a.icon}
                        size={32}
                        label={a.title}
                        onClick={() => launch(a.id)}
                      />
                    ))}
                </View>
              )}
              <View
                style={{
                  height: 1,
                  marginLeft: 11,
                  marginRight: 7,
                  backgroundColor: 0xd6e5f5,
                }}
              />
              <View style={{ padding: 3 }}>
                <Turn back={all} onClick={() => setAll(!all)} />
              </View>
            </>
          )}
          <View
            style={{
              height: START.search,
              borderRadius: [0, 0, 3, 3],
              gradient: [
                { at: 0, color: 0xccd9ea, alpha: 255 },
                { at: 0.025, color: 0xf0f4fa, alpha: 255 },
                { at: 1, color: 0xf1f5fb, alpha: 255 },
              ],
              paddingLeft: 12,
              paddingRight: 16,
              paddingTop: 12,
            }}
          >
            <SearchField />
          </View>
        </View>
        <View
          style={{
            position: "absolute",
            left: pane.x + pane.width + 6,
            top: 43,
            width: column - 15,
          }}
        >
          {places.map((p, i) =>
            p === null ? (
              <View key={i} style={{ height: 3, marginHorizontal: 8 }}>
                <View
                  style={{
                    height: 1,
                    backgroundColor: 0x000000,
                    backgroundAlpha: 40,
                  }}
                />
                <View
                  style={{
                    height: 1,
                    backgroundColor: 0xffffff,
                    backgroundAlpha: 28,
                  }}
                />
              </View>
            ) : (
              <PlaceRow
                key={p.id}
                place={p}
                onHover={(on) =>
                  setPlace((now) => (on ? p : now === p ? null : now))
                }
              />
            ),
          )}
        </View>
        <View
          style={{
            position: "absolute",
            left: pane.x + pane.width + 9,
            bottom: 19,
            flexDirection: "row",
          }}
        >
          <EndButton
            testID="menu-shutdown"
            width={72}
            corners={[3, 0, 0, 3]}
            onClick={() => onEnd("shutdown")}
          >
            <Text style={{ marginBottom: 2, fontSize: 12, color: 0xffffff }}>
              Shut down
            </Text>
          </EndButton>
          <View style={{ marginLeft: -1 }}>
            <EndButton
              testID="menu-ends"
              width={23}
              corners={[0, 3, 3, 0]}
              pressed={ends}
              onClick={() => setEnds(!ends)}
            >
              <Arrow color={0xffffff} />
            </EndButton>
          </View>
        </View>
      </View>
      <UserPicture
        icon={place?.icon ?? picture}
        framed={place === null || place.id === "home"}
        bottom={TASKBAR_H + height - 33}
      />
      {ends ? (
        <View
          testID="menu-ends-list"
          layer
          style={{
            position: "absolute",
            left: START.width - 48,
            bottom: TASKBAR_H + 40,
            height: aeroMenuHeight(ENDS),
            shadow: MENU_SHADOW,
            shadowLook: MENU_SHADOW_LOOK,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <AeroMenu items={ENDS} width={140} onPick={(it) => it.onClick?.()} />
        </View>
      ) : null}
    </>
  );
}

/** Whose menu it is, in a small pane of glass over its edge; or, without one, the place under the pointer. */
function UserPicture({
  icon,
  framed,
  bottom,
}: {
  icon: IconName | Surface;
  framed: boolean;
  bottom: number;
}): ReactNode {
  return (
    <View
      testID="menu-picture"
      layer
      style={{
        position: "absolute",
        left: 307,
        bottom,
        width: 58,
        height: 58,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {framed ? (
        <UserTile icon={icon} size={58} />
      ) : (
        <AppIcon icon={icon} size={48} />
      )}
    </View>
  );
}
