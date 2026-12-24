// GPUInfo: what draws for the system's apps, as TechPowerUp's GPU-Z shows a
// graphics card, in Windows 95's controls whatever the look. What it lists
// and measures is @/gfx's: its adapters (on the web the browser's GPU, by
// WebGPU, natively one whose driver draws, and everywhere the software
// rasterizer), and besides them the machine's graphics cards (cards.ts) that
// nothing draws with. The "?" by the bus opens the render test, whose frames
// the Sensors tab graphs.
// What a card's driver knows of it besides, and measures, is shown whatever
// it is (@/hw/facts), and asked for only while a page shows it.
// What nobody says is shown as Unknown, and not guessed.
import { SevenMark, useControlColors, useSeven } from "@/shell/aero/controls";
import { timeNow } from "jsos:intrinsics";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { EnumAdapters, SwapChain } from "@/gfx";
import type { AdapterDesc, DeviceContext, FrameStatistics } from "@/gfx";
import { clearInterval, setInterval } from "@/globals";
import { driverOf, factsOf, sensorsOf } from "@/hw/facts";
import type { Fact, Sensor, Unit } from "@/hw/facts";
import { fitSurface, loadImage } from "@/image";
import { Text, View } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { ComboBox } from "@/shell/apps/display/controls";
import {
  BLACK,
  CHECK,
  CheckBox,
  Dialog,
  FACE,
  FONT,
  Pixels,
  PushButton,
  SHADOW,
  ScrollBar,
  TabControl,
  WHITE,
} from "@/shell/apps/paint/widgets";
import { AppIcon, bytes } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { badgeOf } from "./badge";
import type { Card } from "./cards";
import { SCENES, drawScene } from "./scene";

export const GPUINFO_W = 408;
export const GPUINFO_H = 432;
/** With a card whose driver says more of it. */
const GPUINFO_KNOWN_H = 474;

/** What the combo box chooses from: an adapter, and what's known of it as a card. */
type Entry = { adapter: AdapterDesc; card: Card | null };

/** Which one is shown first: the least. What draws for apps, and a card there is before the CPU. */
const rank = ({ adapter: a, card }: Entry): number =>
  a.DriverType === "HAL" && !a.Software
    ? 0
    : card !== null
      ? 1
      : a.DriverType === "HEL"
        ? 3
        : 2;

const hex4 = (n: number): string =>
  n.toString(16).toUpperCase().padStart(4, "0");

/** A card as an adapter that can't be drawn with. */
function entryOf(card: Card, i: number): Entry {
  return {
    card,
    adapter: {
      Id: `pci:${i}`,
      Description: card.name,
      DriverType: "NULL",
      Problem: "Nothing here draws with it",
      Vendor: card.vendor,
      Architecture: null,
      DeviceId: `${hex4(card.vendorId)} ${hex4(card.deviceId)}`,
      Driver: card.driver,
      Software: false,
      Format: null,
      Features: [],
      Limits: [],
    },
  };
}

function parseCards(arg: string | undefined): Card[] {
  try {
    const cards: unknown = JSON.parse(arg ?? "[]");
    return Array.isArray(cards) ? (cards as Card[]) : [];
  } catch {
    // (Opened with something else, from the Terminal.)
    return [];
  }
}

/** What a driver says, for people. */
function say(value: string | number, unit?: Unit): string {
  if (typeof value === "string") return value;
  switch (unit) {
    case "B":
      return bytes(value);
    case "Hz": {
      const mhz = value / 1e6;
      return `${mhz < 100 ? Math.round(mhz * 10) / 10 : Math.round(mhz)} MHz`;
    }
    case "%":
      return `${Math.round(value)} %`;
    case undefined:
      return String(value);
    default:
      return `${value} ${unit}`;
  }
}

// ---------------------------------------------------------------- Graphics Card

const ROW = 19;
const LABEL_W = 78;
/** That of the second one of a line, of what a driver says. */
const LABEL2_W = 100;

/** A name, and what it is in a box beside it; gray where it isn't known. */
function Field({
  label,
  value,
  width,
  labelWidth = LABEL_W,
}: {
  label: string;
  value: string | null;
  /** The box's: what's left, if not given. */
  width?: number;
  labelWidth?: number;
}) {
  const { FONT, BLACK, STATUS, FACE, WHITE, SHADOW } = useControlColors();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        height: ROW,
        ...(width === undefined
          ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
          : { flexShrink: 0 }),
      }}
    >
      <Text
        numberOfLines={1}
        style={{ width: labelWidth, fontSize: FONT, color: BLACK }}
      >
        {label}
      </Text>
      <View
        style={{
          height: 17,
          ...STATUS,
          backgroundColor: value === null ? FACE : WHITE,
          paddingX: 3,
          justifyContent: "center",
          ...(width === undefined
            ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
            : { width }),
        }}
      >
        <Text
          numberOfLines={1}
          style={{ fontSize: FONT, color: value === null ? SHADOW : BLACK }}
        >
          {value ?? "Unknown"}
        </Text>
      </View>
    </View>
  );
}

function Line({ children }: { children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", height: ROW, gap: 8 }}>
      {children}
    </View>
  );
}

/** A check box that only says so. */
function Has({ label, on }: { label: string; on: boolean }) {
  const { SUNKEN, WHITE, FACE, FONT, BLACK, SHADOW } = useControlColors();
  const seven = useSeven();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        width: 90,
        height: 17,
      }}
    >
      {seven ? (
        <SevenMark on={on} disabled={!on} />
      ) : (
        <View
          style={{
            width: 13,
            height: 13,
            ...SUNKEN,
            backgroundColor: on ? WHITE : FACE,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {on ? <Pixels img={CHECK} /> : null}
        </View>
      )}
      <Text
        numberOfLines={1}
        style={{ fontSize: FONT, color: on ? BLACK : SHADOW }}
      >
        {label}
      </Text>
    </View>
  );
}

/** WebGPU's optional features, by the names there's room for. */
const FEATURES: [string, string][] = [
  ["Timestamps", "timestamp-query"],
  ["16-bit float", "shader-f16"],
  ["Subgroups", "subgroups"],
  ["Float filter", "float32-filterable"],
  ["BC", "texture-compression-bc"],
  ["ETC2", "texture-compression-etc2"],
  ["ASTC", "texture-compression-astc"],
];

const API: Record<AdapterDesc["DriverType"], string> = {
  HAL: __JSOS_ARCH__ === "web" ? "WebGPU (HAL)" : "virgl (HAL)",
  HEL: "Software (HEL)",
  NULL: "None",
};
/** (A GPU that's drawn with by its own commands has no other name for them than its architecture's.) */
const apiOf = (a: AdapterDesc): string =>
  a.DriverType === "HAL" && a.Id.startsWith("xe:")
    ? "Xe2 (HAL)"
    : API[a.DriverType];

const BADGE = 54;

/** Where GPU-Z has the maker's logo: its badge (badge.ts), or a card if there's none. */
function Badge({ adapter }: { adapter: AdapterDesc }) {
  const logo = useMemo(() => {
    const file = badgeOf(adapter);
    const image = file === null ? null : loadImage(file);
    return image === null ? null : fitSurface(image, BADGE, BADGE);
  }, [adapter]);
  return (
    <View
      style={{
        width: BADGE,
        height: BADGE,
        marginTop: 3,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {logo !== null ? (
        <Pixels img={logo} />
      ) : (
        <AppIcon icon="graphics_card" size={32} />
      )}
    </View>
  );
}

/** Facts that have a place of their own on the page, by their names (@/hw/facts); the first others go where there's room. */
const PLACED = [
  "Architecture",
  "Memory Size",
  "Memory Type",
  "Bus Width",
  "Resizable BAR",
  "Firmware",
];
const OTHERS = 6;

function CardPage({
  entry,
  facts,
  sensors,
  onTest,
}: {
  entry: Entry;
  facts: Fact[];
  /** As they were last read. */
  sensors: Sensor[];
  onTest: () => void;
}) {
  const { FONT, BLACK } = useControlColors();
  const { adapter: a, card } = entry;
  const limit = (name: string): number | null =>
    a.Limits.find(([k]) => k === name)?.[1] ?? null;
  const texture = limit("maxTextureDimension2D");
  const buffer = limit("maxBufferSize");
  // What the rasterizer is limited by is the memory there is.
  const free = a.DriverType === "HEL" ? "No limit" : null;
  const known = facts.length > 0;
  const fact = (name: string): string | null => {
    const f = facts.find((x) => x.name === name);
    return f === undefined ? null : say(f.value, f.unit);
  };
  const others = facts.filter((f) => !PLACED.includes(f.name)).slice(0, OTHERS);
  const clock = sensors.find((s) => s.unit === "Hz");
  return (
    <View style={{ padding: 8, gap: 2 }} testID="gpuinfo-card">
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, gap: 2 }}>
          <Line>
            <Field label="Name" value={a.Description} />
          </Line>
          <Line>
            <Field
              label={a.Software ? "Processor" : "GPU"}
              value={a.Architecture ?? fact("Architecture")}
            />
            {card === null ? null : (
              <Field
                label="Revision"
                labelWidth={52}
                width={34}
                value={hex4(card.revision).slice(2)}
              />
            )}
          </Line>
          <Line>
            <Field label="Vendor" value={a.Vendor} />
            <Field label="Device ID" labelWidth={58} value={a.DeviceId} />
          </Line>
        </View>
        <Badge adapter={a} />
      </View>
      <Line>
        <Field label="Subvendor" value={card?.subvendor ?? null} />
        <Field
          label="Type"
          labelWidth={58}
          value={a.Software ? "Software" : "Hardware"}
        />
      </Line>
      <Line>
        <Field
          label="Bus Interface"
          value={card?.bus ?? (a.DriverType === "HEL" ? "None" : null)}
        />
        <PushButton
          label="?"
          width={21}
          height={19}
          onClick={onTest}
          testID="gpuinfo-test"
        />
      </Line>
      {others.map((f, i) =>
        i % 2 === 1 ? null : (
          <Line key={f.name}>
            {others.slice(i, i + 2).map((x, second) => (
              <Field
                key={x.name}
                label={x.name}
                labelWidth={second === 1 ? LABEL2_W : LABEL_W}
                value={say(x.value, x.unit)}
              />
            ))}
          </Line>
        ),
      )}
      {known ? (
        <Line>
          <Field label="Memory Type" value={fact("Memory Type")} />
          <Field
            label="Bus Width"
            labelWidth={LABEL2_W}
            value={fact("Bus Width")}
          />
        </Line>
      ) : null}
      <Line>
        <Field label="Memory Size" value={fact("Memory Size")} />
        <Field
          label="Aperture"
          labelWidth={known ? LABEL2_W : 58}
          value={
            card === null || card.aperture === 0 ? null : bytes(card.aperture)
          }
        />
      </Line>
      {known ? (
        <Line>
          <Field
            label={clock?.name ?? "GPU Clock"}
            value={
              clock === undefined || clock.value === null
                ? null
                : say(clock.value, clock.unit)
            }
          />
          <Field
            label="Max Clock"
            labelWidth={LABEL2_W}
            value={
              clock?.most === undefined ? null : say(clock.most, clock.unit)
            }
          />
        </Line>
      ) : null}
      <Line>
        <Field label="API" value={apiOf(a)} />
        {known ? (
          <Field
            label="Resizable BAR"
            labelWidth={LABEL2_W}
            value={fact("Resizable BAR")}
          />
        ) : (
          <Field label="Format" labelWidth={58} value={a.Format} />
        )}
      </Line>
      {known ? null : (
        <Line>
          <Field
            label="Max Texture"
            value={texture === null ? free : `${texture} x ${texture}`}
          />
          <Field
            label="Max Buffer"
            labelWidth={58}
            value={buffer === null ? free : bytes(buffer)}
          />
        </Line>
      )}
      <Line>
        <Field label="Driver" value={a.Driver} />
        {known ? (
          <Field
            label="Firmware"
            labelWidth={LABEL2_W}
            value={fact("Firmware")}
          />
        ) : null}
      </Line>
      <Line>
        <Field label="Display Mode" value={card?.mode ?? null} />
      </Line>
      <View style={{ flexDirection: "row", marginTop: 5 }}>
        <Text style={{ width: LABEL_W, fontSize: FONT, color: BLACK }}>
          Features
        </Text>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: 0,
          }}
        >
          <Has
            label="Compute"
            on={
              a.DriverType === "HAL" &&
              (__JSOS_ARCH__ === "web" || a.Features.includes("compute"))
            }
          />
          {FEATURES.map(([label, name]) => (
            <Has key={name} label={label} on={a.Features.includes(name)} />
          ))}
        </View>
      </View>
      <Text style={{ fontSize: FONT, color: BLACK, marginTop: 5 }}>
        {a.Problem === null
          ? "Apps can draw with this adapter."
          : `${a.Problem}: apps draw with the software rasterizer.`}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------- Sensors

const HISTORY = 60;
const GRAPH_W = 150;
const GRAPH_H = 24;
const SENSOR_H = GRAPH_H + 6;

/** One second of the render test. */
type Sample = {
  fps: number;
  frameTime: number;
  gpuTime: number | null;
  triangles: number;
};

const ms = (v: number): string => `${v.toFixed(2)} ms`;
const MEASURED: {
  label: string;
  of: (s: Sample) => number | null;
  show: (v: number) => string;
}[] = [
  { label: "Frame Rate", of: (s) => s.fps, show: (v) => `${v.toFixed(1)} FPS` },
  { label: "Frame Time", of: (s) => s.frameTime, show: ms },
  { label: "GPU Time", of: (s) => s.gpuTime, show: ms },
  {
    label: "Triangles",
    of: (s) => s.triangles,
    show: (v) =>
      v >= 1e6 ? `${(v / 1e6).toFixed(2)} M/s` : `${Math.round(v / 1000)} K/s`,
  },
];

/** A graph and what's beside it. */
type Row = {
  label: string;
  /** What it is now; null: nothing says. */
  now: string | null;
  /** A second each, the last one now. */
  values: (number | null)[];
  /** What fills the graph; null: the greatest of them. */
  full: number | null;
};
const rowsOf = (readings: Sensor[][], history: Sample[]): Row[] => {
  const names = [...new Set(readings.flat().map((s) => s.name))];
  const last = history.at(-1);
  return [
    ...names.map((label): Row => {
      const all = readings.map((r) => r.find((s) => s.name === label));
      const now = all.at(-1)?.value ?? null;
      const { unit, most } = all.find((s) => s !== undefined)!;
      return {
        label,
        now: now === null ? null : say(now, unit),
        values: all.map((s) => s?.value ?? null),
        full: most ?? (unit === "°C" ? 100 : null),
      };
    }),
    ...MEASURED.map(({ label, of, show }): Row => {
      const now = last === undefined ? null : of(last);
      return {
        label,
        now: now === null ? null : show(now),
        values: history.map(of),
        full: null,
      };
    }),
  ];
};

/** GPU-Z's graphs, one under another: red bars, a second each. */
function drawGraphs(context: DeviceContext, rows: Row[], seven: boolean): void {
  context.Clear(seven ? 0xffffff : FACE);
  rows.forEach(({ values, full }, i) => {
    const y = i * SENSOR_H;
    if (seven) {
      // A field's frame, closed on every side.
      context.ColorFill(0, y, GRAPH_W, GRAPH_H, 0xabadb3);
      context.ColorFill(1, y + 1, GRAPH_W - 2, GRAPH_H - 2, WHITE);
    } else {
      context.ColorFill(0, y, GRAPH_W, GRAPH_H, SHADOW);
      context.ColorFill(1, y + 1, GRAPH_W - 1, GRAPH_H - 1, WHITE);
    }
    const most = Math.max(full ?? 1e-6, ...values.map((v) => v ?? 0));
    const w = (GRAPH_W - 2) / HISTORY;
    values.forEach((v, k) => {
      if (v === null) return;
      const h = Math.max(1, Math.round((v / most) * (GRAPH_H - 3)));
      const x = GRAPH_W - 1 - (values.length - k) * w;
      context.ColorFill(x, y + GRAPH_H - h, w, h, 0xff0000, 1, 0xa00000);
    });
  });
}

function SensorsPage({
  readings,
  history,
  testing,
  onTest,
}: {
  /** What the card's driver read, a second each. */
  readings: Sensor[][];
  history: Sample[];
  testing: boolean;
  onTest: () => void;
}) {
  const { FONT, BLACK, SHADOW } = useControlColors();
  const seven = useSeven();
  const rows = rowsOf(readings, history);
  const sensors = rows.length > MEASURED.length;
  return (
    <View style={{ padding: 8, gap: 8 }} testID="gpuinfo-sensors">
      <View style={{ flexDirection: "row" }}>
        <View style={{ flexGrow: 1 }}>
          {rows.map(({ label, now }) => (
            <View
              key={label}
              style={{
                flexDirection: "row",
                alignItems: "center",
                height: GRAPH_H,
                marginBottom: SENSOR_H - GRAPH_H,
              }}
            >
              <Text
                style={{
                  width: sensors ? 132 : 90,
                  fontSize: FONT,
                  color: BLACK,
                }}
              >
                {label}
              </Text>
              <Text
                style={{ fontSize: FONT, color: now === null ? SHADOW : BLACK }}
              >
                {now ?? "-"}
              </Text>
            </View>
          ))}
        </View>
        {/* The CPU draws these: they'd be a load on what's measured. */}
        <SwapChain
          adapter="hel"
          width={GRAPH_W}
          height={rows.length * SENSOR_H}
          refreshRate={2}
          onRender={(context) => drawGraphs(context, rows, seven)}
        />
      </View>
      <Text style={{ fontSize: FONT, color: BLACK }}>
        {testing
          ? "Measured by the render test, each second. Frame Time is from the app's drawing to the pixels being back; GPU Time is the GPU's part of it, where it says."
          : sensors
            ? "The card's driver reads its sensors each second. The last four are measured by the render test."
            : "Nothing says how busy, hot or fast a GPU is: these are measured by the render test."}
      </Text>
      {testing ? null : (
        <PushButton
          label="&Render Test..."
          width={100}
          onClick={onTest}
          testID="gpuinfo-sensors-test"
        />
      )}
    </View>
  );
}

// ---------------------------------------------------------------- Advanced

const LIST_ROW = 14;
/** How many there are, and with a card whose driver says more. */
const LIST_ROWS = 21;
const LIST_KNOWN_ROWS = 24;
/** How tall a row is in the aero look, whose font is taller. */
const LIST_ROW_7 = 16;

function AdvancedPage({ entry, facts }: { entry: Entry; facts: Fact[] }) {
  const { SUNKEN, WHITE, FONT, BLACK } = useControlColors();
  const row = useSeven() ? LIST_ROW_7 : LIST_ROW;
  const height = LIST_ROW * (facts.length > 0 ? LIST_KNOWN_ROWS : LIST_ROWS);
  const fits = Math.floor(height / row);
  const { adapter: a, card } = entry;
  const [top, setTop] = useState(0);
  const rows = useMemo(
    (): [string, string][] => [
      ["Adapter", a.Id],
      ["Driver type", a.DriverType],
      ...(card === null
        ? []
        : ([
            ["Subsystem ID", hex4(card.subsystemId)],
            ["Bus", card.bus],
          ] as [string, string][])),
      ...facts.map((f): [string, string] => [f.name, say(f.value, f.unit)]),
      ...(facts.length > 0 && a.Format !== null
        ? ([["Format", a.Format]] as [string, string][])
        : []),
      ...a.Limits.map(([k, v]): [string, string] => [
        k,
        /Size$/.test(k) && v >= 1024 ? `${v} (${bytes(v)})` : String(v),
      ]),
      ...a.Features.map((f): [string, string] => [f, "Yes"]),
    ],
    [entry, facts],
  );
  useEffect(() => setTop(0), [entry]);
  const most = Math.max(0, rows.length - fits);
  const scroll = (to: number): void =>
    setTop(Math.max(0, Math.min(most, Math.round(to))));
  return (
    <View style={{ padding: 8 }} testID="gpuinfo-advanced">
      <View
        style={{
          flexDirection: "row",
          height: height + 4,
          ...SUNKEN,
          backgroundColor: WHITE,
        }}
        onWheel={(e) => scroll(top + Math.sign(e.deltaY) * 3)}
      >
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
          {rows.slice(top, top + fits).map(([k, v]) => (
            <View
              key={k}
              style={{ flexDirection: "row", height: row, paddingX: 3 }}
            >
              <Text
                numberOfLines={1}
                style={{ width: 225, fontSize: FONT, color: BLACK }}
              >
                {k}
              </Text>
              <Text
                numberOfLines={1}
                style={{
                  flexGrow: 1,
                  flexShrink: 1,
                  flexBasis: 0,
                  fontSize: FONT,
                  color: BLACK,
                }}
              >
                {v}
              </Text>
            </View>
          ))}
        </View>
        <ScrollBar
          vertical
          length={height}
          view={fits}
          content={rows.length}
          pos={top}
          line={1}
          onScroll={scroll}
          disabled={most === 0}
        />
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- the render test

const TEST_W = 320;
const TEST_H = 240;
/** Room for why the CPU draws: three lines. */
const WHY_H = 48;

/** What an adapter did with a scene: the mean of its whole seconds. */
type Result = { name: string; fps: number };

/** Seconds each of a race's two is measured for. */
const RACE = 5;

/** Bars of what each adapter that was tried made of the scene, the fastest's full. */
function Results({ results }: { results: Result[] }) {
  const { STATUS, WHITE, FONT, BLACK } = useControlColors();
  const seven = useSeven();
  const most = Math.max(1e-6, ...results.map((r) => r.fps));
  const slowest = Math.min(...results.map((r) => r.fps));
  return (
    <View style={{ height: 34, marginTop: 5, gap: 2 }}>
      {[...results]
        .sort((a, b) => b.fps - a.fps)
        .slice(0, 2)
        .map((r) => (
          <View
            key={r.name}
            style={{ height: 16, ...STATUS, backgroundColor: WHITE }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                bottom: 0,
                width: Math.max(1, Math.round((r.fps / most) * TEST_W)),
                backgroundColor: 0x80c0ff,
              }}
            />
            {/* Positioned too, or the bar would be painted over it. */}
            <View
              style={{
                position: "absolute",
                left: 3,
                top: seven ? -1 : 0,
                right: 0,
                bottom: 0,
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: FONT, color: BLACK }}>
                {`${r.fps.toFixed(1)} FPS  ${r.name}${
                  results.length > 1 && r.fps === most && slowest > 0
                    ? `  (${(most / slowest).toFixed(1)}x)`
                    : ""
                }`}
              </Text>
            </View>
          </View>
        ))}
    </View>
  );
}

function RenderTest({
  adapter,
  last,
  scene,
  onScene,
  vsync,
  onVsync,
  results,
  running,
  onRunning,
  racing,
  verdict,
  onRace,
  onDevice,
  onPresent,
  onClose,
}: {
  adapter: AdapterDesc;
  last: Sample | undefined;
  scene: number;
  onScene: (i: number) => void;
  vsync: boolean;
  onVsync: () => void;
  results: Result[];
  running: boolean;
  onRunning: (on: boolean) => void;
  /** Which of the race's two is drawing (from 1), while there's one. */
  racing: number | null;
  /** How the last race went. */
  verdict: string | null;
  /** Begins a race, or gives one up; null: there's no GPU to race. */
  onRace: (() => void) | null;
  onDevice: (a: AdapterDesc) => void;
  onPresent: (s: FrameStatistics) => void;
  onClose: () => void;
}) {
  const { SUNKEN, FONT, BLACK } = useControlColors();
  const [drawing, setDrawing] = useState<AdapterDesc | null>(null);
  /** Why the CPU draws, where a GPU was to. */
  const why = drawing?.Problem ?? null;
  return (
    <Dialog
      title="GPUInfo Render Test"
      area={{ w: TEST_W, h: TEST_H }}
      width={TEST_W + 4 + 20 + 6}
      height={TEST_H + 4 + 20 + 24 + 136 + (why === null ? 0 : WHY_H)}
      onClose={onClose}
      testID="gpuinfo-render"
      modeless
    >
      <View style={{ ...SUNKEN, width: TEST_W + 4, height: TEST_H + 4 }}>
        <SwapChain
          width={TEST_W}
          height={TEST_H}
          // (A card that can't be drawn with: the HEL, not another GPU.)
          adapter={adapter.DriverType === "NULL" ? "hel" : adapter.Id}
          running={running}
          syncInterval={vsync ? 1 : 0}
          onRender={(context, time) => drawScene(context, SCENES[scene], time)}
          onDevice={(a) => {
            setDrawing(a);
            onDevice(a);
          }}
          onPresent={onPresent}
        />
      </View>
      <Text
        numberOfLines={1}
        style={{ fontSize: FONT, color: BLACK, marginTop: 5 }}
      >
        {drawing === null
          ? "Starting..."
          : `${apiOf(drawing)}: ${drawing.Description}`}
      </Text>
      {why === null ? null : (
        <Text
          numberOfLines={3}
          style={{ fontSize: FONT, color: BLACK, height: WHY_H }}
          testID="gpuinfo-render-why"
        >
          {`The GPU doesn't draw: ${why}`}
        </Text>
      )}
      <Text style={{ fontSize: FONT, color: BLACK, marginTop: 2 }}>
        {verdict ??
          `${racing === null ? "" : `Round ${racing} of 2: `}${
            !running
              ? "Stopped"
              : last === undefined
                ? "Measuring..."
                : `${last.fps.toFixed(1)} FPS, ${ms(last.frameTime)} a frame`
          }`}
      </Text>
      <Results results={results} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          marginTop: 5,
        }}
      >
        <ComboBox
          items={SCENES.map((x) => x.name)}
          value={scene}
          onChange={onScene}
          width={220}
          disabled={racing !== null}
          testID="gpuinfo-render-scene"
        />
        <CheckBox
          label="&VSync"
          on={vsync}
          onToggle={onVsync}
          testID="gpuinfo-render-vsync"
        />
      </View>
      <View
        style={{
          flexDirection: "row",
          gap: 6,
          marginTop: 5,
        }}
      >
        <PushButton
          label={racing === null ? "Software vs. &GPU" : "&Give Up"}
          width={120}
          disabled={onRace === null}
          onClick={onRace ?? undefined}
          testID="gpuinfo-render-race"
        />
        <View style={{ flexGrow: 1 }} />
        <PushButton
          label={running ? "&Stop" : "&Start"}
          disabled={racing !== null}
          onClick={() => onRunning(!running)}
          testID="gpuinfo-render-toggle"
        />
        <PushButton
          label="Close"
          onClick={onClose}
          testID="gpuinfo-render-close"
        />
      </View>
    </Dialog>
  );
}

// ---------------------------------------------------------------- the window

const TABS = ["Graphics Card", "Sensors", "Advanced"];

/** What a card's driver says of it. */
type Said = {
  path: string | null;
  facts: Fact[];
  /** What it read, a second each. */
  readings: Sensor[][];
};
const NOTHING: Said = { path: null, facts: [], readings: [] };

/** What the driver of the card there answers to that; nothing if there's none, or it's gone. */
async function askDriver<T>(
  path: string,
  what: (agent: number, path: string) => Promise<T[]>,
): Promise<T[]> {
  try {
    const agent = await driverOf(path);
    return agent === null ? [] : await what(agent, path);
  } catch {
    return [];
  }
}

/** What's known of the card there (null: there's no card), for that page: its sensors are read each second if the page has them. */
function useDriver(path: string | null, page: string, live: boolean): Said {
  const [last, setLast] = useState(NOTHING);
  const said = last.path === path ? last : NOTHING;
  const change = (f: (was: Said) => Partial<Said>): void =>
    setLast((x) => {
      const was = x.path === path ? x : NOTHING;
      return { ...was, path, ...f(was) };
    });
  // (With every page anew: a driver knows more once it has started.)
  useEffect(() => {
    if (path === null) return;
    let here = true;
    void askDriver(path, factsOf).then((facts) => {
      if (here) change(() => ({ facts }));
    });
    return () => {
      here = false;
    };
  }, [path, page]);
  const reads = live && said.facts.length > 0;
  useEffect(() => {
    if (path === null || !reads) return;
    let here = true;
    let asking = false;
    const add = (r: Sensor[]): void => {
      if (here)
        change((was) => ({
          readings: [...was.readings.slice(1 - HISTORY), r],
        }));
    };
    const read = (): void => {
      // (One that hasn't answered in a second says nothing for that one.)
      if (asking) return add([]);
      asking = true;
      void askDriver(path, sensorsOf).then((r) => {
        asking = false;
        add(r);
      });
    };
    read();
    const timer = setInterval(read, 1000);
    return () => {
      here = false;
      clearInterval(timer);
    };
  }, [path, reads]);
  return said;
}

export function GpuInfo({ id, arg, width, height }: AppProps) {
  const { FACE, FAMILY, FONT, BLACK } = useControlColors();
  const wm = useWM();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [chosen, setChosen] = useState(0);
  const [tab, setTab] = useState(TABS[0]);
  const [testing, setTesting] = useState(false);
  const [history, setHistory] = useState<Sample[]>([]);
  const [vsync, setVsync] = useState(false);
  const [scene, setScene] = useState(0);
  const [running, setRunning] = useState(true);
  /** A race: the two entries, the GPU's first, and whose turn it is. */
  const [race, setRace] = useState<{ turns: number[]; turn: number } | null>(
    null,
  );
  const [verdict, setVerdict] = useState<string | null>(null);
  /** What each adapter did, by the scene and vsync (`key`), as sums. */
  const [results, setResults] = useState<
    { key: string; name: string; fps: number; seconds: number }[]
  >([]);
  /** The render test's frames since the last sample. */
  const frames = useRef<FrameStatistics[]>([]);
  /** What's drawing the test now. */
  const drawn = useRef<string | null>(null);
  const key = `${scene} ${vsync}`;

  useEffect(() => {
    let live = true;
    void EnumAdapters().then((found) => {
      if (!live) return;
      const cards = parseCards(arg);
      const cardOf = (a: AdapterDesc): Card | null =>
        cards.find((c) => /^(virgl|xe):(.*)/.exec(a.Id)?.[2] === c.path) ??
        null;
      const known = found.map(cardOf);
      const all = [
        ...cards.filter((c) => !known.includes(c)).map(entryOf),
        ...found.map((adapter, i): Entry => ({ adapter, card: known[i] })),
      ];
      const ranks = all.map(rank);
      setEntries(all);
      setChosen(ranks.indexOf(Math.min(...ranks)));
      // What a GPU is for; the CPU alone has the light one to begin with.
      if (found.some((a) => a.DriverType === "HAL" && !a.Software))
        setScene(SCENES.length - 1);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    frames.current = [];
    setHistory([]);
    if (!testing || !running) return;
    let since = timeNow();
    let first = true;
    const timer = setInterval(() => {
      const f = frames.current;
      // (A second that began before the renderer did, or no frame in it: a
      // slow one's still being drawn.)
      if (f.length === 0) return;
      frames.current = [];
      const now = timeNow();
      const seconds = (now - since) / 1000;
      since = now;
      const mean = (v: number[]): number =>
        v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
      const gpu = f.flatMap((x) => (x.GpuTime === null ? [] : [x.GpuTime]));
      const fps = f.length / seconds;
      const sample: Sample = {
        fps,
        frameTime: mean(f.map((x) => x.FrameTime)),
        gpuTime: gpu.length === 0 ? null : mean(gpu),
        triangles: f.reduce((n, x) => n + x.PrimitiveCount, 0) / seconds,
      };
      setHistory((h) => [...h.slice(1 - HISTORY), sample]);
      // The first has the start in it: not counted.
      if (first) {
        first = false;
        return;
      }
      const name = drawn.current;
      if (name === null) return;
      setResults((all) => {
        const was = all.find((x) => x.key === key && x.name === name);
        return [
          ...all.filter((x) => x !== was),
          {
            key,
            name,
            fps: (was?.fps ?? 0) + fps * seconds,
            seconds: (was?.seconds ?? 0) + seconds,
          },
        ];
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [testing, running, chosen, key]);

  // One after the other, not both at once: they'd be in each other's way.
  useEffect(() => {
    if (race === null) return;
    const done = results.filter((r) => r.key === key);
    const now = done.find((r) => r.name === drawn.current);
    if (now === undefined || now.seconds < RACE) return;
    if (race.turn + 1 < race.turns.length) {
      setRace({ ...race, turn: race.turn + 1 });
      setChosen(race.turns[race.turn + 1]);
      return;
    }
    const [won, lost] = done
      .map((r) => ({ name: r.name, fps: r.fps / r.seconds }))
      .sort((a, b) => b.fps - a.fps);
    setVerdict(
      lost === undefined
        ? "No race: the GPU couldn't be drawn with"
        : `${won.name} wins, ${(won.fps / lost.fps).toFixed(1)} times as fast`,
    );
    // The GPU goes on, whoever won.
    setRace(null);
    setChosen(race.turns[0]);
  }, [results]);

  const hel = entries.findIndex((e) => e.adapter.DriverType === "HEL");
  const isGpu = (e: Entry | undefined): boolean =>
    e?.adapter.DriverType === "HAL";
  const gpu = isGpu(entries[chosen]) ? chosen : entries.findIndex(isGpu);
  const startRace = (): void => {
    const uncapped = `${scene} false`;
    setResults((all) => all.filter((r) => r.key !== uncapped));
    setVerdict(null);
    setVsync(false);
    setRunning(true);
    setRace({ turns: [gpu, hel], turn: 0 });
    setChosen(gpu);
  };
  /** Something the last race's verdict isn't about any more; nothing changes during one. */
  const change = (f: () => void): void => {
    if (race !== null) return;
    setVerdict(null);
    f();
  };

  const entry = entries[chosen];
  const { facts, readings } = useDriver(
    entry?.card?.path ?? null,
    tab,
    tab !== "Advanced",
  );
  // What's known of a card takes more lines.
  const tall = facts.length > 0;
  useEffect(() => {
    if (tall) wm.fit(id, GPUINFO_W, GPUINFO_KNOWN_H);
  }, [tall]);
  const test = (): void => setTesting(true);
  return (
    <View
      style={{
        width,
        height,
        padding: 6,
        gap: 6,
        backgroundColor: FACE,
        fontFamily: FAMILY,
        fontSize: FONT,
        color: BLACK,
      }}
      testID="gpuinfo"
    >
      <TabControl
        tabs={TABS}
        selected={tab}
        onSelect={setTab}
        testID="gpuinfo-tab"
      >
        {entry === undefined ? null : tab === "Graphics Card" ? (
          <CardPage
            entry={entry}
            facts={facts}
            sensors={readings.at(-1) ?? []}
            onTest={test}
          />
        ) : tab === "Sensors" ? (
          <SensorsPage
            readings={readings}
            history={history}
            testing={testing}
            onTest={test}
          />
        ) : (
          <AdvancedPage entry={entry} facts={facts} />
        )}
      </TabControl>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <ComboBox
          items={entries.map((e) => e.adapter.Description)}
          value={chosen}
          onChange={(i) => change(() => setChosen(i))}
          width={width - 12 - 6 - 75}
          disabled={entries.length === 0 || race !== null}
          testID="gpuinfo-adapter"
        />
        <PushButton
          label="Close"
          onClick={() => wm.close(id)}
          testID="gpuinfo-close"
        />
      </View>
      {testing && entry !== undefined ? (
        <RenderTest
          adapter={entry.adapter}
          last={history[history.length - 1]}
          scene={scene}
          onScene={(i) => change(() => setScene(i))}
          vsync={vsync}
          onVsync={() => change(() => setVsync(!vsync))}
          results={results
            .filter((r) => r.key === key)
            .map((r) => ({ name: r.name, fps: r.fps / r.seconds }))}
          running={running}
          onRunning={(on) => change(() => setRunning(on))}
          racing={race === null ? null : race.turn + 1}
          verdict={verdict}
          onRace={
            gpu < 0 ? null : race === null ? startRace : () => setRace(null)
          }
          onDevice={(a) => {
            drawn.current = a.Description;
          }}
          onPresent={(s) => void frames.current.push(s)}
          onClose={() => {
            setTesting(false);
            setRunning(true);
            setRace(null);
            setVerdict(null);
          }}
        />
      ) : null}
    </View>
  );
}
