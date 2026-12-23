// A calculator: buttons or the keyboard, with JS doubles underneath. In the
// aero look it's Windows 7's, with its memory, square root and inverse.
import { useEffect, useReducer, useState } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { log } from "@/shell/log";
import { useTheme, useColors } from "@/shell/theme";
import { useWM } from "@/shell/wm";
import { MenuBar, MenuPopup } from "./paint/widgets";
import type { Menu } from "./paint/widgets";
import { Button, FILL } from "@/shell/ui";

type Op = "+" | "−" | "×" | "÷";
type State = {
  display: string;
  acc: number | null;
  op: Op | null;
  fresh: boolean;
  expr: string;
  /** What M+ and MS put away (null: nothing). */
  memory: number | null;
};
type Action =
  | { type: "digit"; d: string }
  | { type: "dot" }
  | { type: "op"; op: Op }
  | { type: "equals" }
  | { type: "clear" }
  | { type: "sign" }
  | { type: "percent" }
  | { type: "back" }
  | { type: "root" }
  | { type: "inverse" }
  | { type: "clearEntry" }
  | { type: "paste"; value: number }
  | { type: "memory"; what: "clear" | "recall" | "store" | "add" | "subtract" };

const INITIAL: State = {
  display: "0",
  acc: null,
  op: null,
  fresh: true,
  expr: "",
  memory: null,
};

/** Twelve significant digits are plenty, and hide 0.1 + 0.2's last bit. */
function format(n: number): string {
  if (!Number.isFinite(n)) return "Error";
  if (n === 0) return "0";
  const scale = 10 ** (11 - digits(n));
  return String(Math.round(n * scale) / scale);
}
function digits(n: number): number {
  let a = Math.abs(n);
  let d = 0;
  while (a >= 10) ((a /= 10), d++);
  while (a < 1 && a > 0) ((a *= 10), d--);
  return d;
}

function apply(a: number, op: Op, b: number): number {
  return op === "+" ? a + b : op === "−" ? a - b : op === "×" ? a * b : a / b;
}

function reducer(s: State, a: Action): State {
  const value = Number(s.display);
  switch (a.type) {
    case "digit":
      if (s.fresh) return { ...s, display: a.d, fresh: false };
      return s.display.length >= 14
        ? s
        : { ...s, display: s.display === "0" ? a.d : s.display + a.d };
    case "dot":
      if (s.fresh) return { ...s, display: "0.", fresh: false };
      return s.display.includes(".") ? s : { ...s, display: s.display + "." };
    case "op": {
      const acc =
        s.acc !== null && s.op !== null && !s.fresh
          ? apply(s.acc, s.op, value)
          : (s.acc ?? value);
      return {
        ...s,
        display: format(acc),
        acc,
        op: a.op,
        fresh: true,
        expr: `${format(acc)} ${a.op}`,
      };
    }
    case "equals": {
      if (s.acc === null || s.op === null) return s;
      const r = apply(s.acc, s.op, value);
      return {
        ...s,
        display: format(r),
        acc: null,
        op: null,
        fresh: true,
        expr: `${format(s.acc)} ${s.op} ${format(value)} =`,
      };
    }
    case "clear":
      return { ...INITIAL, memory: s.memory };
    case "sign":
      return { ...s, display: format(-value) };
    case "percent":
      return { ...s, display: format(value / 100) };
    case "root":
      return { ...s, display: format(Math.sqrt(value)), fresh: true };
    case "inverse":
      return { ...s, display: format(1 / value), fresh: true };
    case "paste":
      return { ...s, display: format(a.value), fresh: true };
    case "clearEntry":
      return { ...s, display: "0", fresh: true };
    case "memory":
      if (a.what === "recall")
        return s.memory === null
          ? s
          : { ...s, display: format(s.memory), fresh: true };
      return {
        ...s,
        fresh: true,
        memory:
          a.what === "clear"
            ? null
            : a.what === "store"
              ? value
              : (s.memory ?? 0) + (a.what === "add" ? value : -value),
      };
    case "back":
      if (s.fresh) return s;
      return {
        ...s,
        display: s.display.length > 1 ? s.display.slice(0, -1) : "0",
        fresh: s.display.length <= 1,
      };
  }
}

const KEYS: [string, Action, "fn" | "op" | "num"][][] = [
  [
    ["C", { type: "clear" }, "fn"],
    ["±", { type: "sign" }, "fn"],
    ["%", { type: "percent" }, "fn"],
    ["÷", { type: "op", op: "÷" }, "op"],
  ],
  [
    ["7", { type: "digit", d: "7" }, "num"],
    ["8", { type: "digit", d: "8" }, "num"],
    ["9", { type: "digit", d: "9" }, "num"],
    ["×", { type: "op", op: "×" }, "op"],
  ],
  [
    ["4", { type: "digit", d: "4" }, "num"],
    ["5", { type: "digit", d: "5" }, "num"],
    ["6", { type: "digit", d: "6" }, "num"],
    ["−", { type: "op", op: "−" }, "op"],
  ],
  [
    ["1", { type: "digit", d: "1" }, "num"],
    ["2", { type: "digit", d: "2" }, "num"],
    ["3", { type: "digit", d: "3" }, "num"],
    ["+", { type: "op", op: "+" }, "op"],
  ],
  [
    ["⌫", { type: "back" }, "fn"],
    ["0", { type: "digit", d: "0" }, "num"],
    [".", { type: "dot" }, "num"],
    ["=", { type: "equals" }, "op"],
  ],
];

/** The keys of Windows 7's, a row at a time: what's on it, the name it goes by, what it does, its kind; how many rows or columns more than one it takes. */
type Key7 = {
  label: string;
  id: string;
  action: Action;
  kind: "num" | "fn" | "memory";
  at: [number, number];
  span?: [number, number];
};
const digit = (d: string, c: number, r: number): Key7 => ({
  label: d,
  id: d,
  action: { type: "digit", d },
  kind: "num",
  at: [c, r],
});
const fn = (
  label: string,
  id: string,
  action: Action,
  c: number,
  r: number,
  span?: [number, number],
): Key7 => ({ label, id, action, kind: "fn", at: [c, r], span });
const KEYS_7: Key7[] = [
  ...(
    [
      ["MC", "clear"],
      ["MR", "recall"],
      ["MS", "store"],
      ["M+", "add"],
      ["M-", "subtract"],
    ] as const
  ).map(([label, what], c): Key7 => ({
    label,
    id: label,
    action: { type: "memory", what },
    kind: "memory",
    at: [c, 0],
  })),
  fn("\u2190", "\u232b", { type: "back" }, 0, 1),
  fn("CE", "CE", { type: "clearEntry" }, 1, 1),
  fn("C", "C", { type: "clear" }, 2, 1),
  fn("\u00b1", "\u00b1", { type: "sign" }, 3, 1),
  fn("\u221a", "\u221a", { type: "root" }, 4, 1),
  digit("7", 0, 2),
  digit("8", 1, 2),
  digit("9", 2, 2),
  fn("/", "\u00f7", { type: "op", op: "\u00f7" }, 3, 2),
  fn("%", "%", { type: "percent" }, 4, 2),
  digit("4", 0, 3),
  digit("5", 1, 3),
  digit("6", 2, 3),
  fn("*", "\u00d7", { type: "op", op: "\u00d7" }, 3, 3),
  fn("1/x", "1/x", { type: "inverse" }, 4, 3),
  digit("1", 0, 4),
  digit("2", 1, 4),
  digit("3", 2, 4),
  fn("\u2212", "\u2212", { type: "op", op: "\u2212" }, 3, 4),
  fn("=", "=", { type: "equals" }, 4, 4, [1, 2]),
  { ...digit("0", 0, 5), span: [2, 1] },
  { ...digit("0", 2, 5), label: ".", id: ".", action: { type: "dot" } },
  fn("+", "+", { type: "op", op: "+" }, 3, 5),
];

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));
/** The faces of Windows 7's keys, which come in three shades: the digits' are the lightest, the memory's flat. */
const FACES: Record<"num" | "fn" | "memory", Stops> = {
  num: stops([
    [0, 0xf7fbff],
    [0.12, 0xf6fafe],
    [0.48, 0xedf3f8],
    [0.48, 0xe7edf5],
    [1, 0xebf3f9],
  ]),
  fn: stops([
    [0, 0xf0f6fb],
    [0.12, 0xeef4fa],
    [0.48, 0xe2eaf3],
    [0.48, 0xd5e0ed],
    [1, 0xd7e2ef],
  ]),
  memory: stops([
    [0, 0xd4e0ed],
    [0.6, 0xd5e0ed],
    [1, 0xd7e2ef],
  ]),
};
const KEY_EDGE = 0x8a9aac;
const KEY_INK = 0x1e395b;
const HOT_KEY = stops([
  [0, 0xfff2e4],
  [0.12, 0xffecd6],
  [0.46, 0xfee2c2],
  [0.46, 0xffcf69],
  [0.8, 0xffde7a],
  [1, 0xfff4a3],
]);
const HELD_KEY = stops([
  [0, 0xf5c578],
  [0.5, 0xf2b04e],
  [0.5, 0xef9a26],
  [1, 0xf8c765],
]);
function KeyFace({
  k,
  box,
  press,
}: {
  k: Key7;
  box: { x: number; y: number; w: number; h: number };
  press: (a: Action) => void;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  return (
    <View
      testID={`calc-${k.id}`}
      style={{
        position: "absolute",
        left: box.x,
        top: box.y,
        width: box.w,
        height: box.h,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: hover ? (down ? 0xc29b29 : 0xffd700) : KEY_EDGE,
        borderRadius: 2,
        innerBorder: {
          color: hover ? 0xfff2b8 : 0xfbfeff,
          alpha: k.kind === "memory" && !hover ? 200 : 235,
        },
        gradient: hover ? (down ? HELD_KEY : HOT_KEY) : FACES[k.kind],
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => (setHover(false), setDown(false))}
      onMouseDown={(e) => e.button === 0 && setDown(true)}
      onMouseUp={() => setDown(false)}
      onClick={() => press(k.action)}
    >
      {k.id === "1/x" ? (
        <View style={{ flexDirection: "row", alignItems: "end" }}>
          <Text style={{ fontSize: 13, color: KEY_INK }}>1/</Text>
          <Text
            style={{
              fontSize: 13,
              fontFamily: "serif",
              fontStyle: "italic",
              color: KEY_INK,
            }}
          >
            x
          </Text>
        </View>
      ) : (
        <Text
          style={{
            ...(k.id === "="
              ? { fontSize: 22, fontWeight: "bold" }
              : k.label === "\u2190"
                ? { fontSize: 20, fontFamily: "sans-serif", fontWeight: "bold" }
                : { fontSize: k.kind === "num" ? 16 : 12 }),
            color: KEY_INK,
          }}
        >
          {k.label}
        </Text>
      )}
    </View>
  );
}
/** Windows 7's Calculator. */
function Calculator7({
  s,
  press,
  copied,
  copy,
  paste,
  width,
  height,
}: {
  s: State;
  press: (a: Action) => void;
  /** What Copy took, for Paste. */
  copied: number | null;
  copy: () => void;
  paste: () => void;
  width: number;
  height: number;
}) {
  const wm = useWM();
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [grouped, setGrouped] = useState(false);
  const menus: Menu[] = [
    {
      name: "&View",
      testID: "calc-menu-view",
      items: [
        { label: "S&tandard", shortcut: "Alt+1", checked: true },
        { label: "", separator: true },
        {
          label: "Digit grou&ping",
          checked: grouped,
          onClick: () => setGrouped(!grouped),
          testID: "calc-grouping",
        },
      ],
    },
    {
      name: "&Edit",
      testID: "calc-menu-edit",
      items: [
        {
          label: "&Copy",
          shortcut: "Ctrl+C",
          onClick: copy,
          testID: "calc-copy",
        },
        {
          label: "&Paste",
          shortcut: "Ctrl+V",
          disabled: copied === null,
          onClick: paste,
          testID: "calc-paste",
        },
      ],
    },
    {
      name: "&Help",
      testID: "calc-menu-help",
      items: [
        {
          label: "&About TypeScriptOS",
          onClick: () => wm.open("about"),
        },
      ],
    },
  ];
  const open = menus.find((m) => m.name === menu);
  /** With commas between the thousands. */
  const [whole, part] = s.display.split(".");
  const shown =
    grouped && !s.display.includes("e")
      ? whole.replace(/\B(?=(\d{3})+$)/g, ",") +
        (part === undefined ? "" : `.${part}`)
      : s.display;
  const MENU_H = 19;
  const PAD = 11;
  const GAP = 5;
  const SHOWN = 50;
  const above = MENU_H + 12;
  const top = above + SHOWN + 5;
  const kw = (width - 2 * PAD - 4 * GAP) / 5;
  const kh = (height - top - PAD - 1 - 5 * GAP) / 6;
  const at = (n: number, size: number): number => Math.round(n * (size + GAP));
  return (
    <View
      style={{
        flexGrow: 1,
        gradient: stops([
          [0, 0xeef5fd],
          [0.1, 0xecf3fb],
          [0.28, 0xdde7f3],
          [0.4, 0xd9e4f1],
          [1, 0xd9e4f1],
        ]),
      }}
      onMouseDown={() => setMenu(null)}
    >
      <MenuBar
        menus={menus}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      {open === undefined ? null : (
        <MenuPopup
          menu={open}
          x={menuX[open.name] ?? 0}
          y={MENU_H}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      )}
      <View
        style={{
          position: "absolute",
          left: PAD,
          top: above,
          width: width - 2 * PAD,
          height: SHOWN,
          borderWidth: 1,
          borderColor: 0x8e9cad,
          borderRadius: 3,
          innerBorder: { color: 0xffffff, alpha: 150 },
          gradient: stops([
            [0, 0xe6effb],
            [0.18, 0xe6effa],
            [0.45, 0xf0f6fc],
            [0.72, 0xfafcfe],
            [0.95, 0xffffff],
            [1, 0xffffff],
          ]),
          paddingX: 5,
          paddingTop: 4,
          paddingBottom: 7,
          alignItems: "end",
          justifyContent: "space-between",
        }}
      >
        <Text numberOfLines={1} style={{ fontSize: 11, color: 0x5a6779 }}>
          {s.expr || " "}
        </Text>
        <Text
          testID="calc-display"
          numberOfLines={1}
          style={{
            fontFamily: "monospace",
            fontSize: shown.length > 13 ? 13 : 19,
            color: 0x1b2836,
          }}
        >
          {shown}
        </Text>
        {s.memory === null ? null : (
          <View style={{ position: "absolute", left: 8, bottom: 6 }}>
            <Text style={{ fontSize: 12, color: 0x1b2836 }}>M</Text>
          </View>
        )}
      </View>
      {KEYS_7.map((k) => {
        const [c, r] = k.at;
        const [cs, rs] = k.span ?? [1, 1];
        const x = PAD + at(c, kw);
        const y = top + at(r, kh);
        return (
          <KeyFace
            key={k.id}
            k={k}
            press={press}
            box={{
              x,
              y,
              w: PAD + at(c + cs, kw) - GAP - x,
              h: top + at(r + rs, kh) - GAP - y,
            }}
          />
        );
      })}
    </View>
  );
}

function keyAction(e: KeyEvent): Action | null {
  if (e.key >= "0" && e.key <= "9" && e.key.length === 1)
    return { type: "digit", d: e.key };
  const map: Record<string, Action> = {
    ".": { type: "dot" },
    "+": { type: "op", op: "+" },
    "-": { type: "op", op: "−" },
    "*": { type: "op", op: "×" },
    "/": { type: "op", op: "÷" },
    "=": { type: "equals" },
    Enter: { type: "equals" },
    Backspace: { type: "back" },
    Escape: { type: "clear" },
    "%": { type: "percent" },
  };
  return map[e.key] ?? null;
}

export function Calculator({ width, height }: AppProps) {
  const C = useColors();
  const [s, dispatch] = useReducer(reducer, INITIAL);
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  const seven = theme.look === "aero";
  const press = (_label: string, a: Action) => dispatch(a);
  const [copied, setCopied] = useState<number | null>(null);
  const copy = (): void => {
    const n = Number(s.display);
    if (Number.isFinite(n)) setCopied(n);
  };
  const paste = (): void => {
    if (copied !== null) dispatch({ type: "paste", value: copied });
  };
  useEffect(() => {
    if (s.expr.endsWith("=")) log("calculator", `${s.expr} ${s.display}`);
  }, [s.expr]);
  return (
    <View
      autoFocus
      style={{ flexGrow: 1, ...(seven ? {} : { padding: 12, gap: 8 }) }}
      onKeyDown={(e) => {
        if (seven && e.ctrlKey && (e.code === "KeyC" || e.code === "KeyV")) {
          e.stopPropagation();
          return e.code === "KeyC" ? copy() : paste();
        }
        const a = keyAction(e);
        if (a === null) return;
        e.stopPropagation();
        press(e.key, a);
      }}
    >
      {seven ? (
        <Calculator7
          s={s}
          press={dispatch}
          copied={copied}
          copy={copy}
          paste={paste}
          width={width}
          height={height}
        />
      ) : (
        <>
          <View
            style={{
              ...(classic
                ? { backgroundColor: 0xffffff, bevel: "sunken" as const }
                : { backgroundColor: C.crust, borderRadius: 8 }),
              padding: 10,
              height: 76,
              alignItems: "end",
              justifyContent: "end",
            }}
          >
            <Text style={{ color: C.overlay1, fontSize: 13 }}>
              {s.expr || " "}
            </Text>
            <Text testID="calc-display" style={{ fontSize: 30, color: C.text }}>
              {s.display}
            </Text>
          </View>
          {KEYS.map((row, r) => (
            <View key={r} style={{ flexDirection: "row", gap: 8, ...FILL }}>
              {row.map(([label, action, kind]) => (
                <Button
                  key={label}
                  testID={`calc-${label}`}
                  onClick={() => press(label, action)}
                  color={
                    kind === "op"
                      ? theme.accent
                      : kind === "fn"
                        ? C.surface1
                        : C.surface0
                  }
                  textColor={
                    classic
                      ? kind === "op"
                        ? C.red
                        : kind === "fn"
                          ? C.blue
                          : C.text
                      : kind === "op"
                        ? C.crust
                        : C.text
                  }
                  style={{ ...FILL, borderRadius: 10 }}
                >
                  <Text
                    style={{
                      fontSize: 20,
                      fontWeight: kind === "op" ? "bold" : "normal",
                    }}
                  >
                    {label}
                  </Text>
                </Button>
              ))}
            </View>
          ))}
        </>
      )}
    </View>
  );
}
