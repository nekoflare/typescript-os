// Paint's dialogs, laid out as Windows 95's: Attributes, Flip and Rotate,
// Stretch and Skew, Custom Zoom, Edit Colors, About. In the aero look they
// have Windows 7's names, and their buttons along the bottom.
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { AppIcon } from "@/shell/ui";
import { useSeven } from "@/shell/aero/controls";
import { Text, View } from "@/react-fb";
import type { Surface } from "@/fb";
import { opaque } from "@/fb";
import {
  Dialog,
  FACE,
  FONT,
  Group,
  Mnemonic,
  Pixels,
  PushButton,
  Radio,
  SHADOW,
  TextField,
  WHITE,
  BLACK,
} from "./widgets";
import { ARCH_NAME } from "@/archname";

type Area = { w: number; h: number };

const num = (s: string): number => {
  const n = parseInt(s, 10);
  return n === n ? n : NaN;
};

function Label({ children, width }: { children: string; width?: number }) {
  return (
    <View style={{ width, justifyContent: "center" }}>
      <Mnemonic label={children} />
    </View>
  );
}

function Buttons({
  onOk,
  onCancel,
  extra,
}: {
  onOk: () => void;
  onCancel: () => void;
  extra?: { label: string; onClick: () => void };
}) {
  if (useSeven())
    return (
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 8 }}>
        {extra ? (
          <>
            <PushButton label={extra.label} onClick={extra.onClick} />
            <View style={{ flexGrow: 1 }} />
          </>
        ) : null}
        <PushButton label="OK" isDefault onClick={onOk} testID="paint-dlg-ok" />
        <PushButton
          label="Cancel"
          onClick={onCancel}
          testID="paint-dlg-cancel"
        />
      </View>
    );
  return (
    <View style={{ gap: 6 }}>
      <PushButton label="OK" isDefault onClick={onOk} testID="paint-dlg-ok" />
      <PushButton label="Cancel" onClick={onCancel} testID="paint-dlg-cancel" />
      {extra ? (
        <PushButton label={extra.label} onClick={extra.onClick} />
      ) : null}
    </View>
  );
}

/** What a dialog has, and its buttons: beside it, or under it as Windows 7's. */
function Sides({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        flexDirection: useSeven() ? "column" : "row",
        gap: 10,
        flexGrow: 1,
      }}
    >
      {children}
    </View>
  );
}

// ---- Attributes ----

export function AttributesDialog({
  area,
  width,
  height,
  mono,
  onOk,
  onClose,
}: {
  area: Area;
  width: number;
  height: number;
  mono: boolean;
  onOk: (w: number, h: number, mono: boolean) => void;
  onClose: () => void;
}) {
  const [unit, setUnit] = useState<"in" | "cm" | "px">("px");
  const [w, setW] = useState(String(width));
  const [h, setH] = useState(String(height));
  const [bw, setBw] = useState(mono);
  const seven = useSeven();
  const per = (u: string) => (u === "in" ? 96 : u === "cm" ? 96 / 2.54 : 1);
  const show = (px: number, u: string) =>
    u === "px"
      ? String(Math.round(px))
      : String(Math.round((px / per(u)) * 100) / 100);
  const toPx = (s: string) => Math.round(parseFloat(s) * per(unit));
  const changeUnit = (u: "in" | "cm" | "px") => {
    const pw = toPx(w);
    const ph = toPx(h);
    setUnit(u);
    if (pw === pw) setW(show(pw, u));
    if (ph === ph) setH(show(ph, u));
  };
  const ok = () => {
    const pw = toPx(w);
    const ph = toPx(h);
    if (!(pw >= 1 && ph >= 1 && pw <= 4000 && ph <= 4000)) return;
    onClose();
    onOk(pw, ph, bw);
  };
  return (
    <Dialog
      title={seven ? "Image Properties" : "Attributes"}
      area={area}
      width={seven ? 300 : 350}
      height={seven ? 224 : 196}
      onClose={onClose}
      onEnter={ok}
      testID="paint-attributes"
    >
      <Sides>
        <View style={{ flexGrow: 1, gap: 6 }}>
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Label width={40}>&Width:</Label>
            <TextField
              value={w}
              onChange={setW}
              width={52}
              autoFocus
              testID="paint-attr-w"
              onEnter={ok}
            />
            <Label width={44}>&Height:</Label>
            <TextField
              value={h}
              onChange={setH}
              width={52}
              testID="paint-attr-h"
              onEnter={ok}
            />
          </View>
          <Group label="Units" style={{ height: 44 }}>
            <View style={{ flexDirection: "row", gap: 12 }}>
              <Radio
                label="&Inches"
                on={unit === "in"}
                onPick={() => changeUnit("in")}
              />
              <Radio
                label={seven ? "C&entimeters" : "C&m"}
                on={unit === "cm"}
                onPick={() => changeUnit("cm")}
              />
              <Radio
                label={seven ? "&Pixels" : "&Pels"}
                on={unit === "px"}
                onPick={() => changeUnit("px")}
              />
            </View>
          </Group>
          <Group label="Colors" style={{ height: 44 }}>
            <View style={{ flexDirection: "row", gap: 12 }}>
              <Radio
                label="&Black and white"
                on={bw}
                onPick={() => setBw(true)}
              />
              <Radio label="Co&lors" on={!bw} onPick={() => setBw(false)} />
            </View>
          </Group>
        </View>
        <Buttons
          onOk={ok}
          onCancel={onClose}
          extra={{
            label: "&Default",
            onClick: () => {
              setW(show(640, unit));
              setH(show(480, unit));
            },
          }}
        />
      </Sides>
    </Dialog>
  );
}

// ---- Flip and Rotate ----

export type FlipRotate = "h" | "v" | 90 | 180 | 270;

export function FlipRotateDialog({
  area,
  onOk,
  onClose,
}: {
  area: Area;
  onOk: (op: FlipRotate) => void;
  onClose: () => void;
}) {
  const [what, setWhat] = useState<"h" | "v" | "r">("h");
  const [angle, setAngle] = useState<90 | 180 | 270>(90);
  const ok = () => {
    onClose();
    onOk(what === "r" ? angle : what);
  };
  return (
    <Dialog
      title="Flip and Rotate"
      area={area}
      width={284}
      height={196}
      onClose={onClose}
      onEnter={ok}
      testID="paint-fliprotate"
    >
      <View style={{ flexDirection: "row", gap: 10, flexGrow: 1 }}>
        <Group label="Flip or rotate" style={{ flexGrow: 1 }}>
          <Radio
            label="&Flip horizontal"
            on={what === "h"}
            onPick={() => setWhat("h")}
            testID="paint-flip-h"
          />
          <Radio
            label="Flip &vertical"
            on={what === "v"}
            onPick={() => setWhat("v")}
            testID="paint-flip-v"
          />
          <Radio
            label="&Rotate by angle"
            on={what === "r"}
            onPick={() => setWhat("r")}
            testID="paint-rotate"
          />
          <View style={{ paddingLeft: 20 }}>
            {([90, 180, 270] as const).map((a) => (
              <Radio
                key={a}
                label={`&${a}°`}
                on={what === "r" && angle === a}
                onPick={() => (setWhat("r"), setAngle(a))}
              />
            ))}
          </View>
        </Group>
        <Buttons onOk={ok} onCancel={onClose} />
      </View>
    </Dialog>
  );
}

// ---- Stretch and Skew ----

export function StretchSkewDialog({
  area,
  onOk,
  onClose,
}: {
  area: Area;
  onOk: (sx: number, sy: number, kx: number, ky: number) => void;
  onClose: () => void;
}) {
  const [sx, setSx] = useState("100");
  const [sy, setSy] = useState("100");
  const [kx, setKx] = useState("0");
  const [ky, setKy] = useState("0");
  const seven = useSeven();
  const ok = () => {
    const v = [num(sx), num(sy), num(kx), num(ky)];
    if (!(
      v[0] >= 1 &&
      v[0] <= 500 &&
      v[1] >= 1 &&
      v[1] <= 500 &&
      Math.abs(v[2]) <= 89 &&
      Math.abs(v[3]) <= 89
    ))
      return;
    onClose();
    onOk(v[0], v[1], v[2], v[3]);
  };
  const row = (
    label: string,
    value: string,
    set: (s: string) => void,
    unit: string,
    testID: string,
    focus?: boolean,
  ) => (
    <View
      style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 24 }}
    >
      <Label width={72}>{label}</Label>
      <TextField
        value={value}
        onChange={set}
        width={40}
        autoFocus={focus}
        testID={testID}
        onEnter={ok}
      />
      <Text style={{ fontSize: FONT }}>{unit}</Text>
    </View>
  );
  return (
    <Dialog
      title={seven ? "Resize and Skew" : "Stretch and Skew"}
      area={area}
      width={seven ? 246 : 300}
      height={seven ? 252 : 230}
      onClose={onClose}
      onEnter={ok}
      testID="paint-stretchskew"
    >
      <Sides>
        <View style={{ flexGrow: 1, gap: 4 }}>
          <Group label={seven ? "Resize" : "Stretch"}>
            {row("&Horizontal:", sx, setSx, "%", "paint-stretch-x", true)}
            {row("&Vertical:", sy, setSy, "%", "paint-stretch-y")}
          </Group>
          <Group label={seven ? "Skew (Degrees)" : "Skew"}>
            {row(
              "H&orizontal:",
              kx,
              setKx,
              seven ? "" : "Degrees",
              "paint-skew-x",
            )}
            {row(
              "V&ertical:",
              ky,
              setKy,
              seven ? "" : "Degrees",
              "paint-skew-y",
            )}
          </Group>
        </View>
        <Buttons onOk={ok} onCancel={onClose} />
      </Sides>
    </Dialog>
  );
}

// ---- Custom Zoom ----

export function ZoomDialog({
  area,
  zoom,
  onOk,
  onClose,
}: {
  area: Area;
  zoom: number;
  onOk: (z: number) => void;
  onClose: () => void;
}) {
  const [z, setZ] = useState(zoom);
  const ok = () => {
    onClose();
    onOk(z);
  };
  return (
    <Dialog
      title="Custom Zoom"
      area={area}
      width={300}
      height={150}
      onClose={onClose}
      onEnter={ok}
      testID="paint-zoomdlg"
    >
      <View style={{ flexDirection: "row", gap: 10, flexGrow: 1 }}>
        <View style={{ flexGrow: 1, gap: 8 }}>
          <Text style={{ fontSize: FONT }}>Current zoom: {zoom * 100}%</Text>
          <Group label="Zoom to">
            <View
              style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 10 }}
            >
              {[1, 2, 4, 6, 8].map((k) => (
                <Radio
                  key={k}
                  label={`&${k * 100}%`}
                  on={z === k}
                  onPick={() => setZ(k)}
                />
              ))}
            </View>
          </Group>
        </View>
        <Buttons onOk={ok} onCancel={onClose} />
      </View>
    </Dialog>
  );
}

// ---- Edit Colors ----

/** Windows' basic colors, as its color dialog shows them. */
const BASIC = [
  0xff8080, 0xffff80, 0x80ff80, 0x00ff80, 0x80ffff, 0x0080ff, 0xff80c0,
  0xff80ff, 0xff0000, 0xffff00, 0x80ff00, 0x00ff40, 0x00ffff, 0x0080c0,
  0x8080c0, 0xff00ff, 0x804040, 0xff8040, 0x00ff00, 0x008080, 0x004080,
  0x8080ff, 0x800040, 0xff0080, 0x800000, 0xff8000, 0x008000, 0x008040,
  0x0000ff, 0x0000a0, 0x800080, 0x8000ff, 0x400000, 0x804000, 0x004000,
  0x004040, 0x000080, 0x000040, 0x400040, 0x400080, 0x000000, 0x808000,
  0x808040, 0x808080, 0x408080, 0xc0c0c0, 0x400040, 0xffffff,
];
const custom: number[] = Array.from({ length: 16 }, () => 0xffffff);

/** Windows' HSL, each 0..240 (hue 0..239). */
function toHsl(c: number): [number, number, number] {
  const r = ((c >> 16) & 255) / 255;
  const g = ((c >> 8) & 255) / 255;
  const b = (c & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [Math.round(h * 240) % 240, Math.round(s * 240), Math.round(l * 240)];
}

function fromHsl(h: number, s: number, l: number): number {
  const H = h / 240;
  const S = s / 240;
  const L = l / 240;
  const q = L < 0.5 ? L * (1 + S) : L + S - L * S;
  const p = 2 * L - q;
  const ch = (t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    const v =
      t < 1 / 6
        ? p + (q - p) * 6 * t
        : t < 1 / 2
          ? q
          : t < 2 / 3
            ? p + (q - p) * (2 / 3 - t) * 6
            : p;
    return Math.round(v * 255);
  };
  if (S === 0) {
    const v = Math.round(L * 255);
    return (v << 16) | (v << 8) | v;
  }
  return (ch(H + 1 / 3) << 16) | (ch(H) << 8) | ch(H - 1 / 3);
}

const SPEC_W = 176;
const SPEC_H = 160;
let spectrum: Surface | null = null;

function spectrumArt(): Surface {
  if (spectrum !== null) return spectrum;
  const px = new Uint32Array(SPEC_W * SPEC_H);
  for (let y = 0; y < SPEC_H; y++)
    for (let x = 0; x < SPEC_W; x++)
      px[y * SPEC_W + x] = opaque(
        fromHsl((x * 239) / (SPEC_W - 1), 240 - (y * 240) / (SPEC_H - 1), 120),
      );
  spectrum = { pixels: px, width: SPEC_W, height: SPEC_H };
  return spectrum;
}

function lumArt(h: number, s: number): Surface {
  const px = new Uint32Array(8 * SPEC_H);
  for (let y = 0; y < SPEC_H; y++) {
    const c = opaque(fromHsl(h, s, 240 - (y * 240) / (SPEC_H - 1)));
    for (let x = 0; x < 8; x++) px[y * 8 + x] = c;
  }
  return { pixels: px, width: 8, height: SPEC_H };
}

function Swatch({
  color,
  selected,
  onPick,
  testID,
}: {
  color: number;
  selected: boolean;
  onPick: () => void;
  testID?: string;
}) {
  return (
    <View
      testID={testID}
      style={{
        width: 22,
        height: 18,
        padding: 1,
        ...(selected ? { borderWidth: 1, borderColor: BLACK } : { padding: 2 }),
      }}
      onMouseDown={(e) => (e.stopPropagation(), onPick())}
    >
      <View style={{ flexGrow: 1, bevel: "sunken", backgroundColor: color }} />
    </View>
  );
}

export function EditColorsDialog({
  area,
  color,
  onOk,
  onClose,
}: {
  area: Area;
  color: number;
  onOk: (c: number) => void;
  onClose: () => void;
}) {
  const [c, setC] = useState(color);
  const [open, setOpen] = useState(false);
  const [, setTick] = useState(0);
  const [hsl, setHsl] = useState(() => toHsl(color));
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const pick = (v: number) => {
    setC(v);
    setHsl(toHsl(v));
    setFields(null);
  };
  const ok = () => {
    onClose();
    onOk(c);
  };
  const rgb = [(c >> 16) & 255, (c >> 8) & 255, c & 255];
  const shown = fields ?? {
    Hue: String(hsl[0]),
    Sat: String(hsl[1]),
    Lum: String(hsl[2]),
    Red: String(rgb[0]),
    Green: String(rgb[1]),
    Blue: String(rgb[2]),
  };
  const edit = (k: string, v: string) => {
    const f = { ...shown, [k]: v };
    setFields(f);
    const n = (s: string, max: number) =>
      Math.max(0, Math.min(max, num(s) || 0));
    if (k === "Hue" || k === "Sat" || k === "Lum") {
      const h: [number, number, number] = [
        n(f.Hue, 239),
        n(f.Sat, 240),
        n(f.Lum, 240),
      ];
      setHsl(h);
      setC(fromHsl(h[0], h[1], h[2]));
    } else {
      const v = (n(f.Red, 255) << 16) | (n(f.Green, 255) << 8) | n(f.Blue, 255);
      setC(v);
      setHsl(toHsl(v));
    }
  };
  const lum = useMemo(() => lumArt(hsl[0], hsl[1]), [hsl[0], hsl[1]]);
  const grid = (colors: number[], prefix: string) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", width: 8 * 26 }}>
      {colors.map((v, i) => (
        <View
          key={i}
          style={{
            width: 26,
            height: 22,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Swatch
            color={v}
            selected={v === c}
            onPick={() => pick(v)}
            testID={`${prefix}-${i}`}
          />
        </View>
      ))}
    </View>
  );
  // (Windows 7's font and buttons need a little more room.)
  const seven = useSeven();
  const width = (open ? 448 : 228) + (seven ? 12 : 0);
  return (
    <Dialog
      title="Edit Colors"
      area={area}
      width={width}
      height={330}
      onClose={onClose}
      onEnter={ok}
      testID="paint-editcolors"
    >
      <View style={{ flexDirection: "row", gap: 12, flexGrow: 1 }}>
        <View style={{ width: 208, gap: 4 }}>
          <Mnemonic label="&Basic colors:" />
          {grid(BASIC, "paint-basic")}
          <Mnemonic label="&Custom colors:" />
          {grid(custom, "paint-custom")}
          <View style={{ flexGrow: 1 }} />
          <PushButton
            label="&Define Custom Colors >>"
            width={206}
            disabled={open}
            onClick={() => setOpen(true)}
            testID="paint-define"
          />
          <View style={{ flexDirection: "row", gap: 6, marginTop: 4 }}>
            <PushButton
              label="OK"
              isDefault
              onClick={ok}
              width={64}
              testID="paint-dlg-ok"
            />
            <PushButton label="Cancel" onClick={onClose} width={64} />
            {seven ? null : <PushButton label="&Help" width={64} disabled />}
          </View>
        </View>
        {open ? (
          <View style={{ flexGrow: 1, gap: 6 }}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View
                style={{
                  width: SPEC_W + 4,
                  height: SPEC_H + 4,
                  bevel: "sunken",
                }}
                onMouseDown={(e) => {
                  const pickAt = (x: number, y: number) => {
                    const h = Math.round(
                      (Math.max(0, Math.min(SPEC_W - 1, x)) * 239) /
                        (SPEC_W - 1),
                    );
                    const s = Math.round(
                      240 -
                        (Math.max(0, Math.min(SPEC_H - 1, y)) * 240) /
                          (SPEC_H - 1),
                    );
                    const l = hsl[2];
                    setHsl([h, s, l]);
                    setC(fromHsl(h, s, l));
                    setFields(null);
                  };
                  pickAt(e.localX - 2, e.localY - 2);
                }}
                onMouseMove={(e) => {
                  if (!(e.buttons & 1)) return;
                  const h = Math.round(
                    (Math.max(0, Math.min(SPEC_W - 1, e.localX - 2)) * 239) /
                      (SPEC_W - 1),
                  );
                  const s = Math.round(
                    240 -
                      (Math.max(0, Math.min(SPEC_H - 1, e.localY - 2)) * 240) /
                        (SPEC_H - 1),
                  );
                  setHsl([h, s, hsl[2]]);
                  setC(fromHsl(h, s, hsl[2]));
                  setFields(null);
                }}
              >
                <View style={{ position: "absolute", left: 2, top: 2 }}>
                  <Pixels img={spectrumArt()} />
                </View>
                {/* The crosshair where the hue and saturation are. */}
                <View
                  style={{
                    position: "absolute",
                    left: 2 + Math.round((hsl[0] * (SPEC_W - 1)) / 239) - 9,
                    top: 2 + Math.round(((240 - hsl[1]) * (SPEC_H - 1)) / 240),
                    width: 19,
                    height: 1,
                  }}
                >
                  <View
                    style={{
                      position: "absolute",
                      left: 0,
                      width: 6,
                      height: 1,
                      backgroundColor: BLACK,
                    }}
                  />
                  <View
                    style={{
                      position: "absolute",
                      left: 13,
                      width: 6,
                      height: 1,
                      backgroundColor: BLACK,
                    }}
                  />
                </View>
                <View
                  style={{
                    position: "absolute",
                    left: 2 + Math.round((hsl[0] * (SPEC_W - 1)) / 239),
                    top:
                      2 + Math.round(((240 - hsl[1]) * (SPEC_H - 1)) / 240) - 9,
                    width: 1,
                    height: 19,
                  }}
                >
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      width: 1,
                      height: 6,
                      backgroundColor: BLACK,
                    }}
                  />
                  <View
                    style={{
                      position: "absolute",
                      top: 13,
                      width: 1,
                      height: 6,
                      backgroundColor: BLACK,
                    }}
                  />
                </View>
              </View>
              <View
                style={{ width: 22, height: SPEC_H + 4 }}
                onMouseDown={(e) => {
                  const l = Math.round(
                    240 -
                      (Math.max(0, Math.min(SPEC_H - 1, e.localY - 2)) * 240) /
                        (SPEC_H - 1),
                  );
                  setHsl([hsl[0], hsl[1], l]);
                  setC(fromHsl(hsl[0], hsl[1], l));
                  setFields(null);
                }}
              >
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 12,
                    height: SPEC_H + 4,
                    bevel: "sunken",
                    padding: 2,
                  }}
                >
                  <Pixels img={lum} />
                </View>
                <View
                  style={{
                    position: "absolute",
                    left: 14,
                    top:
                      2 + Math.round(((240 - hsl[2]) * (SPEC_H - 1)) / 240) - 3,
                  }}
                >
                  <Pixels img={LUM_ARROW} />
                </View>
              </View>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ width: 60, gap: 2 }}>
                <View
                  style={{ height: 40, bevel: "sunken", flexDirection: "row" }}
                >
                  <View style={{ flexGrow: 1, backgroundColor: c }} />
                  <View style={{ flexGrow: 1, backgroundColor: c }} />
                </View>
                <Text style={{ fontSize: FONT }}>Color|Solid</Text>
              </View>
              <View style={{ gap: 2 }}>
                {(["Hue", "Sat", "Lum"] as const).map((k) => (
                  <View
                    key={k}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                    }}
                  >
                    <Label width={26}>{k + ":"}</Label>
                    <TextField
                      value={shown[k]}
                      onChange={(v) => edit(k, v)}
                      width={34}
                    />
                  </View>
                ))}
              </View>
              <View style={{ gap: 2 }}>
                {(["Red", "Green", "Blue"] as const).map((k) => (
                  <View
                    key={k}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                    }}
                  >
                    <Label width={36}>{k + ":"}</Label>
                    <TextField
                      value={shown[k]}
                      onChange={(v) => edit(k, v)}
                      width={34}
                    />
                  </View>
                ))}
              </View>
            </View>
            <PushButton
              label="&Add to Custom Colors"
              width={200}
              onClick={() => {
                const i = custom.indexOf(0xffffff);
                custom.splice(i < 0 ? 0 : i, 1);
                custom.splice(i < 0 ? 15 : i, 0, c);
                setTick((t) => t + 1);
              }}
            />
          </View>
        ) : null}
      </View>
    </Dialog>
  );
}

const LUM_ARROW: Surface = (() => {
  const rows = ["...k", "..kk", ".kkk", "kkkk", ".kkk", "..kk", "...k"];
  const px = new Uint32Array(4 * 7);
  rows.forEach((r, y) => {
    for (let x = 0; x < 4; x++) if (r[x] === "k") px[y * 4 + x] = 0xff000000;
  });
  return { pixels: px, width: 4, height: 7 };
})();

// ---- About ----

export function AboutDialog({
  area,
  onClose,
}: {
  area: Area;
  onClose: () => void;
}) {
  return (
    <Dialog
      title="About Paint"
      area={area}
      width={340}
      height={190}
      onClose={onClose}
      onEnter={onClose}
      testID="paint-about"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <AppIcon icon="paint" size={32} />
        <View style={{ gap: 3, flexGrow: 1, flexShrink: 1 }}>
          <Text style={{ fontSize: FONT }}>Paint</Text>
          <Text style={{ fontSize: FONT }}>TypeScriptOS 0.1</Text>
          <Text style={{ fontSize: FONT }}>
            Drawn in TypeScript, compiled ahead of time to {ARCH_NAME} by jsosc.
          </Text>
          <View style={{ height: 1, backgroundColor: SHADOW, marginTop: 6 }} />
          <View
            style={{ height: 1, backgroundColor: WHITE, marginBottom: 6 }}
          />
          <Text style={{ fontSize: FONT }}>
            Pixels drawn: every one of them, by hand.
          </Text>
        </View>
      </View>
      <View style={{ alignItems: "end" }}>
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="paint-dlg-ok"
        />
      </View>
    </Dialog>
  );
}

export { FACE };
