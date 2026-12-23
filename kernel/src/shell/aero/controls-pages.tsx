// What several apps' windows are made of in the aero look, as Windows 7's
// programs and its Control Panel have them: the status bar, and a page of the
// Control Panel (the pane of links on the left, the heading, groups of facts
// under a line, links, the strip with the buttons at the bottom). Sizes and
// colors were measured from pictures of Windows 7 at 96 dots per inch.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { create } from "zustand";
import { bitmap } from "@/fb";
import type { IconName, Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Style } from "@/react-fb";
import { mix } from "../theme";
import { AppIcon } from "../ui";
import type { WM } from "../wm";
import {
  BUTTON,
  CHANNEL,
  SEVEN,
  SEVEN_TEXT,
  Triangle,
  rowStyle,
} from "./controls";
import {
  Ball,
  Crumb,
  EndButton,
  NAV_H,
  halo,
  onGlass,
} from "./controls-explorer";
import { FIELD_7, FormView, TextInput, useForm } from "../form";

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

// ------------------------------------------------------------ the status bar

const DOT = ["wa.", "bc.", "..."];
const row = (dots: number): string[] =>
  DOT.map((d) => "...".repeat(3 - dots) + d.repeat(dots));
/** The corner a window is made bigger by: six dots, each lit from the top left. */
const GRIP = bitmap([...row(1), ...row(2), ...row(3)], {
  w: 0xfefefe,
  a: 0xcfcfcf,
  b: 0xe7e7e7,
  c: 0xafafaf,
});

export const STATUS_H = 23;
/** A status bar: its parts from left to right, a line after each that has a width; the last one goes on to the end. */
export function StatusBar({
  parts,
  grip = true,
}: {
  parts: { text: ReactNode; width?: number; testID?: string }[];
  /** Whether the window can be made bigger. */
  grip?: boolean;
}): ReactNode {
  return (
    <View
      style={{
        height: STATUS_H,
        flexShrink: 0,
        flexDirection: "row",
        paddingTop: 2,
        backgroundColor: 0xf1eded,
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 0,
          height: 1,
          backgroundColor: 0x919191,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 1,
          height: 1,
          backgroundColor: 0xffffff,
        }}
      />
      {parts.map((p, i) => (
        <View
          key={i}
          style={{
            ...(p.width === undefined
              ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
              : { width: p.width, flexShrink: 0 }),
            paddingLeft: i === 0 ? 2 : 4,
            paddingRight: 4,
            justifyContent: "center",
          }}
        >
          {typeof p.text === "string" ? (
            <Text testID={p.testID} numberOfLines={1} style={SEVEN_TEXT}>
              {p.text}
            </Text>
          ) : (
            p.text
          )}
          {p.width === undefined ? null : (
            <View
              style={{
                position: "absolute",
                right: 0,
                top: 0,
                bottom: 1,
                width: 1,
                backgroundColor: 0xd7d7d7,
              }}
            />
          )}
        </View>
      ))}
      {grip ? (
        <View
          image={GRIP}
          style={{
            position: "absolute",
            right: 1,
            bottom: 1,
            width: GRIP.width,
            height: GRIP.height,
          }}
        />
      ) : null}
    </View>
  );
}

// ------------------------------------------------------------ a page's parts

/** What a page says it's for, at its top ("main instruction"). */
export function PageTitle({
  children,
  style,
}: {
  children: string;
  style?: Style;
}): ReactNode {
  return (
    <Text style={{ ...SEVEN_TEXT, fontSize: 16, color: 0x003399, ...style }}>
      {children}
    </Text>
  );
}
/** Text of a page. */
export function PageText({
  children,
  gray,
  style,
  lines,
  testID,
}: {
  children: ReactNode;
  gray?: boolean;
  style?: Style;
  lines?: number;
  testID?: string;
}): ReactNode {
  return (
    <Text
      testID={testID}
      numberOfLines={lines}
      style={{ ...SEVEN_TEXT, ...(gray ? { color: 0x838383 } : {}), ...style }}
    >
      {children}
    </Text>
  );
}
/** The name of a group of facts, and the line that goes on from it. */
export function PageSection({
  label,
  children,
  style,
}: {
  label: string;
  children?: ReactNode;
  style?: Style;
}): ReactNode {
  return (
    <View style={{ flexShrink: 0, ...style }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          height: 16,
        }}
      >
        <Text style={SEVEN_TEXT}>{label}</Text>
        <View
          style={{
            flexGrow: 1,
            height: 1,
            marginTop: 2,
            backgroundColor: 0xcdcdcd,
          }}
        />
      </View>
      {children}
    </View>
  );
}
/** One fact of a group: its name, and what it is, 150 pixels further. */
export function PageFact({
  label,
  children,
  testID,
}: {
  label: string;
  children: ReactNode;
  testID?: string;
}): ReactNode {
  return (
    <View style={{ flexDirection: "row", minHeight: 22, paddingLeft: 20 }}>
      <View style={{ width: 150, flexShrink: 0 }}>
        <Text style={SEVEN_TEXT}>{label}</Text>
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
        {typeof children === "string" ? (
          <Text testID={testID} style={SEVEN_TEXT}>
            {children}
          </Text>
        ) : (
          children
        )}
      </View>
    </View>
  );
}

/** A link, light blue and underlined under the pointer. */
export function PageLink({
  children,
  onClick,
  color = SEVEN.link,
  size,
  underline = true,
  testID,
}: {
  children: string;
  onClick: () => void;
  color?: number;
  size?: number;
  /** Underlined under the pointer: a page's are, its pane's too, its headings' aren't. */
  underline?: boolean;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{ alignSelf: "start", flexShrink: 1 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onClick}
    >
      <Text
        style={{
          ...SEVEN_TEXT,
          fontSize: size ?? SEVEN_TEXT.fontSize,
          color: hover ? 0x3399ff : color,
        }}
      >
        {children}
      </Text>
      {hover && underline ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 1,
            height: 1,
            backgroundColor: 0x3399ff,
          }}
        />
      ) : null}
    </View>
  );
}

/** A slider from 0 to 1, its thumb a small button on a thin channel; the arrow keys, Home and End move it, too. */
export function PageSlider({
  value,
  onChange,
  onDone,
  width,
  testID,
}: {
  value: number;
  onChange: (v: number) => void;
  /** It was let go, or a key moved it. */
  onDone?: () => void;
  width: number;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const [held, setHeld] = useState(false);
  const THUMB = 11;
  const travel = width - THUMB;
  const clamp = (v: number): number => Math.max(0, Math.min(1, v));
  const at = (e: PointerEvent): void =>
    onChange(clamp((e.localX - THUMB / 2) / travel));
  return (
    <View
      testID={testID}
      style={{ width, height: 22, flexShrink: 0 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button !== 0) return;
        setHeld(true);
        at(e);
      }}
      onMouseMove={(e) => {
        if (held && e.buttons & 1) at(e);
      }}
      onMouseUp={() => {
        if (held) onDone?.();
        setHeld(false);
      }}
      onKeyDown={(e) => {
        const step =
          e.key === "ArrowRight" ? 0.05 : e.key === "ArrowLeft" ? -0.05 : 0;
        if (step !== 0) onChange(clamp(value + step));
        else if (e.key === "Home") onChange(0);
        else if (e.key === "End") onChange(1);
        else return;
        e.stopPropagation();
        onDone?.();
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 9,
          height: 4,
          ...CHANNEL,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: Math.round(clamp(value) * travel),
          top: 0,
          width: THUMB,
          height: 21,
          ...BUTTON[held ? "pressed" : hover ? "hover" : "rest"],
          borderRadius: 2,
        }}
      />
    </View>
  );
}

// ------------------------------------------------------------ a page's pane and strip

export const PAGE_PANE_W = 200;
const PANE_TEXT = 0x1e395b;
export type PaneLink = {
  label: string;
  go: () => void;
  /** The page that's shown is this one's. */
  on?: boolean;
  testID?: string;
};
/** The light blue pane on a page's left: links to other pages, and at its bottom ("See also") to other programs. */
export function PagePane({
  home,
  links,
  also = [],
}: {
  /** The first one, a gap before the others: Control Panel Home. */
  home?: PaneLink;
  links: PaneLink[];
  also?: PaneLink[];
}): ReactNode {
  const link = (l: PaneLink): ReactNode => (
    <View key={l.label} style={{ minHeight: 24, flexShrink: 0 }}>
      {l.on ? (
        <Text style={{ ...SEVEN_TEXT, fontWeight: "bold" }}>{l.label}</Text>
      ) : (
        <PageLink color={PANE_TEXT} onClick={l.go} testID={l.testID}>
          {l.label}
        </PageLink>
      )}
    </View>
  );
  return (
    <View
      style={{
        width: PAGE_PANE_W,
        flexShrink: 0,
        paddingLeft: 29,
        paddingRight: 8,
        paddingTop: 14,
        paddingBottom: 14,
        gradient: stops([
          [0, 0xedf2fb],
          [0.22, 0xdfe9f5],
          [0.6, 0xe9f1fc],
          [1, 0xe9f3ff],
        ]),
      }}
    >
      {home === undefined ? null : (
        <View style={{ marginBottom: 12 }}>{link(home)}</View>
      )}
      {links.map(link)}
      <View style={{ flexGrow: 1 }} />
      {also.length === 0 ? null : (
        <>
          <View style={{ height: 23 }}>
            <Text style={{ ...SEVEN_TEXT, color: 0x838383 }}>See also</Text>
          </View>
          {also.map(link)}
        </>
      )}
    </View>
  );
}

/** The gray strip at a page's bottom, with its buttons at the right. */
export function PageStrip({
  children,
  to,
}: {
  children?: ReactNode;
  /** How far from the left they end: where what's above them does (undefined: at the right). */
  to?: number;
}): ReactNode {
  return (
    <View
      style={{
        height: 45,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        ...(to === undefined
          ? { justifyContent: "end", paddingRight: 17 }
          : {}),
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
          backgroundColor: 0xcccccc,
        }}
      />
      {to === undefined ? (
        children
      ) : (
        <View
          style={{
            width: to,
            flexDirection: "row",
            justifyContent: "end",
            gap: 11,
          }}
        >
          {children}
        </View>
      )}
    </View>
  );
}

// ------------------------------------------------------------ going from page to page

/** Which page a window shows, and the ones Back and Forward go to. */
export type Pages<P> = {
  page: P;
  go: (p: P) => void;
  /** Null: there's nowhere to go. */
  back: (() => void) | null;
  forward: (() => void) | null;
};
/** The page of another program that a link went to, until that shows it. */
const useAsked = create<{ asked: { app: string; page: string } | null }>(
  () => ({ asked: null }),
);
/** Opens `app` at `page`, or has it go there if it's open. */
export function openPage(wm: WM, app: string, page: string): void {
  useAsked.setState({ asked: { app, page } });
  wm.open(app);
}
/** The pages of program `app`'s window, all of which are `known`. */
export function usePages<P extends string>(
  app: string,
  known: readonly P[],
): Pages<P> {
  const [h, setH] = useState({ list: [known[0]], at: 0 });
  const asked = useAsked((s) => s.asked);
  useEffect(() => {
    if (asked === null || asked.app !== app) return;
    useAsked.setState({ asked: null });
    const page = known.find((k) => k === asked.page);
    if (page !== undefined) setH({ list: [page], at: 0 });
  }, [asked]);
  const to = (at: number) => () => setH((o) => ({ ...o, at }));
  return {
    page: h.list[h.at],
    go: (p) =>
      setH((o) =>
        o.list[o.at] === p
          ? o
          : { list: [...o.list.slice(0, o.at + 1), p], at: o.at + 1 },
      ),
    back: h.at > 0 ? to(h.at - 1) : null,
    forward: h.at < h.list.length - 1 ? to(h.at + 1) : null,
  };
}

/**
 * Back, Forward and the address of a page, on the window's glass, which is
 * PAGE_BAR_H high (./windows.ts's useGlassTop, which the app calls). The
 * address says where the page is in the Control Panel.
 */
export const PAGE_BAR_H = NAV_H;
export function PageBar({
  width,
  icon,
  crumbs,
  back = null,
  forward = null,
  address,
  refresh,
  testID,
}: {
  width: number;
  icon: IconName | Surface;
  crumbs: { label: string; go: () => void }[];
  back?: (() => void) | null;
  forward?: (() => void) | null;
  /** An address can be typed: what's there to begin with, and what goes to it. */
  address?: { text: string; go: (text: string) => void };
  refresh?: () => void;
  testID?: string;
}): ReactNode {
  const [hot, setHot] = useState(false);
  const form = useForm(["none", "address"], "none");
  const [text, setText] = useState("");
  const typing = address !== undefined && form.focus === "address";
  const LEFT = 64;
  const barW = Math.max(80, width - LEFT - 5);
  const end = refresh === undefined ? 0 : 25;
  return (
    <View testID={testID} style={{ height: PAGE_BAR_H, flexShrink: 0 }}>
      <View
        style={{
          position: "absolute",
          left: 1,
          top: 1,
          width: 57,
          height: 29,
          borderRadius: 14,
          backgroundColor: 0x1d3550,
          backgroundAlpha: 40,
          flexDirection: "row",
          alignItems: "center",
          paddingX: 2,
          gap: 3,
        }}
      >
        <Ball
          way="back"
          disabled={back === null}
          onClick={() => back?.()}
          testID={`${testID ?? "page"}-back`}
        />
        <Ball
          way="forward"
          disabled={forward === null}
          onClick={() => forward?.()}
          testID={`${testID ?? "page"}-forward`}
        />
      </View>
      <View style={{ position: "absolute", left: LEFT - 1, top: 3, ...halo }}>
        <View
          style={{ ...onGlass(hot || typing), width: barW }}
          onMouseEnter={() => setHot(true)}
          onMouseLeave={() => setHot(false)}
          onMouseDown={(e) => {
            e.stopPropagation();
            if (address === undefined || typing) return;
            setText(address.text);
            form.setFocus("address");
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          testID={`${testID ?? "page"}-bar`}
        >
          <View style={{ width: 23, alignItems: "center", flexShrink: 0 }}>
            <AppIcon icon={icon} size={16} />
          </View>
          {typing ? (
            <FormView
              form={form}
              onEnter={() => {
                form.setFocus("none");
                address.go(text);
              }}
              onEscape={() => form.setFocus("none")}
            >
              <TextInput
                form={form}
                name="address"
                value={text}
                onChange={setText}
                width={barW - 27 - end}
                look={FIELD_7}
                testID={`${testID ?? "page"}-address`}
              />
            </FormView>
          ) : (
            <>
              <View style={{ width: 11, alignItems: "center" }}>
                <Triangle way="right" color={0x202020} />
              </View>
              {crumbs.slice(0, -1).map((c) => (
                <Crumb
                  key={c.label}
                  label={c.label}
                  onClick={c.go}
                  testID={`${testID ?? "page"}-crumb-${c.label}`}
                />
              ))}
              {/* (Nothing is below the page that's shown: no arrow after it.) */}
              <View style={{ paddingLeft: 6, flexShrink: 1 }}>
                <Text numberOfLines={1} style={SEVEN_TEXT}>
                  {crumbs[crumbs.length - 1].label}
                </Text>
              </View>
              <View style={{ flexGrow: 1 }} />
            </>
          )}
          {refresh === undefined ? null : (
            <>
              <View
                style={{
                  width: 1,
                  height: 20,
                  backgroundColor: 0x000000,
                  backgroundAlpha: 60,
                }}
              />
              <EndButton
                width={24}
                onClick={refresh}
                testID={`${testID ?? "page"}-refresh`}
              >
                <AppIcon icon="aero_refresh" size={16} />
              </EndButton>
            </>
          )}
        </View>
      </View>
    </View>
  );
}

// ------------------------------------------------------------ a color of glass

const TILE = 56;
const tiles = new Map<string, Surface>();
/**
 * A tile of glass, 56 pixels each way, as Personalization shows a window
 * color: `face`, lighter towards the bottom, a shine over it down to an arc,
 * in a gray edge and a light one. `alpha`: how opaque it is, over a theme's
 * picture.
 */
export function glassTile(face: number, alpha = 255): Surface {
  const key = `${face} ${alpha}`;
  const had = tiles.get(key);
  if (had !== undefined) return had;
  const pixels = new Uint32Array(TILE * TILE);
  const R = 4;
  for (let y = 0; y < TILE; y++)
    for (let x = 0; x < TILE; x++) {
      const edge = Math.min(x, y, TILE - 1 - x, TILE - 1 - y);
      // How far it's into a corner, where it's cut round.
      const cx = Math.max(R - x - 0.5, x + 0.5 - (TILE - R), 0);
      const cy = Math.max(R - y - 0.5, y + 0.5 - (TILE - R), 0);
      const out = Math.hypot(cx, cy) - R;
      const cover = Math.max(0, Math.min(1, 0.5 - out));
      if (cover === 0) continue;
      const line = edge === 0 || out > -1;
      const inner = !line && (edge === 1 || out > -2);
      let c = face;
      const lift =
        y < 34
          ? 0.16 * ((34 - y) / 15)
          : y > 38
            ? 0.42 * ((y - 38) / 16) ** 1.5
            : 0;
      c = mix(c, 0xffffff, Math.min(0.5, lift));
      const d = Math.max(0, 54 - x);
      if (y < 9.5 + 0.0157 * d * d)
        c = mix(face, 0xffffff, Math.max(0.42, 0.9 - 0.006 * x - 0.02 * y));
      if (inner) c = mix(c, 0xffffff, 0.72);
      if (line) c = alpha === 255 ? 0xa2a6b0 : 0x6f7780;
      const a = Math.round(cover * (line ? 255 : inner ? 235 : alpha));
      const at = inner || line ? Math.max(a, Math.round(cover * alpha)) : a;
      const mul = (v: number): number => Math.round(((v & 255) * at) / 255);
      pixels[y * TILE + x] =
        ((at << 24) | (mul(c >> 16) << 16) | (mul(c >> 8) << 8) | mul(c)) >>> 0;
    }
  const made = { pixels, width: TILE, height: TILE };
  tiles.set(key, made);
  return made;
}
/** The light behind the tile, or the picture, that's chosen. */
export const CHOSEN: Style = {
  borderWidth: 1,
  borderColor: 0x84acdd,
  borderRadius: 3,
  innerBorder: { color: 0xffffff, alpha: 130 },
  gradient: stops([
    [0, 0xecf6ff],
    [1, 0xcde6fb],
  ]),
};

// ------------------------------------------------------------ the Control Panel's home

/** A part of the Control Panel: its picture, its name (green, a link, too), and what can be done there. */
export function PageCategory({
  icon,
  name,
  go,
  links,
}: {
  icon: IconName | Surface;
  name: string;
  go: () => void;
  links: { label: string; go: () => void; testID?: string }[];
}): ReactNode {
  return (
    <View
      style={{
        width: 320,
        flexDirection: "row",
        gap: 12,
        paddingBottom: 9,
        minHeight: 65,
      }}
    >
      <View style={{ paddingTop: 1 }}>
        <AppIcon icon={icon} size={48} />
      </View>
      <View style={{ flexShrink: 1 }}>
        <PageLink color={0x006e12} size={15} onClick={go}>
          {name}
        </PageLink>
        {links.map((l) => (
          <View key={l.label} style={{ height: 17, justifyContent: "center" }}>
            <PageLink onClick={l.go} testID={l.testID}>
              {l.label}
            </PageLink>
          </View>
        ))}
      </View>
    </View>
  );
}

// ------------------------------------------------------------ our badge

/** TypeScriptOS's badge, where Windows has its own: "js" on a glossy tile. */
export function OurBadge({ size }: { size: number }): ReactNode {
  const r = Math.round(size * 0.18);
  return (
    <View
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: r,
        borderWidth: 1,
        borderColor: 0x1d3f7a,
        innerBorder: { color: 0xffffff, alpha: 120 },
        gradient: stops([
          [0, 0x8fc0f2],
          [0.5, 0x3f7fce],
          [0.5, 0x1f5cb4],
          [1, 0x4fa6ea],
        ]),
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          fontFamily: "segoe",
          fontWeight: "bold",
          fontSize: Math.round(size * 0.52),
          color: 0xffffff,
        }}
      >
        js
      </Text>
    </View>
  );
}

// ------------------------------------------------------------ a folder's tiles, a wizard's page

export const TILE_W = 250;
export const TILE_H = 52;
/** An item of a folder as a tile: its picture, its name, and up to two lines of what there is to say of it. */
export function PageTile({
  icon,
  name,
  facts,
  on,
  onPick,
  onOpen,
  testID,
}: {
  icon: IconName | Surface;
  name: string;
  facts: string[];
  on: boolean;
  onPick: () => void;
  onOpen: () => void;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: TILE_W,
        height: TILE_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingX: 2,
        ...rowStyle({ on, hover }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        onPick();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      <AppIcon icon={icon} size={48} />
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <Text numberOfLines={facts.length > 1 ? 1 : 2} style={SEVEN_TEXT}>
          {name}
        </Text>
        {facts.map((f, i) => (
          <Text
            key={i}
            numberOfLines={1}
            style={{ ...SEVEN_TEXT, color: 0x6d6d6d }}
          >
            {f}
          </Text>
        ))}
      </View>
    </View>
  );
}

/** What's in a wizard's window, or a dialog's like one: what it's about, its controls on white, and its buttons in a strip. */
export function WizardPage({
  title,
  children,
  buttons,
  style,
}: {
  title: string;
  children?: ReactNode;
  buttons: ReactNode;
  style?: Style;
}): ReactNode {
  return (
    <View style={{ flexGrow: 1, backgroundColor: 0xffffff, ...SEVEN_TEXT }}>
      <View
        style={{
          flexGrow: 1,
          paddingLeft: 38,
          paddingRight: 28,
          paddingTop: 19,
          paddingBottom: 18,
          ...style,
        }}
      >
        <PageTitle>{title}</PageTitle>
        <View style={{ height: 14 }} />
        {children}
      </View>
      <PageStrip>{buttons}</PageStrip>
    </View>
  );
}
