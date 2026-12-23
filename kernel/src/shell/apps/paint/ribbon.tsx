// Windows 7's Paint's ribbon, for the aero look: the blue button with its
// menu, the tabs Home, View and Text with their groups of commands, the quick
// access toolbar under them, and the status bar with its zoom slider. It has
// only what Paint here can do; doing it is ./index.tsx's. Sizes and colors
// were measured from a picture of Windows 7 at 96 dots per inch.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Rect, Style } from "@/react-fb";
import {
  SEVEN_FONT,
  SEVEN_TEXT,
  SevenMark,
  Triangle,
} from "@/shell/aero/controls";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import type { Tool } from "./art";
import { BRUSHES, ERASERS, SPRAYS } from "./options";
import type { Options } from "./options";
import type { FlipRotate } from "./dialogs";
import { buttonPage, fade, large, small } from "./ribbon-art";
import type { LargePicture, SmallPicture } from "./ribbon-art";

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

/** The tabs, the groups under them, and the line below. */
const TABS_H = 24;
const BODY_H = 92;
export const RIBBON_H = TABS_H + BODY_H;
export const QUICK_H = 25;
export const STATUS_H = 25;
const INK = 0x1e395b;
const OFF = 0x8d8d8d;
const GROUP_INK = 0x738399;
const TAB_ROW = 0xdfe9f5;
const LINE = 0xbac9db;
const BODY = stops([
  [0, 0xfbfdff],
  [2 / 92, 0xf6fbff],
  [25 / 92, 0xe5f0fa],
  [45 / 92, 0xdfe9f6],
  [68 / 92, 0xdce6f4],
  [89 / 92, 0xdce7f5],
  [89 / 92, 0xe5f0fb],
  [90 / 92, 0xe5f0fb],
  [90 / 92, 0xcedbeb],
  [91 / 92, 0xcedbeb],
  [91 / 92, 0x9faec2],
  [1, 0x9faec2],
]);
/** A button that's on, or pressed: orange. */
const LIT: Style = {
  borderWidth: 1,
  borderColor: 0xc29b29,
  borderRadius: 2,
  innerBorder: { color: 0xeab04a, alpha: 130 },
  gradient: stops([
    [0, 0xffdca0],
    [0.38, 0xffce7c],
    [0.42, 0xffc55f],
    [0.7, 0xffc864],
    [1, 0xffd781],
  ]),
};
/** One under the pointer: a pale yellow. */
const HOVER: Style = {
  borderWidth: 1,
  borderColor: 0xe3c875,
  borderRadius: 2,
  innerBorder: { color: 0xffffff, alpha: 160 },
  gradient: stops([
    [0, 0xfffcf0],
    [0.4, 0xfff4cf],
    [0.42, 0xffeaa6],
    [1, 0xfff3c4],
  ]),
};
const REST: Style = { borderWidth: 1, borderAlpha: 0, borderColor: 0xffffff };
const look = (on: boolean, hover: boolean, off?: boolean): Style =>
  off ? REST : on ? LIT : hover ? HOVER : REST;

function Picture({ img, off }: { img: Surface; off?: boolean }): ReactNode {
  return (
    <View
      image={off ? fade(img) : img}
      style={{ width: img.width, height: img.height, flexShrink: 0 }}
    />
  );
}
const Words = ({
  children,
  off,
}: {
  children: string;
  off?: boolean;
}): ReactNode => (
  <Text
    numberOfLines={1}
    style={{ fontSize: SEVEN_FONT, color: off ? OFF : INK }}
  >
    {children}
  </Text>
);

// ---- What drops down ----

/** Closes what's dropped down now. */
let shutNow: (() => void) | null = null;
/** Escape: whether there was something to close. */
export function closeDropped(): boolean {
  const f = shutNow;
  shutNow = null;
  f?.();
  return f !== null;
}
/** Whether something is dropped down from a button, and where it goes: under it. */
function useDrop() {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const shut = useRef(-1e9);
  useEffect(() => {
    if (at === null) return;
    const close = (): void => setAt(null);
    shutNow = close;
    return () => {
      if (shutNow === close) shutNow = null;
    };
  }, [at]);
  return {
    at,
    close: () => setAt(null),
    /** A press elsewhere closed it; if that was on its own button, that press doesn't open it again. */
    dismiss: () => {
      shut.current = performance.now();
      setAt(null);
    },
    press: (r: Rect) => {
      if (at !== null || performance.now() - shut.current < 400) setAt(null);
      else setAt({ x: r.x, y: r.y + r.h });
    },
  };
}
type Drop = ReturnType<typeof useDrop>;

export type Item =
  | null
  | { heading: string }
  | {
      label: string;
      icon?: Surface;
      checked?: boolean;
      off?: boolean;
      onPick: () => void;
      testID?: string;
    };
/** The strip along a menu's left that its pictures are on. */
const GUTTER = 26;
function Gutter({ children }: { children?: ReactNode }): ReactNode {
  return (
    <View
      style={{
        width: GUTTER,
        alignSelf: "stretch",
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: 0xf0f3f8,
      }}
    >
      {children}
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          bottom: 0,
          width: 1,
          backgroundColor: 0xdfe4eb,
        }}
      />
    </View>
  );
}

function ItemRow({
  item,
  onPick,
}: {
  item: Exclude<Item, null | { heading: string }>;
  onPick: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const mark = (
    <View
      style={{
        width: 20,
        height: 20,
        alignItems: "center",
        justifyContent: "center",
        ...(item.checked ? LIT : REST),
      }}
    >
      {item.icon !== undefined ? (
        <Picture img={item.icon} off={item.off} />
      ) : item.checked ? (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: INK,
          }}
        />
      ) : null}
    </View>
  );
  return (
    <View
      testID={item.testID}
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        ...(hover && !item.off ? HOVER : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseUp={() => {
        if (!item.off) onPick();
      }}
    >
      {hover && !item.off ? (
        <View style={{ width: GUTTER, alignItems: "center" }}>{mark}</View>
      ) : (
        <Gutter>{mark}</Gutter>
      )}
      <View style={{ paddingLeft: 9, paddingRight: 18 }}>
        <Words off={item.off}>{item.label}</Words>
      </View>
    </View>
  );
}

const POPUP: Style = {
  ...SEVEN_TEXT,
  color: INK,
  borderWidth: 1,
  borderColor: 0xa7abb0,
  backgroundColor: 0xfcfdfe,
};
function DropWindow({
  drop,
  testID,
  children,
}: {
  drop: Drop;
  testID?: string;
  children: ReactNode;
}): ReactNode {
  if (drop.at === null) return null;
  return (
    <OwnedWindow
      kind="popup"
      x={drop.at.x}
      y={drop.at.y}
      onDismiss={drop.dismiss}
      testID={testID}
    >
      <View style={POPUP} onMouseDown={(e) => e.stopPropagation()}>
        {children}
      </View>
    </OwnedWindow>
  );
}
function Items({
  items,
  close,
  minWidth = 100,
}: {
  items: Item[];
  close: () => void;
  minWidth?: number;
}): ReactNode {
  return (
    <View style={{ padding: 1, minWidth }}>
      {items.map((it, i) =>
        it === null ? (
          <View key={i} style={{ height: 5, flexDirection: "row" }}>
            <Gutter />
            <View
              style={{
                flexGrow: 1,
                height: 1,
                marginTop: 2,
                marginLeft: 6,
                backgroundColor: 0xd5dae1,
              }}
            />
          </View>
        ) : "heading" in it ? (
          <View
            key={i}
            style={{
              height: 22,
              paddingLeft: 8,
              justifyContent: "center",
              backgroundColor: 0xe9eef5,
            }}
          >
            <Text
              style={{ fontSize: SEVEN_FONT, fontWeight: "bold", color: INK }}
            >
              {it.heading}
            </Text>
          </View>
        ) : (
          <ItemRow key={i} item={it} onPick={() => (close(), it.onPick())} />
        ),
      )}
    </View>
  );
}

// ---- Buttons ----

/** A button as high as a group: a picture of 32 pixels, its name under it, and an arrow if it has a menu. */
function LargeButton({
  img,
  label,
  width,
  on = false,
  off,
  onClick,
  items,
  testID,
}: {
  img: Surface | ReactNode;
  /** One line, or two. */
  label: [string] | [string, string];
  width: number;
  on?: boolean;
  off?: boolean;
  /** What its upper part does; without it, all of it opens the menu. */
  onClick?: () => void;
  items?: Item[];
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const drop = useDrop();
  const split = onClick !== undefined && items !== undefined;
  const lit = on || drop.at !== null;
  const style = look(lit, hover, off);
  const press = (e: PointerEvent): void => {
    e.stopPropagation();
    if (e.button !== 0 || off || items === undefined) return;
    if (split && e.localY < SPLIT_Y) return;
    drop.press(e.rect);
  };
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 64,
        marginTop: 4,
        flexShrink: 0,
        alignItems: "center",
        ...style,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={press}
      onClick={(e) => {
        if (off || onClick === undefined) return;
        if (!split || e.localY < SPLIT_Y) onClick();
      }}
    >
      {split && (lit || hover) && !off ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: SPLIT_Y - 1,
            height: 1,
            backgroundColor: lit ? 0xd69e22 : 0xe3c875,
          }}
        />
      ) : null}
      <View style={{ height: 32, marginTop: 2, justifyContent: "center" }}>
        {img !== null && typeof img === "object" && "pixels" in img ? (
          <Picture img={img as Surface} off={off} />
        ) : (
          (img as ReactNode)
        )}
      </View>
      {label.map((l, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 35 + 13 * i,
            height: 17,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Words off={off}>{l}</Words>
        </View>
      ))}
      {items === undefined ? null : (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 55,
            alignItems: "center",
          }}
        >
          <SmallArrow off={off} />
        </View>
      )}
      {items === undefined ? null : (
        <DropWindow drop={drop} testID={testID && `${testID}-menu`}>
          <Items items={items} close={drop.close} />
        </DropWindow>
      )}
    </View>
  );
}
const SPLIT_Y = 37;
/** The ribbon's arrow, 5 pixels wide. */
function SmallArrow({ off }: { off?: boolean }): ReactNode {
  return (
    <View style={{ alignItems: "center" }}>
      {[5, 3, 1].map((w) => (
        <View
          key={w}
          style={{
            width: w,
            height: 1,
            backgroundColor: off ? 0xa3afc2 : 0x4b5f7c,
          }}
        />
      ))}
    </View>
  );
}

/** One of three above each other: a picture of 16 pixels, and its name beside it. */
function SmallButton({
  img,
  label,
  on = false,
  off,
  onClick,
  items,
  testID,
}: {
  img: Surface;
  label: string;
  on?: boolean;
  off?: boolean;
  onClick?: () => void;
  items?: Item[];
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const drop = useDrop();
  return (
    <View
      testID={testID}
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingX: 2,
        flexShrink: 0,
        ...look(on || drop.at !== null, hover, off),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0 && !off && items !== undefined) drop.press(e.rect);
      }}
      onClick={() => {
        if (!off) onClick?.();
      }}
    >
      <Picture img={img} off={off} />
      <Words off={off}>{label}</Words>
      {items === undefined ? null : <SmallArrow off={off} />}
      {items === undefined ? null : (
        <DropWindow drop={drop} testID={testID && `${testID}-menu`}>
          <Items items={items} close={drop.close} />
        </DropWindow>
      )}
    </View>
  );
}

/** Buttons beside each other in one frame, as the tools are. */
function Strip({
  buttons,
}: {
  buttons: {
    img: Surface;
    on: boolean;
    onClick: () => void;
    testID?: string;
  }[];
}): ReactNode {
  const [hover, setHover] = useState(-1);
  return (
    <View
      style={{
        height: 22,
        flexDirection: "row",
        flexShrink: 0,
        borderWidth: 1,
        borderColor: 0xaebed4,
        borderRadius: 2,
        gradient: stops([
          [0, 0xf6f8fc],
          [0.05, 0xf6f8fc],
          [0.05, 0xeff5fa],
          [0.45, 0xe6eff6],
          [0.45, 0xdfe9f3],
          [0.95, 0xe2edf6],
          [0.95, 0xfafeff],
          [1, 0xfafeff],
        ]),
      }}
    >
      {buttons.map((b, i) => (
        <View
          key={i}
          testID={b.testID}
          style={{
            width: i === 0 ? 21 : i === buttons.length - 1 ? 22 : 24,
            height: 20,
            flexDirection: "row",
          }}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover((h) => (h === i ? -1 : h))}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={b.onClick}
        >
          {i === 0 ? null : (
            <View style={{ width: 1, height: 20, backgroundColor: 0xc7d5e5 }} />
          )}
          <View
            style={{
              flexGrow: 1,
              alignItems: "center",
              justifyContent: "center",
              ...(b.on || hover === i
                ? { gradient: (b.on ? LIT : HOVER).gradient }
                : {}),
            }}
          >
            <Picture img={b.img} />
          </View>
        </View>
      ))}
    </View>
  );
}

// ---- Groups ----

type GroupSpec = {
  key: string;
  label: string;
  /** How wide it is, with its separator. */
  width: number;
  /** What stands for it where there's no room: its picture on a button that drops the group down. */
  img?: Surface;
  content: ReactNode;
};
const SHRUNK_W = 50;

function GroupBody({ g }: { g: GroupSpec }): ReactNode {
  return (
    <View
      style={{
        width: g.width - 3,
        height: BODY_H - 3,
        flexShrink: 0,
        paddingX: 5,
        flexDirection: "row",
      }}
    >
      {g.content}
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 73,
          height: 16,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ fontSize: SEVEN_FONT, color: GROUP_INK }}>
          {g.label}
        </Text>
      </View>
    </View>
  );
}
function Shrunk({ g }: { g: GroupSpec }): ReactNode {
  const [hover, setHover] = useState(false);
  const drop = useDrop();
  const width = Math.max(41, Math.ceil(g.label.length * 6) + 4);
  return (
    <View
      testID={`paint-group-${g.key}`}
      style={{
        width,
        height: 87,
        marginTop: 2,
        marginLeft: 3,
        flexShrink: 0,
        alignItems: "center",
        borderWidth: 1,
        borderColor: 0xb0bfd3,
        borderRadius: 2,
        innerBorder: { color: 0xffffff, alpha: 170 },
        gradient:
          drop.at !== null || hover
            ? stops([
                [0, 0xfbfdff],
                [0.38, 0xf1f6fc],
                [0.4, 0xe3ecf7],
                [1, 0xecf3fb],
              ])
            : stops([
                [0, 0xf1f7fc],
                [0.38, 0xe4ebf5],
                [0.4, 0xdae5f1],
                [0.6, 0xd9e3f0],
                [1, 0xdee8f5],
              ]),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) drop.press(e.rect);
      }}
    >
      <View
        style={{
          width: 30,
          height: 30,
          marginTop: 4,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1,
          borderColor: 0xb0bed4,
          borderRadius: 2,
          innerBorder: { color: 0xffffff, alpha: 200 },
          gradient: stops([
            [0, 0xfbfdff],
            [0.8, 0xe2ebf4],
            [1, 0xe4edf5],
          ]),
        }}
      >
        {g.img === undefined ? null : <Picture img={g.img} />}
      </View>
      <View style={{ height: 17, marginTop: 3, justifyContent: "center" }}>
        <Words>{g.label}</Words>
      </View>
      <View style={{ marginTop: 3 }}>
        <SmallArrow />
      </View>
      <DropWindow drop={drop} testID={`paint-group-${g.key}-drop`}>
        <View style={{ height: BODY_H - 3, gradient: BODY }}>
          <GroupBody g={g} />
        </View>
      </DropWindow>
    </View>
  );
}
function Separator(): ReactNode {
  return (
    <View
      style={{
        width: 3,
        height: 78,
        marginTop: 6,
        flexShrink: 0,
        flexDirection: "row",
      }}
    >
      {[0xf4f8fd, 0xa7b9d1, 0xf4f8fd].map((c, i) => (
        <View
          key={i}
          style={{
            width: 1,
            height: 77,
            backgroundColor: c,
            backgroundAlpha: i === 1 ? 255 : 190,
          }}
        />
      ))}
    </View>
  );
}
/** The groups of a tab: where there's no room for all, those `shrink` names are shrunk, one after the other. */
function Groups({
  width,
  groups,
  shrink,
}: {
  width: number;
  groups: GroupSpec[];
  shrink: string[];
}): ReactNode {
  let need = groups.reduce((n, g) => n + g.width, 0);
  const shrunk = new Set<string>();
  for (const key of shrink) {
    if (need <= width) break;
    const g = groups.find((x) => x.key === key);
    if (g === undefined) continue;
    need -= g.width - SHRUNK_W;
    shrunk.add(key);
  }
  return (
    <View style={{ height: BODY_H, flexDirection: "row", gradient: BODY }}>
      {groups.map((g) =>
        shrunk.has(g.key) ? (
          <Shrunk key={g.key} g={g} />
        ) : (
          <View key={g.key} style={{ flexDirection: "row", flexShrink: 0 }}>
            <GroupBody g={g} />
            <Separator />
          </View>
        ),
      )}
    </View>
  );
}

// ---- Colors ----

/** Windows 7's Paint's twenty. */
export const PALETTE_7 = [
  0x000000, 0x7f7f7f, 0x880015, 0xed1c24, 0xff7f27, 0xfff200, 0x22b14c,
  0x00a2e8, 0x3f48cc, 0xa349a4, 0xffffff, 0xc3c3c3, 0xb97a57, 0xffaec9,
  0xffc90e, 0xefe4b0, 0xb5e61d, 0x99d9ea, 0x7092be, 0xc8bfe7,
];
const PER_ROW = 10;

/** One of the two colors in use. */
function InUse({
  color,
  size,
  back,
}: {
  color: number;
  size: number;
  back: number | null;
}): ReactNode {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderWidth: 1,
        borderColor: 0x808080,
        padding: 1,
        backgroundColor: back ?? undefined,
      }}
    >
      <View style={{ flexGrow: 1, backgroundColor: color }} />
    </View>
  );
}
function Swatch({
  color,
  onPick,
  testID,
}: {
  color: number | null;
  onPick: (right: boolean) => void;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 20,
        height: 20,
        borderWidth: 1,
        borderColor: hover && color !== null ? 0xe3a92f : 0xa0a0a0,
        padding: 1,
        backgroundColor:
          color === null ? undefined : hover ? 0xffe8a6 : 0xffffff,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (color !== null) onPick(e.button === 2);
      }}
    >
      {color === null ? null : (
        <View style={{ flexGrow: 1, backgroundColor: color }} />
      )}
    </View>
  );
}

// ---- What the tools draw with ----

type BrushKind = (typeof BRUSHES)[number][0];
/** The brushes there are pictures of; a square one has none in Windows 7. */
const KINDS: {
  kind: BrushKind;
  label: string;
  img: LargePicture & SmallPicture;
}[] = [
  { kind: "round", label: "Brush", img: "brush" },
  { kind: "slash", label: "Calligraphy brush 1", img: "calligraphy1" },
  { kind: "backslash", label: "Calligraphy brush 2", img: "calligraphy2" },
];
const kindOf = (o: Options): BrushKind => BRUSHES[o.brush][0];

/** The sizes the tool has: how thick each is shown, whether it's the one in use, and what choosing it does. */
function sizesOf(
  tool: Tool,
  o: Options,
  set: (o: Options) => void,
): { px: number; on: boolean; pick: () => void }[] {
  if (tool === "brush")
    return BRUSHES.map(([kind, px], i) => ({ kind, px, i }))
      .filter((b) => b.kind === kindOf(o))
      .sort((a, b) => a.px - b.px)
      .map((b) => ({
        px: b.px,
        on: b.i === o.brush,
        pick: () => set({ ...o, brush: b.i }),
      }));
  if (tool === "airbrush")
    return SPRAYS.map((px, i) => ({
      px,
      on: o.spray === i,
      pick: () => set({ ...o, spray: i }),
    }));
  if (tool === "eraser")
    return ERASERS.map((px) => ({
      px,
      on: o.eraser === px,
      pick: () => set({ ...o, eraser: px }),
    }));
  if (SHAPES.includes(tool))
    return [1, 2, 3, 4, 5].map((px) => ({
      px,
      on: o.lineWidth === px,
      pick: () => set({ ...o, lineWidth: px }),
    }));
  return [];
}
const SHAPES: Tool[] = [
  "line",
  "curve",
  "ellipse",
  "rect",
  "roundrect",
  "polygon",
];
const SHAPE_NAMES: SmallPicture[] = [
  "line",
  "curve",
  "ellipse",
  "rect",
  "roundrect",
  "polygon",
];

function SizeButton({
  sizes,
}: {
  sizes: ReturnType<typeof sizesOf>;
}): ReactNode {
  const drop = useDrop();
  const [hover, setHover] = useState(false);
  const [over, setOver] = useState(-1);
  const off = sizes.length === 0;
  return (
    <View
      testID="paint-size-button"
      style={{
        width: 42,
        height: 64,
        marginTop: 4,
        alignItems: "center",
        ...look(drop.at !== null, hover, off),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0 && !off) drop.press(e.rect);
      }}
    >
      <View style={{ marginTop: 3 }}>
        <Picture img={large("size")} off={off} />
      </View>
      <View style={{ height: 17, justifyContent: "center" }}>
        <Words off={off}>Size</Words>
      </View>
      <View style={{ marginTop: 3 }}>
        <SmallArrow off={off} />
      </View>
      <DropWindow drop={drop} testID="paint-sizes">
        <View style={{ padding: 2, width: 118 }}>
          {sizes.map((s, i) => (
            <View
              key={s.px}
              testID={`paint-size-${s.px}`}
              style={{
                height: 32,
                paddingX: 7,
                justifyContent: "center",
                ...look(s.on, over === i),
              }}
              onMouseEnter={() => setOver(i)}
              onMouseLeave={() => setOver((v) => (v === i ? -1 : v))}
              onMouseUp={() => (drop.close(), s.pick())}
            >
              <View style={{ height: s.px, backgroundColor: 0x1f3859 }} />
            </View>
          ))}
        </View>
      </DropWindow>
    </View>
  );
}

/** A field with an arrow that has a list, for the font and its size. */
function Combo({
  value,
  width,
  list,
  onPick,
  testID,
}: {
  value: string;
  width: number;
  list: string[];
  onPick: (i: number) => void;
  testID: string;
}): ReactNode {
  const drop = useDrop();
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        borderWidth: 1,
        borderColor: hover || drop.at !== null ? 0xe3c875 : 0xaebed4,
        backgroundColor: hover ? 0xffffff : 0xf2f6fb,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) drop.press(e.rect);
      }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: SEVEN_FONT, color: INK }}>
          {value}
        </Text>
      </View>
      <View style={{ width: 15, alignItems: "center" }}>
        <SmallArrow />
      </View>
      <DropWindow drop={drop}>
        <Items
          minWidth={width}
          close={drop.close}
          items={list.map((label, i) => ({
            label,
            checked: label === value,
            onPick: () => onPick(i),
          }))}
        />
      </DropWindow>
    </View>
  );
}

// ---- The Paint button's menu ----

export type MainItem = {
  label: string;
  img: LargePicture;
  onPick?: () => void;
  /** What's shown on the right while the pointer is on it. */
  more?: { label: string; img: LargePicture; onPick: () => void }[];
  testID?: string;
};
function MainRow({
  item,
  on,
  onEnter,
  onPick,
}: {
  item: MainItem;
  on: boolean;
  onEnter: () => void;
  onPick: () => void;
}): ReactNode {
  return (
    <View
      testID={item.testID}
      style={{
        height: 42,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 5,
        gap: 9,
        ...look(false, on),
      }}
      onMouseEnter={onEnter}
      onMouseUp={() => {
        if (item.onPick !== undefined) onPick();
      }}
    >
      <Picture img={large(item.img)} />
      <View style={{ flexGrow: 1 }}>
        <Words>{item.label}</Words>
      </View>
      {item.more === undefined ? null : (
        <View style={{ paddingRight: 7 }}>
          <Triangle way="right" color={0x4b5f7c} />
        </View>
      )}
    </View>
  );
}
function MainMenu({
  items,
  recent,
  onRecent,
  close,
}: {
  items: (MainItem | null)[];
  recent: string[];
  onRecent: (path: string) => void;
  close: () => void;
}): ReactNode {
  const [at, setAt] = useState(-1);
  const [side, setSide] = useState(-1);
  const now = at < 0 ? null : items[at];
  const more = now === null ? undefined : now.more;
  const pick = (f?: () => void) => (): void => {
    close();
    f?.();
  };
  const count = items.reduce((n, it) => n + (it === null ? 5 : 42), 0);
  return (
    <View
      style={{
        flexDirection: "row",
        width: 450,
        height: count + 4,
        padding: 1,
      }}
    >
      <View style={{ width: 218 }}>
        {items.map((it, i) =>
          it === null ? (
            <View key={i} style={{ height: 5, justifyContent: "center" }}>
              <View
                style={{
                  height: 1,
                  marginLeft: 44,
                  backgroundColor: 0xd5dae1,
                }}
              />
            </View>
          ) : (
            <MainRow
              key={i}
              item={it}
              on={at === i}
              onEnter={() => (setAt(i), setSide(-1))}
              onPick={pick(it.onPick)}
            />
          ),
        )}
      </View>
      <View
        style={{
          flexGrow: 1,
          marginLeft: 1,
          paddingX: 3,
          backgroundColor: 0xf0f4f9,
          borderWidth: 0,
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: 1,
            backgroundColor: 0xd7dde6,
          }}
        />
        <View style={{ height: 26, justifyContent: "center", paddingLeft: 7 }}>
          <Text
            style={{ fontSize: SEVEN_FONT, fontWeight: "bold", color: INK }}
          >
            {more !== undefined && now !== null ? now.label : "Recent pictures"}
          </Text>
        </View>
        <View
          style={{
            height: 1,
            marginHorizontal: 4,
            marginBottom: 3,
            backgroundColor: 0xd7dde6,
          }}
        />
        {more !== undefined
          ? more.map((m, i) => (
              <MainRow
                key={m.label}
                item={m}
                on={side === i}
                onEnter={() => setSide(i)}
                onPick={pick(m.onPick)}
              />
            ))
          : recent.map((p, i) => (
              <View
                key={p}
                style={{
                  height: 22,
                  justifyContent: "center",
                  paddingX: 7,
                  ...look(false, side === i),
                }}
                onMouseEnter={() => (setSide(i), setAt(-1))}
                onMouseUp={pick(() => onRecent(p))}
              >
                <Words>{`${i + 1}  ${p.slice(p.lastIndexOf("/") + 1)}`}</Words>
              </View>
            ))}
      </View>
    </View>
  );
}

// ---- The ribbon ----

export type TextLook = {
  font: string;
  fonts: string[];
  setFont: (i: number) => void;
  size: number;
  sizes: number[];
  setSize: (i: number) => void;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  toggle: (k: "bold" | "italic" | "underline") => void;
};
export type Slot = "fg" | "bg";
export type TabName = "home" | "view" | "text";
export type RibbonProps = {
  width: number;
  tab: TabName;
  setTab: (t: TabName) => void;
  menu: (MainItem | null)[];
  recent: string[];
  onRecent: (path: string) => void;
  /** The Paint button's menu, opened with the keyboard. */
  menuOpen: boolean;
  setMenuOpen: (on: boolean) => void;
  tool: Tool;
  setTool: (t: Tool) => void;
  opts: Options;
  setOpts: (o: Options) => void;
  colors: { fg: number; bg: number };
  slot: Slot;
  setSlot: (s: Slot) => void;
  pick: (color: number, slot: Slot) => void;
  custom: number[];
  editColors: () => void;
  hasSelection: boolean;
  canPaste: boolean;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  clear: () => void;
  invert: () => void;
  resize: () => void;
  flipRotate: (op: FlipRotate) => void;
  zoom: number;
  setZoom: (z: number) => void;
  show: { grid: boolean; status: boolean; thumb: boolean };
  toggle: (k: "grid" | "status" | "thumb") => void;
  fullScreen: () => void;
  text: TextLook;
  help: () => void;
};

export function Ribbon(p: RibbonProps): ReactNode {
  const main = useDrop();
  const mainOpen = main.at !== null || p.menuOpen;
  const closeMain = (): void => {
    main.close();
    p.setMenuOpen(false);
  };
  const { tool, opts, setOpts, setTool } = p;
  const shape = SHAPES.includes(tool);
  const filled = shape && tool !== "line" && tool !== "curve";
  const sizes = sizesOf(tool, opts, setOpts);
  const kind = kindOf(opts);

  const clipboard: GroupSpec = {
    key: "clipboard",
    label: "Clipboard",
    width: 109,
    img: small("clipboard"),
    content: (
      <>
        <LargeButton
          img={large("paste")}
          label={["Paste"]}
          width={44}
          off={!p.canPaste}
          onClick={p.paste}
          testID="paint-paste"
        />
        <View style={{ paddingTop: 4 }}>
          <SmallButton
            img={small("cut")}
            label="Cut"
            off={!p.hasSelection}
            onClick={p.cut}
            testID="paint-cut"
          />
          <SmallButton
            img={small("copy")}
            label="Copy"
            off={!p.hasSelection}
            onClick={p.copy}
            testID="paint-copy"
          />
        </View>
      </>
    ),
  };
  const selecting = tool === "select" || tool === "freeselect";
  const image: GroupSpec = {
    key: "image",
    label: "Image",
    width: 122,
    img: small("select"),
    content: (
      <>
        <LargeButton
          img={large("select")}
          label={["Select"]}
          width={46}
          on={selecting}
          onClick={() =>
            setTool(tool === "freeselect" ? "freeselect" : "select")
          }
          items={[
            { heading: "Selection shapes" },
            {
              label: "Rectangular selection",
              icon: small("select"),
              checked: tool === "select",
              onPick: () => setTool("select"),
              testID: "paint-tool-select",
            },
            {
              label: "Free-form selection",
              icon: small("freeselect"),
              checked: tool === "freeselect",
              onPick: () => setTool("freeselect"),
              testID: "paint-tool-freeselect",
            },
            { heading: "Selection options" },
            {
              label: "Select all",
              icon: small("selectAll"),
              onPick: p.selectAll,
              testID: "paint-selectall",
            },
            {
              label: "Delete",
              icon: small("delete"),
              off: !p.hasSelection,
              onPick: p.clear,
            },
            {
              label: "Invert color",
              icon: small("invert"),
              onPick: p.invert,
              testID: "paint-invert",
            },
            null,
            {
              label: "Transparent selection",
              checked: opts.transparent,
              onPick: () =>
                setOpts({ ...opts, transparent: !opts.transparent }),
            },
          ]}
          testID="paint-select"
        />
        <View style={{ paddingTop: 4, paddingLeft: 2 }}>
          <SmallButton
            img={small("resize")}
            label="Resize"
            onClick={p.resize}
            testID="paint-resize"
          />
          <SmallButton
            img={small("rotate")}
            label="Rotate"
            items={[
              {
                label: "Rotate right 90°",
                icon: small("right"),
                onPick: () => p.flipRotate(90),
              },
              {
                label: "Rotate left 90°",
                icon: small("left"),
                onPick: () => p.flipRotate(270),
              },
              {
                label: "Rotate 180°",
                icon: small("half"),
                onPick: () => p.flipRotate(180),
              },
              {
                label: "Flip vertical",
                icon: small("flipV"),
                onPick: () => p.flipRotate("v"),
              },
              {
                label: "Flip horizontal",
                icon: small("flipH"),
                onPick: () => p.flipRotate("h"),
              },
            ]}
            testID="paint-rotate"
          />
        </View>
      </>
    ),
  };
  const toolButton = (t: Tool, img: SmallPicture) => ({
    img: small(img),
    on: tool === t,
    onClick: () => setTool(t),
    testID: `paint-tool-${t}`,
  });
  const tools: GroupSpec = {
    key: "tools",
    label: "Tools",
    width: 82,
    img: small("tools"),
    content: (
      <View style={{ paddingTop: 12, gap: 7 }}>
        <Strip
          buttons={[
            toolButton("pencil", "pencil"),
            toolButton("fill", "fill"),
            toolButton("text", "text"),
          ]}
        />
        <Strip
          buttons={[
            toolButton("eraser", "eraser"),
            toolButton("picker", "picker"),
            toolButton("magnifier", "magnifier"),
          ]}
        />
      </View>
    ),
  };
  const brushItems: Item[] = [
    ...KINDS.map((k) => ({
      label: k.label,
      icon: small(k.img),
      checked: tool === "brush" && kind === k.kind,
      onPick: () => {
        // As thick as the one before, or nearly.
        const now = BRUSHES[opts.brush][1];
        const of = BRUSHES.map(([b, px], i) => ({ b, px, i }))
          .filter((b) => b.b === k.kind)
          .sort((a, b) => Math.abs(a.px - now) - Math.abs(b.px - now));
        setOpts({ ...opts, brush: of[0].i });
        setTool("brush");
      },
    })),
    {
      label: "Airbrush",
      icon: small("airbrush"),
      checked: tool === "airbrush",
      onPick: () => setTool("airbrush"),
    },
  ];
  const brushes: GroupSpec = {
    key: "brushes",
    label: "",
    width: 57,
    content: (
      <LargeButton
        img={large(
          tool === "airbrush"
            ? "airbrush"
            : (KINDS.find((k) => k.kind === kind)?.img ?? "brush"),
        )}
        label={["Brushes"]}
        width={46}
        on={tool === "brush" || tool === "airbrush"}
        onClick={() => setTool(tool === "airbrush" ? "airbrush" : "brush")}
        items={brushItems}
        testID="paint-brushes"
      />
    ),
  };
  const shapes: GroupSpec = {
    key: "shapes",
    label: "Shapes",
    width: 137,
    img: small("shapes"),
    content: (
      <>
        <Gallery tool={tool} setTool={setTool} />
        <View style={{ paddingTop: 4, paddingLeft: 3 }}>
          <SmallButton
            img={small("outline")}
            label="Outline"
            off={!filled}
            items={[
              {
                label: "No outline",
                icon: small("noOutline"),
                checked: opts.fillStyle === 2,
                onPick: () => setOpts({ ...opts, fillStyle: 2 }),
              },
              {
                label: "Solid color",
                icon: small("solidOutline"),
                checked: opts.fillStyle !== 2,
                onPick: () =>
                  setOpts({
                    ...opts,
                    fillStyle: opts.fillStyle === 2 ? 1 : opts.fillStyle,
                  }),
              },
            ]}
            testID="paint-outline"
          />
          <SmallButton
            img={small("shapeFill")}
            label="Fill"
            off={!filled}
            items={[
              {
                label: "No fill",
                icon: small("noFill"),
                checked: opts.fillStyle === 0,
                onPick: () => setOpts({ ...opts, fillStyle: 0 }),
              },
              {
                label: "Solid color",
                icon: small("solidFill"),
                checked: opts.fillStyle !== 0,
                onPick: () =>
                  setOpts({
                    ...opts,
                    fillStyle: opts.fillStyle === 0 ? 1 : opts.fillStyle,
                  }),
              },
            ]}
            testID="paint-fill"
          />
        </View>
      </>
    ),
  };
  const size: GroupSpec = {
    key: "size",
    label: "",
    width: 55,
    content: <SizeButton sizes={sizes} />,
  };
  const colors: GroupSpec = {
    key: "colors",
    label: "Colors",
    width: 361,
    img: small("solidFill"),
    content: (
      <>
        {(["fg", "bg"] as const).map((s) => (
          <ColorSlot
            key={s}
            n={s === "fg" ? 1 : 2}
            color={p.colors[s]}
            on={p.slot === s}
            onPick={() => p.setSlot(s)}
          />
        ))}
        <View style={{ paddingTop: 5, paddingLeft: 1, gap: 2 }}>
          {[0, 1, 2].map((row) => (
            <View key={row} style={{ flexDirection: "row", gap: 2 }}>
              {Array.from({ length: PER_ROW }, (_, i) => {
                const n = row * PER_ROW + i;
                return (
                  <Swatch
                    key={i}
                    testID={`paint-color-${n}`}
                    color={row < 2 ? PALETTE_7[n] : (p.custom[i] ?? null)}
                    onPick={(right) =>
                      p.pick(
                        row < 2 ? PALETTE_7[n] : p.custom[i],
                        right ? "bg" : p.slot,
                      )
                    }
                  />
                );
              })}
            </View>
          ))}
        </View>
        <LargeButton
          img={large("colors")}
          label={["Edit", "colors"]}
          width={44}
          onClick={p.editColors}
          testID="paint-editcolors"
        />
      </>
    ),
  };
  const HOME = [clipboard, image, tools, brushes, shapes, size, colors];
  const VIEW: GroupSpec[] = [
    {
      key: "zoom",
      label: "Zoom",
      width: 152,
      content: (
        <>
          <LargeButton
            img={large("zoomIn")}
            label={["Zoom", "in"]}
            width={44}
            off={p.zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
            onClick={() => p.setZoom(stepped(p.zoom, 1))}
            testID="paint-zoomin"
          />
          <LargeButton
            img={large("zoomOut")}
            label={["Zoom", "out"]}
            width={44}
            off={p.zoom <= ZOOM_STEPS[0]}
            onClick={() => p.setZoom(stepped(p.zoom, -1))}
            testID="paint-zoomout"
          />
          <LargeButton
            img={large("zoomFull")}
            label={["100", "%"]}
            width={44}
            onClick={() => p.setZoom(1)}
            testID="paint-zoom100"
          />
        </>
      ),
    },
    {
      key: "show",
      label: "Show or hide",
      width: 100,
      content: (
        <View style={{ paddingTop: 5, paddingLeft: 2 }}>
          <Check
            label="Gridlines"
            on={p.show.grid}
            off={p.zoom < 4}
            onToggle={() => p.toggle("grid")}
            testID="paint-grid"
          />
          <Check
            label="Status bar"
            on={p.show.status}
            onToggle={() => p.toggle("status")}
            testID="paint-statusbar"
          />
        </View>
      ),
    },
    {
      key: "display",
      label: "Display",
      width: 126,
      content: (
        <>
          <LargeButton
            img={large("fullscreen")}
            label={["Full", "screen"]}
            width={48}
            onClick={p.fullScreen}
            testID="paint-fullscreen"
          />
          <LargeButton
            img={large("thumbnail")}
            label={["Thumbnail"]}
            width={64}
            on={p.show.thumb}
            off={p.zoom === 1}
            onClick={() => p.toggle("thumb")}
            testID="paint-thumbnail"
          />
        </>
      ),
    },
  ];
  const { text } = p;
  const TEXT: GroupSpec[] = [
    clipboard,
    {
      key: "font",
      label: "Font",
      width: 214,
      content: (
        <View style={{ paddingTop: 11, gap: 8 }}>
          <View style={{ flexDirection: "row" }}>
            <Combo
              value={text.font}
              width={140}
              list={text.fonts}
              onPick={text.setFont}
              testID="paint-font"
            />
            <Combo
              value={String(text.size)}
              width={52}
              list={text.sizes.map(String)}
              onPick={text.setSize}
              testID="paint-fontsize"
            />
          </View>
          <View style={{ flexDirection: "row" }}>
            <Strip
              buttons={(["bold", "italic", "underline"] as const).map((k) => ({
                img: small(k),
                on: text[k],
                onClick: () => text.toggle(k),
                testID: `paint-${k}`,
              }))}
            />
          </View>
        </View>
      ),
    },
    {
      key: "background",
      label: "Background",
      width: 113,
      content: (
        <View style={{ paddingTop: 4 }}>
          {[false, true].map((t) => (
            <SmallLarge
              key={String(t)}
              img={large(t ? "transparent" : "opaque")}
              label={t ? "Transparent" : "Opaque"}
              on={opts.transparent === t}
              onPick={() => setOpts({ ...opts, transparent: t })}
            />
          ))}
        </View>
      ),
    },
    colors,
  ];
  const tabs: [TabName, string][] = [
    ["home", "Home"],
    ["view", "View"],
    ...(tool === "text" ? [["text", "Text"] as [TabName, string]] : []),
  ];
  const tab = p.tab === "text" && tool !== "text" ? "home" : p.tab;
  return (
    <View
      style={{ height: RIBBON_H, flexShrink: 0, backgroundColor: TAB_ROW }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View style={{ height: TABS_H, flexDirection: "row" }}>
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: TABS_H - 1,
            height: 1,
            backgroundColor: LINE,
          }}
        />
        <MainButton
          open={mainOpen}
          onPress={(e) => {
            if (p.menuOpen) return closeMain();
            main.press(e.rect);
          }}
        />
        {mainOpen ? (
          <DropWindow
            drop={{
              ...main,
              at: main.at ?? { x: 0, y: TABS_H - 1 },
              dismiss: () => (main.dismiss(), p.setMenuOpen(false)),
            }}
            testID="paint-mainmenu"
          >
            <MainMenu
              items={p.menu}
              recent={p.recent}
              onRecent={p.onRecent}
              close={closeMain}
            />
          </DropWindow>
        ) : null}
        <View style={{ width: 2 }} />
        {tabs.map(([name, label]) => (
          <Tab
            key={name}
            label={label}
            on={tab === name}
            onPick={() => p.setTab(name)}
            testID={`paint-tab-${name}`}
          />
        ))}
        <View style={{ flexGrow: 1 }} />
        <View
          testID="paint-help"
          style={{ paddingTop: 3, paddingRight: 4 }}
          onClick={p.help}
        >
          <AppIcon icon="help" size={16} />
        </View>
      </View>
      <Groups
        width={p.width}
        groups={tab === "home" ? HOME : tab === "view" ? VIEW : TEXT}
        shrink={["clipboard", "image", "shapes", "tools", "colors"]}
      />
    </View>
  );
}

function Gallery({
  tool,
  setTool,
}: {
  tool: Tool;
  setTool: (t: Tool) => void;
}): ReactNode {
  const [hover, setHover] = useState(-1);
  return (
    <View
      style={{
        width: 48,
        height: 62,
        marginTop: 5,
        flexDirection: "row",
        flexWrap: "wrap",
        padding: 1,
        borderWidth: 1,
        borderColor: 0xaebed4,
        borderRadius: 2,
        backgroundColor: 0xf7fafd,
        flexShrink: 0,
      }}
    >
      {SHAPES.map((t, i) => (
        <View
          key={t}
          testID={`paint-tool-${t}`}
          style={{
            width: 22,
            height: 19,
            alignItems: "center",
            justifyContent: "center",
            ...look(tool === t, hover === i),
          }}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover((h) => (h === i ? -1 : h))}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setTool(t)}
        >
          <Picture img={small(SHAPE_NAMES[i])} />
        </View>
      ))}
    </View>
  );
}

function ColorSlot({
  n,
  color,
  on,
  onPick,
}: {
  n: 1 | 2;
  color: number;
  on: boolean;
  onPick: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={n === 1 ? "paint-fg" : "paint-bg"}
      style={{
        width: 42,
        height: 66,
        marginTop: 4,
        alignItems: "center",
        ...look(on, hover),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onPick}
    >
      <View style={{ height: 32, marginTop: 2, justifyContent: "center" }}>
        <InUse color={color} size={n === 1 ? 32 : 24} back={null} />
      </View>
      {["Color", String(n)].map((l, i) => (
        <View
          key={l}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 35 + 13 * i,
            height: 17,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Words>{l}</Words>
        </View>
      ))}
    </View>
  );
}

/** A row with a picture of 32 pixels, for the two backgrounds of text. */
function SmallLarge({
  img,
  label,
  on,
  onPick,
}: {
  img: Surface;
  label: string;
  on: boolean;
  onPick: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      style={{
        height: 34,
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingRight: 4,
        ...look(on, hover),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onPick}
    >
      <Picture img={img} />
      <Words>{label}</Words>
    </View>
  );
}

function Check({
  label,
  on,
  off,
  onToggle,
  testID,
}: {
  label: string;
  on: boolean;
  off?: boolean;
  onToggle: () => void;
  testID?: string;
}): ReactNode {
  return (
    <View
      testID={testID}
      style={{ height: 22, flexDirection: "row", alignItems: "center", gap: 6 }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => {
        if (!off) onToggle();
      }}
    >
      <SevenMark on={on} disabled={off} />
      <Words off={off}>{label}</Words>
    </View>
  );
}

function MainButton({
  open,
  onPress,
}: {
  open: boolean;
  onPress: (e: PointerEvent) => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const page = buttonPage();
  return (
    <View
      testID="paint-button"
      style={{
        width: 56,
        height: 22,
        marginTop: 1,
        flexDirection: "row",
        alignItems: "center",
        borderWidth: 1,
        borderColor: 0x416abd,
        borderRadius: [2, 2, 0, 0],
        gradient:
          open || hover
            ? stops([
                [0, 0x9cc8ec],
                [0.1, 0x68a3da],
                [0.48, 0x4582c6],
                [0.5, 0x2458a4],
                [1, 0x5ec0ea],
              ])
            : stops([
                [0, 0x7eadd7],
                [0.05, 0x4b8dc7],
                [0.24, 0x417fbe],
                [0.47, 0x2f69b3],
                [0.48, 0x1a4088],
                [0.62, 0x1d4b8f],
                [0.8, 0x2d6eaa],
                [1, 0x409acf],
              ]),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) onPress(e);
      }}
    >
      {page === null ? null : (
        <View
          image={page}
          style={{ width: 16, height: 13, marginLeft: 13, marginTop: -1 }}
        />
      )}
      <View style={{ marginLeft: 4 }}>
        <Triangle way="down" color={0xeaeaeb} />
      </View>
    </View>
  );
}

function Tab({
  label,
  on,
  onPick,
  testID,
}: {
  label: string;
  on: boolean;
  onPick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        height: on ? 24 : 23,
        marginTop: 1,
        marginRight: 1,
        paddingX: 10,
        justifyContent: "center",
        borderWidth: 1,
        borderColor: on ? LINE : 0xe3c875,
        borderAlpha: on || hover ? 255 : 0,
        borderRadius: [2, 2, 0, 0],
        ...(on
          ? { backgroundColor: 0xfbfdff }
          : hover
            ? { backgroundColor: 0xfdf8e6 }
            : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        onPick();
      }}
    >
      <Words>{label}</Words>
      {on ? (
        // Over the line under the tabs: the page goes on into it.
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: -1,
            height: 1,
            backgroundColor: 0xfbfdff,
          }}
        />
      ) : null}
    </View>
  );
}

// ---- The quick access toolbar ----

/**
 * Save, Undo and Redo, under the ribbon, where Windows 7's can be, too: the
 * title bar isn't an app's to draw in when it runs in an agent of its own.
 */
export function QuickAccess({
  buttons,
}: {
  buttons: { img: SmallPicture; off: boolean; onClick: () => void }[];
}): ReactNode {
  const [hover, setHover] = useState(-1);
  return (
    <View
      testID="paint-quick"
      style={{
        height: QUICK_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        gradient: stops([
          [0, 0xe6eef8],
          [(QUICK_H - 1) / QUICK_H, 0xdce6f4],
          [(QUICK_H - 1) / QUICK_H, 0x9faec2],
          [1, 0x9faec2],
        ]),
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {buttons.map((b, i) => (
        <View
          key={b.img}
          testID={`paint-${b.img}`}
          style={{
            width: 22,
            height: 22,
            alignItems: "center",
            justifyContent: "center",
            ...look(false, hover === i, b.off),
          }}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover((h) => (h === i ? -1 : h))}
          onClick={() => {
            if (!b.off) b.onClick();
          }}
        >
          <Picture img={small(b.img)} off={b.off} />
        </View>
      ))}
    </View>
  );
}

// ---- The status bar ----

/** How big the picture can be shown, as times its size: Paint's own dialog's. */
export const ZOOM_STEPS = [1, 2, 3, 4, 5, 6, 7, 8];
/** The step after (or before) `z`. */
const stepped = (z: number, by: 1 | -1): number => {
  const at = by > 0 ? ZOOM_STEPS.find((s) => s > z) : undefined;
  if (by > 0) return at ?? z;
  return [...ZOOM_STEPS].reverse().find((s) => s < z) ?? z;
};
const CHANNEL_W = 85;

function RoundButton({
  name,
  off,
  onClick,
  testID,
}: {
  name: "in" | "out";
  off: boolean;
  onClick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const state = off ? "Off" : down && hover ? "Down" : hover ? "Hot" : "";
  return (
    <View
      testID={testID}
      image={small(`${name}${state}`)}
      style={{ width: 16, height: 16, flexShrink: 0 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => (setHover(false), setDown(false))}
      onMouseDown={(e) => (e.stopPropagation(), setDown(true))}
      onMouseUp={() => setDown(false)}
      onClick={() => {
        if (!off) onClick();
      }}
    />
  );
}

export function StatusBar7({
  pos,
  size,
  picture,
  zoom,
  setZoom,
}: {
  /** Where the pointer is, how big what's selected or drawn is ("": nothing). */
  pos: string;
  size: string;
  picture: string;
  zoom: number;
  setZoom: (z: number) => void;
}): ReactNode {
  const last = ZOOM_STEPS[ZOOM_STEPS.length - 1];
  const thumb = Math.round(((zoom - 1) / (last - 1)) * (CHANNEL_W - 10));
  const at = (e: PointerEvent): void => {
    const part = (e.localX - 5) / (CHANNEL_W - 10);
    const z = Math.round(1 + Math.max(0, Math.min(1, part)) * (last - 1));
    if (z !== zoom) setZoom(z);
  };
  const panel = (img: SmallPicture, str: string, testID: string): ReactNode => (
    <View
      style={{
        width: 154,
        height: 23,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 5,
        gap: 4,
        flexShrink: 1,
      }}
    >
      <Picture img={small(img)} />
      <Text testID={testID} numberOfLines={1} style={SEVEN_TEXT}>
        {str}
      </Text>
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          width: 1,
          height: 23,
          backgroundColor: 0xd7d7d7,
        }}
      />
    </View>
  );
  return (
    <View
      testID="paint-status7"
      style={{
        height: STATUS_H,
        flexShrink: 0,
        backgroundColor: 0xf0f0f0,
      }}
    >
      <View style={{ height: 1, backgroundColor: 0x919191 }} />
      <View style={{ height: 1, backgroundColor: 0xffffff }} />
      <View style={{ flexDirection: "row", flexGrow: 1, alignItems: "center" }}>
        {panel("at", pos, "paint-pos")}
        {panel("selection", size, "paint-size")}
        {panel("canvas", picture, "paint-canvas-size")}
        <View style={{ flexGrow: 1 }} />
        <View style={{ width: 36, alignItems: "end", flexShrink: 0 }}>
          <Text testID="paint-zoom-now" style={SEVEN_TEXT}>
            {`${zoom * 100}%`}
          </Text>
        </View>
        <View style={{ width: 7 }} />
        <RoundButton
          name="out"
          off={zoom <= 1}
          onClick={() => setZoom(stepped(zoom, -1))}
          testID="paint-zoom-less"
        />
        <View style={{ width: 10 }} />
        <View
          testID="paint-zoom-slider"
          style={{ width: CHANNEL_W, height: 20, flexShrink: 0 }}
          onMouseDown={(e) => (e.stopPropagation(), at(e))}
          onMouseMove={(e) => (e.buttons & 1) !== 0 && at(e)}
        >
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 8,
              height: 4,
              gradient: stops([
                [0, 0xb0b0b0],
                [0.25, 0xb0b0b0],
                [0.25, 0xe7eaea],
                [0.75, 0xe7eaea],
                [0.75, 0xfcfcfc],
                [1, 0xfcfcfc],
              ]),
            }}
          />
          <Thumb x={thumb} />
        </View>
        <View style={{ width: 11 }} />
        <RoundButton
          name="in"
          off={zoom >= last}
          onClick={() => setZoom(stepped(zoom, 1))}
          testID="paint-zoom-more"
        />
        <View style={{ width: 23 }} />
      </View>
    </View>
  );
}
/** The slider's thumb, which points down. */
function Thumb({ x }: { x: number }): ReactNode {
  return (
    <View style={{ position: "absolute", left: x, top: 2 }}>
      <View
        style={{
          width: 9,
          height: 12,
          borderWidth: 1,
          borderColor: 0x707070,
          borderRadius: [2, 2, 0, 0],
          innerBorder: { color: 0xffffff, alpha: 190 },
          gradient: stops([
            [0, 0xf2f2f2],
            [0.55, 0xebebeb],
            [0.55, 0xdbdbdb],
            [1, 0xd6d6d6],
          ]),
        }}
      />
      {[7, 5, 3, 1].map((w, i) => (
        <View
          key={w}
          style={{
            width: w,
            height: 1,
            marginLeft: (9 - w) / 2,
            backgroundColor: 0x707070,
          }}
        >
          {w > 2 ? (
            <View
              style={{
                position: "absolute",
                left: 1,
                top: i === 0 ? -1 : 0,
                width: w - 2,
                height: i === 0 ? 2 : 1,
                backgroundColor: 0xd9d9d9,
              }}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}
