// Packages in the aero look: Windows 7's Programs and Features, with the npm
// packages for programs. The pane on the left chooses which are listed, the
// headers sort them, and the details at the bottom are the selected one's, or
// all of theirs. (The app has an agent of its own, and glass is the desktop's
// to draw, so there's no address bar.)
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import { SEVEN_TEXT, SevenHeader, rowStyle } from "@/shell/aero/controls";
import { DetailsPane } from "@/shell/aero/controls-explorer";
import { PagePane, PageText, PageTitle } from "@/shell/aero/controls-pages";
import { AppIcon } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { ScrollBar } from "./paint/widgets";

const PKGS = __JSOS_PACKAGES__;
type Which = "kernel" | "build" | "licenses";
type Row = {
  key: string;
  cells: string[];
  /** What a column sorts by, where that isn't its text. */
  by: (string | number)[];
};
type Column = { title: string; width: number; right?: boolean };

const ROW_H = 19;
const HEAD_H = 24;

/** A list of Windows 7's: columns that sort, rows with an icon, the keys that move in it. */
function List({
  columns,
  rows,
  selected,
  onSelect,
  testID,
}: {
  columns: Column[];
  rows: Row[];
  selected: string | null;
  onSelect: (key: string | null) => void;
  testID: string;
}): ReactNode {
  const [h, setH] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [hover, setHover] = useState<string | null>(null);
  const [sort, setSort] = useState({ column: 0, down: false });
  const sorted = [...rows].sort((a, b) => {
    const x = a.by[sort.column];
    const y = b.by[sort.column];
    const d = x < y ? -1 : x > y ? 1 : a.key < b.key ? -1 : 1;
    return sort.down ? -d : d;
  });
  const fits = Math.max(1, Math.floor((h - HEAD_H) / ROW_H));
  const most = Math.max(0, sorted.length - fits);
  const at = Math.min(scroll, most);
  const sel = sorted.findIndex((r) => r.key === selected);
  const pick = (i: number): void => {
    if (sorted.length === 0) return;
    const j = Math.max(0, Math.min(sorted.length - 1, i));
    onSelect(sorted[j].key);
    if (j < at) setScroll(j);
    else if (j >= at + fits) setScroll(j - fits + 1);
  };
  const onKeyDown = (e: KeyEvent): void => {
    if (e.key === "ArrowDown") pick(sel + 1);
    else if (e.key === "ArrowUp") pick(sel - 1);
    else if (e.key === "Home") pick(0);
    else if (e.key === "End") pick(sorted.length - 1);
    else if (e.key === "PageDown") pick(sel + fits - 1);
    else if (e.key === "PageUp") pick(sel - fits + 1);
    else return;
    e.stopPropagation();
  };
  const cell = (c: Column, i: number): Style => ({
    ...(i === columns.length - 1
      ? { flexGrow: 1, flexShrink: 1 }
      : { width: c.width, flexShrink: 0 }),
    paddingX: 6,
  });
  return (
    <View
      testID={testID}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        flexDirection: "row",
        backgroundColor: 0xfcfcfc,
      }}
      onLayout={(r) => r.h !== h && setH(r.h)}
      onKeyDown={onKeyDown}
      onMouseDown={() => onSelect(null)}
      onWheel={(e) =>
        setScroll(Math.max(0, Math.min(most, at + (e.deltaY > 0 ? 3 : -3))))
      }
    >
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <View style={{ flexDirection: "row", height: HEAD_H, flexShrink: 0 }}>
          {columns.map((c, i) => (
            <SevenHeader
              key={c.title}
              arrow={
                sort.column === i ? (sort.down ? "down" : "up") : undefined
              }
              style={{
                ...cell(c, i),
                height: HEAD_H,
                alignItems: c.right ? "end" : "start",
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                setSort({ column: i, down: sort.column === i && !sort.down });
              }}
              testID={`${testID}-by-${i}`}
            >
              <Text numberOfLines={1} style={SEVEN_TEXT}>
                {c.title}
              </Text>
            </SevenHeader>
          ))}
        </View>
        {sorted.slice(at, at + fits).map((r) => (
          <View
            key={r.key}
            testID={`pkg-${r.key}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              height: ROW_H,
              flexShrink: 0,
              ...rowStyle({ on: r.key === selected, hover: r.key === hover }),
            }}
            onMouseEnter={() => setHover(r.key)}
            onMouseLeave={() => setHover((k) => (k === r.key ? null : k))}
            onMouseDown={(e) => {
              e.stopPropagation();
              onSelect(r.key);
            }}
          >
            {columns.map((c, i) => (
              <View
                key={c.title}
                style={{
                  ...cell(c, i),
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: c.right ? "end" : "start",
                  gap: 3,
                }}
              >
                {i === 0 ? <AppIcon icon="package" size={16} /> : null}
                <Text
                  numberOfLines={1}
                  style={{ ...SEVEN_TEXT, flexShrink: 1 }}
                >
                  {r.cells[i]}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
      {most > 0 ? (
        <ScrollBar
          vertical
          length={h}
          view={fits * ROW_H}
          content={sorted.length * ROW_H}
          pos={at * ROW_H}
          line={ROW_H}
          onScroll={(p) => setScroll(Math.round(p / ROW_H))}
          testID={`${testID}-scroll`}
        />
      ) : null}
    </View>
  );
}

const NAME = { title: "Name", width: 190 };
const PUBLISHER = { title: "Publisher", width: 150 };
const VERSION = { title: "Version", width: 70 };
const LICENSE = { title: "License", width: 80 };

export function Programs({
  role,
  size,
}: {
  /** What a package is there for, and a number of bytes, as Packages says them. */
  role: (name: string) => string;
  size: (bytes: number) => string;
}): ReactNode {
  const wm = useWM();
  const [which, setWhich] = useState<Which>("kernel");
  const [sel, setSel] = useState<string | null>(null);
  const show = (w: Which) => (): void => {
    setWhich(w);
    setSel(null);
  };
  const all = [...PKGS.bundled, ...PKGS.build];
  const chosen =
    which === "licenses"
      ? undefined
      : (which === "kernel" ? PKGS.bundled : PKGS.build).find(
          (p) => p.name === sel,
        );
  const licenses = [...new Set(all.map((p) => p.license))];
  const under = (l: string): string[] =>
    all.filter((p) => p.license === l).map((p) => p.name);
  const total = PKGS.bundled.reduce((sum, p) => sum + p.bytes, 0);
  const says = {
    kernel: {
      title: "Packages in the kernel",
      // (The web's build has no list of them.)
      text:
        PKGS.totalBytes === 0
          ? "This build of TypeScriptOS doesn't list its packages."
          : `They're compiled into it, unmodified: ${size(total)} of its ${size(PKGS.totalBytes)}.`,
    },
    build: {
      title: "Packages that build the kernel",
      text:
        PKGS.totalBytes === 0
          ? "This build of TypeScriptOS doesn't list its packages."
          : "None of them is in it.",
    },
    licenses: {
      title: "What the packages are licensed under",
      text:
        PKGS.totalBytes === 0
          ? "This build of TypeScriptOS doesn't list its packages."
          : "Every one is free software. Their notices are kept.",
    },
  }[which];
  const text = (a: string): string => a.toLowerCase();
  return (
    <View
      testID="packages"
      style={{ flexGrow: 1, flexDirection: "row", ...SEVEN_TEXT }}
    >
      <PagePane
        home={{
          label: "Control Panel Home",
          go: () => wm.open("settings"),
          testID: "pkg-home",
        }}
        links={[
          {
            label: "Packages in the kernel",
            go: show("kernel"),
            on: which === "kernel",
            testID: "pkg-tab-kernel",
          },
          {
            label: "Packages that build it",
            go: show("build"),
            on: which === "build",
            testID: "pkg-tab-build",
          },
          {
            label: "Licenses",
            go: show("licenses"),
            on: which === "licenses",
            testID: "pkg-tab-licenses",
          },
        ]}
      />
      <View style={{ flexGrow: 1, flexShrink: 1, backgroundColor: 0xffffff }}>
        <View
          style={{
            height: 90,
            flexShrink: 0,
            paddingLeft: 33,
            paddingTop: 20,
            gap: 12,
          }}
        >
          <PageTitle>{says.title}</PageTitle>
          <PageText lines={1}>{says.text}</PageText>
        </View>
        <View style={{ height: 1, flexShrink: 0, backgroundColor: 0xa0b2be }} />
        {which === "kernel" ? (
          <List
            key="kernel"
            testID="pkg-kernel-list"
            columns={[
              NAME,
              PUBLISHER,
              { title: "Size", width: 70, right: true },
              VERSION,
              LICENSE,
            ]}
            rows={PKGS.bundled.map((p) => ({
              key: p.name,
              cells: [p.name, p.author, size(p.bytes), p.version, p.license],
              by: [
                text(p.name),
                text(p.author),
                p.bytes,
                p.version,
                text(p.license),
              ],
            }))}
            selected={sel}
            onSelect={setSel}
          />
        ) : which === "build" ? (
          <List
            key="build"
            testID="pkg-build-list"
            columns={[NAME, PUBLISHER, VERSION, LICENSE]}
            rows={PKGS.build.map((p) => ({
              key: p.name,
              cells: [p.name, p.author, p.version, p.license],
              by: [text(p.name), text(p.author), p.version, text(p.license)],
            }))}
            selected={sel}
            onSelect={setSel}
          />
        ) : (
          <List
            key="licenses"
            testID="pkg-license-list"
            columns={[
              { title: "License", width: 190 },
              { title: "Packages", width: 80, right: true },
              { title: "Which", width: 200 },
            ]}
            rows={licenses.map((l) => ({
              key: l,
              cells: [l, String(under(l).length), under(l).join(", ")],
              by: [text(l), under(l).length, text(under(l).join())],
            }))}
            selected={sel}
            onSelect={setSel}
          />
        )}
        <DetailsPane
          icon="package"
          title={
            chosen !== undefined
              ? chosen.name
              : which === "licenses"
                ? (sel ?? "Licenses")
                : "Packages"
          }
          kind={
            chosen !== undefined
              ? chosen.description
              : which === "licenses"
                ? sel === null
                  ? `${licenses.length} licenses`
                  : `${under(sel).length} packages`
                : `${(which === "kernel" ? PKGS.bundled : PKGS.build).length} packages`
          }
          facts={chosen === undefined ? [] : [["Used for:", role(chosen.name)]]}
          testID="pkg-details"
        />
      </View>
    </View>
  );
}
