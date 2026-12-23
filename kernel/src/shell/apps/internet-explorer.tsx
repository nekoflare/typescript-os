// Internet Explorer 5.5, as it looks on Windows 2000 with small icons: the
// rebar (the menu bar with the Windows logo throbbing at its end, the
// Standard Buttons with their gray pictures turning to color under the
// pointer, the Address Bar with its Go button, and the Links bar), the page,
// and the status bar with its zone. The pictures are IE's own (./ie/art),
// the menus browselc.dll's. Pages come over net/http.ts and are laid out by
// ./ie/html (parse5 parses them); when there's no getting one, IE's own
// "The page cannot be displayed". In the aero look it's Internet Explorer 8:
// the same pages in other bars (./ie/seven.tsx), and in tabs.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { font, textWidth } from "@/fb";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent, Rect } from "@/react-fb";
import { clearInterval, setInterval, setTimeout } from "@/globals";
import type { AppProps } from "@/shell/app-list";
import { onDesktop, useWM } from "@/shell/wm";
import { shortcutOnDesktop } from "@/shell/internet-shortcut";
import { shapeCursor } from "@/shell/cursors";
import { OwnedWindow } from "@/shell/owned-window";
import { SEVEN_FONT, SEVEN_TEXT, useSeven } from "@/shell/aero/controls";
import { useGlassTop } from "@/shell/aero/windows";
import { useForm } from "@/shell/form";
import { AppIcon } from "@/shell/ui";
import {
  BLACK,
  FACE,
  FONT,
  MenuPopup,
  MessageBox,
  Mnemonic,
  NAVY,
  Pixels,
  ScrollBar,
  SHADOW,
  WHITE,
  accessKey,
  justDismissed,
} from "./paint/widgets";
import type { Menu, MenuItem, MessageSpec } from "./paint/widgets";
import { AboutIE } from "./ie/about";
import {
  BRAND_FRAMES,
  BRAND_SIZE,
  COMBO_DROP,
  DROP,
  DROP_DISABLED,
  GRIP,
  SMALL_CLOSE,
  TB,
  brand,
  button,
  goButton,
  whole,
} from "./ie/art";
import type { ButtonArt } from "./ie/art";
import { PageView, canceled, pageFor } from "./ie/pages";
import { About8, PageView8, title8 } from "./ie/pages8";
import {
  BarButton,
  FavoritesBar,
  GLASS_H,
  GlassBar,
  EDGE_H,
  GlassEdge,
  MENU_H,
  MENU_PAD,
  MENU_X,
  MenuNames,
  PageEdge,
  StatusBar8,
  TabRow,
} from "./ie/seven";
import type { TabLook } from "./ie/seven";
import type { Page } from "./ie/pages";
import { HtmlView, Pictures, sendFrame } from "./ie/html/view";
import { Download, Stopped, askerOf, loadPage } from "./ie/html/load";
import { jar } from "./ie/html/jar";
import type { Asker } from "./ie/html/jar";
import "./ie/cookies";
import { formStateOf } from "./ie/html/form";
import { OUTERMOST } from "./ie/html/scripts";
import { usePageScripts } from "./ie/html/session";
import type { PageHost } from "./ie/html/session";

const PIXEL = font("pixel", false, false);
const tw = (s: string) => Math.ceil(textWidth(s, FONT, PIXEL));

const HOME = "about:blank";
/** The origins of the pages that had windows opened, by address, until those are there. */
const openers = new Map<string, string>();
function openerOf(url: string): string | null {
  const from = openers.get(url) ?? null;
  openers.delete(url);
  return from;
}
/** View > Text Size: Largest to Smallest. */
const TEXT_ZOOM = [1.5, 1.25, 1, 0.875, 0.75];
const APP_NAME = "Microsoft Internet Explorer";
const APP_NAME_8 = "Windows Internet Explorer";

/** Who Internet Explorer 8's search field asks: what it had on Windows 7. */
const SEARCH = {
  name: "Bing",
  url: (what: string) =>
    `https://www.bing.com/search?q=${encodeURIComponent(what)}`,
};
/** Its favorites. */
const FAVORITES_8: [string, string][] = [
  ["Bing", "http://www.bing.com/"],
  ["MSN.com", "http://www.msn.com/"],
  ["Microsoft", "http://www.microsoft.com/"],
];
const SEGOE = font("segoe", false, false);
const segoeWidth = (s: string) => Math.ceil(textWidth(s, SEVEN_FONT, SEGOE));

/** The rows of the rebar. */
const MENU_ROW = 22;
const TOOL_ROW = 24;
const ADDRESS_ROW = 24;
const BUTTON_H = 22;
/** Where a band's child starts: after the gripper. */
const BAND_INDENT = 11;

/** The Links bar's buttons, as IE 5.5 installed them. */
const LINKS: [string, string][] = [
  ["Best of the Web", "http://home.microsoft.com/exploring/exploring.asp"],
  ["Channel Guide", "http://windowsmedia.com/redir/channelguide.asp"],
  ["Customize Links", "http://home.microsoft.com/links/links.asp"],
  ["Free Hotmail", "http://www.hotmail.com/"],
  ["Internet Start", "http://home.microsoft.com/"],
  ["Microsoft", "http://www.microsoft.com/"],
  ["Windows Update", "http://windowsupdate.microsoft.com/"],
  ["Windows", "http://www.microsoft.com/windows/"],
];

// ---- The rebar's pieces ----

/** An etched line across: shadow over white. */
function Etched() {
  return (
    <View style={{ height: 2, flexShrink: 0 }}>
      <View style={{ height: 1, backgroundColor: SHADOW }} />
      <View style={{ height: 1, backgroundColor: WHITE }} />
    </View>
  );
}

/** An etched line down: shadow beside white. */
function EtchedDown({ height }: { height: number }) {
  return (
    <View style={{ width: 2, height, flexDirection: "row", flexShrink: 0 }}>
      <View style={{ width: 1, backgroundColor: SHADOW }} />
      <View style={{ width: 1, backgroundColor: WHITE }} />
    </View>
  );
}

/** A band of the rebar: its gripper (a thin raised bar), then what is in it. */
function Band({
  height,
  children,
  testID,
}: {
  height: number;
  children?: ReactNode;
  testID?: string;
}) {
  return (
    <View
      testID={testID}
      style={{
        height,
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 2,
          top: 2,
          width: 3,
          height: height - 4,
          bevel: "thin",
        }}
      />
      <View style={{ width: BAND_INDENT, flexShrink: 0 }} />
      {children}
    </View>
  );
}

/** A flat button's frame: none, a thin raised edge under the pointer, sunk while pressed. */
function Frame({ state }: { state: "flat" | "hot" | "down" }) {
  if (state === "flat") return null;
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        bevel: state === "hot" ? "thin" : "status",
      }}
    />
  );
}

/** Text drawn disabled: gray, with a white copy a pixel down and right. */
function Label({ text, disabled }: { text: string; disabled?: boolean }) {
  return <Mnemonic label={text} embossed={disabled} />;
}

type ToolProps = {
  art: ButtonArt;
  label?: string;
  tip: string;
  disabled?: boolean;
  checked?: boolean;
  onClick?: () => void;
  /** It has a drop-down part (an arrow): pressing that calls this with where the part is. */
  onDrop?: (e: PointerEvent) => void;
  onHelp?: (s: string | null) => void;
  testID?: string;
};

/**
 * A Standard Buttons button, as comctl32 draws a flat toolbar's: the gray
 * picture, in color and raised under the pointer, sunk while pressed; a
 * drop-down button's arrow is a part of its own.
 */
function ToolButton({
  art,
  label,
  tip,
  disabled,
  checked,
  onClick,
  onDrop,
  onHelp,
  testID,
}: ToolProps) {
  const [hot, setHot] = useState<"" | "main" | "drop">("");
  const [down, setDown] = useState<"" | "main" | "drop">("");
  const width = label === undefined ? 23 : 3 + 16 + 3 + tw(label) + 6;
  const hover = hot !== "" && !disabled;
  const pressedMain = (down === "main" && hot === "main") || checked === true;
  const state = (part: "main" | "drop"): "flat" | "hot" | "down" =>
    disabled
      ? "flat"
      : (part === "main" ? pressedMain : down === "drop")
        ? "down"
        : hover || down === part
          ? "hot"
          : "flat";
  const shift = pressedMain && !disabled ? 1 : 0;
  const img: Surface = disabled
    ? art.disabled
    : hover || checked
      ? art.hot
      : art.cold;
  const enter = (part: "main" | "drop") => () => {
    setHot(part);
    if (onHelp) onHelp(tip);
  };
  const leave = () => {
    setHot("");
    if (onHelp) onHelp(null);
  };
  return (
    <View style={{ flexDirection: "row", height: BUTTON_H, flexShrink: 0 }}>
      <View
        testID={testID}
        style={{ width, height: BUTTON_H }}
        onMouseEnter={enter("main")}
        onMouseLeave={leave}
        onMouseDown={(e) => {
          e.stopPropagation();
          if (e.button === 0 && !disabled) setDown("main");
        }}
        onMouseUp={() => setDown("")}
        onClick={() => {
          if (!disabled && onClick) onClick();
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 3 + shift,
            top: 3 + shift,
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            height: 16,
          }}
        >
          <Pixels img={img} />
          {label !== undefined ? (
            <Label text={label} disabled={disabled} />
          ) : null}
        </View>
        <Frame state={state("main")} />
      </View>
      {onDrop !== undefined ? (
        <View
          testID={testID && `${testID}-drop`}
          style={{ width: 11, height: BUTTON_H }}
          onMouseEnter={enter("drop")}
          onMouseLeave={leave}
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.button !== 0 || disabled) return;
            setDown("drop");
            onDrop(e);
          }}
          onMouseUp={() => setDown("")}
        >
          <View
            style={{
              position: "absolute",
              left: 3 + (down === "drop" ? 1 : 0),
              top: 10 + (down === "drop" ? 1 : 0),
            }}
          >
            <Pixels img={disabled ? DROP_DISABLED : DROP} />
          </View>
          <Frame state={state("drop")} />
        </View>
      ) : null}
    </View>
  );
}

/** A separator between groups of buttons: an etched line down. */
function ToolSeparator() {
  return (
    <View
      style={{
        width: 6,
        height: BUTTON_H,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <EtchedDown height={18} />
    </View>
  );
}

// ---- The menu bar ----

/** The menu bar, a toolbar of names: raised under the pointer, sunk while its menu is open. */
const menuItemWidth = (name: string) => tw(name.replace("&", "")) + 14;

function MenuBand({
  menus,
  open,
  onOpen,
  onClose,
}: {
  menus: Menu[];
  open: string | null;
  onOpen: (m: Menu, toggle: boolean) => void;
  onClose: () => void;
}) {
  const [hot, setHot] = useState<string | null>(null);
  return (
    <View
      style={{
        flexDirection: "row",
        height: MENU_ROW,
        alignItems: "center",
        flexShrink: 0,
      }}
    >
      {menus.map((m) => {
        const state =
          open === m.name
            ? "down"
            : hot === m.name && open === null
              ? "hot"
              : "flat";
        return (
          <View
            key={m.name}
            testID={m.testID}
            style={{
              height: 20,
              width: menuItemWidth(m.name),
              paddingLeft: 7,
              justifyContent: "center",
            }}
            onMouseEnter={() => {
              setHot(m.name);
              if (open !== null && open !== m.name) onOpen(m, false);
            }}
            onMouseLeave={() => setHot(null)}
            onMouseDown={(e) => {
              e.stopPropagation();
              if (e.button !== 0) return;
              // This press has just closed its menu (the desktop dismisses it first): it stays closed.
              if (justDismissed(m.name)) onClose();
              else onOpen(m, true);
            }}
          >
            <View
              style={
                state === "down" ? { marginLeft: 1, marginTop: 1 } : undefined
              }
            >
              <Mnemonic label={m.name} />
            </View>
            <Frame state={state} />
          </View>
        );
      })}
    </View>
  );
}

// ---- Dragging out ----

const NO_DROP = shapeCursor(14);
/** How far the pointer goes before a press is a drag (Windows' SM_CXDRAG). */
const DRAG = 2;

/** What can be dragged out of the window (the Address Bar's page icon): `onDrop` hears where it was let go, where `canDrop` says it can be. */
function DragSource({
  children,
  canDrop,
  onDrop,
}: {
  children: ReactNode;
  canDrop: (x: number, y: number) => boolean;
  onDrop: (x: number, y: number) => void;
}) {
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(
    null,
  );
  /** Whether it can be dropped where the pointer is (null: it isn't being dragged). */
  const [ok, setOk] = useState<boolean | null>(null);
  return (
    <View
      cursor={ok === false ? NO_DROP : undefined}
      onMouseDown={(e) => {
        press.current =
          e.button === 0 ? { x: e.x, y: e.y, dragging: false } : null;
      }}
      onMouseMove={(e) => {
        const p = press.current;
        if (p === null || (e.buttons & 1) === 0) return;
        if (
          !p.dragging &&
          (Math.abs(e.x - p.x) > DRAG || Math.abs(e.y - p.y) > DRAG)
        )
          p.dragging = true;
        if (!p.dragging) return;
        const now = canDrop(e.x, e.y);
        if (now !== ok) setOk(now);
      }}
      onMouseUp={(e) => {
        const p = press.current;
        press.current = null;
        if (p === null || !p.dragging) return;
        setOk(null);
        if (canDrop(e.x, e.y)) onDrop(e.x, e.y);
      }}
    >
      {children}
    </View>
  );
}

// ---- The Address Bar ----

/**
 * The Address Bar's combo box: the page's icon, the address to edit (all of
 * it selected on the first click, as IE does), and the drop-down button for
 * the addresses typed before.
 */
function AddressBox({
  url,
  onGo,
  typed,
  origin,
  textRef,
  blurRef,
  canDrop,
  onDropIcon,
  testID,
}: {
  url: string;
  onGo: (url: string) => void;
  typed: string[];
  /** Where the app's window's content is (list positions are in it). */
  origin: { current: { x: number; y: number } };
  /** Gets what is typed in it (for the Go button). */
  textRef: { current: string };
  /** Gets how to take the caret away (a press elsewhere in the window). */
  blurRef: { current: () => void };
  /** The page's icon dragged out: where it can be let go, and where it was. */
  canDrop: (x: number, y: number) => boolean;
  onDropIcon: (x: number, y: number) => void;
  testID?: string;
}) {
  const [text, setText] = useState(url);
  const [focus, setFocus] = useState(false);
  const [all, setAll] = useState(false);
  const [caret, setCaret] = useState(url.length);
  const [blink, setBlink] = useState(true);
  const [list, setList] = useState<{ x: number; y: number; w: number } | null>(
    null,
  );
  const width = useRef(0);
  textRef.current = text;
  blurRef.current = () => {
    setFocus(false);
    setAll(false);
  };
  // A new page's address replaces what was being typed.
  useEffect(() => {
    setText(url);
    setCaret(url.length);
    setAll(focus);
  }, [url]);
  useEffect(() => {
    if (!focus) return;
    setBlink(true);
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [focus, caret, all]);
  const at = Math.min(caret, text.length);
  const go = (to: string) => {
    setList(null);
    setAll(true);
    onGo(to);
  };
  const keys = (e: KeyEvent) => {
    const k = e.key;
    if (e.altKey || (e.ctrlKey && k.length === 1 && k.toLowerCase() !== "a"))
      return;
    e.stopPropagation();
    setFocus(true);
    if (k === "Enter") return go(text);
    if (k === "Escape") {
      setText(url);
      setCaret(url.length);
      setAll(true);
      setList(null);
      return;
    }
    if (e.ctrlKey && k.toLowerCase() === "a") return setAll(true);
    let v = text;
    let c = at;
    if (all && (k.length === 1 || k === "Backspace" || k === "Delete")) {
      v = "";
      c = 0;
    }
    if (k === "ArrowLeft") c = all ? 0 : Math.max(0, c - 1);
    else if (k === "ArrowRight") c = all ? v.length : Math.min(v.length, c + 1);
    else if (k === "Home") c = 0;
    else if (k === "End") c = v.length;
    else if (k === "Backspace" && !all) {
      if (c > 0) {
        v = v.slice(0, c - 1) + v.slice(c);
        c--;
      }
    } else if (k === "Delete" && !all) v = v.slice(0, c) + v.slice(c + 1);
    else if (k.length === 1) {
      v = v.slice(0, c) + k + v.slice(c);
      c++;
    } else if (k !== "Backspace" && k !== "Delete") return;
    setAll(false);
    setText(v);
    setCaret(c);
  };
  /** The character the pointer is at, from the text's left edge. */
  const indexAt = (x: number) => {
    let best = 0;
    for (let i = 1; i <= text.length; i++)
      if (
        Math.abs(tw(text.slice(0, i)) - x) <
        Math.abs(tw(text.slice(0, best)) - x)
      )
        best = i;
    return best;
  };
  return (
    <View
      testID={testID}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        height: 22,
        bevel: "sunken",
        backgroundColor: WHITE,
        flexDirection: "row",
        alignItems: "center",
      }}
      onLayout={(r) => (width.current = r.w)}
    >
      <View style={{ width: 2 }} />
      <DragSource canDrop={canDrop} onDrop={onDropIcon}>
        <Pixels img={whole("ie/page.png")} />
      </DragSource>
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          height: 18,
          justifyContent: "center",
          marginLeft: 4,
        }}
        onKeyDown={keys}
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          // The window's press handler has just taken the focus away: it's back.
          setFocus(true);
          if (!focus) {
            setAll(true);
            setCaret(text.length);
          } else {
            setAll(false);
            setCaret(indexAt(e.localX));
          }
        }}
        onDoubleClick={() => setAll(true)}
      >
        <View
          style={{ flexDirection: "row", alignItems: "center", height: 16 }}
        >
          {all && focus && text !== "" ? (
            <Text
              style={{ fontSize: FONT, color: WHITE, backgroundColor: NAVY }}
            >
              {text}
            </Text>
          ) : (
            <>
              <Text style={{ fontSize: FONT, color: BLACK }}>
                {text.slice(0, at)}
              </Text>
              {focus && blink ? (
                <View
                  style={{ width: 1, height: 13, backgroundColor: BLACK }}
                />
              ) : null}
              <Text style={{ fontSize: FONT, color: BLACK }}>
                {text.slice(at)}
              </Text>
            </>
          )}
        </View>
      </View>
      <View
        testID={testID && `${testID}-drop`}
        style={{
          width: 16,
          height: 18,
          backgroundColor: FACE,
          bevel: list !== null ? "status" : "raised",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          if (e.button !== 0) return;
          const r = e.rect;
          // The list hangs under the whole combo box, whose right edge is the button's (and its frame's 2 pixels).
          setList(
            list === null
              ? {
                  x: r.x + r.w + 2 - width.current - origin.current.x,
                  y: r.y + r.h + 2 - origin.current.y,
                  w: width.current,
                }
              : null,
          );
        }}
      >
        <View
          style={list !== null ? { marginLeft: 1, marginTop: 1 } : undefined}
        >
          <Pixels img={COMBO_DROP} />
        </View>
      </View>
      {list !== null ? (
        <AddressList
          x={list.x}
          y={list.y}
          width={list.w}
          typed={typed}
          onPick={(u) => {
            setText(u);
            go(u);
          }}
          onClose={() => setList(null)}
        />
      ) : null}
    </View>
  );
}

/** The combo box's list: the addresses typed before, in a white box with a black edge. */
function AddressList({
  x,
  y,
  width,
  typed,
  onPick,
  onClose,
}: {
  x: number;
  y: number;
  width: number;
  typed: string[];
  onPick: (u: string) => void;
  onClose: () => void;
}) {
  const [hot, setHot] = useState(-1);
  const rows = typed.length === 0 ? [HOME] : typed;
  return (
    <OwnedWindow
      kind="popup"
      x={x}
      y={y}
      onDismiss={onClose}
      testID="ie-address-list"
    >
      <View
        style={{
          fontFamily: "pixel",
          fontSize: FONT,
          color: BLACK,
          backgroundColor: WHITE,
          borderWidth: 1,
          borderColor: BLACK,
          width,
        }}
      >
        {rows.map((u, i) => (
          <View
            key={u}
            style={{
              height: 18,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingX: 2,
              backgroundColor: hot === i ? NAVY : WHITE,
            }}
            onMouseEnter={() => setHot(i)}
            onMouseUp={() => onPick(u)}
          >
            <Pixels img={whole("ie/page.png")} />
            <Text style={{ fontSize: FONT, color: hot === i ? WHITE : BLACK }}>
              {u}
            </Text>
          </View>
        ))}
      </View>
    </OwnedWindow>
  );
}

// ---- The Explorer Bar ----

function ExplorerBar({
  kind,
  onClose,
}: {
  kind: "search" | "favorites" | "history";
  onClose: () => void;
}) {
  const title =
    kind === "search"
      ? "Search"
      : kind === "favorites"
        ? "Favorites"
        : "History";
  return (
    <View
      testID="ie-explorer-bar"
      style={{
        width: 200,
        flexShrink: 0,
        backgroundColor: FACE,
        flexDirection: "row",
      }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <View
          style={{
            height: 22,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 4,
            paddingRight: 2,
            flexShrink: 0,
          }}
        >
          <View style={{ flexGrow: 1 }}>
            <Text style={{ fontSize: FONT }}>{title}</Text>
          </View>
          <View
            testID="ie-explorer-close"
            style={{
              width: 16,
              height: 14,
              alignItems: "center",
              justifyContent: "center",
            }}
            onClick={onClose}
          >
            <Pixels img={SMALL_CLOSE} />
          </View>
        </View>
        <View
          style={{ flexGrow: 1, bevel: "sunken", backgroundColor: WHITE }}
        />
      </View>
      <View style={{ width: 4, flexShrink: 0 }} />
    </View>
  );
}

// ---- The window ----

type Nav = { pages: Page[]; at: number };
type Loading = { url: string; status: string } | null;
type Bar = "search" | "favorites" | "history" | null;

/** What a tab knows of the window's others. */
type Tabs = {
  list: TabLook[];
  active: number;
  pick: (key: number) => void;
  close: (key: number) => void;
  /** A new tab, at `url` or at the home page, which is shown. */
  open: (url?: string) => void;
  report: (key: number, title: string, busy: boolean) => void;
};

/** The window: its tabs, of which one is shown. There's only the one but in the aero look. */
export function InternetExplorer({ id, arg }: AppProps) {
  const wm = useWM();
  const seven = useSeven();
  useGlassTop(id, seven ? GLASS_H : 0, { titled: true });
  const [tabs, setTabs] = useState<{
    list: (TabLook & { arg?: string })[];
    active: number;
    next: number;
  }>({ list: [{ key: 0, title: "", busy: false, arg }], active: 0, next: 1 });
  const all: Tabs = {
    list: tabs.list,
    active: tabs.active,
    pick: (key) => setTabs((t) => ({ ...t, active: key })),
    close: (key) => {
      if (tabs.list.length === 1) return wm.close(id);
      setTabs((t) => {
        const at = t.list.findIndex((x) => x.key === key);
        const list = t.list.filter((x) => x.key !== key);
        const active =
          t.active === key ? list[Math.min(at, list.length - 1)].key : t.active;
        return { ...t, list, active };
      });
    },
    open: (url) =>
      setTabs((t) => ({
        list: [
          ...t.list,
          { key: t.next, title: "Blank Page", busy: false, arg: url },
        ],
        active: t.next,
        next: t.next + 1,
      })),
    report: (key, title, busy) =>
      setTabs((t) => ({
        ...t,
        list: t.list.map((x) => (x.key === key ? { ...x, title, busy } : x)),
      })),
  };
  return (
    <>
      {tabs.list.map((t) => (
        <Browser key={t.key} id={id} arg={t.arg} tab={t.key} tabs={all} />
      ))}
    </>
  );
}

/** A tab: a page, where it has been, and the bars around it. One that isn't shown goes on (its page's scripts, a download), but draws nothing. */
function Browser({
  id,
  arg,
  tab,
  tabs,
}: Pick<AppProps, "id" | "arg"> & { tab: number; tabs: Tabs }) {
  const wm = useWM();
  const seven = useSeven();
  const shownTab = tabs.active === tab;
  const appName = seven ? APP_NAME_8 : APP_NAME;
  /** Which field on the glass has the keyboard. */
  const form = useForm(["none", "address", "search"], "none");
  const [typing, setTyping] = useState("");
  const [find, setFind] = useState("");
  const [menuBar, setMenuBar] = useState(false);
  const [favoritesBar, setFavoritesBar] = useState(true);
  /** Alt went down and nothing else since: letting it go shows the menu bar, or hides it. */
  const altAlone = useRef(false);
  const [nav, setNav] = useState<Nav>({ pages: [pageFor(HOME)], at: 0 });
  const page = nav.pages[nav.at];
  const [loading, setLoading] = useState<Loading>(null);
  const [frame, setFrame] = useState(0);
  const [help, setHelp] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ menu: Menu; x: number; y: number } | null>(
    null,
  );
  const [menuName, setMenuName] = useState<string | null>(null);
  const [about, setAbout] = useState(false);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [bar, setBar] = useState<Bar>(null);
  const [show, setShow] = useState({
    buttons: true,
    address: true,
    links: false,
    status: true,
  });
  const [textSize, setTextSize] = useState(2);
  const [offline, setOffline] = useState(false);
  const [typed, setTyped] = useState<string[]>([]);
  const [scroll, setScroll] = useState(0);
  const [docSize, setDocSize] = useState({ w: 0, h: 0 });
  const [contentH, setContentH] = useState(0);
  const origin = useRef({ x: 0, y: 0 });
  const download = useRef<Download | null>(null);
  const pictures = useRef<Pictures | null>(null);
  if (pictures.current === null) pictures.current = new Pictures();
  const [pictureVersion, setPictureVersion] = useState(0);
  const [hoverUrl, setHoverUrl] = useState<string | null>(null);
  const addressText = useRef("");
  const addressBlur = useRef<() => void>(() => {});
  if (seven) addressBlur.current = () => form.setFocus("none");
  const pageBlur = useRef<() => void>(() => {});

  const [scriptStatus, setScriptStatus] = useState("");
  const [scriptErrors, setScriptErrors] = useState(false);
  /** Scripts' message boxes, the one shown first, and what's done when each is closed. */
  const alerts = useRef<{ spec: MessageSpec; closed: () => void }[]>([]);
  const doc = page.kind === "html" ? page.doc : null;

  const title = seven ? title8(page) : page.title;
  useEffect(() => {
    if (shownTab) wm.setTitle(id, `${title} - ${appName}`);
  }, [title, appName, shownTab]);
  useEffect(
    () => tabs.report(tab, title, loading !== null),
    [title, loading !== null],
  );
  useEffect(() => {
    setScroll(0);
    setHoverUrl(null);
  }, [page]);
  useEffect(() => {
    const p = pictures.current as Pictures;
    p.onChange = () => setPictureVersion((v) => v + 1);
    return () => {
      download.current?.stop();
      p.dispose();
    };
  }, []);
  useEffect(() => {
    setScriptStatus("");
    setScriptErrors(false);
    return () => {
      if (alerts.current.length === 0) return;
      alerts.current = [];
      setMessage(null);
    };
  }, [doc]);
  // The throbber turns while a page is on its way.
  useEffect(() => {
    if (loading === null) {
      setFrame(0);
      return;
    }
    const t = setInterval(
      () => setFrame((f) => (f % (BRAND_FRAMES - 1)) + 1),
      50,
    );
    return () => clearInterval(t);
  }, [loading !== null]);

  /** Stops the page on its way, if one is (and the pictures coming). */
  const cancelDownload = () => {
    download.current?.stop();
    download.current = null;
    pictures.current?.stop();
  };

  /** Shows page `p` as the next in the history (or in place of the current one). */
  const arrive = (p: Page, replace = false) =>
    setNav((n) => {
      if (replace)
        return { pages: n.pages.map((x, i) => (i === n.at ? p : x)), at: n.at };
      const pages = n.pages.slice(0, n.at + 1);
      pages.push(p);
      return { pages, at: pages.length - 1 };
    });

  /** What IE makes of what was typed: a scheme added, a bare host given its slash. */
  const normalize = (raw: string): string => {
    const s = raw.trim();
    if (s === "" || s === "about:blank") return "about:blank";
    if (
      /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ||
      /^(about|mailto|javascript):/i.test(s)
    )
      return s;
    return /\//.test(s) ? `http://${s}` : `http://${s}/`;
  };
  const hostOf = (url: string) => {
    const m = /^[a-z]+:\/\/([^/:?#]+)/i.exec(url);
    return m === null ? url : m[1];
  };

  const navigate = (
    raw: string,
    replace = false,
    post: string | null = null,
    /** The origin of the page that has it go there (null: the user). */
    from: string | null = null,
  ) => {
    const url = normalize(raw);
    if (/^(mailto|javascript):/i.test(url)) return;
    cancelDownload();
    if (url !== "about:blank")
      setTyped((t) => [url, ...t.filter((u) => u !== url)].slice(0, 25));
    if (url === "about:blank") {
      setLoading(null);
      arrive(pageFor(url), replace);
      return;
    }
    const hash = url.indexOf("#");
    const bare = hash >= 0 ? url.slice(0, hash) : url;
    const anchor = hash >= 0 ? url.slice(hash + 1) : null;
    // Another place on the page shown: no going to the Web for it.
    if (
      anchor !== null &&
      !replace &&
      post === null &&
      page.kind === "html" &&
      page.url.replace(/#.*$/, "") === bare
    ) {
      setLoading(null);
      arrive({ ...page, url, anchor });
      return;
    }
    const dl = new Download();
    download.current = dl;
    setLoading({ url, status: `Finding site: ${hostOf(url)}` });
    loadPage(
      bare,
      dl,
      (status) => {
        if (!dl.stopped) setLoading((l) => (l === null ? l : { ...l, status }));
      },
      post,
      null,
      from,
    )
      .then((doc) => {
        if (dl.stopped) return;
        download.current = null;
        setLoading(null);
        arrive(
          {
            kind: "html",
            url: anchor === null ? doc.url : `${doc.url}#${anchor}`,
            title: doc.title,
            doc,
            anchor,
          },
          replace,
        );
      })
      .catch((e: unknown) => {
        if (dl.stopped || e instanceof Stopped) return;
        download.current = null;
        setLoading(null);
        arrive(pageFor(url), replace);
      });
  };
  // Opened with an address (another app's link): it goes there.
  useEffect(() => {
    if (arg !== undefined && arg !== "")
      navigate(arg, false, null, openerOf(arg));
  }, []);

  const stop = () => {
    pictures.current?.stop();
    if (loading === null) return;
    cancelDownload();
    const url = loading.url;
    setLoading(null);
    arrive(canceled(url));
  };
  const refresh = () => navigate(page.url, true);
  const back = () => {
    if (nav.at === 0) return;
    cancelDownload();
    setLoading(null);
    setNav((n) => ({ ...n, at: Math.max(0, n.at - 1) }));
  };
  const forward = () => {
    if (nav.at >= nav.pages.length - 1) return;
    cancelDownload();
    setLoading(null);
    setNav((n) => ({ ...n, at: Math.min(n.pages.length - 1, n.at + 1) }));
  };
  const goTo = (i: number) => {
    cancelDownload();
    setLoading(null);
    setNav((n) => ({ ...n, at: i }));
  };
  /** Shows a script's message box, after those that wait. */
  const ask = (spec: MessageSpec, closed: () => void) => {
    alerts.current.push({ spec, closed });
    if (alerts.current.length === 1 && message === null) setMessage(spec);
  };
  /** The message box is closed: the next that waits is shown. */
  const messageClosed = () => {
    const l = alerts.current;
    if (l.length > 0 && l[0].spec === message) l.shift()?.closed();
    setMessage(null);
    // (A new box, not the old one with another text.)
    if (l.length > 0)
      setTimeout(() => setMessage((m) => m ?? l[0]?.spec ?? null), 0);
  };
  /** The page shown is `change`d (its title, its address), in the history too. */
  const amend = (change: { title?: string; url?: string }) =>
    setNav((n) => ({
      ...n,
      pages: n.pages.map((p) =>
        p.kind === "html" && p.doc === doc
          ? { ...p, title: change.title ?? p.title, url: change.url ?? p.url }
          : p,
      ),
    }));
  /** A window of its own for `url`, which a page of `from`'s wants. */
  const openFrom = (url: string, from: string) => {
    openers.set(url, from);
    if (seven) tabs.open(url);
    else wm.open("ie", url);
  };
  const picture = (url: string, who: Asker) => {
    (pictures.current as Pictures).want([url], who);
    setPictureVersion((v) => v + 1);
  };
  const host: PageHost = {
    title: (title) => title !== page.title && amend({ title }),
    alert: (text, done) =>
      ask(
        {
          title: seven ? "Message from webpage" : APP_NAME,
          text: text.replace(/[^\n]{60,90}\s|[^\n]{90}/g, "$&\n"),
          icon: "warning",
          buttons: [{ label: "OK", onClick: () => {} }],
        },
        done,
      ),
    stuck: (answer) =>
      ask(
        {
          title: appName,
          text: "A script on this page is causing Internet Explorer to run slowly.\nIf it continues to run, your computer may become unresponsive.\n\nDo you want to abort the script?",
          icon: "warning",
          buttons: [
            { label: "&Yes", onClick: () => answer(true) },
            { label: "&No", onClick: () => {} },
          ],
        },
        () => answer(false),
      ),
    navigate: (url, replace, post, target) => {
      const from = doc?.origin ?? null;
      if (doc !== null && sendFrame(doc, doc.origin, target, url, post)) return;
      navigate(url, replace, post, from);
    },
    history: (delta) => {
      const to = nav.at + delta;
      if (delta !== 0 && to >= 0 && to < nav.pages.length) goTo(to);
    },
    open: (url) => openFrom(url, doc?.origin ?? "null"),
    address: (url) => amend({ url }),
    scrollTo: (y) => scrollTo(y),
    status: setScriptStatus,
    failed: () => setScriptErrors(true),
    picture: (url) => {
      if (doc !== null) picture(url, askerOf(doc));
    },
    loaded: () => {},
  };
  // The scripts of the page shown, if it has some that run.
  const { scripts, revision } = usePageScripts(
    doc,
    OUTERMOST,
    docSize,
    host,
    pictures.current as Pictures,
    pictureVersion,
  );
  useEffect(() => scripts?.moved(page.url), [scripts, page.url]);
  const toggleBar = (b: Exclude<Bar, null>) =>
    setBar((x) => (x === b ? null : b));
  const newWindow = () => wm.open("ie");
  const canBack = nav.at > 0;
  const canForward = nav.at < nav.pages.length - 1;

  // ---- Shortcuts on the desktop ----

  /** Whether screen point (x, y) is the desktop, where a page or link dragged out of the window can be let go. */
  const canDrop = (x: number, y: number) => onDesktop(wm.state(), x, y);
  /** A shortcut to `url` (named after `title`) put on the desktop: where it was dropped (screen point `at`), or where there's room. */
  const shortcut = (
    title: string,
    url: string,
    at?: { x: number; y: number },
  ) => {
    const failed = (why: string) =>
      setMessage({
        title: appName,
        text: `The shortcut could not be created.\n${why}`,
        icon: "error",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
    shortcutOnDesktop(
      title,
      url,
      at === undefined ? undefined : (name) => wm.placeIcon(name, at.x, at.y),
    )
      .then((name) => {
        if (name === null) failed("Nobody is logged on.");
      })
      .catch((e: unknown) =>
        failed(e instanceof Error ? e.message : String(e)),
      );
  };
  const askCookies = () =>
    setMessage({
      title: seven ? "Delete Browsing History" : "Delete Cookies",
      text: "Delete all cookies? Web sites won't know you, and you'll have to\nlog on to them again.",
      icon: "question",
      buttons: [
        { label: "OK", onClick: () => jar.clear() },
        { label: "Cancel", onClick: () => {} },
      ],
    });
  /** Create Shortcut: asked first, as IE asks. */
  const askShortcut = () =>
    setMessage({
      title: appName,
      text: "The shortcut will be placed on your desktop.",
      icon: "info",
      buttons: [
        { label: "OK", onClick: () => shortcut(page.title, page.url) },
        { label: "Cancel", onClick: () => {} },
      ],
    });
  /** The same in Internet Explorer 8: what's there does something. */
  const contextItems8 = (href: string | null): MenuItem[] =>
    href !== null
      ? [
          {
            label: "&Open",
            onClick: () => navigate(href, false, null, doc?.origin),
          },
          {
            label: "Open in New Ta&b",
            onClick: () => openFrom(href, doc?.origin ?? "null"),
          },
          {
            label: "Open in &New Window",
            onClick: () => {
              openers.set(href, doc?.origin ?? "null");
              wm.open("ie", href);
            },
          },
        ]
      : [
          { label: "&Back", disabled: !canBack, onClick: back },
          { label: "F&orward", disabled: !canForward, onClick: forward },
          { label: "", separator: true },
          {
            label: "Create Shor&tcut",
            onClick: askShortcut,
            testID: "ie-create-shortcut",
          },
          { label: "", separator: true },
          { label: "&Refresh", onClick: refresh },
        ];
  /** The page's menu (or, on a link, the link's), where the right button was let go. */
  const contextMenu = (e: PointerEvent, href: string | null) => {
    addressBlur.current();
    const sep: MenuItem = { label: "", separator: true };
    const items: MenuItem[] =
      href !== null
        ? [
            {
              label: "&Open",
              onClick: () => navigate(href, false, null, doc?.origin),
            },
            {
              label: "Open in &New Window",
              onClick: () => openFrom(href, doc?.origin ?? "null"),
            },
            { label: "Save Target &As..." },
            { label: "&Print Target" },
            sep,
            { label: "Cu&t", disabled: true },
            { label: "&Copy" },
            { label: "Copy Shor&tcut" },
            { label: "&Paste", disabled: true },
            sep,
            { label: "Add to &Favorites..." },
            sep,
            { label: "P&roperties" },
          ]
        : [
            { label: "&Back", disabled: !canBack, onClick: back },
            { label: "F&orward", disabled: !canForward, onClick: forward },
            sep,
            { label: "&Save Background As..." },
            { label: "Set as Back&ground" },
            { label: "&Copy Background" },
            { label: "Set as &Desktop Item..." },
            sep,
            { label: "Select &All" },
            { label: "&Paste", disabled: true },
            sep,
            {
              label: "Create Shor&tcut",
              onClick: askShortcut,
              testID: "ie-create-shortcut",
            },
            { label: "Add to &Favorites..." },
            { label: "&View Source" },
            sep,
            { label: "E&ncoding", submenu: ENCODING },
            sep,
            { label: "&Print" },
            { label: "R&efresh", onClick: refresh },
            sep,
            { label: "P&roperties" },
          ];
    setMenuName(null);
    setMenu({
      menu: {
        name: "context",
        items: seven ? contextItems8(href) : items,
        testID: "ie-context-menu",
      },
      x: e.x - origin.current.x,
      y: e.y - origin.current.y,
    });
  };

  // ---- Menus ----

  const toolbarsMenu: MenuItem[] = [
    {
      label: "&Standard Buttons",
      checked: show.buttons,
      onClick: () => setShow((s) => ({ ...s, buttons: !s.buttons })),
    },
    {
      label: "&Address Bar",
      checked: show.address,
      onClick: () => setShow((s) => ({ ...s, address: !s.address })),
    },
    {
      label: "&Links",
      checked: show.links,
      onClick: () => setShow((s) => ({ ...s, links: !s.links })),
    },
    { label: "", separator: true },
    { label: "&Customize...", disabled: true },
  ];
  const MENUS: Menu[] = [
    {
      name: "&File",
      testID: "ie-menu-file",
      items: [
        {
          label: "&New",
          submenu: [
            { label: "&Window", shortcut: "Ctrl+N", onClick: newWindow },
            { label: "", separator: true },
            { label: "&Message" },
            { label: "&Post" },
            { label: "&Contact" },
            { label: "&Internet Call" },
          ],
        },
        { label: "&Open...", shortcut: "Ctrl+O" },
        { label: "E&dit with Notepad", onClick: () => wm.open("notes") },
        { label: "&Save", shortcut: "Ctrl+S", disabled: page.kind === "blank" },
        { label: "Save &As..." },
        { label: "", separator: true },
        { label: "Page Set&up..." },
        { label: "&Print...", shortcut: "Ctrl+P" },
        { label: "Print Pre&view..." },
        { label: "", separator: true },
        {
          label: "S&end",
          submenu: [
            { label: "&Page by E-mail..." },
            { label: "&Link by E-mail..." },
            {
              label: "&Shortcut to Desktop",
              onClick: () => shortcut(page.title, page.url),
              testID: "ie-send-shortcut",
            },
          ],
        },
        { label: "&Import and Export..." },
        { label: "", separator: true },
        { label: "P&roperties" },
        {
          label: "&Work Offline",
          checked: offline,
          onClick: () => setOffline((o) => !o),
        },
        { label: "&Close", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Edit",
      testID: "ie-menu-edit",
      items: [
        { label: "Cu&t", shortcut: "Ctrl+X", disabled: true },
        { label: "&Copy", shortcut: "Ctrl+C", disabled: true },
        { label: "&Paste", shortcut: "Ctrl+V", disabled: true },
        { label: "", separator: true },
        { label: "Select &All", shortcut: "Ctrl+A" },
        { label: "", separator: true },
        { label: "&Find (on This Page)...", shortcut: "Ctrl+F" },
      ],
    },
    {
      name: "&View",
      testID: "ie-menu-view",
      items: [
        { label: "&Toolbars", submenu: toolbarsMenu },
        {
          label: "Status &Bar",
          checked: show.status,
          onClick: () => setShow((s) => ({ ...s, status: !s.status })),
        },
        {
          label: "&Explorer Bar",
          submenu: [
            {
              label: "&Search",
              shortcut: "Ctrl+E",
              checked: bar === "search",
              onClick: () => toggleBar("search"),
            },
            {
              label: "&Favorites",
              shortcut: "Ctrl+I",
              checked: bar === "favorites",
              onClick: () => toggleBar("favorites"),
            },
            {
              label: "&History",
              shortcut: "Ctrl+H",
              checked: bar === "history",
              onClick: () => toggleBar("history"),
            },
            { label: "F&olders", disabled: true },
            { label: "", separator: true },
            { label: "Tip of the Day" },
            { label: "Discuss" },
          ],
        },
        { label: "", separator: true },
        {
          label: "G&o To",
          submenu: [
            {
              label: "&Back",
              shortcut: "Alt+Left Arrow",
              disabled: !canBack,
              onClick: back,
            },
            {
              label: "&Forward",
              shortcut: "Alt+Right Arrow",
              disabled: !canForward,
              onClick: forward,
            },
            { label: "", separator: true },
            {
              label: "&Home Page",
              shortcut: "Alt+Home",
              onClick: () => navigate(HOME),
            },
          ],
        },
        { label: "Sto&p", shortcut: "Esc", onClick: stop },
        { label: "&Refresh", shortcut: "F5", onClick: refresh },
        { label: "", separator: true },
        {
          label: "Te&xt Size",
          submenu: [
            "La&rgest",
            "&Larger",
            "&Medium",
            "&Smaller",
            "Sm&allest",
          ].map((label, i) => ({
            label,
            checked: textSize === i,
            onClick: () => setTextSize(i),
          })),
        },
        { label: "Enco&ding", submenu: ENCODING },
        { label: "", separator: true },
        { label: "Sour&ce", disabled: page.kind === "blank" },
        { label: "&Full Screen", shortcut: "F11" },
      ],
    },
    {
      name: "F&avorites",
      testID: "ie-menu-favorites",
      items: [
        { label: "&Add to Favorites..." },
        { label: "&Organize Favorites..." },
        { label: "", separator: true },
        {
          label: "Links",
          submenu: LINKS.map(([label, url]) => ({
            label,
            onClick: () => navigate(url),
          })),
        },
        { label: "Media", submenu: [{ label: "(Empty)", disabled: true }] },
        { label: "MSN.com", onClick: () => navigate("http://www.msn.com/") },
        {
          label: "Radio Station Guide",
          onClick: () => navigate("http://windowsmedia.com/radiotuner/"),
        },
      ],
    },
    {
      name: "&Tools",
      testID: "ie-menu-tools",
      items: [
        { label: "&Mail and News", submenu: MAIL_ITEMS },
        { label: "&Synchronize..." },
        {
          label: "Windows &Update",
          onClick: () => navigate("http://windowsupdate.microsoft.com/"),
        },
        { label: "", separator: true },
        { label: "Show &Related Links" },
        { label: "", separator: true },
        { label: "Delete Coo&kies...", onClick: askCookies },
        { label: "Internet &Options..." },
      ],
    },
    {
      name: "&Help",
      testID: "ie-menu-help",
      items: [
        { label: "&Contents and Index" },
        { label: "Tip of the &Day" },
        { label: "For &Netscape Users" },
        { label: "&Tour" },
        { label: "Online &Support" },
        { label: "Send Feedbac&k" },
        { label: "", separator: true },
        {
          label: "&About Internet Explorer",
          onClick: () => setAbout(true),
          testID: "ie-about-item",
        },
      ],
    },
  ];

  // Internet Explorer 8's: its menus' items that there are here.
  const textSizes: MenuItem[] = [
    "Lar&gest",
    "&Larger",
    "&Medium",
    "&Smaller",
    "Sm&allest",
  ].map((label, i) => ({
    label,
    checked: textSize === i,
    onClick: () => setTextSize(i),
  }));
  const toolbars8: MenuItem[] = [
    {
      label: "&Menu Bar",
      checked: menuBar,
      onClick: () => setMenuBar((b) => !b),
    },
    {
      label: "&Favorites Bar",
      checked: favoritesBar,
      onClick: () => setFavoritesBar((b) => !b),
    },
    {
      label: "&Status Bar",
      checked: show.status,
      onClick: () => setShow((v) => ({ ...v, status: !v.status })),
    },
  ];
  const favorites8: MenuItem[] = FAVORITES_8.map(([label, url]) => ({
    label,
    onClick: () => navigate(url),
  }));
  const history8: MenuItem = {
    label: "&Delete Browsing History...",
    onClick: askCookies,
    testID: "ie-delete-history",
  };
  const about8: MenuItem = {
    label: "&About Internet Explorer",
    onClick: () => setAbout(true),
    testID: "ie-about-item",
  };
  const sep8: MenuItem = { label: "", separator: true };
  const newTab: MenuItem = {
    label: "New &Tab",
    shortcut: "Ctrl+T",
    onClick: () => tabs.open(),
  };
  const newWindow8: MenuItem = {
    label: "&New Window",
    shortcut: "Ctrl+N",
    onClick: newWindow,
  };
  const desktopShortcut: MenuItem = {
    label: "&Shortcut to Desktop",
    onClick: () => shortcut(title, page.url),
    testID: "ie-send-shortcut",
  };
  const MENUS_8: Menu[] = [
    {
      name: "&File",
      testID: "ie-menu-file",
      items: [
        newTab,
        newWindow8,
        sep8,
        { label: "S&end", submenu: [desktopShortcut] },
        sep8,
        {
          label: "&Close Tab",
          shortcut: "Ctrl+W",
          disabled: tabs.list.length === 1,
          onClick: () => tabs.close(tab),
        },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&View",
      testID: "ie-menu-view",
      items: [
        { label: "&Toolbars", submenu: toolbars8 },
        sep8,
        {
          label: "G&o To",
          submenu: [
            {
              label: "&Back",
              shortcut: "Alt+Left Arrow",
              disabled: !canBack,
              onClick: back,
            },
            {
              label: "&Forward",
              shortcut: "Alt+Right Arrow",
              disabled: !canForward,
              onClick: forward,
            },
            {
              label: "&Home Page",
              shortcut: "Alt+Home",
              onClick: () => navigate(HOME),
            },
          ],
        },
        { label: "Sto&p", shortcut: "Esc", onClick: stop },
        { label: "&Refresh", shortcut: "F5", onClick: refresh },
        sep8,
        { label: "Te&xt Size", submenu: textSizes },
      ],
    },
    { name: "F&avorites", testID: "ie-menu-favorites", items: favorites8 },
    { name: "&Tools", testID: "ie-menu-tools", items: [history8] },
    { name: "&Help", testID: "ie-menu-help", items: [about8] },
  ];
  /** The command bar's menus: Page, Safety, Tools and the question mark. */
  const COMMANDS_8: Menu[] = [
    {
      name: "Page",
      testID: "ie-command-page",
      items: [
        newWindow8,
        sep8,
        { label: "Te&xt Size", submenu: textSizes },
        sep8,
        desktopShortcut,
      ],
    },
    { name: "Safety", testID: "ie-command-safety", items: [history8] },
    {
      name: "Tools",
      testID: "ie-command-tools",
      items: [{ label: "&Toolbars", submenu: toolbars8 }],
    },
    { name: "help", testID: "ie-command-help", items: [about8] },
  ];
  /** Where a tab has been, the newest first, the page shown checked. */
  const travelList = (): Menu => ({
    name: "travel",
    items: nav.pages
      .map((p, i) => ({
        label: title8(p),
        checked: i === nav.at,
        onClick: () => goTo(i),
      }))
      .reverse()
      .slice(0, 10),
  });

  /** Opens `m` under the box `e` happened on. */
  const openMenu = (m: Menu, e: PointerEvent, name: string | null = null) => {
    addressBlur.current();
    setMenuName(name);
    setMenu({
      menu: m,
      x: e.rect.x - origin.current.x,
      y: e.rect.y + e.rect.h - origin.current.y,
    });
  };
  /** Menu bar menu `m`, under its name. */
  const openMenuBar = (m: Menu) => {
    addressBlur.current();
    if (seven) {
      let x = MENU_X;
      for (const o of MENUS_8) {
        if (o === m) break;
        x += segoeWidth(o.name.replace("&", "")) + 2 * MENU_PAD;
      }
      setMenuBar(true);
      setMenuName(m.name);
      setMenu({ menu: m, x, y: GLASS_H + EDGE_H + MENU_H - 2 });
      return;
    }
    let x = BAND_INDENT;
    for (const o of MENUS) {
      if (o === m) break;
      x += menuItemWidth(o.name);
    }
    setMenuName(m.name);
    setMenu({ menu: m, x, y: 2 + MENU_ROW - 1 });
  };
  const closeMenu = () => {
    setMenu(null);
    setMenuName(null);
  };

  const backList = (): Menu => ({
    name: "back",
    items: [
      ...nav.pages
        .slice(0, nav.at)
        .map((p, i) => ({ p, i }))
        .reverse()
        .slice(0, 9)
        .map(({ p, i }) => ({ label: p.title, onClick: () => goTo(i) })),
      { label: "", separator: true },
      {
        label: "&History",
        shortcut: "Ctrl+H",
        onClick: () => toggleBar("history"),
      },
    ],
  });
  const forwardList = (): Menu => ({
    name: "forward",
    items: [
      ...nav.pages
        .slice(nav.at + 1)
        .slice(0, 9)
        .map((p, i) => ({
          label: p.title,
          onClick: () => goTo(nav.at + 1 + i),
        })),
      { label: "", separator: true },
      {
        label: "&History",
        shortcut: "Ctrl+H",
        onClick: () => toggleBar("history"),
      },
    ],
  });

  // ---- Scrolling ----

  const docView = Math.max(0, docSize.h);
  const maxScroll = Math.max(0, contentH - docView);
  /** Where the page is scrolled to: never past its end (a wider window makes it shorter). */
  const pos = Math.min(scroll, maxScroll);
  useEffect(() => {
    if (scroll > maxScroll) setScroll(maxScroll);
  }, [maxScroll]);
  const scrollTo = (p: number) =>
    setScroll(Math.max(0, Math.min(maxScroll, Math.round(p))));

  // ---- Keys ----

  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    const run = (f: () => void) => {
      e.stopPropagation();
      f();
    };
    if (!e.repeat) altAlone.current = k === "Alt";
    if (seven && e.ctrlKey && !e.altKey) {
      const l = k.toLowerCase();
      if (l === "t") return run(() => tabs.open());
      if (l === "w") return run(() => tabs.close(tab));
      if (k === "Tab") {
        const n = tabs.list.length;
        const at = tabs.list.findIndex((t) => t.key === tab);
        const to = (at + (e.shiftKey ? n - 1 : 1)) % n;
        return run(() => tabs.pick(tabs.list[to].key));
      }
      // (There are no Explorer Bars.)
      if (l === "i" || l === "h") return;
      if (l === "e") return run(() => form.setFocus("search"));
    }
    if (seven && (k === "F6" || k === "F4" || (e.altKey && k === "d")))
      return run(() => {
        setTyping(page.url);
        form.setFocus("address");
      });
    if (e.altKey && k.length === 1) {
      const m = (seven ? MENUS_8 : MENUS).find(
        (x) => accessKey(x.name) === k.toLowerCase(),
      );
      if (m !== undefined) return run(() => openMenuBar(m));
      return;
    }
    if (e.altKey && k === "ArrowLeft") return run(back);
    if (e.altKey && k === "ArrowRight") return run(forward);
    if (e.altKey && k === "Home") return run(() => navigate(HOME));
    if (k === "Backspace") return run(back);
    // The page scrolls by lines, by pages, or to its ends.
    const step = Math.max(19, docView - 19);
    if (k === "ArrowDown") return run(() => scrollTo(pos + 19));
    if (k === "ArrowUp") return run(() => scrollTo(pos - 19));
    if (k === "PageDown" || (k === " " && !e.shiftKey))
      return run(() => scrollTo(pos + step));
    if (k === "PageUp" || (k === " " && e.shiftKey))
      return run(() => scrollTo(pos - step));
    if (k === "Home" && e.ctrlKey) return run(() => scrollTo(0));
    if (k === "End" && e.ctrlKey) return run(() => scrollTo(maxScroll));
    if (k === "F5") return run(refresh);
    if (k === "Escape")
      return run(() => (menu !== null ? closeMenu() : stop()));
    if (e.ctrlKey) {
      const l = k.toLowerCase();
      if (l === "n") return run(newWindow);
      if (l === "e") return run(() => toggleBar("search"));
      if (l === "i") return run(() => toggleBar("favorites"));
      if (l === "h") return run(() => toggleBar("history"));
      if (l === "r") return run(refresh);
    }
  };

  // ---- What the status bar says ----

  let status = scriptErrors ? "Done, but with errors on page." : "Done";
  if (scriptStatus !== "") status = scriptStatus;
  const coming = (pictures.current as Pictures).remaining();
  if (help !== null) status = help;
  else if (loading !== null) status = loading.status;
  else if (hoverUrl !== null) status = hoverUrl;
  else if (coming.count > 0)
    status = `(${coming.count} item${coming.count === 1 ? "" : "s"} remaining) Downloading picture ${coming.current ?? ""}...`;

  const art = (cell: number) => button(cell);

  const brandFrame = brand(loading !== null ? frame : 0);

  if (!shownTab) return null;

  /** The page, and the bar that scrolls it. */
  const pageArea = (
    <>
      <View
        testID="ie-document"
        style={{ flexGrow: 1, flexShrink: 1, backgroundColor: WHITE }}
        onLayout={(r) =>
          (r.w !== docSize.w || r.h !== docSize.h) &&
          setDocSize({ w: r.w, h: r.h })
        }
        onWheel={(e) => scrollTo(pos + (e.deltaY > 0 ? 57 : -57))}
      >
        {page.kind === "html" ? (
          // Out of the flow: its size is the box's, and mustn't hold the box at it (a restored window's would stay the maximized size).
          <View style={{ position: "absolute", left: 0, top: 0 }}>
            <HtmlView
              doc={page.doc}
              anchor={page.anchor}
              width={docSize.w}
              height={docSize.h}
              scroll={pos}
              zoom={TEXT_ZOOM[textSize]}
              pictures={pictures.current as Pictures}
              version={pictureVersion}
              scripts={scripts}
              revision={revision}
              shell={{
                ...host,
                navigate,
                open: openFrom,
                picture,
                key: onKeyDown,
              }}
              above={[]}
              onHeight={(h) => h !== contentH && setContentH(h)}
              onScrollTo={(y) =>
                setScroll(
                  Math.max(0, Math.min(Math.max(0, contentH - docSize.h), y)),
                )
              }
              onNavigate={(u, target) =>
                sendFrame(page.doc, page.doc.origin, target, u, null) ||
                navigate(u, false, null, page.doc.origin)
              }
              onSubmit={(s, target) =>
                sendFrame(page.doc, page.doc.origin, target, s.url, s.post) ||
                navigate(s.url, false, s.post, page.doc.origin)
              }
              onHover={setHoverUrl}
              blurRef={pageBlur}
              onContextMenu={contextMenu}
              onDragLink={(href, x, y) =>
                canDrop(x, y) && shortcut("", href, { x, y })
              }
              canDrop={canDrop}
            />
          </View>
        ) : (
          <View
            style={{ position: "absolute", left: 0, top: -pos }}
            onLayout={(r) => r.h !== contentH && setContentH(r.h)}
          >
            {seven ? (
              <PageView8
                page={page}
                width={docSize.w}
                height={docSize.h}
                onRefresh={refresh}
              />
            ) : (
              <PageView page={page} onRefresh={refresh} onBack={back} />
            )}
          </View>
        )}
      </View>
      <View style={{ width: 16, flexShrink: 0 }}>
        <View style={{ position: "absolute", left: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={docView}
            view={docView}
            content={maxScroll > 0 ? contentH : 0}
            pos={pos}
            line={19}
            onScroll={scrollTo}
            disabled={maxScroll === 0}
            testID="ie-vscroll"
          />
        </View>
      </View>
    </>
  );
  /** What's over the window: a menu, a message, About. */
  const over = (
    <>
      {menu !== null ? (
        <MenuPopup
          menu={menu.menu}
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          onHelp={setHelp}
        />
      ) : null}
      {message !== null ? (
        <MessageBox spec={message} area={size} onClose={messageClosed} />
      ) : null}
      {about && seven ? (
        <About8 area={size} onClose={() => setAbout(false)} />
      ) : about ? (
        <AboutIE
          onClose={() => setAbout(false)}
          onNavigate={(u) => navigate(u)}
        />
      ) : null}
    </>
  );
  const windowProps = {
    onKeyDown: (e: KeyEvent) => {
      // The page's scripts have a key before it does anything, if they listen; not Alt's, which are the window's.
      if (
        scripts === null ||
        !scripts.live ||
        scripts.over ||
        !scripts.keys ||
        form.focus !== "none" ||
        e.altKey ||
        /^F\d/.test(e.key)
      )
        return onKeyDown(e);
      e.stopPropagation();
      scripts.key(e, null, () => onKeyDown(e));
    },
    onKeyUp: (e: KeyEvent) => {
      if (e.key === "Alt" && altAlone.current && seven) {
        setMenuBar((b) => !b);
        closeMenu();
      }
      altAlone.current = false;
      if (scripts?.live && scripts.keys && doc !== null)
        scripts.key(e, formStateOf(doc.document).focus, () => {});
    },
    onLayout: (r: Rect) => {
      origin.current = { x: r.x, y: r.y };
      if (r.w !== size.w || r.h !== size.h) setSize({ w: r.w, h: r.h });
    },
    onMouseDownCapture: (e: PointerEvent) => {
      // Where the window is on the screen: menus are placed from it.
      if (seven) origin.current = { x: e.rect.x, y: e.rect.y };
      addressBlur.current();
      pageBlur.current();
    },
  };

  if (seven) {
    const commandsWidth =
      4 +
      26 +
      ["Page", "Safety", "Tools"].reduce((w, n) => w + segoeWidth(n) + 23, 0) +
      39;
    return (
      <View
        testID="ie-window"
        autoFocus={!about && form.focus === "none"}
        style={{ ...SEVEN_TEXT, flexGrow: 1 }}
        {...windowProps}
      >
        <GlassBar
          width={size.w}
          form={form}
          url={loading !== null ? loading.url : page.url}
          icon={
            <DragSource
              canDrop={canDrop}
              onDrop={(x, y) => shortcut(title, page.url, { x, y })}
            >
              <AppIcon icon="aero_ie_page" size={16} />
            </DragSource>
          }
          text={typing}
          setText={setTyping}
          go={(u) => {
            form.setFocus("none");
            navigate(u);
          }}
          back={canBack ? back : null}
          forward={canForward ? forward : null}
          onTravelList={
            nav.pages.length < 2
              ? null
              : () => {
                  if (justDismissed("travel")) return;
                  setMenuName("travel");
                  setMenu({ menu: travelList(), x: 3, y: GLASS_H - 3 });
                }
          }
          refresh={refresh}
          stop={stop}
          typed={typed}
          find={find}
          setFind={setFind}
          search={(what) => {
            form.setFocus("none");
            navigate(SEARCH.url(what));
          }}
          provider={SEARCH.name}
        />
        <GlassEdge />
        {menuBar ? (
          <MenuNames
            names={MENUS_8.map((m) => ({
              name: m.name,
              label: m.name.replace("&", ""),
              testID: m.testID,
            }))}
            open={menuName}
            onOpen={(name, _x, pressed) => {
              if (pressed && justDismissed(name)) return;
              const m = MENUS_8.find((o) => o.name === name);
              if (m !== undefined) openMenuBar(m);
            }}
          />
        ) : null}
        {favoritesBar ? (
          <FavoritesBar
            open={menuName === "favorites"}
            onFavorites={(e) => {
              if (justDismissed("favorites")) return;
              openMenu(
                { name: "favorites", items: favorites8 },
                e,
                "favorites",
              );
            }}
            links={FAVORITES_8}
            onGo={(u) => navigate(u)}
          />
        ) : null}
        <TabRow
          width={size.w}
          tabs={tabs.list}
          active={tab}
          onPick={tabs.pick}
          onClose={tabs.close}
          onNew={() => tabs.open()}
          commandsWidth={commandsWidth}
          commands={
            <>
              <BarButton
                icon="aero_ie_home"
                onClick={() => navigate(HOME)}
                testID="ie-home"
              />
              {COMMANDS_8.map((m) => (
                <BarButton
                  key={m.name}
                  {...(m.name === "help"
                    ? { icon: "aero_help" as const }
                    : { label: m.name })}
                  menu
                  open={menuName === m.name}
                  onPress={(e) => {
                    if (!justDismissed(m.name)) openMenu(m, e, m.name);
                  }}
                  testID={m.testID}
                />
              ))}
            </>
          }
        />
        <PageEdge>{pageArea}</PageEdge>
        {show.status ? <StatusBar8 status={status} /> : null}
        {over}
      </View>
    );
  }

  return (
    <View
      testID="ie-window"
      autoFocus={!about}
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        fontFamily: "pixel",
        fontSize: FONT,
        color: BLACK,
      }}
      {...windowProps}
    >
      {/* The rebar */}
      <Etched />
      <View style={{ flexDirection: "row", height: MENU_ROW, flexShrink: 0 }}>
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          <Band height={MENU_ROW} testID="ie-menubar">
            <MenuBand
              menus={MENUS}
              open={menuName}
              onOpen={(m, toggle) =>
                toggle && menuName === m.name ? closeMenu() : openMenuBar(m)
              }
              onClose={closeMenu}
            />
          </Band>
        </View>
        <EtchedDown height={MENU_ROW} />
        <View
          testID="ie-brand"
          style={{
            width: 36,
            height: MENU_ROW,
            backgroundColor: BLACK,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <View style={{ width: BRAND_SIZE, height: BRAND_SIZE }}>
            <Pixels img={brandFrame} />
          </View>
        </View>
      </View>
      {show.buttons ? (
        <>
          <Etched />
          <Band height={TOOL_ROW} testID="ie-toolbar">
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 2,
              }}
            >
              <ToolButton
                art={art(TB.back)}
                label="Back"
                tip="Back"
                disabled={!canBack}
                onClick={back}
                onDrop={(e) => openMenu(backList(), e)}
                testID="ie-back"
              />
              <ToolButton
                art={art(TB.forward)}
                tip="Forward"
                disabled={!canForward}
                onClick={forward}
                onDrop={(e) => openMenu(forwardList(), e)}
                testID="ie-forward"
              />
              <ToolButton
                art={art(TB.stop)}
                tip="Stop"
                onClick={stop}
                testID="ie-stop"
              />
              <ToolButton
                art={art(TB.refresh)}
                tip="Refresh"
                onClick={refresh}
                testID="ie-refresh"
              />
              <ToolButton
                art={art(TB.home)}
                tip="Home"
                onClick={() => navigate(HOME)}
                testID="ie-home"
              />
              <ToolSeparator />
              <ToolButton
                art={art(TB.search)}
                label="Search"
                tip="Search"
                checked={bar === "search"}
                onClick={() => toggleBar("search")}
                testID="ie-search"
              />
              <ToolButton
                art={art(TB.favorites)}
                label="Favorites"
                tip="Favorites"
                checked={bar === "favorites"}
                onClick={() => toggleBar("favorites")}
                testID="ie-favorites"
              />
              <ToolButton
                art={art(TB.history)}
                label="History"
                tip="History"
                checked={bar === "history"}
                onClick={() => toggleBar("history")}
                testID="ie-history"
              />
              <ToolSeparator />
              <ToolButton
                art={art(TB.mail)}
                tip="Mail"
                onDrop={(e) => openMenu({ name: "mail", items: MAIL_ITEMS }, e)}
                testID="ie-mail"
              />
              <ToolButton art={art(TB.print)} tip="Print" testID="ie-print" />
              <ToolButton
                art={art(TB.edit)}
                tip="Edit with Notepad"
                onClick={() => wm.open("notes")}
                onDrop={(e) =>
                  openMenu(
                    {
                      name: "edit",
                      items: [
                        {
                          label: "Edit with &Notepad",
                          onClick: () => wm.open("notes"),
                        },
                      ],
                    },
                    e,
                  )
                }

                testID="ie-edit"
              />
              <ToolButton
                art={art(TB.discuss)}
                tip="Discuss"
                testID="ie-discuss"
              />
            </View>
          </Band>
        </>
      ) : null}
      {show.address ? (
        <>
          <Etched />
          <Band height={ADDRESS_ROW} testID="ie-address-band">
            <View
              style={{
                paddingRight: 4,
                justifyContent: "center",
                height: ADDRESS_ROW,
              }}
            >
              <Mnemonic label="A&ddress" />
            </View>
            <AddressBox
              url={loading !== null ? loading.url : page.url}
              onGo={(u) => navigate(u)}
              typed={typed}
              origin={origin}
              textRef={addressText}
              blurRef={addressBlur}
              canDrop={canDrop}
              onDropIcon={(x, y) => shortcut(page.title, page.url, { x, y })}
              testID="ie-address"
            />
            <View style={{ width: 2 }} />
            <ToolButton
              art={goButton()}
              label="Go"
              tip="Go to the address in the Address bar"
              onClick={() => navigate(addressText.current)}
              testID="ie-go"
            />
            <View style={{ width: 2 }} />
          </Band>
        </>
      ) : null}
      {show.links ? (
        <>
          <Etched />
          <Band height={ADDRESS_ROW} testID="ie-links">
            <View
              style={{
                paddingRight: 6,
                justifyContent: "center",
                height: ADDRESS_ROW,
              }}
            >
              <Text style={{ fontSize: FONT }}>Links</Text>
            </View>
            <View style={{ flexDirection: "row", flexShrink: 1 }}>
              {LINKS.map(([label, url]) => (
                <ToolButton
                  key={label}
                  art={{
                    cold: whole("ie/page.png"),
                    hot: whole("ie/page.png"),
                    disabled: whole("ie/page.png"),
                  }}
                  label={label}
                  tip={url}
                  onClick={() => navigate(url)}
                />
              ))}
            </View>
          </Band>
        </>
      ) : null}
      <Etched />
      {/* The Explorer Bar and the page */}
      <View style={{ flexGrow: 1, flexShrink: 1, flexDirection: "row" }}>
        {bar !== null ? (
          <ExplorerBar kind={bar} onClose={() => setBar(null)} />
        ) : null}
        <View
          style={{
            flexGrow: 1,
            flexShrink: 1,
            bevel: "sunken",
            backgroundColor: WHITE,
            flexDirection: "row",
          }}
        >
          {pageArea}
        </View>
      </View>
      {/* The status bar */}
      {show.status ? (
        <View
          testID="ie-status"
          style={{
            height: 20,
            flexDirection: "row",
            alignItems: "end",
            flexShrink: 0,
            paddingTop: 2,
            gap: 2,
          }}
        >
          <View
            style={{
              flexGrow: 1,
              flexShrink: 1,
              height: 18,
              bevel: "status",
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 2,
              gap: 3,
            }}
          >
            <Pixels img={whole("ie/page.png")} />
            <Text numberOfLines={1} style={{ fontSize: FONT, flexShrink: 1 }}>
              {status}
            </Text>
          </View>
          <View
            style={{ width: 22, height: 18, bevel: "status", flexShrink: 0 }}
          />
          <View
            style={{ width: 22, height: 18, bevel: "status", flexShrink: 0 }}
          />
          <View
            style={{
              width: 144,
              height: 18,
              bevel: "status",
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 2,
              gap: 6,
              flexShrink: 0,
            }}
          >
            <Pixels img={whole("ie/zone-internet.png")} />
            <Text style={{ fontSize: FONT }}>Internet</Text>
          </View>
          <View
            style={{
              width: 13,
              height: 18,
              alignItems: "end",
              justifyContent: "end",
              flexShrink: 0,
            }}
          >
            <Pixels img={GRIP} />
          </View>
        </View>
      ) : null}
      {over}
    </View>
  );
}

/** View > Encoding (and the page menu's). */
const ENCODING: MenuItem[] = [
  { label: "&Auto-Select" },
  { label: "", separator: true },
  { label: "Western European (Windows)", checked: true },
];

const MAIL_ITEMS: MenuItem[] = [
  { label: "Read &Mail" },
  { label: "Ne&w Message..." },
  { label: "Send a &Link..." },
  { label: "Send &Page..." },
  { label: "", separator: true },
  { label: "Read &News" },
];
