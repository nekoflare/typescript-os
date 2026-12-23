// What's around the page in Internet Explorer 8, for the aero look: Back and
// Forward, the address with Refresh and Stop, and the search field, on the
// window's glass; the menu bar, which Alt shows; the favorites bar; the tabs,
// with the command bar beside them; and the status bar. What they do is
// ../internet-explorer.tsx's. The buttons on the glass are Internet
// Explorer's own bitmaps (kernel/images/ie8); sizes and colors were measured
// from a picture of it on Windows 7 at 96 dots per inch.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getDomain } from "tldts";
import type { IconName, Surface } from "@/fb";
import { clearInterval, setInterval } from "@/globals";
import { shrinkSurface } from "@/scale";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent, Style } from "@/react-fb";
import {
  SEVEN_FONT,
  SEVEN_TEXT,
  Triangle,
  rowStyle,
} from "@/shell/aero/controls";
import { EndButton } from "@/shell/aero/controls-explorer";
import { FIELD_7, TextInput } from "@/shell/form";
import type { Form } from "@/shell/form";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import { crop, whole } from "./art";

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

/** The glass under the title bar that the address is on. */
export const GLASS_H = 31;
/** What parts the bars from it: a dark line and a white one. */
export const EDGE_H = 2;
export const MENU_H = 20;
const FAVORITES_H = 31;
const TABS_H = 31;
export const STATUS_H = 23;
/** Behind the bars. */
const BAR = 0xe3eefb;
const BAR_TOP = stops([
  [0, 0xffffff],
  [1 / 31, 0xffffff],
  [1 / 31, 0xf2f7fd],
  [0.4, 0xebf3fc],
  [0.42, BAR],
  [1, BAR],
]);
const TAB_LINE = 0xa2a6ab;

// ---- Pictures ----

const kept = new Map<string, Surface>();
function piece(name: string, x: number, w: number, h: number): Surface {
  const key = `${name} ${x}`;
  let s = kept.get(key);
  if (s === undefined) kept.set(key, (s = crop(`ie8/${name}.png`, x, 0, w, h)));
  return s;
}

/** What a button does as the pointer comes, presses and goes: which of its pictures it shows. */
function usePress(off: boolean): {
  state: "rest" | "hot" | "pressed";
  handlers: {
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onMouseDown: (e: PointerEvent) => void;
    onMouseUp: () => void;
    onDoubleClick: (e: PointerEvent) => void;
  };
} {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  return {
    state: off || !hover ? "rest" : down ? "pressed" : "hot",
    handlers: {
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => (setHover(false), setDown(false)),
      onMouseDown: (e) => {
        e.stopPropagation();
        if (e.button === 0) setDown(true);
      },
      onMouseUp: () => setDown(false),
      onDoubleClick: (e) => e.stopPropagation(),
    },
  };
}

const BALL = 27;
function Ball({
  way,
  onClick,
  testID,
}: {
  way: "back" | "forward";
  /** Null: there's nowhere to go. */
  onClick: (() => void) | null;
  testID: string;
}): ReactNode {
  const { state, handlers } = usePress(onClick === null);
  const file =
    onClick === null ? "disabled" : state === "rest" ? "enabled" : state;
  return (
    <View
      testID={testID}
      image={piece(`travel-${file}`, way === "back" ? 0 : BALL, BALL, BALL)}
      style={{ width: BALL, height: BALL, flexShrink: 0 }}
      {...handlers}
      onClick={() => onClick?.()}
    />
  );
}

const PLATE_W = 76;
const PLATE_H = 29;
/** Back, Forward, and the arrow after them, which opens the list of where the tab has been. */
function Travel({
  back,
  forward,
  onList,
}: {
  back: (() => void) | null;
  forward: (() => void) | null;
  onList: (() => void) | null;
}): ReactNode {
  const { state, handlers } = usePress(onList === null);
  const at =
    onList === null ? 0 : state === "rest" ? 1 : state === "hot" ? 2 : 3;
  return (
    <View
      image={piece("travel-plate", at * PLATE_W, PLATE_W, PLATE_H)}
      style={{ width: PLATE_W, height: PLATE_H }}
    >
      <View
        style={{ position: "absolute", left: 1, top: 1, flexDirection: "row" }}
      >
        <Ball way="back" onClick={back} testID="ie-back" />
        <Ball way="forward" onClick={forward} testID="ie-forward" />
      </View>
      <View
        testID="ie-back-drop"
        style={{
          position: "absolute",
          left: 57,
          top: 3,
          width: 19,
          height: 24,
        }}
        {...handlers}
        onMouseDown={(e) => {
          handlers.onMouseDown(e);
          if (e.button === 0) onList?.();
        }}
      />
    </View>
  );
}

const SQUARE = 26;
/** Stop or Refresh: a square of glass beside the address. */
function GlassButton({
  which,
  onClick,
  testID,
}: {
  which: "stop" | "refresh";
  onClick: () => void;
  testID: string;
}): ReactNode {
  const { state, handlers } = usePress(false);
  return (
    <View
      testID={testID}
      image={piece(
        `address-${state}`,
        which === "stop" ? 0 : SQUARE,
        SQUARE,
        SQUARE,
      )}
      style={{ width: SQUARE, height: SQUARE, flexShrink: 0 }}
      {...handlers}
      onClick={onClick}
    />
  );
}

// ---- The address ----

/** The field on the glass: gray that some of it shows through, white when it's used. */
const field = (hot: boolean): Style => ({
  height: 24,
  flexDirection: "row",
  alignItems: "center",
  borderWidth: 1,
  borderColor: 0x2e353d,
  borderAlpha: 220,
  innerBorder: { color: 0xffffff, alpha: hot ? 255 : 190 },
  backgroundColor: 0xffffff,
  backgroundAlpha: hot ? 255 : 178,
});
const HALO: Style = {
  height: 26,
  borderWidth: 1,
  borderColor: 0xffffff,
  borderAlpha: 90,
  borderRadius: 1,
};
const FIELD = { ...FIELD_7, height: 20, edge: {}, background: 0xffffff };

/** An address as Internet Explorer 8 shows it: all of it gray but the site's own name. */
export function parts(url: string): [string, string, string] {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(url);
  if (m === null) return ["", url, ""];
  const host = m[2].replace(/:\d+$/, "");
  const site = getDomain(host) ?? host;
  const at = host.lastIndexOf(site);
  if (site === "" || at < 0) return ["", url, ""];
  return [m[1] + m[2].slice(0, at), site, m[2].slice(at + site.length) + m[3]];
}

export function GlassBar({
  width,
  form,
  url,
  icon,
  text,
  setText,
  go,
  back,
  forward,
  onTravelList,
  refresh,
  stop,
  typed,
  find,
  setFind,
  search,
  provider,
}: {
  width: number;
  /** Its fields are "address" and "search". */
  form: Form;
  url: string;
  /** The page's icon, which can be dragged out. */
  icon: ReactNode;
  text: string;
  setText: (t: string) => void;
  go: (url: string) => void;
  back: (() => void) | null;
  forward: (() => void) | null;
  onTravelList: (() => void) | null;
  refresh: () => void;
  stop: () => void;
  /** The addresses typed before. */
  typed: string[];
  find: string;
  setFind: (t: string) => void;
  search: (what: string) => void;
  /** Who the search field asks. */
  provider: string;
}): ReactNode {
  const [hot, setHot] = useState<"address" | "search" | null>(null);
  const [list, setList] = useState(false);
  const shut = useRef(-1e9);
  const LEFT = 79;
  const findW = Math.max(110, Math.min(236, Math.round(width * 0.27)));
  const fieldW = Math.max(
    60,
    width - LEFT - 2 - 2 * SQUARE + 2 - 6 - findW - 4,
  );
  const typing = form.focus === "address";
  const [before, site, after] = parts(url);
  const stopIt = (e: PointerEvent): void => e.stopPropagation();
  const word = (s: string, color: number): ReactNode =>
    s === "" ? null : (
      <Text
        numberOfLines={1}
        style={{ fontSize: SEVEN_FONT, color, flexShrink: 1 }}
      >
        {s}
      </Text>
    );
  const keys = (e: KeyEvent): void => {
    if (e.key === "Enter") {
      if (typing) go(text);
      else if (find.trim() !== "") search(find.trim());
      form.setFocus("none");
    } else if (e.key === "Escape") {
      setText(url);
      form.setFocus("none");
    } else if (e.key === "Tab") form.setFocus(typing ? "search" : "address");
    else return;
    e.stopPropagation();
  };
  return (
    <View
      testID="ie-glass"
      style={{ height: GLASS_H, flexShrink: 0 }}
      onKeyDown={keys}
    >
      <View style={{ position: "absolute", left: 1, top: -2 }}>
        <Travel back={back} forward={forward} onList={onTravelList} />
      </View>
      <View
        style={{
          position: "absolute",
          left: LEFT,
          top: 0,
          flexDirection: "row",
        }}
      >
        <View style={HALO}>
          <View
            testID="ie-address"
            style={{
              ...field(typing || hot === "address" || list),
              width: fieldW,
            }}
            onMouseEnter={() => setHot("address")}
            onMouseLeave={() => setHot(null)}
            onMouseDown={(e) => {
              e.stopPropagation();
              if (e.button !== 0) return;
              setText(url);
              form.setFocus("address");
            }}
            onDoubleClick={stopIt}
          >
            <View style={{ width: 24, alignItems: "center", flexShrink: 0 }}>
              {icon}
            </View>
            {typing ? (
              <TextInput
                form={form}
                name="address"
                value={text}
                onChange={setText}
                width={fieldW - 24 - 22}
                look={FIELD}
                testID="ie-address-text"
              />
            ) : (
              <View
                style={{
                  flexGrow: 1,
                  flexShrink: 1,
                  flexDirection: "row",
                  paddingLeft: 1,
                }}
              >
                {word(before, 0x6d6d6d)}
                {word(site, 0x000000)}
                {word(after, 0x6d6d6d)}
              </View>
            )}
            <EndButton
              width={17}
              onClick={() => {
                if (performance.now() - shut.current > 400) setList(!list);
              }}
              testID="ie-address-drop"
            >
              <Triangle way="down" color={0x202020} />
            </EndButton>
          </View>
          {list ? (
            <OwnedWindow
              kind="popup"
              x={LEFT + 1}
              y={GLASS_H - 5}
              onDismiss={() => (
                (shut.current = performance.now()),
                setList(false)
              )}
              testID="ie-address-list"
            >
              <AddressRows
                width={fieldW}
                rows={typed}
                onPick={(u) => (setList(false), go(u))}
              />
            </OwnedWindow>
          ) : null}
        </View>
        <View style={{ marginLeft: -1 }}>
          <GlassButton which="refresh" onClick={refresh} testID="ie-refresh" />
        </View>
        <View style={{ marginLeft: -1 }}>
          <GlassButton which="stop" onClick={stop} testID="ie-stop" />
        </View>
        <View style={{ ...HALO, marginLeft: 5 }}>
          <View
            style={{
              ...field(form.focus === "search" || hot === "search"),
              width: findW,
            }}
            onMouseEnter={() => setHot("search")}
            onMouseLeave={() => setHot(null)}
            onMouseDown={(e) => {
              e.stopPropagation();
              if (e.button === 0) form.setFocus("search");
            }}
            onDoubleClick={stopIt}
          >
            {form.focus === "search" || find !== "" ? (
              <TextInput
                form={form}
                name="search"
                value={find}
                onChange={setFind}
                width={findW - 28}
                look={
                  form.focus === "search" || hot === "search" ? FIELD : CLEAR
                }
                testID="ie-search-text"
              />
            ) : (
              <View style={{ width: findW - 28, paddingLeft: 7 }}>
                <Text
                  testID="ie-search-text"
                  numberOfLines={1}
                  style={{
                    fontSize: SEVEN_FONT,
                    fontStyle: "italic",
                    color: 0x5f6b7a,
                  }}
                >
                  {provider}
                </Text>
              </View>
            )}
            <EndButton
              width={25}
              onClick={() => {
                if (find.trim() !== "") search(find.trim());
              }}
              testID="ie-search"
            >
              <View
                image={whole("ie8/search.png")}
                style={{ width: 16, height: 16 }}
              />
            </EndButton>
          </View>
        </View>
      </View>
    </View>
  );
}
/** What was looked for, while the field isn't used: on the field's own gray. */
const CLEAR = { ...FIELD, background: 0xcdd3da };

function AddressRows({
  width,
  rows,
  onPick,
}: {
  width: number;
  rows: string[];
  onPick: (url: string) => void;
}): ReactNode {
  const [at, setAt] = useState(-1);
  return (
    <View
      style={{
        ...SEVEN_TEXT,
        width,
        padding: 1,
        borderWidth: 1,
        borderColor: 0x979797,
        backgroundColor: 0xffffff,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {rows.length === 0 ? (
        <View style={{ height: 22, paddingLeft: 7, justifyContent: "center" }}>
          <Text style={{ fontSize: SEVEN_FONT, color: 0x6d6d6d }}>
            No addresses typed yet
          </Text>
        </View>
      ) : (
        rows.map((u, i) => {
          const [a, b, c] = parts(u);
          return (
            <View
              key={u}
              style={{
                height: 22,
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 3,
                ...rowStyle({ hover: at === i }),
              }}
              onMouseEnter={() => setAt(i)}
              onMouseUp={() => onPick(u)}
            >
              <AppIcon icon="aero_ie_page" size={16} />
              <View style={{ width: 5 }} />
              {[a, b, c].map((s, k) =>
                s === "" ? null : (
                  <Text
                    key={k}
                    numberOfLines={1}
                    style={{
                      fontSize: SEVEN_FONT,
                      color: k === 1 ? 0x000000 : 0x6d6d6d,
                      flexShrink: 1,
                    }}
                  >
                    {s}
                  </Text>
                ),
              )}
            </View>
          );
        })
      )}
    </View>
  );
}

// ---- The bars ----

/** A button of the favorites bar or the command bar: only its label, but for the pointer. */
export function BarButton({
  icon,
  label,
  menu,
  open,
  height = 24,
  onPress,
  onClick,
  testID,
}: {
  icon?: IconName | Surface;
  label?: string;
  /** It opens a menu: `onPress` gets where it is. */
  menu?: boolean;
  open?: boolean;
  height?: number;
  onPress?: (e: PointerEvent) => void;
  onClick?: () => void;
  testID?: string;
}): ReactNode {
  const { state, handlers } = usePress(false);
  const lit = open === true || state === "pressed";
  return (
    <View
      testID={testID}
      style={{
        height,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingX: 5,
        borderWidth: 1,
        borderRadius: 2,
        borderColor: lit ? 0x55595e : 0xaebfd4,
        borderAlpha: lit || state === "hot" ? 255 : 0,
        ...(lit
          ? {
              gradient: stops([
                [0, 0x9da1a6],
                [0.12, 0xc8cdd3],
                [0.3, 0xd7dee6],
                [1, 0xd9e4f0],
              ]),
            }
          : state === "hot"
            ? {
                innerBorder: { color: 0xffffff, alpha: 200 },
                gradient: stops([
                  [0, 0xf9fcff],
                  [0.48, 0xeaf3fc],
                  [0.5, 0xd8e7f7],
                  [1, 0xe6f1fc],
                ]),
              }
            : {}),
      }}
      {...handlers}
      onMouseDown={(e) => {
        handlers.onMouseDown(e);
        if (e.button === 0) onPress?.(e);
      }}
      onClick={() => onClick?.()}
    >
      {icon === undefined ? null : <AppIcon icon={icon} size={16} />}
      {label === undefined ? null : (
        <Text style={{ fontSize: SEVEN_FONT, color: 0x000000 }}>{label}</Text>
      )}
      {menu ? <SmallTriangle /> : null}
    </View>
  );
}
const SmallTriangle = (): ReactNode => <Triangle way="down" color={0x000000} />;

/** Where the names start, and what's on either side of each. */
export const MENU_X = 2;
export const MENU_PAD = 8;
export function MenuNames({
  names,
  open,
  onOpen,
}: {
  names: { name: string; label: string; testID?: string }[];
  open: string | null;
  /** Menu `name`'s was pressed, or slid onto while another is open. */
  onOpen: (name: string, x: number, pressed: boolean) => void;
}): ReactNode {
  const [at, setAt] = useState<string | null>(null);
  return (
    <View
      testID="ie-menubar"
      style={{
        height: MENU_H,
        flexShrink: 0,
        flexDirection: "row",
        paddingLeft: MENU_X,
        gradient: stops([
          [0, 0xf2f7fd],
          [0.06, 0xe1f4fd],
          [0.12, 0xedf4fc],
          [0.24, BAR],
          [18 / 20, BAR],
          [18 / 20, 0xffffff],
          [19 / 20, 0xffffff],
          [19 / 20, 0x9196a2],
          [1, 0x9196a2],
        ]),
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {names.map((m) => (
        <View
          key={m.name}
          testID={m.testID}
          style={{
            height: 18,
            paddingX: MENU_PAD,
            justifyContent: "center",
            ...(open === m.name || at === m.name
              ? { backgroundColor: 0x3399ff }
              : {}),
          }}
          onMouseEnter={(e) => {
            setAt(m.name);
            if (open !== null && open !== m.name)
              onOpen(m.name, e.rect.x, false);
          }}
          onMouseLeave={() => setAt((n) => (n === m.name ? null : n))}
          onMouseDown={(e) => {
            if (e.button === 0) onOpen(m.name, e.rect.x, true);
          }}
        >
          <Text
            style={{
              fontSize: SEVEN_FONT,
              color: open === m.name || at === m.name ? 0xffffff : 0x000000,
            }}
          >
            {m.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function FavoritesBar({
  open,
  onFavorites,
  links,
  onGo,
}: {
  open: boolean;
  onFavorites: (e: PointerEvent) => void;
  links: readonly (readonly [string, string])[];
  onGo: (url: string) => void;
}): ReactNode {
  return (
    <View
      testID="ie-favorites-bar"
      style={{
        height: FAVORITES_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        paddingBottom: 4,
        gradient: BAR_TOP,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <BarButton
        icon={piece("favorites", 0, 16, 16)}
        label="Favorites"
        open={open}
        onPress={onFavorites}
        testID="ie-favorites"
      />
      <View
        style={{
          width: 2,
          height: 20,
          marginLeft: 7,
          flexDirection: "row",
        }}
      >
        <View style={{ width: 1, backgroundColor: 0xa0a0a0 }} />
        <View style={{ width: 1, backgroundColor: 0xffffff }} />
      </View>
      {links.map(([label, url]) => (
        <BarButton
          key={label}
          icon="aero_ie_page"
          label={label}
          onClick={() => onGo(url)}
        />
      ))}
    </View>
  );
}

// ---- Tabs ----

export type TabLook = { key: number; title: string; busy: boolean };

const BUSY_FRAMES = 18;
const busyFrames: Surface[] = [];
/** The ring that turns while a page is on its way. */
function Busy(): ReactNode {
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((k) => (k + 1) % BUSY_FRAMES), 60);
    return () => clearInterval(t);
  }, []);
  busyFrames[n] ??= shrinkSurface(
    crop("ie8/busy.png", n * 24, 0, 24, 24),
    16,
    16,
  );
  return <View image={busyFrames[n]} style={{ width: 16, height: 16 }} />;
}

function Tab({
  tab,
  on,
  alone,
  width,
  onPick,
  onClose,
}: {
  tab: TabLook;
  on: boolean;
  /** The only one: it can't be closed. */
  alone: boolean;
  width: number;
  onPick: () => void;
  onClose: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const [cross, setCross] = useState(false);
  return (
    <View
      testID={`ie-tab-${tab.key}`}
      style={{
        width,
        height: on ? 27 : 25,
        marginTop: on ? 0 : 2,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        paddingRight: 4,
        paddingBottom: on ? 3 : 1,
        gap: 4,
        borderWidth: 1,
        borderColor: TAB_LINE,
        borderRadius: [3, 3, 0, 0],
        innerBorder: { color: 0xffffff, alpha: 235 },
        gradient: on
          ? stops([
              [0, 0xc3ddfb],
              [0.85, 0xf2f6fb],
              [1, 0xf2f6fb],
            ])
          : hover
            ? stops([
                [0, 0xf4faff],
                [1, 0xd4e6fb],
              ])
            : stops([
                [0, 0xe9f2fc],
                [1, 0xd5e4f5],
              ]),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) onPick();
        else if (e.button === 1 && !alone) onClose();
      }}
    >
      {/* The chosen one has no line below: it opens into the page's edge. */}
      {on ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: -1,
            height: 2,
            backgroundColor: 0xf2f6fb,
          }}
        />
      ) : null}
      <View style={{ width: 16, height: 16, flexShrink: 0 }}>
        {tab.busy ? <Busy /> : <AppIcon icon="aero_ie_page" size={16} />}
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <Text
          numberOfLines={1}
          style={{ fontSize: SEVEN_FONT, color: 0x000000 }}
        >
          {tab.title}
        </Text>
      </View>
      {on && !alone ? (
        <View
          testID="ie-tab-close"
          style={{
            width: 16,
            height: 16,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 2,
            backgroundColor: cross ? 0xd9563b : undefined,
          }}
          onMouseEnter={() => setCross(true)}
          onMouseLeave={() => setCross(false)}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onClose}
        >
          <Text
            style={{
              fontSize: SEVEN_FONT,
              color: cross ? 0xffffff : 0x4a5a6d,
            }}
          >
            {"\u00d7"}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** The tabs, and beside them the command bar. */
export function TabRow({
  width,
  tabs,
  active,
  onPick,
  onClose,
  onNew,
  commands,
  commandsWidth,
}: {
  width: number;
  tabs: TabLook[];
  active: number;
  onPick: (key: number) => void;
  onClose: (key: number) => void;
  onNew: () => void;
  commands: ReactNode;
  commandsWidth: number;
}): ReactNode {
  const room = Math.max(60, width - commandsWidth - 6 - 29 - 8);
  const each = Math.max(
    26,
    Math.min(298, Math.floor(room / Math.max(1, tabs.length))),
  );
  return (
    <View
      testID="ie-tabs"
      style={{
        height: TABS_H,
        flexShrink: 0,
        backgroundColor: BAR,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* The page's edge, which the chosen tab opens into. */}
      <View
        style={{ height: TABS_H, marginBottom: -TABS_H, justifyContent: "end" }}
      >
        <View style={{ height: 1, backgroundColor: 0x8b919f }} />
        <View style={{ height: 3, backgroundColor: 0xf2f6fb }} />
        <View style={{ height: 1, backgroundColor: 0xa0a0a0 }} />
      </View>
      <View style={{ flexDirection: "row", paddingLeft: 6 }}>
        {tabs.map((t) => (
          <Tab
            key={t.key}
            tab={t}
            on={t.key === active}
            alone={tabs.length === 1}
            width={each}
            onPick={() => onPick(t.key)}
            onClose={() => onClose(t.key)}
          />
        ))}
        <NewTab onNew={onNew} />
      </View>
      <View
        style={{
          position: "absolute",
          right: 4,
          top: 1,
          height: 24,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        {commands}
      </View>
    </View>
  );
}
function NewTab({ onNew }: { onNew: () => void }): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID="ie-tab-new"
      style={{
        width: 29,
        height: 25,
        marginTop: 2,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: TAB_LINE,
        borderRadius: [3, 3, 0, 0],
        innerBorder: { color: 0xffffff, alpha: 235 },
        ...(hover
          ? {
              gradient: stops([
                [0, 0xf4faff],
                [1, 0xd4e6fb],
              ]),
            }
          : { backgroundColor: BAR }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onNew}
    >
      {hover ? <AppIcon icon="aero_ie_page" size={16} /> : null}
    </View>
  );
}

// ---- The status bar ----

export function StatusBar8({ status }: { status: string }): ReactNode {
  return (
    <View
      testID="ie-status"
      style={{
        height: STATUS_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: 0xf0f0f0,
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 0,
          height: 1,
          backgroundColor: 0xd7d7d7,
        }}
      />
      <View style={{ flexGrow: 1, flexShrink: 1, paddingLeft: 3 }}>
        <Text numberOfLines={1} style={{ fontSize: SEVEN_FONT }}>
          {status}
        </Text>
      </View>
      <View style={{ width: 1, height: 18, backgroundColor: 0xd0d0d0 }} />
      <View
        style={{
          width: 170,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingLeft: 5,
        }}
      >
        <AppIcon icon="aero_ie_globe" size={16} />
        <Text style={{ fontSize: SEVEN_FONT }}>Internet</Text>
      </View>
    </View>
  );
}

/** The page, in its sunken edge, whose first line is the tab row's last. */
export const PageEdge = ({ children }: { children: ReactNode }): ReactNode => (
  <View
    style={{
      flexGrow: 1,
      flexShrink: 1,
      flexDirection: "row",
      backgroundColor: 0xa0a0a0,
      paddingLeft: 1,
    }}
  >
    <View
      style={{
        flexGrow: 1,
        flexShrink: 1,
        flexDirection: "row",
        backgroundColor: 0xffffff,
        paddingRight: 1,
        paddingBottom: 1,
      }}
    >
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexDirection: "row",
          backgroundColor: 0x696969,
          paddingLeft: 1,
          paddingTop: 1,
        }}
      >
        <View
          style={{
            flexGrow: 1,
            flexShrink: 1,
            flexDirection: "row",
            backgroundColor: 0xe3e3e3,
            paddingRight: 1,
            paddingBottom: 1,
          }}
        >
          {children}
        </View>
      </View>
    </View>
  </View>
);

/** Under the glass, before the bars. */
export const GlassEdge = (): ReactNode => (
  <View style={{ height: EDGE_H, flexShrink: 0 }}>
    <View style={{ height: 1, backgroundColor: 0x172739 }} />
    <View style={{ height: 1, backgroundColor: 0xffffff }} />
  </View>
);
