// Windows 95's controls that Display Properties has and Paint's widgets
// don't: the drop-down list combo box, a horizontal trackbar with ticks
// under it, a list box to pick from, an edit box with spin buttons, and the
// Appearance tab's color button with its 20-color drop-down.
import {
  BUTTON,
  CHANNEL,
  Triangle,
  pressOf,
  rowStyle,
  useControlColors,
  useSeven,
} from "@/shell/aero/controls";
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Style } from "@/react-fb";
import { OwnedWindow } from "@/shell/owned-window";
import {
  BLACK,
  FACE,
  FONT,
  NAVY,
  Pixels,
  PushButton,
  SHADOW,
  ScrollBar,
  WHITE,
} from "@/shell/apps/paint/widgets";
import {
  COMBO_ARROW,
  COMBO_ARROW_OFF,
  SPIN_DOWN,
  SPIN_DOWN_OFF,
  SPIN_UP,
  SPIN_UP_OFF,
  THUMB,
} from "./art";

/** The point popups (a combo box's list) are placed from, on the screen: the app's window's top left. */
export const OriginContext = createContext<{
  current: { x: number; y: number };
}>({ current: { x: 0, y: 0 } });

const ROW_95 = 13;
const ROW_7 = 17;

/** A dotted focus rectangle, as Windows draws round the focused item. */
function FocusRect() {
  const { BLACK } = useControlColors();
  const dots = (s: Style, vertical: boolean) => (
    <View
      style={{
        position: "absolute",
        ...s,
        flexDirection: vertical ? "column" : "row",
      }}
    >
      {Array.from({ length: 40 }, (_, i) => (
        <View
          key={i}
          style={{
            width: 1,
            height: 1,
            ...(vertical ? { marginBottom: 1 } : { marginRight: 1 }),
            backgroundColor: BLACK,
          }}
        />
      ))}
    </View>
  );
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        overflow: "hidden",
      }}
    >
      {dots({ left: 0, top: 0, right: 0, height: 1 }, false)}
      {dots({ left: 0, bottom: 0, right: 0, height: 1 }, false)}
      {dots({ left: 0, top: 0, bottom: 0, width: 1 }, true)}
      {dots({ right: 0, top: 0, bottom: 0, width: 1 }, true)}
    </View>
  );
}

// ---- The combo box ----

/** A drop-down list: a sunken field showing the choice, its button dropping the list under it. */
export function ComboBox({
  items,
  value,
  onChange,
  width,
  disabled,
  testID,
  render,
}: {
  items: string[];
  value: number;
  onChange: (i: number) => void;
  width: number;
  disabled?: boolean;
  testID?: string;
  /** Draws an item (a color's swatch before its name); its text otherwise. */
  render?: (i: number, selected: boolean) => ReactNode;
}) {
  const { FACE, WHITE, SUNKEN, FONT, SHADOW, BLACK } = useControlColors();
  const seven = useSeven();
  const [hover, setHover] = useState(false);
  const origin = useContext(OriginContext);
  const [list, setList] = useState<{ x: number; y: number } | null>(null);
  const toggle = (e: PointerEvent) => {
    e.stopPropagation();
    if (e.button !== 0 || disabled) return;
    if (list !== null) return setList(null);
    // The field's rect: the event's box is the whole combo box.
    setList({
      x: e.rect.x - origin.current.x,
      y: e.rect.y + e.rect.h - origin.current.y,
    });
  };
  const text = items[value] ?? "";
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 21,
        flexShrink: 0,
        flexDirection: "row",
        backgroundColor: disabled ? FACE : WHITE,
        ...SUNKEN,
        // (One to choose from, not to type in, is as a button in Windows 7.)
        ...(seven
          ? {
              backgroundColor: undefined,
              ...BUTTON[
                pressOf({
                  hover,
                  down: list !== null,
                  toggled: list !== null,
                  disabled,
                })
              ],
            }
          : {}),
      }}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
      onMouseDown={toggle}
      onKeyDown={(e) => {
        if (disabled) return;
        const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        if (step === 0) return;
        e.stopPropagation();
        onChange(Math.max(0, Math.min(items.length - 1, value + step)));
      }}
    >
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 3,
          marginRight: 1,
        }}
      >
        {render ? (
          render(value, false)
        ) : (
          <Text
            numberOfLines={1}
            style={{ fontSize: FONT, color: disabled ? SHADOW : BLACK }}
          >
            {text}
          </Text>
        )}
      </View>
      {/* The 16x17 button fills the field inside its sunken edge, flush on the top,
          right and bottom, as in Windows 95. The 7x4 arrow sits at (4, 6) in it, as
          Windows puts it, one further down and right while pressed; centering it
          rounded the half pixels the other way. Margins are inside the bevel: 2
          pixels raised, 1 pressed. */}
      {seven ? (
        <View
          style={{
            width: 17,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Triangle way="down" color={disabled ? 0x9a9a9a : 0x303030} />
        </View>
      ) : (
        <View
          style={{
            width: 16,
            height: 17,
            backgroundColor: FACE,
            bevel: list !== null ? "status" : "raised",
            alignItems: "flex-start",
            flexShrink: 0,
          }}
        >
          <View
            style={{
              marginLeft: list !== null ? 4 : 2,
              marginTop: list !== null ? 6 : 4,
            }}
          >
            <Pixels img={disabled ? COMBO_ARROW_OFF : COMBO_ARROW} />
          </View>
        </View>
      )}
      {list !== null ? (
        <DropList
          x={list.x}
          y={list.y}
          width={width}
          items={items}
          value={value}
          render={render}
          testID={testID && `${testID}-list`}
          onPick={(i) => {
            setList(null);
            onChange(i);
          }}
          onClose={() => setList(null)}
        />
      ) : null}
    </View>
  );
}

const SHOWN = 8;

function DropList({
  x,
  y,
  width,
  items,
  value,
  onPick,
  onClose,
  render,
  testID,
}: {
  x: number;
  y: number;
  width: number;
  items: string[];
  value: number;
  onPick: (i: number) => void;
  onClose: () => void;
  render?: (i: number, selected: boolean) => ReactNode;
  testID?: string;
}) {
  const { FAMILY, FONT, BLACK, WHITE, NAVY } = useControlColors();
  const seven = useSeven();
  const ROW = seven ? ROW_7 : ROW_95;
  const [hot, setHot] = useState(value);
  const fits = Math.min(SHOWN, items.length);
  const [top, setTop] = useState(
    Math.max(0, Math.min(value - fits + 1, items.length - fits)),
  );
  const scrolls = items.length > SHOWN;
  return (
    <OwnedWindow kind="popup" x={x} y={y} onDismiss={onClose} testID={testID}>
      <View
        style={{
          fontFamily: FAMILY,
          fontSize: FONT,
          color: BLACK,
          backgroundColor: WHITE,
          borderWidth: 1,
          borderColor: seven ? 0x969696 : BLACK,
          width,
          flexDirection: "row",
        }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          {items.slice(top, top + fits).map((label, k) => {
            const i = top + k;
            return (
              <View
                key={i}
                testID={testID && `${testID}-${i}`}
                style={{
                  height: ROW,
                  flexDirection: "row",
                  alignItems: "center",
                  paddingX: 2,
                  ...(seven
                    ? rowStyle({ on: hot === i })
                    : { backgroundColor: hot === i ? NAVY : WHITE }),
                }}
                onMouseEnter={() => setHot(i)}
                onMouseUp={() => onPick(i)}
              >
                {render ? (
                  render(i, hot === i && !seven)
                ) : (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: FONT,
                      color: hot === i && !seven ? WHITE : BLACK,
                    }}
                  >
                    {label}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
        {scrolls ? (
          <ScrollBar
            vertical
            length={fits * ROW}
            view={fits}
            content={items.length}
            pos={top}
            line={1}
            onScroll={setTop}
          />
        ) : null}
      </View>
    </OwnedWindow>
  );
}

// ---- The trackbar ----

/**
 * A horizontal trackbar with a tick under each of `steps` places, its thumb
 * pointing down at them; pressing on the channel or dragging the thumb
 * moves it, so do the arrow keys, Home and End.
 */
export function Slider({
  steps,
  value,
  onChange,
  width,
  testID,
}: {
  steps: number;
  value: number;
  onChange: (v: number) => void;
  width: number;
  testID?: string;
}) {
  const { SUNKEN, WHITE, BLACK } = useControlColors();
  const seven = useSeven();
  const [hover, setHover] = useState(false);
  const TW = THUMB.width;
  const travel = width - TW - 8;
  const placeOf = (i: number) =>
    steps > 1 ? Math.round((i * travel) / (steps - 1)) : 0;
  const at = (e: PointerEvent) => {
    if (steps < 2) return;
    const v = Math.round(((e.localX - 4 - TW / 2) / travel) * (steps - 1));
    const n = Math.max(0, Math.min(steps - 1, v));
    if (n !== value) onChange(n);
  };
  return (
    <View
      testID={testID}
      style={{ width, height: 30, flexShrink: 0 }}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        at(e);
      }}
      onMouseMove={(e) => {
        if (e.buttons & 1) at(e);
      }}
      onKeyDown={(e) => {
        const n =
          e.key === "ArrowRight" || e.key === "ArrowDown"
            ? value + 1
            : e.key === "ArrowLeft" || e.key === "ArrowUp"
              ? value - 1
              : e.key === "Home"
                ? 0
                : e.key === "End"
                  ? steps - 1
                  : null;
        if (n === null) return;
        e.stopPropagation();
        onChange(Math.max(0, Math.min(steps - 1, n)));
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 4,
          right: 4,
          top: 8,
          height: 4,
          ...(seven ? CHANNEL : { ...SUNKEN, backgroundColor: WHITE }),
        }}
      />
      {Array.from({ length: steps }, (_, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: 4 + TW / 2 + placeOf(i) - 0.5,
            top: 24,
            width: 1,
            height: 4,
            backgroundColor: seven ? 0xb6bdc4 : BLACK,
          }}
        />
      ))}
      <View style={{ position: "absolute", left: 4 + placeOf(value), top: 0 }}>
        {seven ? (
          <View
            style={{
              width: TW,
              height: 20,
              ...BUTTON[hover ? "hover" : "rest"],
            }}
          />
        ) : (
          <Pixels img={THUMB} />
        )}
      </View>
    </View>
  );
}

// ---- The list box ----

/** A sunken white list to pick one of, scrolling when it's longer than it shows. */
export function PickList({
  items,
  value,
  onChange,
  height,
  testID,
}: {
  items: string[];
  value: number;
  onChange: (i: number) => void;
  height: number;
  testID?: string;
}) {
  const { WHITE, SUNKEN, NAVY, FONT, BLACK } = useControlColors();
  const { picked, ink } = useControlColors();
  const seven = useSeven();
  const ROW = seven ? ROW_7 : ROW_95;
  const fits = Math.floor((height - 4) / ROW);
  const [top, setTop] = useState(() =>
    Math.max(0, Math.min(value, items.length - fits)),
  );
  const at = Math.max(0, Math.min(top, items.length - fits));
  const pick = (i: number) => {
    const n = Math.max(0, Math.min(items.length - 1, i));
    if (n < at) setTop(n);
    else if (n >= at + fits) setTop(n - fits + 1);
    onChange(n);
  };
  return (
    <View
      testID={testID}
      style={{
        height,
        flexDirection: "row",
        backgroundColor: WHITE,
        ...SUNKEN,
        padding: 2,
      }}
      onKeyDown={(e) => {
        const n =
          e.key === "ArrowDown"
            ? value + 1
            : e.key === "ArrowUp"
              ? value - 1
              : e.key === "Home"
                ? 0
                : e.key === "End"
                  ? items.length - 1
                  : null;
        if (n === null) return;
        e.stopPropagation();
        pick(n);
      }}
      onWheel={(e) =>
        setTop(
          Math.max(
            0,
            Math.min(items.length - fits, at + (e.deltaY > 0 ? 3 : -3)),
          ),
        )
      }
    >
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        {items.slice(at, at + fits).map((label, k) => {
          const i = at + k;
          const sel = i === value;
          return (
            <View
              key={i}
              testID={testID && `${testID}-${i}`}
              style={{
                height: ROW,
                flexDirection: "row",
                alignItems: "center",
                paddingX: 2,
                ...picked(sel),
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                if (e.button === 0) pick(i);
              }}
            >
              <Text
                numberOfLines={1}
                style={{ fontSize: FONT, color: ink(sel) }}
              >
                {label}
              </Text>
              {sel && !seven ? <FocusRect /> : null}
            </View>
          );
        })}
      </View>
      {items.length > fits ? (
        <ScrollBar
          vertical
          length={height - 4}
          view={fits}
          content={items.length}
          pos={at}
          line={1}
          onScroll={setTop}
        />
      ) : null}
    </View>
  );
}

// ---- The spin box ----

/** A number in a sunken field with up and down buttons beside it (an up-down control), `min` to `max`. */
export function Spinner({
  value,
  onChange,
  min,
  max,
  width,
  disabled,
  testID,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  width: number;
  disabled?: boolean;
  testID?: string;
}) {
  const { FACE, RAISED, WHITE, SUNKEN, FONT, SHADOW, BLACK } =
    useControlColors();
  const seven = useSeven();
  const half = (up: boolean) => {
    return (
      <View
        testID={testID && `${testID}-${up ? "up" : "down"}`}
        style={{
          height: 9,
          width: 16,
          backgroundColor: FACE,
          ...RAISED,
          ...(seven
            ? {
                backgroundColor: undefined,
                ...BUTTON[disabled ? "disabled" : "rest"],
                borderRadius: 1,
              }
            : {}),
          alignItems: "center",
          justifyContent: "center",
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          if (e.button !== 0 || disabled) return;
          onChange(Math.max(min, Math.min(max, value + (up ? 1 : -1))));
        }}
      >
        <Pixels
          img={
            disabled
              ? up
                ? SPIN_UP_OFF
                : SPIN_DOWN_OFF
              : up
                ? SPIN_UP
                : SPIN_DOWN
          }
        />
      </View>
    );
  };
  return (
    <View
      testID={testID}
      style={{ flexDirection: "row", height: 21, flexShrink: 0 }}
    >
      <View
        style={{
          width: width - 16,
          backgroundColor: disabled ? FACE : WHITE,
          ...SUNKEN,
          paddingX: 3,
          justifyContent: "center",
        }}
      >
        <Text style={{ fontSize: FONT, color: disabled ? SHADOW : BLACK }}>
          {disabled ? "" : String(value)}
        </Text>
      </View>
      <View style={{ width: 16, paddingY: 1, gap: 1 }}>
        {half(true)}
        {half(false)}
      </View>
    </View>
  );
}

// ---- The color button ----

/** Windows' 20 static colors, as the color drop-down shows them: 4 rows of 5. */
export const SYSTEM_COLORS = [
  0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080,
  0x808080, 0xc0c0c0, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff, 0xff00ff,
  0x00ffff, 0xffffff, 0xc0dcc0, 0xa6caf0, 0xfffbf0, 0xa0a0a4,
];

/** A push button showing a color and a drop arrow, dropping a grid of the 20 colors under it. */
export function ColorButton({
  color,
  onChange,
  disabled,
  testID,
}: {
  color: number;
  onChange: (c: number) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const { FACE, SHADOW, BLACK, FAMILY, FONT, WHITE } = useControlColors();
  const origin = useContext(OriginContext);
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null);
  return (
    <View
      testID={testID}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button !== 0 || disabled) return;
        setOpen(
          open !== null
            ? null
            : {
                x: e.rect.x - origin.current.x,
                y: e.rect.y + e.rect.h - origin.current.y,
              },
        );
      }}
    >
      <PushButton
        width={42}
        height={23}
        disabled={disabled}
        toggled={open !== null}
        label={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View
              style={{
                width: 18,
                height: 11,
                backgroundColor: disabled ? FACE : color,
                borderWidth: 1,
                borderColor: disabled ? SHADOW : BLACK,
              }}
            />
            <Pixels img={disabled ? COMBO_ARROW_OFF : COMBO_ARROW} />
          </View>
        }
      />
      {open !== null ? (
        <OwnedWindow
          kind="popup"
          x={open.x}
          y={open.y}
          onDismiss={() => setOpen(null)}
          testID={testID && `${testID}-grid`}
        >
          <View
            style={{
              backgroundColor: FACE,
              bevel: "window",
              padding: 4,
              gap: 2,
              fontFamily: FAMILY,
              fontSize: FONT,
              color: BLACK,
            }}
          >
            {[0, 1, 2, 3].map((r) => (
              <View key={r} style={{ flexDirection: "row", gap: 2 }}>
                {SYSTEM_COLORS.slice(r * 5, r * 5 + 5).map((c, k) => (
                  <View
                    key={c}
                    testID={testID && `${testID}-${r * 5 + k}`}
                    style={{
                      width: 16,
                      height: 16,
                      padding: 1,
                      ...(c === color
                        ? { borderWidth: 1, borderColor: BLACK }
                        : { padding: 2 }),
                    }}
                    onMouseUp={() => {
                      setOpen(null);
                      onChange(c);
                    }}
                  >
                    <View
                      style={{ flexGrow: 1, backgroundColor: c, bevel: "thin" }}
                    />
                  </View>
                ))}
              </View>
            ))}
            <View
              style={{ height: 1, backgroundColor: SHADOW, marginTop: 2 }}
            />
            <View style={{ height: 1, backgroundColor: WHITE }} />
            <PushButton label="&Other..." width={88} disabled />
          </View>
        </OwnedWindow>
      ) : null}
    </View>
  );
}
