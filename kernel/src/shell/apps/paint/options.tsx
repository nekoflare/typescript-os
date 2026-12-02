// The tool box, its option box (what the selected tool draws with) and the
// color box, drawn as Windows 95's Paint drew them.
import { memo, useState } from "react";
import type { Surface } from "@/fb";
import { View } from "@/react-fb";
import { TOOLS, TOOL_HELP, toolGlyph } from "./art";
import type { Tool } from "./art";
import { brush, dab, ellipse, fillRect, rect } from "./raster";
import { BLACK, FACE, NAVY, Pixels, SHADOW, WHITE } from "./widgets";

/** How the tools draw: what the option box sets. */
export type Options = {
  transparent: boolean;
  eraser: number;
  /** Index into BRUSHES. */
  brush: number;
  /** Index into SPRAYS. */
  spray: number;
  lineWidth: number;
  /** 0 outline, 1 outline filled with the other color, 2 filled. */
  fillStyle: number;
};

export const DEFAULT_OPTIONS: Options = {
  transparent: false,
  eraser: 8,
  brush: 1,
  spray: 0,
  lineWidth: 1,
  fillStyle: 0,
};

export const BRUSHES: [Parameters<typeof brush>[0], number][] = [
  ["round", 7],
  ["round", 4],
  ["round", 1],
  ["square", 8],
  ["square", 5],
  ["square", 2],
  ["slash", 8],
  ["slash", 5],
  ["slash", 2],
  ["backslash", 8],
  ["backslash", 5],
  ["backslash", 2],
];
export const SPRAYS = [4, 8, 12];
export const ERASERS = [4, 6, 8, 10];
export const ZOOMS = [1, 2, 6, 8];

/** A transparent w x h surface drawn on by `f`. */
function art(w: number, h: number, f: (s: Surface) => void): Surface {
  const s = { pixels: new Uint32Array(w * h), width: w, height: h };
  f(s);
  return s;
}

const memo2 = new Map<string, Surface>();
function cached(key: string, make: () => Surface): Surface {
  let s = memo2.get(key);
  if (s === undefined) {
    s = make();
    memo2.set(key, s);
  }
  return s;
}

/** The opaque and transparent pictures: shapes on a white sheet, and the same shapes alone. */
function selectArt(opaqueSheet: boolean): Surface {
  return cached(`sel${opaqueSheet}`, () =>
    art(32, 22, (s) => {
      if (opaqueSheet) {
        fillRect(s, 0, 0, 32, 22, WHITE);
        rect(s, 0, 0, 31, 21, 1, BLACK, undefined);
      }
      ellipse(s, 4, 3, 15, 14, 1, BLACK, 0x00ffff);
      rect(s, 12, 8, 27, 18, 1, BLACK, 0xff0000);
      ellipse(s, 19, 2, 27, 10, 1, BLACK, 0xffff00);
    }),
  );
}

const ITEM = (selected: boolean) => ({
  backgroundColor: selected ? NAVY : undefined,
  alignItems: "center" as const,
  justifyContent: "center" as const,
});

function OptionBoxImpl({
  tool,
  o,
  set,
  zoom,
  setZoom,
}: {
  tool: Tool;
  o: Options;
  set: (o: Options) => void;
  zoom: number;
  setZoom: (z: number) => void;
}) {
  let inner: unknown = null;
  if (tool === "select" || tool === "freeselect" || tool === "text") {
    inner = [false, true].map((t) => (
      <View
        key={String(t)}
        testID={`paint-opt-${t ? "transparent" : "opaque"}`}
        style={{ height: 29, ...ITEM(o.transparent === t) }}
        onMouseDown={() => set({ ...o, transparent: t })}
      >
        <Pixels img={selectArt(!t)} />
      </View>
    ));
  } else if (tool === "eraser") {
    inner = ERASERS.map((n) => (
      <View
        key={n}
        style={{ height: 14, ...ITEM(o.eraser === n) }}
        onMouseDown={() => set({ ...o, eraser: n })}
      >
        <View
          style={{
            width: n,
            height: n,
            backgroundColor: o.eraser === n ? WHITE : BLACK,
          }}
        />
      </View>
    ));
  } else if (tool === "magnifier") {
    inner = ZOOMS.map((k) => (
      <View
        key={k}
        testID={`paint-zoom-${k}`}
        style={{ height: 14, ...ITEM(zoom === k) }}
        onMouseDown={() => setZoom(k)}
      >
        <Pixels
          img={cached(`z${k}${zoom === k}`, () =>
            zoomArt(k, zoom === k ? WHITE : BLACK),
          )}
        />
      </View>
    ));
  } else if (tool === "brush") {
    inner = (
      <View style={{ flexDirection: "row", flexWrap: "wrap", paddingTop: 2 }}>
        {BRUSHES.map(([kind, size], i) => {
          const on = o.brush === i;
          return (
            <View
              key={i}
              style={{ width: 12, height: 14, ...ITEM(on) }}
              onMouseDown={() => set({ ...o, brush: i })}
            >
              <Pixels
                img={cached(`b${i}${on}`, () =>
                  art(9, 9, (s) =>
                    dab(s, 4, 4, brush(kind, size), on ? WHITE : BLACK),
                  ),
                )}
              />
            </View>
          );
        })}
      </View>
    );
  } else if (tool === "airbrush") {
    const item = (i: number, w: number) => {
      const on = o.spray === i;
      return (
        <View
          key={i}
          style={{ width: w, height: w, ...ITEM(on) }}
          onMouseDown={() => set({ ...o, spray: i })}
        >
          <Pixels
            img={cached(`s${i}${on}`, () =>
              sprayArt(SPRAYS[i], on ? WHITE : BLACK),
            )}
          />
        </View>
      );
    };
    inner = (
      <View style={{ paddingTop: 2 }}>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-around",
            alignItems: "center",
          }}
        >
          {item(0, 12)}
          {item(1, 20)}
        </View>
        <View style={{ alignItems: "center", marginTop: 2 }}>
          {item(2, 28)}
        </View>
      </View>
    );
  } else if (tool === "line" || tool === "curve") {
    inner = [1, 2, 3, 4, 5].map((w) => (
      <View
        key={w}
        testID={`paint-width-${w}`}
        style={{ height: 12, ...ITEM(o.lineWidth === w) }}
        onMouseDown={() => set({ ...o, lineWidth: w })}
      >
        <View
          style={{
            width: 28,
            height: w,
            backgroundColor: o.lineWidth === w ? WHITE : BLACK,
          }}
        />
      </View>
    ));
  } else if (
    tool === "rect" ||
    tool === "ellipse" ||
    tool === "roundrect" ||
    tool === "polygon"
  ) {
    inner = [0, 1, 2].map((f) => (
      <View
        key={f}
        testID={`paint-fill-${f}`}
        style={{ height: 20, ...ITEM(o.fillStyle === f) }}
        onMouseDown={() => set({ ...o, fillStyle: f })}
      >
        <View
          style={{
            width: 26,
            height: 12,
            backgroundColor: f === 0 ? undefined : SHADOW,
            ...(f === 2
              ? {}
              : {
                  borderWidth: 1,
                  borderColor: o.fillStyle === f ? WHITE : BLACK,
                }),
          }}
        />
      </View>
    ));
  }
  return (
    <View
      style={{
        width: 41,
        height: 66,
        bevel: "sunken",
        padding: 1,
        marginTop: 4,
        alignSelf: "center",
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {inner as never}
    </View>
  );
}
export const OptionBox = memo(OptionBoxImpl);

const DIGITS: Record<string, string[]> = {
  "1": [".k.", "kk.", ".k.", ".k.", "kkk"],
  "2": ["kk.", "..k", ".k.", "k..", "kkk"],
  "6": [".kk", "k..", "kk.", "k.k", ".k."],
  "8": [".k.", "k.k", ".k.", "k.k", ".k."],
  x: ["...", "k.k", ".k.", "k.k", "..."],
};
function zoomArt(k: number, color: number): Surface {
  return art(8, 5, (s) => {
    [String(k), "x"].forEach((ch, i) =>
      DIGITS[ch].forEach((row, y) => {
        for (let x = 0; x < 3; x++)
          if (row[x] === "k") fillRect(s, i * 4 + x, y, 1, 1, color);
      }),
    );
  });
}

function sprayArt(r: number, color: number): Surface {
  // A fixed scatter (the airbrush's own is random).
  const n = 2 * r + 1;
  return art(n, n, (s) => {
    let seed = r * 7919;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let i = 0; i < r * 3; i++) {
      const dx = Math.round((rand() * 2 - 1) * r);
      const dy = Math.round((rand() * 2 - 1) * r);
      if (dx * dx + dy * dy <= r * r) fillRect(s, r + dx, r + dy, 1, 1, color);
    }
  });
}

/** The tool box: two columns of buttons, the selected one pushed in, and the option box under them. */
function ToolBoxImpl({
  tool,
  setTool,
  onHelp,
  children,
}: {
  tool: Tool;
  setTool: (t: Tool) => void;
  onHelp: (h: string | null) => void;
  children?: unknown;
}) {
  return (
    <View
      style={{ width: 56, paddingTop: 3, flexShrink: 0, backgroundColor: FACE }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", paddingX: 3 }}>
        {TOOLS.map((t) => (
          <ToolButton
            key={t}
            tool={t}
            on={t === tool}
            onPick={() => setTool(t)}
            onHelp={onHelp}
          />
        ))}
      </View>
      {children as never}
    </View>
  );
}
export const ToolBox = memo(ToolBoxImpl);

function ToolButton({
  tool,
  on,
  onPick,
  onHelp,
}: {
  tool: Tool;
  on: boolean;
  onPick: () => void;
  onHelp: (h: string | null) => void;
}) {
  const [down, setDown] = useState(false);
  const pressed = on || down;
  return (
    <View
      testID={`paint-tool-${tool}`}
      style={{
        width: 25,
        height: 25,
        alignItems: "center",
        justifyContent: "center",
        bevel: pressed ? "pressed" : "raised",
        ...(on
          ? { dither: [WHITE, FACE] as [number, number] }
          : { backgroundColor: FACE }),
      }}
      onMouseEnter={() => onHelp(TOOL_HELP[tool])}
      onMouseLeave={() => onHelp(null)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={onPick}
    >
      <Pixels
        img={toolGlyph(tool)}
        style={pressed ? { marginLeft: 2, marginTop: 2 } : undefined}
      />
    </View>
  );
}

/** Paint's 28 colors, as Windows 95 shipped them. */
export const PALETTE = [
  0x000000, 0x808080, 0x800000, 0x808000, 0x008000, 0x008080, 0x000080,
  0x800080, 0x808040, 0x004040, 0x0080ff, 0x004080, 0x8000ff, 0x804000,
  0xffffff, 0xc0c0c0, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff,
  0xff00ff, 0xffff80, 0x00ff80, 0x80ffff, 0x8080ff, 0xff0080, 0xff8040,
];

/** The color box: the current colors (foreground over background) and the palette (left: foreground, right: background, double-click: edit). */
function ColorBoxImpl({
  fg,
  bg,
  palette,
  pick,
  edit,
  onHelp,
}: {
  fg: number;
  bg: number;
  palette: number[];
  pick: (c: number, which: "fg" | "bg") => void;
  edit: (i: number) => void;
  onHelp: (h: string | null) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        height: 48,
        paddingLeft: 2,
        paddingTop: 5,
        flexShrink: 0,
        backgroundColor: FACE,
      }}
    >
      <View
        style={{
          width: 32,
          height: 32,
          dither: [WHITE, FACE],
          bevel: "sunken",
          marginRight: 0,
        }}
        onMouseEnter={() =>
          onHelp("Selects colors for the foreground and background.")
        }
        onMouseLeave={() => onHelp(null)}
      >
        <View
          testID="paint-bg"
          style={{
            position: "absolute",
            left: 13,
            top: 13,
            width: 15,
            height: 15,
            backgroundColor: bg,
            bevel: "thin",
            padding: 1,
          }}
        >
          <View style={{ flexGrow: 1, backgroundColor: bg, borderWidth: 0 }} />
        </View>
        <View
          testID="paint-fg"
          style={{
            position: "absolute",
            left: 5,
            top: 5,
            width: 15,
            height: 15,
            backgroundColor: fg,
            bevel: "thin",
          }}
        />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", width: 14 * 16 }}>
        {palette.map((c, i) => (
          <View
            key={i}
            testID={`paint-color-${i}`}
            style={{
              width: 16,
              height: 16,
              bevel: "sunken",
              backgroundColor: c,
            }}
            onMouseEnter={() =>
              onHelp("Selects colors for the foreground and background.")
            }
            onMouseLeave={() => onHelp(null)}
            onMouseDown={(e) => {
              e.stopPropagation();
              pick(c, e.button === 2 ? "bg" : "fg");
            }}
            onDoubleClick={() => edit(i)}
          />
        ))}
      </View>
    </View>
  );
}
export const ColorBox = memo(ColorBoxImpl);
