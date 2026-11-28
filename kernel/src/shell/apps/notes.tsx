// A small text editor: a caret you move with the arrows, Home/End, Enter,
// Backspace and Delete.
import { useReducer, useRef } from "react";
import { Text, View } from "../../react-fb";
import type { KeyEvent } from "../../react-fb";
import type { AppProps } from "../apps";
import { log } from "../log";
import { useTheme, useColors } from "../theme";

type Doc = { lines: string[]; row: number; col: number };

const WELCOME = ["Notes", "", "Click here and type. The arrows move the caret;", "Enter, Backspace, Delete, Home and End work too."];

function edit(d: Doc, e: KeyEvent): boolean {
  const line = d.lines[d.row];
  switch (e.key) {
    case "ArrowLeft":
      if (d.col > 0) d.col--;
      else if (d.row > 0) (d.row--, (d.col = d.lines[d.row].length));
      return true;
    case "ArrowRight":
      if (d.col < line.length) d.col++;
      else if (d.row < d.lines.length - 1) (d.row++, (d.col = 0));
      return true;
    case "ArrowUp":
      if (d.row > 0) (d.row--, (d.col = Math.min(d.col, d.lines[d.row].length)));
      return true;
    case "ArrowDown":
      if (d.row < d.lines.length - 1) (d.row++, (d.col = Math.min(d.col, d.lines[d.row].length)));
      return true;
    case "Home":
      d.col = 0;
      return true;
    case "End":
      d.col = line.length;
      return true;
    case "Enter":
      d.lines.splice(d.row, 1, line.slice(0, d.col), line.slice(d.col));
      d.row++;
      d.col = 0;
      return true;
    case "Backspace":
      if (d.col > 0) {
        d.lines[d.row] = line.slice(0, d.col - 1) + line.slice(d.col);
        d.col--;
      } else if (d.row > 0) {
        const prev = d.lines[d.row - 1];
        d.lines.splice(d.row - 1, 2, prev + line);
        d.row--;
        d.col = prev.length;
      }
      return true;
    case "Delete":
      if (d.col < line.length) d.lines[d.row] = line.slice(0, d.col) + line.slice(d.col + 1);
      else if (d.row < d.lines.length - 1) d.lines.splice(d.row, 2, line + d.lines[d.row + 1]);
      return true;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey) {
    d.lines[d.row] = line.slice(0, d.col) + e.key + line.slice(d.col);
    d.col++;
    return true;
  }
  return false;
}

export function Notes({ id }: AppProps) {
  const C = useColors();
  const doc = useRef<Doc>({ lines: WELCOME.slice(), row: WELCOME.length - 1, col: WELCOME[WELCOME.length - 1].length });
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  const d = doc.current;
  const words = d.lines.join(" ").split(" ").filter((w) => w !== "").length;
  return (
    <View
      testID={`notes-${id}`}
      autoFocus
      style={{ flexGrow: 1 }}
      onKeyDown={(e) => {
        if (!edit(d, e)) return;
        e.stopPropagation();
        if (e.key === "Enter") log("notes", `line: ${d.lines[d.row - 1]}`);
        rerender();
      }}
    >
      <View style={{ flexGrow: 1, padding: 12, gap: 2, ...(classic ? { backgroundColor: 0xffffff, bevel: "sunken" as const } : {}) }}>
        {d.lines.map((line, i) =>
          i === d.row ? (
            <Text key={i} style={{ fontFamily: "serif", fontSize: 16 }}>
              {line.slice(0, d.col)}
              <Text style={{ color: theme.accent }}>▏</Text>
              {line.slice(d.col)}
            </Text>
          ) : (
            <Text key={i} style={{ fontFamily: "serif", fontSize: 16, color: i === 0 ? theme.accent : C.text }}>
              {line === "" ? " " : line}
            </Text>
          ),
        )}
      </View>
      <View style={{ flexDirection: "row", gap: 16, paddingX: 12, paddingY: 4, backgroundColor: classic ? C.base : C.mantle, borderRadius: 7, bevel: classic ? "status" : undefined }}>
        <Text style={{ color: C.subtext, fontSize: 12 }}>
          Ln {d.row + 1}, Col {d.col + 1}
        </Text>
        <Text style={{ color: C.subtext, fontSize: 12 }}>
          {d.lines.length} lines, {words} words
        </Text>
      </View>
    </View>
  );
}
