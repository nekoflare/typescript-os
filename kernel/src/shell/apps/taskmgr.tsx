// Task Manager, laid out like Windows XP's: a menu bar, tabs (Applications,
// Processes, Performance, Networking, Users) and a status bar. Performance
// has the LED meters and the scrolling green-grid history graphs. The
// numbers are TypeScriptOS's own: CPU load is the share of time the event loop
// wasn't halted, "memory" is the GC heap, the processes are the kernel and
// the open windows (one address space, one thread). In the aero look it's
// Windows 7's: its menus, its Performance page and its status bar.
import {
  Ground,
  HEADER_TEXT,
  SevenHeader,
  VIEW_EDGE,
  rowStyle,
  useControlColors,
  useSeven,
} from "@/shell/aero/controls";
import { isNotResponding } from "@/shell/agent-app";
import { gc, gcStats, machineInfo } from "jsos:intrinsics";
import { useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { Style } from "@/react-fb";
import { performance } from "@/globals";
import { idleTime } from "@/input";
import { allNics, formatMac } from "@/net/nic";
import { allIfaces } from "@/net/stack";
import { formatIp, maskOf, withoutZone } from "@/net/addr";
import type { Nic } from "@/net/nic";
import { interruptStats } from "@/hw/irq/irq";
import type { AppProps } from "@/shell/app-list";
import { APPS, SHOWN_APPS, app } from "@/shell/app-list";
import { formatDuration } from "@/shell/clock";
import { useClassic, useColors, useTheme } from "@/shell/theme";
import type { Win } from "@/shell/wm";
import { useSession } from "@/session";
import { useWM } from "@/shell/wm";
import { AppIcon, Button } from "@/shell/ui";
import { StatusBar } from "@/shell/aero/controls-pages";
import {
  MenuBar,
  MenuPopup,
  PushButton,
  TAB_H,
  TabFace as ClassicTabFace,
} from "./paint/widgets";

const HISTORY = 240;
export const GREEN = 0x00ff00;
const DIM_GREEN = 0x008000;
const GRID = 0x008040;
const YELLOW = 0xffff00;
/** The memory's line in Windows 7's. */
export const BLUE_7 = 0x0080ff;
const STEP = 3;
const CELL = 12;

type Speed = "high" | "normal" | "low" | "paused";
const SPEEDS: Record<Speed, number> = {
  high: 500,
  normal: 1000,
  low: 4000,
  paused: 0,
};

/** Per adapter: its utilization history (percent of link speed) and its byte count at the last sample. */
type NetSample = {
  util: number[];
  rx: number;
  tx: number;
  rxRate: number;
  txRate: number;
};
type Sample = {
  cpu: number[];
  heap: number[];
  peak: number;
  count: number;
  net: Map<string, NetSample>;
};

/** The link speed in bits per second, from the driver's "1000 Mb/s full duplex" (0: link down). */
const linkBps = (n: Nic): number =>
  n.link ? (parseInt(n.speed, 10) || 0) * 1e6 : 0;
/** "1 Gbps", "100 Mbps", "12.5 Kbps", as Windows shows a link speed or a throughput. */
function formatSpeed(bps: number): string {
  const unit = (v: number, u: string) =>
    `${v >= 100 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${u}`;
  if (bps >= 1e9) return unit(bps / 1e9, "Gbps");
  if (bps >= 1e6) return unit(bps / 1e6, "Mbps");
  if (bps >= 1e3) return unit(bps / 1e3, "Kbps");
  return unit(bps, "bps");
}
/** 1234567 -> "1,234,567", as Windows sets counts. */
function grouped(n: number): string {
  const d = String(Math.round(n));
  let out = "";
  for (let i = 0; i < d.length; i++)
    out += (i > 0 && (d.length - i) % 3 === 0 ? "," : "") + d[i];
  return out;
}
/** "0 %", "0.12 %", "12 %": Windows shows small loads with decimals. */
function formatUtil(u: number): string {
  if (u === 0) return "0 %";
  if (u < 1) return `${u.toFixed(2)} %`;
  return `${Math.round(u)} %`;
}
/** The graph's top: the smallest of Windows' scales the history fits under. */
const SCALES = [1, 5, 10, 25, 50, 100];
const scaleFor = (util: number[]): number =>
  SCALES.find((m) => util.every((u) => u <= m)) ?? 100;
/** Windows calls the first adapter's connection "Local Area Connection", the next "Local Area Connection 2". */
const connectionName = (i: number): string =>
  i === 0 ? "Local Area Connection" : `Local Area Connection ${i + 1}`;

const K = (b: number) => Math.round(b / 1024);
const MB = (b: number) => Math.round(b / (1024 * 1024));

// ---- Pieces in the look of Windows' common controls ----

/** A group box: an etched frame with its label set into the top edge. */
function Group({
  label,
  children,
  style,
}: {
  label: string;
  children?: ReactNode;
  style?: Style;
}) {
  const { FONT } = useControlColors();
  const C = useColors();
  const classic = useClassic();
  const seven = useSeven();
  const ground = useContext(Ground);
  return (
    <View style={{ paddingTop: 16, paddingX: 7, paddingBottom: 7, ...style }}>
      {classic ? (
        <>
          <View
            style={{
              position: "absolute",
              left: 1,
              top: 7,
              right: 0,
              bottom: 0,
              borderWidth: 1,
              borderColor: 0xffffff,
            }}
          />
          <View
            style={{
              position: "absolute",
              left: 0,
              top: 6,
              right: 1,
              bottom: 1,
              borderWidth: 1,
              borderColor: 0x808080,
            }}
          />
        </>
      ) : (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 6,
            right: 0,
            bottom: 0,
            borderWidth: 1,
            borderColor: seven ? 0xd5dfe5 : C.surface2,
            borderRadius: seven ? 3 : 6,
          }}
        />
      )}
      <View
        style={{
          position: "absolute",
          left: 6,
          top: 0,
          paddingX: 2,
          backgroundColor: seven ? ground : C.base,
        }}
      >
        <Text style={{ fontSize: FONT }}>{label}</Text>
      </View>
      {children}
    </View>
  );
}

/** The edge around Windows 7's meters and graphs, 2 pixels wide: dark on the top and left, light on the others. */
function WellEdge7() {
  const strips: [Style, number][] = [
    [{ left: 0, top: 0, right: 0, height: 1 }, 0xa0a0a0],
    [{ left: 0, top: 0, bottom: 0, width: 1 }, 0xa0a0a0],
    [{ left: 1, top: 1, right: 1, height: 1 }, 0x696969],
    [{ left: 1, top: 1, bottom: 1, width: 1 }, 0x696969],
    [{ right: 1, top: 1, bottom: 1, width: 1 }, 0xe3e3e3],
    [{ left: 1, right: 1, bottom: 1, height: 1 }, 0xe3e3e3],
    [{ right: 0, top: 0, bottom: 0, width: 1 }, 0xffffff],
    [{ left: 0, right: 0, bottom: 0, height: 1 }, 0xffffff],
  ];
  return (
    <>
      {strips.map(([at, color], i) => (
        <View
          key={i}
          style={{ position: "absolute", ...at, backgroundColor: color }}
        />
      ))}
    </>
  );
}

/** A black well (sunken in the classic look). */
function Well({
  children,
  style,
  onSize,
}: {
  children?: ReactNode;
  style?: Style;
  onSize?: (w: number, h: number) => void;
}) {
  const { SUNKEN } = useControlColors();
  const classic = useClassic();
  const seven = useSeven();
  return (
    <View
      style={{
        flexGrow: 1,
        ...(classic
          ? { ...SUNKEN }
          : seven
            ? { padding: 2 }
            : { borderRadius: 4 }),
        backgroundColor: 0x000000,
        ...style,
      }}
    >
      {seven ? <WellEdge7 /> : null}
      <View
        style={{ flexGrow: 1 }}
        onLayout={onSize && ((r) => onSize(r.w, r.h))}
      >
        {children}
      </View>
    </View>
  );
}

/** The LED bar meter: two columns of dashes lit from the bottom, the value under it. */
function Meter({
  fraction,
  label,
  testID,
}: {
  fraction: number;
  label: string;
  testID?: string;
}) {
  const { FONT } = useControlColors();
  const seven = useSeven();
  /** Windows 7's bars that aren't lit are green on every other pixel. */
  const dash = (on: boolean): Style =>
    on || !seven
      ? { backgroundColor: on ? GREEN : DIM_GREEN }
      : { dither: [DIM_GREEN, 0x000000] };
  const [h, setH] = useState(0);
  const rows = Math.max(0, Math.floor(h / 3));
  const lit = Math.round(Math.max(0, Math.min(1, fraction)) * rows);
  return (
    <Well>
      <View
        style={{
          flexGrow: 1,
          alignItems: "center",
          paddingTop: 5,
          paddingBottom: 2,
          gap: 3,
        }}
      >
        <View
          style={{ flexGrow: 1, width: 33 }}
          onLayout={(r) => r.h !== h && setH(r.h)}
        >
          {Array.from({ length: rows }, (_, i) => {
            const on = rows - i <= lit;
            const top = h - (rows - i) * 3;
            return (
              <View
                key={i}
                style={{
                  position: "absolute",
                  left: 0,
                  top,
                  width: 33,
                  height: 2,
                  flexDirection: "row",
                  gap: 1,
                }}
              >
                <View style={{ width: 16, height: 2, ...dash(on) }} />
                <View style={{ width: 16, height: 2, ...dash(on) }} />
              </View>
            );
          })}
        </View>
        <Text testID={testID} style={{ fontSize: FONT, color: GREEN }}>
          {label}
        </Text>
      </View>
    </Well>
  );
}

/** A history graph: a green grid that scrolls left with each sample, and the values as a line. */
export function Graph({
  values,
  count,
  max,
  color,
}: {
  values: number[];
  count: number;
  max: number;
  color: number;
}) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { w, h } = size;
  const boxes: ReactNode[] = [];
  if (w > 0 && h > 0) {
    const shift = (count * STEP) % CELL;
    for (let x = CELL - 1 - shift; x < w; x += CELL)
      boxes.push(
        <View
          key={`v${x}`}
          style={{
            position: "absolute",
            left: x,
            top: 0,
            width: 1,
            height: h,
            backgroundColor: GRID,
          }}
        />,
      );
    for (let y = CELL - 1; y < h; y += CELL)
      boxes.push(
        <View
          key={`h${y}`}
          style={{
            position: "absolute",
            left: 0,
            top: y,
            width: w,
            height: 1,
            backgroundColor: GRID,
          }}
        />,
      );
    const yOf = (v: number) =>
      h - 1 - Math.round((Math.max(0, Math.min(max, v)) / max) * (h - 1));
    const n = Math.min(values.length, Math.floor((w - 1) / STEP) + 2);
    // Newest at the right edge; each pair of samples joined column by column.
    let k = 0;
    const span = (x: number, y0: number, y1: number, wide: number) => {
      if (x + wide <= 0 || x >= w) return;
      const left = Math.max(0, x);
      boxes.push(
        <View
          key={`l${k++}`}
          style={{
            position: "absolute",
            left,
            top: Math.min(y0, y1),
            width: Math.min(w, x + wide) - left,
            height: Math.abs(y1 - y0) + 1,
            backgroundColor: color,
          }}
        />,
      );
    };
    if (n === 1)
      span(
        w - 1,
        yOf(values[values.length - 1]),
        yOf(values[values.length - 1]),
        1,
      );
    for (let j = 0; j + 1 < n; j++) {
      const x1 = w - 1 - j * STEP;
      const x0 = x1 - STEP;
      const y1 = yOf(values[values.length - 1 - j]);
      const y0 = yOf(values[values.length - 2 - j]);
      if (y0 === y1) span(x0, y0, y0, STEP + 1);
      else {
        let prev = y0;
        for (let c = 1; c <= STEP; c++) {
          const yc = Math.round(y0 + ((y1 - y0) * c) / STEP);
          span(x0 + c, prev === yc ? yc : prev + Math.sign(yc - prev), yc, 1);
          prev = yc;
        }
      }
    }
  }
  return (
    <Well
      onSize={(nw, nh) => (nw !== w || nh !== h) && setSize({ w: nw, h: nh })}
    >
      {boxes}
    </Well>
  );
}

/** label ....... 12345, as Windows' totals are set. */
function Figure({
  label,
  value,
  testID,
}: {
  label: string;
  value: number | string;
  testID?: string;
}) {
  const { FONT } = useControlColors();
  return (
    <View style={{ flexDirection: "row", height: 15, alignItems: "center" }}>
      <Text style={{ fontSize: FONT, flexGrow: 1 }}>{label}</Text>
      <Text testID={testID} style={{ fontSize: FONT }}>
        {String(value)}
      </Text>
    </View>
  );
}

/** A list view in report mode: column headers over a white well; a row is selected by clicking it. */
type Column = { title: string; width: number; right?: boolean };
function ListView({
  columns,
  rows,
  selected,
  onSelect,
  onActivate,
  testID,
}: {
  columns: Column[];
  rows: { key: string; cells: ReactNode[] }[];
  selected: string | null;
  onSelect: (key: string) => void;
  onActivate?: (key: string) => void;
  testID?: string;
}) {
  const { SUNKEN, RAISED, FONT } = useControlColors();
  const C = useColors();
  const classic = useClassic();
  const { theme } = useTheme();
  const seven = useSeven();
  const [hover, setHover] = useState<string | null>(null);
  return (
    <View
      testID={testID}
      style={{
        flexGrow: 1,
        backgroundColor: C.mantle,
        ...(classic ? { ...SUNKEN } : seven ? VIEW_EDGE : { borderRadius: 6 }),
      }}
    >
      <View style={{ flexDirection: "row", height: seven ? 22 : 18 }}>
        {columns.map((c, i) =>
          seven ? (
            <SevenHeader
              key={c.title}
              style={{
                width: c.width,
                ...(i === columns.length - 1 ? { flexGrow: 1 } : {}),
                paddingX: 6,
                alignItems: c.right ? "end" : "start",
              }}
            >
              <Text
                numberOfLines={1}
                style={{ fontSize: FONT, color: HEADER_TEXT }}
              >
                {c.title}
              </Text>
            </SevenHeader>
          ) : (
            <View
              key={c.title}
              style={{
                width: c.width,
                ...(i === columns.length - 1 ? { flexGrow: 1 } : {}),
                justifyContent: "center",
                paddingX: 5,
                backgroundColor: C.base,
                ...(classic ? { ...RAISED } : {}),
                alignItems: c.right ? "end" : "start",
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: FONT }}>
                {c.title}
              </Text>
            </View>
          ),
        )}
      </View>
      {rows.map((r) => {
        const on = r.key === selected;
        return (
          <View
            key={r.key}
            testID={testID && `${testID}-${r.key}`}
            style={{
              flexDirection: "row",
              height: seven ? 20 : 17,
              alignItems: "center",
              color: on && !seven ? 0xffffff : C.text,
              ...(seven ? rowStyle({ on, hover: hover === r.key }) : {}),
            }}
            onMouseEnter={() => seven && setHover(r.key)}
            onMouseLeave={() => seven && setHover(null)}
            onMouseDown={() => onSelect(r.key)}
            onDoubleClick={() => onActivate && onActivate(r.key)}
          >
            {on && !seven ? (
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: 0,
                  bottom: 0,
                  backgroundColor: theme.accent,
                }}
              />
            ) : null}
            {columns.map((c, i) => (
              <View
                key={c.title}
                style={{
                  width: c.width,
                  ...(i === columns.length - 1 ? { flexGrow: 1 } : {}),
                  height: 17,
                  justifyContent: "center",
                  alignItems: c.right ? "end" : "start",
                  paddingX: 5,
                }}
              >
                {typeof r.cells[i] === "object" ? (
                  r.cells[i]
                ) : (
                  <Text numberOfLines={1} style={{ fontSize: FONT }}>
                    {String(r.cells[i])}
                  </Text>
                )}
              </View>
            ))}
          </View>
        );
      })}
    </View>
  );
}

/** A push button in the classic dialog style, a fixed width as Windows lays them out. */
function DialogButton({
  children,
  onClick,
  testID,
  disabled,
}: {
  children: string;
  onClick: () => void;
  testID?: string;
  disabled?: boolean;
}) {
  const { FONT } = useControlColors();
  const C = useColors();
  const seven = useSeven();
  if (seven)
    return (
      <PushButton
        label={children}
        width={children.length > 10 ? 97 : 84}
        disabled={disabled}
        onClick={onClick}
        testID={testID}
      />
    );
  return (
    <Button
      testID={testID}
      onClick={disabled ? undefined : onClick}
      style={{
        width: 84,
        height: 23,
        paddingY: 0,
        color: disabled ? 0x808080 : C.text,
      }}
    >
      <Text style={{ fontSize: FONT }}>{children}</Text>
    </Button>
  );
}

// ---- Menus ----

/** A label with its access key (the letter after "&") underlined, as Windows draws menu names. */
function Mnemonic({ label }: { label: string }) {
  const { FONT } = useControlColors();
  const C = useColors();
  const seven = useSeven();
  const at = label.indexOf("&");
  if (seven)
    return <Text style={{ fontSize: FONT }}>{label.replace("&", "")}</Text>;
  if (at < 0) return <Text style={{ fontSize: FONT }}>{label}</Text>;
  const before = label.slice(0, at);
  const key = label[at + 1];
  const after = label.slice(at + 2);
  return (
    <View style={{ flexDirection: "row" }}>
      {before ? <Text style={{ fontSize: FONT }}>{before}</Text> : null}
      <View>
        <Text style={{ fontSize: FONT }}>{key}</Text>
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 1,
            height: 1,
            backgroundColor: C.text,
          }}
        />
      </View>
      {after ? <Text style={{ fontSize: FONT }}>{after}</Text> : null}
    </View>
  );
}

type MenuItem = {
  label: string;
  onClick?: () => void;
  checked?: boolean;
  separator?: boolean;
  testID?: string;
};

/** A drop-down menu at `at` (absolute position props). */
function Dropdown({
  items,
  at,
  close,
}: {
  items: MenuItem[];
  at: Style;
  close: () => void;
}) {
  const { FONT } = useControlColors();
  const C = useColors();
  const classic = useClassic();
  const { theme } = useTheme();
  const seven = useSeven();
  const [hover, setHover] = useState(-1);
  return (
    <View
      style={{
        position: "absolute",
        ...at,
        minWidth: 170,
        backgroundColor: C.base,
        padding: 2,
        ...(classic
          ? { bevel: "window" as const }
          : seven
            ? { borderWidth: 1, borderColor: 0x979797, shadow: 4 }
            : { borderRadius: 6, borderWidth: 1, borderColor: C.surface2 }),
      }}
    >
      {items.map((it, i) =>
        it.separator ? (
          <View
            key={i}
            style={{ height: 8, justifyContent: "center", paddingX: 1 }}
          >
            <View
              style={{
                height: 1,
                backgroundColor: seven ? 0xe0e0e0 : 0x808080,
              }}
            />
            <View style={{ height: 1, backgroundColor: 0xffffff }} />
          </View>
        ) : (
          <View
            key={i}
            testID={it.testID}
            style={{
              height: seven ? 22 : 17,
              flexDirection: "row",
              alignItems: "center",
              paddingRight: 16,
              ...(seven
                ? rowStyle({ hover: hover === i })
                : {
                    backgroundColor: hover === i ? theme.accent : C.base,
                    color: hover === i ? 0xffffff : C.text,
                  }),
            }}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(-1)}
            onClick={() => {
              close();
              if (it.onClick) it.onClick();
            }}
          >
            <View style={{ width: seven ? 30 : 20, alignItems: "center" }}>
              {it.checked ? <Text style={{ fontSize: FONT }}>•</Text> : null}
            </View>
            <Text style={{ fontSize: FONT }}>{it.label}</Text>
          </View>
        ),
      )}
    </View>
  );
}

// ---- Tabs ----

const TABS = [
  "Applications",
  "Processes",
  "Performance",
  "Networking",
  "Users",
] as const;
type Tab = (typeof TABS)[number];

/** A tab's face: classic, Windows 95's; otherwise a rounded one. */
function TabFace({
  label,
  selected,
  style,
}: {
  label: string;
  selected: boolean;
  style: Style;
}) {
  const { FONT } = useControlColors();
  const C = useColors();
  const classic = useClassic();
  const seven = useSeven();
  if (classic || seven)
    return <ClassicTabFace label={label} color={C.text} style={style} />;
  return (
    <View
      style={{
        position: "absolute",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 4,
        backgroundColor: selected ? C.surface1 : C.surface0,
        ...style,
      }}
    >
      <Text
        numberOfLines={1}
        style={{ fontSize: FONT, marginTop: selected ? -2 : 0 }}
      >
        {label}
      </Text>
    </View>
  );
}

/**
 * One tab's place in the row: its face 2 pixels down, over the page's top
 * edge. The selected one stands 2 pixels taller and wider over its neighbors,
 * joined to the page: the row draws it last.
 */
function TabButton({
  label,
  selected,
  onClick,
  onPlace,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
  onPlace: (x: number, w: number) => void;
}) {
  const { FONT } = useControlColors();
  return (
    <View
      testID={`tm-tab-${label}`}
      style={{
        height: TAB_H,
        paddingX: 6,
        paddingTop: 2,
        justifyContent: "center",
      }}
      onMouseDown={onClick}
      onLayout={(r) => onPlace(r.x, r.w)}
    >
      {/* Sizes the tab; a face is drawn over it (the selected one's by the row, over its neighbors). */}
      <Text numberOfLines={1} style={{ fontSize: FONT }}>
        {label}
      </Text>
      {selected ? null : (
        <TabFace
          label={label}
          selected={false}
          style={{ left: 0, right: 0, top: 2, bottom: 0 }}
        />
      )}
    </View>
  );
}

// ---- Pages ----

type Data = { s: Sample; cpuNow: number; wins: Win[]; focus: number | null };

function Applications({
  d,
  minimizeOnUse,
  self,
  newTask,
}: {
  d: Data;
  minimizeOnUse: boolean;
  self: number;
  newTask: () => void;
}) {
  const { FONT } = useControlColors();
  const wm = useWM();
  const [sel, setSel] = useState<string | null>(null);
  const tasks = d.wins.filter((w) => w.id !== self);
  const selected = tasks.find((w) => String(w.id) === sel) ?? null;
  const switchTo = (id: number) => {
    wm.focus(id);
    if (minimizeOnUse) wm.minimize(self);
  };
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <ListView
        testID="tm-apps"
        columns={[
          { title: "Task", width: 290 },
          { title: "Status", width: 80 },
        ]}
        rows={tasks.map((w) => ({
          key: String(w.id),
          cells: [
            <View
              key="t"
              style={{ flexDirection: "row", gap: 4, alignItems: "center" }}
            >
              <AppIcon icon={w.icon ?? app(w.app).icon} size={16} />
              <Text numberOfLines={1} style={{ fontSize: FONT }}>
                {w.title}
              </Text>
            </View>,
            isNotResponding(w.id)
              ? "Not Responding"
              : w.minimized
                ? "Minimized"
                : "Running",
          ],
        }))}
        selected={sel}
        onSelect={setSel}
        onActivate={(k) => switchTo(Number(k))}
      />
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <DialogButton
          testID="tm-endtask"
          disabled={selected === null}
          onClick={() => selected && wm.close(selected.id)}
        >
          End Task
        </DialogButton>
        <DialogButton
          testID="tm-switch"
          disabled={selected === null}
          onClick={() => selected && switchTo(selected.id)}
        >
          Switch To
        </DialogButton>
        <DialogButton testID="tm-newtask" onClick={newTask}>
          New Task...
        </DialogButton>
      </View>
    </View>
  );
}

type Proc = {
  pid: number;
  name: string;
  user: string;
  cpu: number;
  mem: number | null;
  win: number | null;
};

function processes(d: Data): Proc[] {
  const g = gcStats();
  return [
    {
      pid: 0,
      name: "System Idle Process",
      user: "SYSTEM",
      cpu: 100 - d.cpuNow,
      mem: 0,
      win: null,
    },
    {
      pid: 4,
      name: "System",
      user: "SYSTEM",
      cpu: d.cpuNow,
      mem: g.inUse,
      win: null,
    },
    ...d.wins.map((w) => ({
      pid: 4 * (w.id + 1),
      name: `${w.app}.tsx`,
      user: "root",
      cpu: 0,
      mem: null,
      win: w.id,
    })),
  ];
}

function Processes({ d }: { d: Data }) {
  const wm = useWM();
  const [sel, setSel] = useState<string | null>(null);
  const procs = processes(d);
  const selected = procs.find((p) => String(p.pid) === sel) ?? null;
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <ListView
        testID="tm-procs"
        columns={[
          { title: "Image Name", width: 140 },
          { title: "PID", width: 44, right: true },
          { title: "User Name", width: 76 },
          { title: "CPU", width: 40, right: true },
          { title: "Mem Usage", width: 80, right: true },
        ]}
        rows={procs.map((p) => ({
          key: String(p.pid),
          cells: [
            p.name,
            p.pid,
            p.user,
            String(Math.round(p.cpu)).padStart(2, "0"),
            p.mem === null ? "shared" : `${K(p.mem)} K`,
          ],
        }))}
        selected={sel}
        onSelect={setSel}
      />
      <View style={{ flexDirection: "row", justifyContent: "end" }}>
        <DialogButton
          testID="tm-endproc"
          disabled={selected === null || selected.win === null}
          onClick={() =>
            selected && selected.win !== null && wm.close(selected.win)
          }
        >
          End Process
        </DialogButton>
      </View>
    </View>
  );
}

function Performance({ d }: { d: Data }) {
  const g = gcStats();
  const m = machineInfo();
  const s = d.s;
  const irqs = interruptStats().reduce((a, b) => a + b.count, 0);
  const row: Style = { flexDirection: "row", gap: 8 };
  return (
    <View style={{ flexGrow: 1, gap: 6 }}>
      <View style={{ ...row, flexGrow: 1, minHeight: 90 }}>
        <Group label="CPU Usage" style={{ width: 86 }}>
          <Meter
            testID="tm-cpu"
            fraction={d.cpuNow / 100}
            label={`${Math.round(d.cpuNow)} %`}
          />
        </Group>
        <Group label="CPU Usage History" style={{ flexGrow: 1 }}>
          <Graph values={s.cpu} count={s.count} max={100} color={GREEN} />
        </Group>
      </View>
      <View style={{ ...row, flexGrow: 1, minHeight: 90 }}>
        <Group label="Heap Usage" style={{ width: 86 }}>
          <Meter
            testID="tm-heap"
            fraction={g.heap ? g.inUse / g.heap : 0}
            label={`${MB(g.inUse)} MB`}
          />
        </Group>
        <Group label="Heap Usage History" style={{ flexGrow: 1 }}>
          <Graph
            values={s.heap}
            count={s.count}
            max={Math.max(1, g.heap, ...s.heap)}
            color={YELLOW}
          />
        </Group>
      </View>
      <View style={row}>
        <Group label="Totals" style={{ flexGrow: 1, flexBasis: 0 }}>
          <Figure label="Interrupts" value={irqs} />
          <Figure label="Threads" value={1} />
          <Figure label="Processes" value={d.wins.length + 2} />
        </Group>
        <Group
          label="Physical Memory (K)"
          style={{ flexGrow: 1, flexBasis: 0 }}
        >
          <Figure label="Total" value={K(m.memory)} />
          <Figure
            label="Outside Heap"
            value={K(Math.max(0, m.memory - g.heap))}
          />
          <Figure label="GC Heap" value={K(g.heap)} />
        </Group>
      </View>
      <View style={row}>
        <Group label="Heap Charge (K)" style={{ flexGrow: 1, flexBasis: 0 }}>
          <Figure label="Total" value={K(g.inUse)} />
          <Figure label="Limit" value={K(g.heap)} />
          <Figure label="Peak" value={K(s.peak)} />
        </Group>
        <Group label="Garbage Collector" style={{ flexGrow: 1, flexBasis: 0 }}>
          <Figure label="Collections" value={g.collections} />
          <Figure label="Live (K)" value={K(g.live)} />
          <Figure label="Uptime" value={formatDuration(performance.now())} />
        </Group>
      </View>
    </View>
  );
}

/** The same as Windows 7's has it: the memory below, by the system's counts, and the way to System Monitor. */
function Performance7({ d }: { d: Data }) {
  const wm = useWM();
  const g = gcStats();
  const m = machineInfo();
  const s = d.s;
  const irqs = interruptStats().reduce((a, b) => a + b.count, 0);
  const row: Style = { flexDirection: "row", gap: 15 };
  const meter: Style = { width: 90, flexShrink: 0, paddingX: 9 };
  const graph: Style = { flexGrow: 1, paddingX: 8 };
  const half: Style = { flexGrow: 1, flexBasis: 0, maxWidth: 170 };
  return (
    <View style={{ flexGrow: 1, gap: 6, padding: 5 }}>
      <View style={{ ...row, flexGrow: 1, flexBasis: 0, minHeight: 90 }}>
        <Group label="CPU Usage" style={meter}>
          <Meter
            testID="tm-cpu"
            fraction={d.cpuNow / 100}
            label={`${Math.round(d.cpuNow)} %`}
          />
        </Group>
        <Group label="CPU Usage History" style={graph}>
          <Graph values={s.cpu} count={s.count} max={100} color={GREEN} />
        </Group>
      </View>
      <View style={{ ...row, flexGrow: 1, flexBasis: 0, minHeight: 90 }}>
        <Group label="Heap" style={meter}>
          <Meter
            testID="tm-heap"
            fraction={g.heap ? g.inUse / g.heap : 0}
            label={`${MB(g.inUse)} MB`}
          />
        </Group>
        <Group label="Heap Usage History" style={graph}>
          <Graph
            values={s.heap}
            count={s.count}
            max={Math.max(1, g.heap, ...s.heap)}
            color={BLUE_7}
          />
        </Group>
      </View>
      <View style={{ ...row, gap: 13, flexShrink: 0 }}>
        <View style={{ ...half, gap: 6 }}>
          <Group label="Physical Memory (MB)">
            <Figure label="Total" value={MB(m.memory)} />
            <Figure label="Heap" value={MB(g.heap)} />
            <Figure
              label="Outside Heap"
              value={MB(Math.max(0, m.memory - g.heap))}
            />
          </Group>
          <Group label="Heap (MB)">
            <Figure label="In Use" value={MB(g.inUse)} />
            <Figure label="Peak" value={MB(s.peak)} />
          </Group>
        </View>
        <View style={{ ...half, gap: 13 }}>
          <Group label="System">
            <Figure label="Interrupts" value={irqs} />
            <Figure label="Processes" value={d.wins.length + 2} />
            <Figure label="Up Time" value={formatDuration(performance.now())} />
            <Figure label="Collections" value={g.collections} />
          </Group>
          <PushButton
            label="System Monitor..."
            width={170}
            onClick={() => wm.open("monitor")}
            testID="tm-monitor"
          />
        </View>
      </View>
    </View>
  );
}

/** label | sent | received, the Activity table's row. */
function ActivityRow({
  label,
  sent,
  received,
  head,
}: {
  label: string;
  sent: string;
  received: string;
  head?: boolean;
}) {
  const { FONT } = useControlColors();
  const C = useColors();
  const t: Style = { fontSize: FONT, color: head ? C.subtext : C.text };
  return (
    <View style={{ flexDirection: "row", height: 15, alignItems: "center" }}>
      <Text style={{ ...t, flexGrow: 1 }}>{label}</Text>
      <View style={{ width: 110, alignItems: "end" }}>
        <Text style={t}>{sent}</Text>
      </View>
      <View style={{ width: 110, alignItems: "end" }}>
        <Text style={t}>{received}</Text>
      </View>
    </View>
  );
}

function Networking({ d }: { d: Data }) {
  const { FONT } = useControlColors();
  const C = useColors();
  const nics = allNics();
  const [sel, setSel] = useState<string | null>(null);
  if (nics.length === 0) {
    return (
      <View
        style={{ flexGrow: 1, alignItems: "center", justifyContent: "center" }}
      >
        <Text style={{ fontSize: FONT }}>
          No active network adapters were found.
        </Text>
      </View>
    );
  }
  const utilNow = (n: Nic) => {
    const u = d.s.net.get(n.name)?.util ?? [];
    return u.length ? u[u.length - 1] : 0;
  };
  // The adapter the panels describe: the one selected in the list, else the
  // first. Nothing is highlighted until a row is clicked, as in Windows.
  const nic = nics.find((n) => n.name === sel) ?? nics[0];
  const iface = allIfaces().find((i) => i.nic === nic) ?? null;
  const ns = d.s.net.get(nic.name);
  const st = nic.stats;
  const configured = iface !== null && iface.ip !== 0;
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      {nics.map((n, i) => {
        const util = d.s.net.get(n.name)?.util ?? [];
        const max = scaleFor(util);
        const axis: Style = { fontSize: 11, color: C.text };
        return (
          <Group
            key={n.name}
            label={connectionName(i)}
            style={{ flexGrow: 1, flexBasis: 0, minHeight: 40 }}
          >
            <View style={{ flexDirection: "row", flexGrow: 1, gap: 4 }}>
              {/* The scale, top, middle and bottom, as Windows labels the graph. */}
              <View
                style={{
                  width: 34,
                  justifyContent: "space-between",
                  alignItems: "end",
                }}
              >
                <Text style={axis}>{`${max} %`}</Text>
                <Text style={axis}>{`${max / 2} %`}</Text>
                <Text style={axis}>0 %</Text>
              </View>
              <Graph values={util} count={d.s.count} max={max} color={GREEN} />
            </View>
          </Group>
        );
      })}
      {/* The list and the panels keep their height in a short window: the graphs give it up. */}
      <View style={{ height: 18 + 17 * nics.length + 4, flexShrink: 0 }}>
        <ListView
          testID="tm-net"
          columns={[
            { title: "Adapter Name", width: 130 },
            { title: "Network Utilization", width: 108, right: true },
            { title: "Link Speed", width: 72, right: true },
            { title: "State", width: 70 },
          ]}
          rows={nics.map((n, i) => ({
            key: n.name,
            cells: [
              connectionName(i),
              formatUtil(utilNow(n)),
              n.link ? formatSpeed(linkBps(n)) : "",
              n.link ? "Connected" : "Disconnected",
            ],
          }))}
          selected={sel}
          onSelect={setSel}
        />
      </View>
      <Group
        label={`${nic.describe()} (${nic.name})`}
        style={{ flexShrink: 0 }}
      >
        <Figure
          testID="tm-net-mac"
          label="Physical Address"
          value={formatMac(nic.mac).toUpperCase().split(":").join("-")}
        />
        <Figure
          testID="tm-net-ip"
          label="IP Address"
          value={
            configured
              ? `${formatIp(iface.ip)} / ${formatIp(maskOf(iface.prefix))}`
              : "(none)"
          }
        />
        {iface !== null && iface.ip6.length > 0 && (
          <Figure
            testID="tm-net-ip6"
            label="IPv6 Address"
            // (The one that others see, if it has one: it comes after the link's.)
            value={iface.ip6
              .slice(-1)
              .map((a) => `${formatIp(withoutZone(a.ip))} / ${a.prefix}`)
              .join("")}
          />
        )}
        <Figure
          label="Default Gateway"
          value={
            configured && iface.gateway ? formatIp(iface.gateway) : "(none)"
          }
        />
        <Figure
          label="DNS Servers"
          value={
            configured && iface.dns.length
              ? iface.dns.map(formatIp).join(", ")
              : "(none)"
          }
        />
        <Figure
          label="Configuration"
          value={
            iface === null
              ? "Not bound"
              : iface.how || (configured ? "Static" : "(none)")
          }
        />
        <Figure label="MTU" value={`${grouped(nic.mtu)} bytes`} />
      </Group>
      <Group label="Activity" style={{ flexShrink: 0 }}>
        <ActivityRow head label="" sent="Sent" received="Received" />
        <ActivityRow
          label="Bytes"
          sent={grouped(st.txBytes)}
          received={grouped(st.rxBytes)}
        />
        <ActivityRow
          label="Packets"
          sent={grouped(st.txPackets)}
          received={grouped(st.rxPackets)}
        />
        <ActivityRow
          label="Discards"
          sent={grouped(st.txDropped)}
          received={grouped(st.rxDropped)}
        />
        <ActivityRow
          label="Throughput"
          sent={formatSpeed(ns?.txRate ?? 0)}
          received={formatSpeed(ns?.rxRate ?? 0)}
        />
      </Group>
    </View>
  );
}

function Users() {
  const wm = useWM();
  const user = useSession((s) => s.user);
  const [sel, setSel] = useState<string | null>(null);
  return (
    <View style={{ flexGrow: 1, gap: 8 }}>
      <ListView
        testID="tm-users"
        columns={[
          { title: "User", width: 110 },
          { title: "ID", width: 36, right: true },
          { title: "Status", width: 70 },
          { title: "Client Name", width: 90 },
          { title: "Session", width: 60 },
        ]}
        rows={
          user === null
            ? []
            : [
                {
                  key: user.name,
                  cells: [user.name, user.uid, "Active", "", "Console"],
                },
              ]
        }
        selected={sel}
        onSelect={setSel}
      />
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <DialogButton
          testID="tm-logoff"
          disabled={sel === null}
          onClick={() => wm.shutdown("logoff")}
        >
          Logoff
        </DialogButton>
      </View>
    </View>
  );
}

// ---- The window ----

export function TaskManager({ id, width, height }: AppProps) {
  const { STATUS, FONT, RAISED } = useControlColors();
  const C = useColors();
  const classic = useClassic();
  const seven = useSeven();
  const wm = useWM();
  const [tab, setTab] = useState<Tab>("Performance");
  const [menu, setMenu] = useState<string | null>(null);
  const [speed, setSpeed] = useState<Speed>("normal");
  const [minimizeOnUse, setMinimizeOnUse] = useState(false);
  const [, setTick] = useState(0);
  // Where each menu bar item starts, for its drop-down.
  const [tabX, setTabX] = useState<Partial<Record<Tab, [number, number]>>>({});
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const sample = useRef<Sample>({
    cpu: [],
    heap: [],
    peak: 0,
    count: 0,
    net: new Map(),
  });
  const cpuNow = useRef(0);
  const last = useRef({ at: performance.now(), idle: idleTime() });

  const take = () => {
    const now = { at: performance.now(), idle: idleTime() };
    const span = now.at - last.current.at;
    if (span > 0) {
      cpuNow.current = Math.max(
        0,
        Math.min(100, 100 - ((now.idle - last.current.idle) / span) * 100),
      );
      const s = sample.current;
      const inUse = gcStats().inUse;
      s.cpu = [...s.cpu.slice(-(HISTORY - 1)), cpuNow.current];
      s.heap = [...s.heap.slice(-(HISTORY - 1)), inUse];
      s.peak = Math.max(s.peak, inUse);
      for (const n of allNics()) {
        const prev = s.net.get(n.name);
        const rx = n.stats.rxBytes;
        const tx = n.stats.txBytes;
        const secs = span / 1000;
        const rxRate = prev ? ((rx - prev.rx) * 8) / secs : 0;
        const txRate = prev ? ((tx - prev.tx) * 8) / secs : 0;
        const bps = linkBps(n);
        const util =
          bps > 0 ? Math.min(100, ((rxRate + txRate) / bps) * 100) : 0;
        s.net.set(n.name, {
          util: [...(prev?.util ?? []).slice(-(HISTORY - 1)), util],
          rx,
          tx,
          rxRate,
          txRate,
        });
      }
      s.count++;
    }
    last.current = now;
    setTick((t) => t + 1);
  };
  useEffect(() => {
    const ms = SPEEDS[speed];
    if (ms === 0) return;
    const t = setInterval(take, ms);
    return () => clearInterval(t);
  }, [speed]);
  useEffect(() => {
    sample.current.peak = gcStats().inUse;
  }, []);

  const st = wm.state();
  const d: Data = {
    s: sample.current,
    cpuNow: cpuNow.current,
    // (An open menu is a window too in the aero look, but no task.)
    wins: seven ? st.wins.filter((w) => w.kind !== "popup") : st.wins,
    focus: st.focus,
  };
  const g = gcStats();

  // (The aero look has what its Start menu has; the Device Manager's window is that look's.)
  const newTaskItems: MenuItem[] = (
    seven ? SHOWN_APPS() : APPS.filter((a) => a.id !== "devmgr")
  )
    .filter((a) => a.id !== "taskmgr")
    .map((a) => ({
      label: a.title,
      onClick: () => wm.open(a.id),
      testID: `tm-run-${a.id}`,
    }));
  const MENUS: { name: string; items: MenuItem[] }[] = [
    {
      name: "&File",
      items: [
        { label: "New Task (Terminal)", onClick: () => wm.open("terminal") },
        { separator: true, label: "" },
        {
          label: "Exit Task Manager",
          onClick: () => wm.close(id),
          testID: "tm-exit",
        },
      ],
    },
    {
      name: "&Extension",
      items: [
        { label: "(No extensions installed)", testID: "tm-no-extensions" },
      ],
    },
    {
      name: "&Options",
      items: [
        {
          label: "Minimize On Use",
          checked: minimizeOnUse,
          onClick: () => setMinimizeOnUse((v) => !v),
        },
      ],
    },
    {
      name: "&View",
      items: [
        { label: "Refresh Now", onClick: take, testID: "tm-refresh" },
        { separator: true, label: "" },
        {
          label: "Update Speed: High",
          checked: speed === "high",
          onClick: () => setSpeed("high"),
        },
        {
          label: "Update Speed: Normal",
          checked: speed === "normal",
          onClick: () => setSpeed("normal"),
        },
        {
          label: "Update Speed: Low",
          checked: speed === "low",
          onClick: () => setSpeed("low"),
        },
        {
          label: "Paused",
          checked: speed === "paused",
          onClick: () => setSpeed("paused"),
        },
        { separator: true, label: "" },
        { label: "Collect Garbage", onClick: () => (gc(), take()) },
      ],
    },
    {
      name: "Sh&ut Down",
      items: [{ label: "Turn Off Computer", onClick: () => wm.shutdown() }],
    },
    {
      name: "&Help",
      items: [{ label: "About TypeScriptOS", onClick: () => wm.open("about") }],
    },
    { name: "New Task", items: newTaskItems },
  ];
  const open = MENUS.find((m) => m.name === menu);
  /** Windows 7's menus, whose speeds are a menu of their own. */
  const speeds = (["high", "normal", "low", "paused"] as const).map((v) => ({
    label: v[0].toUpperCase() + v.slice(1),
    checked: speed === v,
    onClick: () => setSpeed(v),
  }));
  const menus7 = MENUS.filter((m) => /File|Options|View|Help/.test(m.name)).map(
    (m) => ({
      ...m,
      testID: `tm-menu-${m.name.replace("&", "")}`,
      items:
        m.name === "&View"
          ? [
              m.items[0],
              { label: "Update Speed", submenu: speeds },
              { separator: true, label: "" },
              m.items[m.items.length - 1],
            ]
          : m.items,
    }),
  );
  const open7 = menus7.find((m) => m.name === menu);

  let page: ReactNode;
  if (tab === "Applications")
    page = (
      <Applications
        d={d}
        minimizeOnUse={minimizeOnUse}
        self={id}
        newTask={() => setMenu("New Task")}
      />
    );
  else if (tab === "Processes") page = <Processes d={d} />;
  else if (tab === "Performance")
    page = seven ? <Performance7 d={d} /> : <Performance d={d} />;
  else if (tab === "Networking") page = <Networking d={d} />;
  else page = <Users />;

  const status = (text: string, style: Style, testID?: string) => (
    <View
      style={{
        height: 18,
        justifyContent: "center",
        paddingX: 3,
        ...(classic ? { ...STATUS } : {}),
        ...style,
      }}
    >
      <Text testID={testID} numberOfLines={1} style={{ fontSize: FONT }}>
        {text}
      </Text>
    </View>
  );

  return (
    <View
      autoFocus={seven}
      style={{ flexGrow: 1, backgroundColor: C.base, color: C.text }}
      onKeyDown={(e) => {
        if (!seven || e.key !== "Escape" || menu === null) return;
        e.stopPropagation();
        setMenu(null);
      }}
    >
      {seven ? (
        <MenuBar
          menus={menus7}
          open={menu}
          setOpen={setMenu}
          onPlace={(name, x) =>
            setMenuX((p) => (p[name] === x ? p : { ...p, [name]: x }))
          }
        />
      ) : null}
      {/* The menu bar. */}
      <View
        hidden={seven}
        style={{ flexDirection: "row", height: 19, alignItems: "center" }}
      >
        {(seven ? [] : MENUS)
          .filter((m) => m.name !== "New Task")
          .map((m) => (
            <View
              key={m.name}
              testID={`tm-menu-${m.name.replace("&", "")}`}
              style={{
                paddingX: 6,
                height: 18,
                justifyContent: "center",
                // The sunken edge takes a pixel of padding, so the names don't move.
                ...(menu === m.name
                  ? classic
                    ? { ...STATUS, paddingX: 5 }
                    : { backgroundColor: C.surface1, borderRadius: 4 }
                  : {}),
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                setMenu(menu === m.name ? null : m.name);
              }}
              onMouseEnter={() =>
                menu !== null && menu !== "New Task" && setMenu(m.name)
              }
              onLayout={(r) =>
                setMenuX((x) =>
                  x[m.name] === r.x ? x : { ...x, [m.name]: r.x },
                )
              }
            >
              <Mnemonic label={m.name} />
            </View>
          ))}
      </View>
      {/* The tab control: the page's raised frame, the tabs over its top edge. */}
      <View
        style={{
          flexGrow: 1,
          ...(seven
            ? { marginX: 5, marginTop: 6, marginBottom: 6 }
            : { marginX: 6, marginTop: 4, marginBottom: 5 }),
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: TAB_H,
            bottom: 0,
            padding: 10,
            backgroundColor: seven ? 0xffffff : C.base,
            ...(classic
              ? { ...RAISED }
              : seven
                ? { borderWidth: 1, borderColor: 0x898c95 }
                : { borderRadius: 6, borderWidth: 1, borderColor: C.surface2 }),
          }}
        >
          <Ground.Provider value={seven ? 0xffffff : 0xc0c0c0}>
            {page}
          </Ground.Provider>
        </View>
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            height: TAB_H,
            paddingX: 2,
            flexDirection: "row",
          }}
        >
          {TABS.map((t) => (
            <TabButton
              key={t}
              label={t}
              selected={t === tab}
              onClick={() => setTab(t)}
              onPlace={(x, w) =>
                setTabX((p) =>
                  p[t] && p[t][0] === x && p[t][1] === w
                    ? p
                    : { ...p, [t]: [x, w] },
                )
              }
            />
          ))}
        </View>
        {tabX[tab] ? (
          <TabFace
            label={tab}
            selected
            style={{
              left: tabX[tab][0] - 2,
              top: 0,
              width: tabX[tab][1] + 4,
              height: TAB_H + (seven ? 1 : 2),
            }}
          />
        ) : null}
      </View>
      {/* The status bar. */}
      {seven ? (
        <StatusBar
          parts={[
            {
              text: `Processes: ${d.wins.length + 2}`,
              width: 105,
              testID: "tm-status-procs",
            },
            {
              text: `CPU Usage: ${Math.round(d.cpuNow)}%`,
              width: 131,
              testID: "tm-status-cpu",
            },
            {
              text: `Heap: ${g.heap ? Math.round((g.inUse / g.heap) * 100) : 0}%`,
              testID: "tm-status-heap",
            },
          ]}
        />
      ) : null}
      <View
        hidden={seven}
        style={{ flexDirection: "row", gap: 2, paddingX: 2, paddingBottom: 2 }}
      >
        {status(
          `Processes: ${d.wins.length + 2}`,
          { width: 98 },
          "tm-status-procs",
        )}
        {status(
          `CPU Usage: ${Math.round(d.cpuNow)}%`,
          { width: 120 },
          "tm-status-cpu",
        )}
        {status(
          `Heap: ${MB(g.inUse)}M / ${MB(g.heap)}M`,
          { flexGrow: 1 },
          "tm-status-heap",
        )}
      </View>
      {seven && open7 !== undefined ? (
        <MenuPopup
          menu={open7}
          x={menuX[open7.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : seven && menu === "New Task" ? (
        // (Beside the button it's of, as high as it needs.)
        <MenuPopup
          menu={{ name: "New Task", items: newTaskItems }}
          x={width - 90}
          y={Math.max(0, height - 60)}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : open && !seven ? (
        <>
          {/* A press anywhere else closes the menu. */}
          <View
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
            }}
            onMouseDown={() => setMenu(null)}
          />
          <Dropdown
            items={open.items}
            at={
              open.name === "New Task"
                ? { right: 18, bottom: 62 }
                : { left: menuX[open.name] ?? 0, top: 19 }
            }
            close={() => setMenu(null)}
          />
        </>
      ) : null}
    </View>
  );
}
