// Every npm package in TypeScriptOS, as a property sheet of Windows 95's, in its
// chrome but in the aero look, where it's Windows 7's Programs and Features
// (./programs.tsx). General is a drive's General page: the kernel's
// JavaScript as its capacity, the packages' share as used space (blue) and
// TypeScriptOS's own as free space (magenta), in the tilted 3D pie. Kernel
// and Build list the packages compiled into it (with how much of it they
// are) and the ones that build it; Licenses, what they're under. The build
// puts the list in (__JSOS_PACKAGES__, from esbuild's metafile and
// package-lock.json).
import { rowStyle, useControlColors, useSeven } from "@/shell/aero/controls";
import { AppIcon } from "@/shell/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { useWM } from "@/shell/wm";
import { Programs } from "./programs";
import {
  BLACK,
  Etched,
  FACE,
  FONT,
  Group,
  NAVY,
  Pixels,
  PushButton,
  ScrollBar,
  TabControl,
  WHITE,
} from "./paint/widgets";

/** What TypeScriptOS uses each one for. */
const ROLE: Record<string, string> = {
  react: "Every window, the taskbar: all of this desktop",
  "react-reconciler": "The renderer: react-fb (this screen)",
  scheduler: "React's scheduler: decides when renders run",
  typescript: "tsc: the kernel's TypeScript to JavaScript",
  esbuild: "Bundles the kernel and these packages into one file",
  "@types/react": "Types for tsc",
  "@types/react-reconciler": "Types for tsc",
  csstype: "Types for tsc (through @types/react)",
};

// ---------------------------------------------------------------- numbers

/** 1234567 -> "1,234,567", as Windows sets byte counts. */
function grouped(n: number): string {
  const d = String(Math.round(n));
  let out = "";
  for (let i = 0; i < d.length; i++) {
    if (i > 0 && (d.length - i) % 3 === 0) out += ",";
    out += d[i];
  }
  return out;
}

/** "549KB", "1.22MB", "117MB": three figures, as Windows 95's StrFormatByteSize. */
function short(n: number): string {
  if (n < 1024) return `${n} bytes`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const s =
    v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.round(v));
  return s + units[u];
}

// ---------------------------------------------------------------- the pie

const USED = 0x0000ff;
const USED_SIDE = 0x000080;
const FREE = 0xff00ff;
const FREE_SIDE = 0x800080;
const FILL = [0, USED, FREE, USED_SIDE, FREE_SIDE];

/**
 * Windows 95's disk pie: an ellipse rx by ry tilted back, standing `depth`
 * pixels thick. The used slice runs counterclockwise from 3 o'clock; the
 * front of the rim shows each slice's side in its darker color. Every edge,
 * the slices' too, is a black line a pixel wide; nothing is antialiased.
 */
function pie(fraction: number, rx: number, ry: number, depth: number): Surface {
  const w = 2 * rx + 1;
  const h = 2 * ry + depth + 1;
  const end = Math.max(0, Math.min(1, fraction)) * 2 * Math.PI;
  // Which part each pixel is: 0 none, 1 top used, 2 top free, 3 side used, 4 side free.
  const part = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = (x - rx) / rx;
      const v = (y - ry) / ry;
      let t = -1;
      let side = 0;
      if (u * u + v * v <= 1) t = Math.atan2(-v, u);
      else if (y > ry && u * u <= 1) {
        const rim = Math.sqrt(1 - u * u);
        if (y <= ry + ry * rim + depth) {
          t = Math.atan2(-rim, u);
          side = 2;
        }
      }
      if (t === -1) continue;
      if (t < 0) t += 2 * Math.PI;
      part[y * w + x] = (t < end ? 1 : 2) + side;
    }
  const pixels = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = part[y * w + x];
      if (p === 0) continue;
      const at = (dx: number, dy: number) =>
        x + dx < 0 || x + dx >= w || y + dy < 0 || y + dy >= h
          ? 0
          : part[(y + dy) * w + x + dx];
      const right = at(1, 0);
      const below = at(0, 1);
      const edge =
        at(-1, 0) === 0 ||
        at(0, -1) === 0 ||
        right === 0 ||
        below === 0 ||
        right !== p ||
        below !== p;
      pixels[y * w + x] = (0xff000000 | (edge ? BLACK : FILL[p])) >>> 0;
    }
  return { pixels, width: w, height: h };
}

function Pie({
  fraction,
  rx,
  ry,
  depth,
  testID,
}: {
  fraction: number;
  rx: number;
  ry: number;
  depth: number;
  testID?: string;
}) {
  const img = useMemo(
    () => pie(fraction, rx, ry, depth),
    [fraction, rx, ry, depth],
  );
  return (
    <View testID={testID}>
      <Pixels img={img} />
    </View>
  );
}

/** A legend's color: a square of it in a black frame. */
const Swatch = ({ color }: { color: number }) => {
  const { BLACK } = useControlColors();
  return (
    <View
      style={{
        width: 14,
        height: 14,
        flexShrink: 0,
        backgroundColor: color,
        borderWidth: 1,
        borderColor: BLACK,
      }}
    />
  );
};

// ---------------------------------------------------------------- pieces

const Label = ({ children, style }: { children: string; style?: Style }) => {
  const { FONT } = useControlColors();
  return (
    <Text numberOfLines={1} style={{ fontSize: FONT, ...style }}>
      {children}
    </Text>
  );
};

const Icon = ({ size }: { size: number }) => (
  <AppIcon icon="package" size={size} />
);

/** A page's head: the big icon and a line or two, an etched line under them. */
function Head({ children }: { children: string }) {
  const { FONT } = useControlColors();
  return (
    <View style={{ gap: 10, flexShrink: 0 }}>
      <View
        style={{
          flexDirection: "row",
          gap: 14,
          alignItems: "center",
          minHeight: 32,
        }}
      >
        <Icon size={32} />
        <Text style={{ fontSize: FONT, flexShrink: 1 }}>{children}</Text>
      </View>
      <Etched />
    </View>
  );
}

/** A label and its value, in a page's two columns. */
function Field({
  label,
  children,
  width,
  lines,
}: {
  label: string;
  children: string;
  width?: number;
  lines?: number;
}) {
  const { FONT } = useControlColors();
  return (
    <View style={{ flexDirection: "row", minHeight: 16 }}>
      <View style={{ width: width ?? 76, flexShrink: 0 }}>
        <Label>{label}</Label>
      </View>
      <Text
        numberOfLines={lines ?? 1}
        style={{ fontSize: FONT, flexShrink: 1, flexGrow: 1 }}
      >
        {children}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------- the list view

type Column = { title: string; width: number; right?: boolean };
type ListRow = { key: string; cells: string[]; testID?: string };
const ROW_H = 17;
const HEAD_H = 17;

/**
 * Windows 95's list view in report mode: header buttons over a sunken white
 * well, a small icon by each first cell, and only that cell's label
 * highlighted when its row is selected. The arrows, Page Up/Down, Home and
 * End move the selection; the wheel and the scroll bar scroll.
 */
function ReportList({
  columns,
  rows,
  selected,
  onSelect,
  testID,
}: {
  columns: Column[];
  rows: ListRow[];
  selected: string | null;
  onSelect: (key: string) => void;
  testID?: string;
}) {
  const { WHITE, SUNKEN, FACE, RAISED, NAVY, BLACK } = useControlColors();
  const seven = useSeven();
  const [h, setH] = useState(0);
  const [scroll, setScroll] = useState(0);
  const inner = Math.max(0, h - 4);
  const fits = Math.max(1, Math.floor((inner - HEAD_H) / ROW_H));
  const maxScroll = Math.max(0, rows.length - fits);
  const at = Math.min(scroll, maxScroll);
  const sel = rows.findIndex((r) => r.key === selected);
  const bar = rows.length > fits;

  const pick = (i: number) => {
    if (rows.length === 0) return;
    const j = Math.max(0, Math.min(rows.length - 1, i));
    onSelect(rows[j].key);
    if (j < at) setScroll(j);
    else if (j >= at + fits) setScroll(j - fits + 1);
  };
  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    if (k === "ArrowDown") pick(sel + 1);
    else if (k === "ArrowUp") pick(sel - 1);
    else if (k === "Home") pick(0);
    else if (k === "End") pick(rows.length - 1);
    else if (k === "PageDown") pick(sel + fits - 1);
    else if (k === "PageUp") pick(sel - fits + 1);
    else return;
    e.stopPropagation();
  };
  const cell = (c: Column, i: number): Style => ({
    ...(i === columns.length - 1
      ? { flexGrow: 1, flexShrink: 1 }
      : { width: c.width, flexShrink: 0 }),
    flexDirection: "row",
    alignItems: "center",
    justifyContent: c.right ? "end" : "start",
    paddingX: 5,
  });

  return (
    <View
      testID={testID}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        backgroundColor: WHITE,
        ...SUNKEN,
        flexDirection: "row",
      }}
      onLayout={(r) => r.h !== h && setH(r.h)}
      onKeyDown={onKeyDown}
      onWheel={(e) =>
        setScroll(
          Math.max(0, Math.min(maxScroll, at + (e.deltaY > 0 ? 3 : -3))),
        )
      }
    >
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <View style={{ flexDirection: "row", height: HEAD_H, flexShrink: 0 }}>
          {columns.map((c, i) => (
            <View
              key={c.title}
              style={{ ...cell(c, i), backgroundColor: FACE, ...RAISED }}
            >
              <Label>{c.title}</Label>
            </View>
          ))}
        </View>
        {rows.slice(at, at + fits).map((r) => {
          const on = r.key === selected;
          return (
            <View
              key={r.key}
              testID={r.testID}
              style={{
                flexDirection: "row",
                height: ROW_H,
                flexShrink: 0,
                ...(seven ? rowStyle({ on }) : {}),
              }}
              onMouseDown={() => onSelect(r.key)}
            >
              {columns.map((c, i) =>
                i === 0 ? (
                  <View
                    key={c.title}
                    style={{ ...cell(c, i), paddingX: 2, gap: 3 }}
                  >
                    <Icon size={16} />
                    <View
                      style={{
                        flexShrink: 1,
                        paddingX: 1,
                        ...(on ? { backgroundColor: NAVY } : {}),
                        ...(seven ? { backgroundColor: undefined } : {}),
                      }}
                    >
                      <Label style={{ color: on && !seven ? WHITE : BLACK }}>
                        {r.cells[0]}
                      </Label>
                    </View>
                  </View>
                ) : (
                  <View key={c.title} style={cell(c, i)}>
                    <Label>{r.cells[i] ?? ""}</Label>
                  </View>
                ),
              )}
            </View>
          );
        })}
      </View>
      {bar ? (
        <ScrollBar
          vertical
          length={inner}
          view={fits * ROW_H}
          content={rows.length * ROW_H}
          pos={at * ROW_H}
          line={ROW_H}
          onScroll={(p) => setScroll(Math.round(p / ROW_H))}
          testID={testID && `${testID}-scroll`}
        />
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------- the pages

const PKGS = __JSOS_PACKAGES__;
const NPM_BYTES = PKGS.bundled.reduce((sum, p) => sum + p.bytes, 0);
/** The rest of the kernel's JavaScript: its own TypeScript, and esbuild's glue. */
const OWN_BYTES = Math.max(0, PKGS.totalBytes - NPM_BYTES);

function GeneralPage() {
  const { WHITE, SUNKEN } = useControlColors();
  const legend = (color: number | null, label: string, n: number) => (
    <View style={{ flexDirection: "row", alignItems: "center", height: 18 }}>
      <View style={{ width: 22 }}>
        {color === null ? null : <Swatch color={color} />}
      </View>
      <Label style={{ width: 120 }}>{label}</Label>
      <View style={{ width: 130, alignItems: "end" }}>
        <Label>{`${grouped(n)} bytes`}</Label>
      </View>
      <View style={{ flexGrow: 1, alignItems: "end" }}>
        <Label>{short(n)}</Label>
      </View>
    </View>
  );
  return (
    <View
      style={{ flexGrow: 1, paddingX: 16, paddingTop: 14, paddingBottom: 10 }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
          height: 32,
        }}
      >
        <Icon size={32} />
        <Label style={{ width: 44 }}>Label:</Label>
        <View
          style={{
            flexGrow: 1,
            height: 21,
            backgroundColor: WHITE,
            ...SUNKEN,
            justifyContent: "center",
            paddingX: 3,
          }}
        >
          <Label>TYPESCRIPTOS</Label>
        </View>
      </View>
      <Etched style={{ marginY: 10 }} />
      <Field label="Type:" width={98}>
        JavaScript, compiled ahead of time
      </Field>
      <Field label="Packages:" width={98}>
        {`${PKGS.bundled.length + PKGS.build.length}: ${PKGS.bundled.length} in the kernel, ${PKGS.build.length} build it`}
      </Field>
      <Etched style={{ marginY: 10 }} />
      {legend(USED, "npm packages:", NPM_BYTES)}
      {legend(FREE, "TypeScriptOS's own:", OWN_BYTES)}
      <Etched style={{ marginY: 10 }} />
      {legend(null, "Kernel:", PKGS.totalBytes)}
      <View
        style={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
        }}
      >
        <Pie
          fraction={NPM_BYTES / PKGS.totalBytes}
          rx={60}
          ry={26}
          depth={11}
          testID="pkg-pie"
        />
        <Label>{`Kernel (${Math.round((NPM_BYTES / PKGS.totalBytes) * 100)}% npm)`}</Label>
      </View>
    </View>
  );
}

function KernelPage() {
  const [sel, setSel] = useState<string | null>(
    PKGS.bundled.length ? PKGS.bundled[0].name : null,
  );
  const p = PKGS.bundled.find((x) => x.name === sel) ?? null;
  const needed = p ? p.dependents.filter((d) => d !== "jsos-kernel") : [];
  const share = p ? p.bytes / PKGS.totalBytes : 0;
  return (
    <View
      style={{
        flexGrow: 1,
        paddingX: 16,
        paddingTop: 12,
        paddingBottom: 12,
        gap: 8,
      }}
    >
      <Head>{`${PKGS.bundled.length} packages are compiled into the kernel, unmodified: ${short(NPM_BYTES)} of its ${short(PKGS.totalBytes)}.`}</Head>
      <ReportList
        testID="pkg-kernel-list"
        columns={[
          { title: "Name", width: 150 },
          { title: "Version", width: 62 },
          { title: "License", width: 84 },
          { title: "Size", width: 60, right: true },
        ]}
        rows={PKGS.bundled.map((x) => ({
          key: x.name,
          testID: `pkg-${x.name}`,
          cells: [
            x.name,
            x.version,
            x.license,
            `${grouped(Math.ceil(x.bytes / 1024))}KB`,
          ],
        }))}
        selected={sel}
        onSelect={setSel}
      />
      <Group label="Package information" style={{ flexShrink: 0 }}>
        {p === null ? null : (
          <View style={{ flexDirection: "row", gap: 8, height: 82 }}>
            <View style={{ flexGrow: 1, flexShrink: 1, gap: 1 }}>
              <Field label="Description:" lines={2}>
                {p.description || "(none)"}
              </Field>
              <Field label="Used for:">
                {ROLE[p.name] ??
                  (needed.length
                    ? `What ${needed.join(", ")} need`
                    : "TypeScriptOS itself")}
              </Field>
              <Field label="Author:">{p.author || "(unknown)"}</Field>
              <Field label="Size:">{`${grouped(p.bytes)} bytes, ${p.files} file${p.files === 1 ? "" : "s"}`}</Field>
            </View>
            <View style={{ alignItems: "center", gap: 2, paddingTop: 4 }}>
              <Pie fraction={share} rx={26} ry={11} depth={6} />
              <Label>{`${(share * 100).toFixed(1)}%`}</Label>
            </View>
          </View>
        )}
      </Group>
    </View>
  );
}

function BuildPage() {
  const [sel, setSel] = useState<string | null>(
    PKGS.build.length ? PKGS.build[0].name : null,
  );
  const p = PKGS.build.find((x) => x.name === sel) ?? null;
  return (
    <View
      style={{
        flexGrow: 1,
        paddingX: 16,
        paddingTop: 12,
        paddingBottom: 12,
        gap: 8,
      }}
    >
      <Head>{`${PKGS.build.length} more packages build the kernel. None of them is in it.`}</Head>
      <ReportList
        testID="pkg-build-list"
        columns={[
          { title: "Name", width: 190 },
          { title: "Version", width: 70 },
          { title: "License", width: 80 },
        ]}
        rows={PKGS.build.map((x) => ({
          key: x.name,
          testID: `pkg-${x.name}`,
          cells: [x.name, x.version, x.license],
        }))}
        selected={sel}
        onSelect={setSel}
      />
      <Group label="Package information" style={{ flexShrink: 0 }}>
        {p === null ? null : (
          <View style={{ gap: 1, height: 66 }}>
            <Field label="Description:" lines={2}>
              {p.description || "(none)"}
            </Field>
            <Field label="Used for:">
              {ROLE[p.name] ?? `What ${p.dependents.join(", ")} need`}
            </Field>
            <Field label="Author:">{p.author || "(unknown)"}</Field>
          </View>
        )}
      </Group>
    </View>
  );
}

function LicensesPage() {
  const { FONT } = useControlColors();
  const all = [...PKGS.bundled, ...PKGS.build];
  const names = [...new Set(all.map((p) => p.license))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [sel, setSel] = useState<string | null>(names.length ? names[0] : null);
  const under = all.filter((p) => p.license === sel).map((p) => p.name);
  return (
    <View
      style={{
        flexGrow: 1,
        paddingX: 16,
        paddingTop: 12,
        paddingBottom: 12,
        gap: 8,
      }}
    >
      <Head>
        Every package is free software, under one of these licenses. Their
        notices are kept.
      </Head>
      <ReportList
        testID="pkg-license-list"
        columns={[
          { title: "License", width: 200 },
          { title: "Packages", width: 80, right: true },
        ]}
        rows={names.map((n) => ({
          key: n,
          cells: [n, String(all.filter((p) => p.license === n).length)],
        }))}
        selected={sel}
        onSelect={setSel}
      />
      <Group label="Packages under this license" style={{ flexShrink: 0 }}>
        <View style={{ height: 66 }}>
          <Text numberOfLines={4} style={{ fontSize: FONT }}>
            {under.join(", ")}
          </Text>
        </View>
      </Group>
    </View>
  );
}

// ---------------------------------------------------------------- the window

const W = 404;
const H = 447;
/** The page's in the aero look (as big as apps.tsx opens it). */
const W_7 = 784;
const H_7 = 490;
const TABS = ["General", "Kernel", "Build", "Licenses"];

/** What a package is there for. */
function roleOf(name: string): string {
  const p = [...PKGS.bundled, ...PKGS.build].find((x) => x.name === name);
  const by = (p?.dependents ?? []).filter((d) => d !== "jsos-kernel");
  return (
    ROLE[name] ??
    (by.length > 0 ? `What ${by.join(", ")} need` : "TypeScriptOS itself")
  );
}

export function Packages({ id }: AppProps) {
  const { FACE, BLACK, FAMILY, FONT } = useControlColors();
  const wm = useWM();
  const [tab, setTab] = useState("General");
  const seven = useSeven();
  const wasSeven = useRef(seven);
  useLayoutEffect(() => {
    if (!seven) wm.fit(id, W, H);
    else if (!wasSeven.current) wm.fit(id, W_7, H_7);
    wasSeven.current = seven;
  }, [seven]);
  if (seven) return <Programs role={roleOf} size={short} />;
  return (
    <View
      testID="packages"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
        padding: 6,
        paddingBottom: 8,
        gap: 7,
      }}
    >
      <TabControl
        tabs={TABS}
        selected={tab}
        onSelect={setTab}
        testID="pkg-tabs"
      >
        {tab === "General" ? (
          <GeneralPage />
        ) : tab === "Kernel" ? (
          <KernelPage />
        ) : tab === "Build" ? (
          <BuildPage />
        ) : (
          <LicensesPage />
        )}
      </TabControl>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="OK"
          isDefault
          onClick={() => wm.close(id)}
          testID="pkg-ok"
        />
        <PushButton
          label="Cancel"
          onClick={() => wm.close(id)}
          testID="pkg-cancel"
        />
        <PushButton label="&Apply" disabled />
      </View>
    </View>
  );
}
