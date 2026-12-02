// A calculator: buttons or the keyboard, with JS doubles underneath.
import { useEffect, useReducer } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import type { AppProps } from "@/shell/apps";
import { log } from "@/shell/log";
import { useTheme, useColors } from "@/shell/theme";
import { Button, FILL } from "@/shell/ui";

type Op = "+" | "−" | "×" | "÷";
type State = {
  display: string;
  acc: number | null;
  op: Op | null;
  fresh: boolean;
  expr: string;
};
type Action =
  | { type: "digit"; d: string }
  | { type: "dot" }
  | { type: "op"; op: Op }
  | { type: "equals" }
  | { type: "clear" }
  | { type: "sign" }
  | { type: "percent" }
  | { type: "back" };

const INITIAL: State = {
  display: "0",
  acc: null,
  op: null,
  fresh: true,
  expr: "",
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
        display: format(r),
        acc: null,
        op: null,
        fresh: true,
        expr: `${format(s.acc)} ${s.op} ${format(value)} =`,
      };
    }
    case "clear":
      return INITIAL;
    case "sign":
      return { ...s, display: format(-value) };
    case "percent":
      return { ...s, display: format(value / 100) };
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

export function Calculator({ id }: AppProps) {
  const C = useColors();
  const [s, dispatch] = useReducer(reducer, INITIAL);
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  const press = (_label: string, a: Action) => dispatch(a);
  useEffect(() => {
    if (s.expr.endsWith("=")) log("calculator", `${s.expr} ${s.display}`);
  }, [s.expr]);
  return (
    <View
      autoFocus
      style={{ flexGrow: 1, padding: 12, gap: 8 }}
      onKeyDown={(e) => {
        const a = keyAction(e);
        if (a === null) return;
        e.stopPropagation();
        press(e.key, a);
      }}
    >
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
        <Text style={{ color: C.overlay1, fontSize: 13 }}>{s.expr || " "}</Text>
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
    </View>
  );
}
