// The parts of Files' window in the aero look, which are Windows 7's
// Explorer's: Back and Forward, the address as buttons, one for each folder
// it's in, and the box to look for names, all three on the window's glass; the
// command bar; the navigation pane; and the details pane at the bottom. What
// they do is Files' (../apps/files.tsx). Sizes and colors were measured from
// pictures of Windows 7 at 96 dots per inch.
import { useState } from "react";
import type { ReactNode } from "react";
import { bitmap } from "@/fb";
import type { IconName, Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Style } from "@/react-fb";
import { FIELD_7, TextInput } from "../form";
import type { Form } from "../form";
import { TabControl } from "../apps/paint/widgets";
import { AppIcon, ScrollView } from "../ui";
import {
  SEVEN_FONT,
  TOOL_BAR,
  TOOL_BAR_LINE,
  TOOL_TEXT,
  Triangle,
  useSeven,
  toolStyle,
} from "./controls";
import { HOT, SELECTED } from "./glass";

/** The glass under the title bar, with the address on it (../aero/windows.ts's useGlassTop). */
export const NAV_H = 33;
export const COMMAND_H = 31;
export const DETAILS_H = 53;
/** Behind the folder and the places both: not quite white. */
export const PAGE = 0xfcfcfc;
export const PANE_W = 168;

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

const ARROW = [
  ".....kk......",
  "....kkk......",
  "...kkk.......",
  "..kkkk.......",
  ".kkkkkkkkkkkk",
  "kkkkkkkkkkkkk",
  ".kkkkkkkkkkkk",
  "..kkkk.......",
  "...kkk.......",
  "....kkk......",
  ".....kk......",
];
// (Not 0xffffff, which is INVERT to bitmap().)
const BACK = bitmap(ARROW, { k: 0xfefefe });
/** The arrow after the two: an outline, light around it so that it shows on any glass. */
export const WAS_IN = bitmap(
  [
    "wwwwwwwwwww",
    "wdddddddddw",
    "wddlllllddw",
    ".wddlllddw.",
    "..wdllldw..",
    "...wdldw...",
    "....wdw....",
  ],
  { w: 0xa9c6e4, d: 0x17406f, l: 0x86b4dd },
);
const BACK_PALE = bitmap(ARROW, { k: 0xeaf1f8 });
const FORWARD_PALE = bitmap(
  ARROW.map((r) => [...r].reverse().join("")),
  { k: 0xeaf1f8 },
);
const FORWARD = bitmap(
  ARROW.map((r) => [...r].reverse().join("")),
  { k: 0xfefefe },
);

/** Back or Forward: a blue ball with an arrow, pale glass when there's nowhere to go. */
export function Ball({
  way,
  disabled,
  onClick,
  testID,
}: {
  way: "back" | "forward";
  disabled: boolean;
  onClick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const face: Stops = disabled
    ? [
        { at: 0, color: 0xffffff, alpha: 150 },
        { at: 0.5, color: 0xe9eef5, alpha: 120 },
        { at: 0.5, color: 0xc3cedb, alpha: 110 },
        { at: 1, color: 0xf4f8fc, alpha: 160 },
      ]
    : down && hover
      ? stops([
          [0, 0x4f7cb4],
          [0.48, 0x1d4b8c],
          [0.52, 0x05275f],
          [1, 0x2f9ed6],
        ])
      : hover
        ? stops([
            [0, 0xa9cff5],
            [0.48, 0x4a90da],
            [0.52, 0x0d5cb8],
            [1, 0x5fe0ff],
          ])
        : stops([
            [0, 0x8fb4e2],
            [0.48, 0x3166b0],
            [0.52, 0x0b3a86],
            [1, 0x39b4ec],
          ]);
  return (
    <View
      testID={testID}
      style={{
        width: 25,
        height: 25,
        flexShrink: 0,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: disabled ? 0x33475c : 0x0a2347,
        borderAlpha: disabled ? 90 : 230,
        innerBorder: { color: 0xffffff, alpha: disabled ? 130 : 110 },
        gradient: face,
        alignItems: "center",
        justifyContent: "center",
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        setDown(true);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseUp={() => setDown(false)}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      <View
        image={
          way === "back"
            ? disabled
              ? BACK_PALE
              : BACK
            : disabled
              ? FORWARD_PALE
              : FORWARD
        }
        style={{ width: 13, height: 11 }}
      />
    </View>
  );
}

/** A folder of the address: its name goes there. */
export function Crumb({
  label,
  onClick,
  testID,
}: {
  label: string;
  onClick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        borderWidth: 1,
        borderColor: SELECTED.edge,
        borderAlpha: hover ? 255 : 0,
        ...(hover ? { innerBorder: HOT.light, gradient: HOT.gradient } : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onClick}
    >
      <View style={{ paddingX: 5 }}>
        <Text
          numberOfLines={1}
          style={{ fontSize: SEVEN_FONT, color: 0x000000 }}
        >
          {label}
        </Text>
      </View>
      <View style={{ width: 13, alignItems: "center" }}>
        <Triangle way="right" color={0x000000} />
      </View>
    </View>
  );
}

const FIELD = { ...FIELD_7, height: 20, edge: {}, background: 0xffffff };
/** A field on the glass: some of which shows through it, until the pointer or the keyboard comes. */
export const onGlass = (hot: boolean): Style => ({
  height: 22,
  flexDirection: "row",
  alignItems: "center",
  flexShrink: 0,
  borderWidth: 1,
  borderColor: 0x27405a,
  borderAlpha: 130,
  backgroundColor: 0xffffff,
  backgroundAlpha: hot ? 255 : 204,
});
/** The light line around a field on the glass. */
export const halo: Style = {
  height: 24,
  flexShrink: 0,
  borderWidth: 1,
  borderColor: 0xffffff,
  borderAlpha: 120,
};
/** One of the address's buttons at its end: the folders it was in, and Refresh. */
export function EndButton({
  children,
  width,
  onClick,
  testID,
}: {
  children: ReactNode;
  width: number;
  onClick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 20,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        ...(hover ? { gradient: HOT.gradient } : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={onClick}
    >
      {children}
    </View>
  );
}

/** Back, Forward, the address and what to look for; `form` has the two fields, "path" and "find". */
export function NavBar({
  width,
  form,
  path,
  icon,
  text,
  setText,
  find,
  setFind,
  back,
  forward,
  go,
  refresh,
  recent,
}: {
  width: number;
  form: Form;
  path: string;
  icon: IconName | Surface;
  /** The address while it's typed. */
  text: string;
  setText: (t: string) => void;
  find: string;
  setFind: (t: string) => void;
  back: (() => void) | null;
  forward: (() => void) | null;
  go: (p: string) => void;
  refresh: () => void;
  /** The arrow at the address's end was pressed: a menu of where it has been goes under there. */
  recent: (x: number) => void;
}): ReactNode {
  const [hot, setHot] = useState<"path" | "find" | null>(null);
  const LEFT = 72;
  const findW = Math.max(100, Math.min(260, Math.round(width * 0.3)));
  const barW = Math.max(60, width - LEFT - findW - 11);
  const typing = form.focus === "path";
  const parts = path.split("/").filter((p) => p !== "");
  const crumbs = [
    { label: "/", path: "/" },
    ...parts.map((label, i) => ({
      label,
      path: `/${parts.slice(0, i + 1).join("/")}`,
    })),
  ];
  // The last ones, as far as there's room.
  let room = barW - 82;
  let first = crumbs.length;
  while (first > 0) {
    room -= crumbs[first - 1].label.length * 7 + 23;
    if (room < 0 && first < crumbs.length) break;
    first--;
  }
  const stop = (e: PointerEvent): void => e.stopPropagation();
  return (
    <View style={{ height: NAV_H, flexShrink: 0 }}>
      {/* The plate the two are on, darker than the glass by a little. */}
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
          testID="files-back"
        />
        <Ball
          way="forward"
          disabled={forward === null}
          onClick={() => forward?.()}
          testID="files-forward"
        />
      </View>
      {/* Where it has been, as the arrow in the address. */}
      <View
        testID="files-history"
        style={{
          position: "absolute",
          left: 58,
          top: 5,
          width: 13,
          height: 20,
          alignItems: "center",
          justifyContent: "center",
        }}
        onMouseDown={stop}
        onDoubleClick={stop}
        onClick={() => recent(4)}
      >
        <View image={WAS_IN} style={{ width: 11, height: 7 }} />
      </View>
      <View style={{ position: "absolute", left: LEFT - 1, top: 3, ...halo }}>
        <View
          testID="files-crumbs"
          style={{ ...onGlass(typing || hot === "path"), width: barW }}
          onMouseEnter={() => setHot("path")}
          onMouseLeave={() => setHot(null)}
          onMouseDown={(e: PointerEvent) => {
            e.stopPropagation();
            form.setFocus("path");
          }}
          onDoubleClick={stop}
        >
          <View style={{ width: 23, alignItems: "center", flexShrink: 0 }}>
            <AppIcon icon={icon} size={16} />
          </View>
          {typing ? (
            <TextInput
              form={form}
              name="path"
              value={text}
              onChange={setText}
              width={barW - 25 - 46}
              look={FIELD}
              testID="files-address"
            />
          ) : (
            <>
              <View style={{ width: 11, alignItems: "center" }}>
                <Triangle way="right" color={0x202020} />
              </View>
              {crumbs.slice(first).map((c) => (
                <Crumb
                  key={c.path}
                  label={c.label}
                  onClick={() => go(c.path)}
                  testID={`files-crumb-${c.path}`}
                />
              ))}
            </>
          )}
          <View style={{ flexGrow: 1 }} />
          <EndButton
            width={18}
            onClick={() => recent(LEFT)}
            testID="files-recent"
          >
            <Triangle way="down" color={0x202020} />
          </EndButton>
          <View
            style={{
              width: 1,
              height: 20,
              backgroundColor: 0x000000,
              backgroundAlpha: 60,
            }}
          />
          <EndButton width={24} onClick={refresh} testID="files-refresh">
            <AppIcon icon="aero_refresh" size={16} />
          </EndButton>
        </View>
      </View>
      <View
        style={{
          position: "absolute",
          left: width - findW - 5,
          top: 3,
          ...halo,
        }}
      >
        <View
          style={{
            ...onGlass(form.focus === "find" || hot === "find"),
            width: findW,
          }}
          onMouseEnter={() => setHot("find")}
          onMouseLeave={() => setHot(null)}
          onMouseDown={(e) => {
            e.stopPropagation();
            form.setFocus("find");
          }}
          onDoubleClick={stop}
        >
          {find === "" && form.focus !== "find" ? (
            <View style={{ width: findW - 24, paddingLeft: 8 }}>
              <Text
                testID="files-find"
                numberOfLines={1}
                style={{
                  fontSize: SEVEN_FONT,
                  fontStyle: "italic",
                  color: 0x6d6d6d,
                }}
              >
                {`Search ${parts.length === 0 ? "/" : parts[parts.length - 1]}`}
              </Text>
            </View>
          ) : (
            <TextInput
              form={form}
              name="find"
              value={find}
              onChange={setFind}
              width={findW - 24}
              look={FIELD}
              testID="files-find"
            />
          )}
          <AppIcon icon="aero_search" size={16} />
        </View>
      </View>
    </View>
  );
}

export type Command = {
  label: string;
  onClick: (e: PointerEvent) => void;
  /** It opens a menu. */
  menu?: boolean;
  /** It's a switch, and on. */
  on?: boolean;
  /** Its picture, before its label or alone. */
  icon?: IconName | Surface;
  testID?: string;
};
export function CommandButton({
  label,
  onClick,
  menu,
  icon,
  on,
  testID,
}: Command): ReactNode {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        height: 24,
        paddingX: 10,
        flexDirection: "row",
        alignItems: "center",
        gap: label === "" ? 9 : 6,
        flexShrink: 0,
        ...toolStyle(
          hover ? (down ? "pressed" : "hover") : on ? "pressed" : "rest",
        ),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => (setHover(false), setDown(false))}
      onMouseDown={(e) => {
        e.stopPropagation();
        setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {icon === undefined ? null : <AppIcon icon={icon} size={16} />}
      {label === "" ? null : (
        <Text style={{ fontSize: SEVEN_FONT, color: TOOL_TEXT }}>{label}</Text>
      )}
      {menu ? <Triangle way="down" color={TOOL_TEXT} /> : null}
    </View>
  );
}
/** The command bar: what can be done with what's selected, and on the right how it's shown. */
export function CommandBar({
  commands,
  right,
}: {
  commands: Command[];
  right: Command[];
}): ReactNode {
  return (
    <View
      style={{
        height: COMMAND_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        paddingX: 6,
        ...TOOL_BAR,
      }}
    >
      <View style={{ flexDirection: "row", gap: 9 }}>
        {commands.map((c) => (
          <CommandButton key={c.testID ?? c.label} {...c} />
        ))}
      </View>
      <View style={{ flexGrow: 1 }} />
      {right.map((c) => (
        <CommandButton key={c.testID ?? c.label} {...c} />
      ))}
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 1,
          backgroundColor: TOOL_BAR_LINE,
        }}
      />
    </View>
  );
}

/** What a property sheet says, over its buttons: in the aero look on a white page with a tab, as Windows 7's; in the others as it is. */
export function SheetPage({
  tab,
  children,
}: {
  tab: string;
  children: ReactNode;
}): ReactNode {
  if (!useSeven()) return <>{children}</>;
  return (
    <TabControl tabs={[tab]} selected={tab} onSelect={() => {}}>
      <View style={{ flexGrow: 1, paddingX: 12, paddingY: 11, gap: 8 }}>
        {children}
      </View>
    </TabControl>
  );
}

/** A place the navigation pane has: a group's head, or one in it. */
export type Place7 = {
  key: string;
  label: string;
  icon: IconName | Surface;
  /** Where it goes (null: nowhere, it's only a head). */
  open: (() => void) | null;
  on: boolean;
};
export type Group7 = { head: Place7; places: Place7[] };
const PLACE_H = 21;

function PlaceRow({ p, depth }: { p: Place7; depth: number }): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={`files-place-${p.key}`}
      style={{
        height: PLACE_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingLeft: depth === 0 ? 19 : 31,
        paddingRight: 4,
        borderWidth: 1,
        borderAlpha: 0,
        borderColor: 0xffffff,
        // (The list hasn't the keyboard, so what's shown is gray there.)
        ...(p.on
          ? {
              borderAlpha: 255,
              borderColor: 0xd9d9d9,
              borderRadius: 2,
              gradient: stops([
                [0, 0xfafafb],
                [18 / 19, 0xe5e5e5],
                [18 / 19, 0xf0f0f0],
                [1, 0xf0f0f0],
              ]),
            }
          : hover && p.open !== null
            ? {
                borderAlpha: 255,
                borderColor: 0xd8ecfb,
                borderRadius: 2,
                gradient: HOT.gradient,
              }
            : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        if (e.button === 0) p.open?.();
      }}
    >
      <AppIcon icon={p.icon} size={16} />
      <Text
        numberOfLines={1}
        style={{ fontSize: SEVEN_FONT, color: 0x000000, flexShrink: 1 }}
      >
        {p.label}
      </Text>
    </View>
  );
}
/** The navigation pane: Favorites, Libraries, Computer and Network, a row apart. */
export function NavPane({
  groups,
  width,
  height,
}: {
  groups: Group7[];
  width: number;
  height: number;
}): ReactNode {
  return (
    <View
      testID="files-tree"
      style={{ width, height, flexShrink: 0, backgroundColor: PAGE }}
    >
      <ScrollView>
        <View style={{ paddingTop: 9, paddingBottom: 8 }}>
          {groups.map((g, i) => (
            <View key={g.head.key} style={{ marginTop: i === 0 ? 0 : 21 }}>
              <PlaceRow p={g.head} depth={0} />
              {g.places.map((p) => (
                <PlaceRow key={p.key} p={p} depth={1} />
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

/** The details pane: the picture and the name of what's selected, and what there is to say of it, beside its name and below. */
export function DetailsPane({
  icon,
  title,
  kind,
  facts,
  testID,
}: {
  icon: IconName | Surface;
  title: string;
  kind: string;
  facts: [string, string][];
  testID?: string;
}): ReactNode {
  const fact = ([k, v]: [string, string]): ReactNode => (
    <View key={k} style={{ flexDirection: "row", gap: 5, flexShrink: 1 }}>
      <Text
        numberOfLines={1}
        style={{ fontSize: SEVEN_FONT, color: 0x5a6779, flexShrink: 0 }}
      >
        {k}
      </Text>
      <Text
        numberOfLines={1}
        style={{ fontSize: SEVEN_FONT, color: TOOL_TEXT, flexShrink: 1 }}
      >
        {v}
      </Text>
    </View>
  );
  const half = Math.ceil(facts.length / 2);
  return (
    <View
      style={{
        height: DETAILS_H,
        flexShrink: 0,
        flexDirection: "row",
        gap: 13,
        paddingLeft: 18,
        paddingRight: 8,
        gradient: stops([
          [0, 0xccd9ea],
          [1 / DETAILS_H, 0xd9e3f0],
          [2 / DETAILS_H, 0xe8eef7],
          [3 / DETAILS_H, 0xedf2f9],
          [5 / DETAILS_H, 0xf1f5fb],
          [1, 0xf1f5fb],
        ]),
      }}
    >
      {/* 45 pixels, with 4 above and below it. */}
      <View style={{ width: 48, paddingTop: 4, flexShrink: 0 }}>
        <AppIcon icon={icon} size={45} />
      </View>
      <View style={{ paddingTop: 9, gap: 3, flexShrink: 1 }}>
        <Text
          testID={testID}
          numberOfLines={1}
          style={{ fontSize: SEVEN_FONT, color: 0x000000 }}
        >
          {title}
        </Text>
        <Text
          numberOfLines={1}
          style={{ fontSize: SEVEN_FONT, color: 0x5a6779 }}
        >
          {kind}
        </Text>
      </View>
      {[facts.slice(0, half), facts.slice(half)].map((list, i) =>
        list.length === 0 ? null : (
          <View key={i} style={{ paddingTop: 9, gap: 3, flexShrink: 1 }}>
            {list.map(fact)}
          </View>
        ),
      )}
    </View>
  );
}
