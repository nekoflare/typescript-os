// Memory, the garbage collector and the renderer, sampled every second. In the aero
// look its graphs are those of Windows 7's Task Manager.
import { gc, gcStats, machineInfo } from "jsos:intrinsics";
import { useEffect, useState } from "react";
import { Text, View } from "@/react-fb";
import { performance } from "@/globals";
import { idleTime } from "@/input";
import { Ground, SEVEN_TEXT, useSeven } from "@/shell/aero/controls";
import { StatusBar } from "@/shell/aero/controls-pages";
import { Group, PushButton } from "./paint/widgets";
import { BLUE_7, Graph, GREEN } from "./taskmgr";
import type { AppProps } from "@/shell/app-list";
import { formatDuration } from "@/shell/clock";
import { renderStats } from "@/shell/stats";
import { useClassic, useTheme, useColors } from "@/shell/theme";
import { Button, Heading, Row, bytes } from "@/shell/ui";

const SAMPLES = 40;
/** How many the aero look's graphs keep: as wide as they get. */
const SAMPLES_7 = 1000;

/** Bars, newest on the right, scaled to the largest. */
function Chart({
  values,
  color,
  height,
  scale,
}: {
  values: number[];
  color: number;
  height: number;
  scale?: number;
}) {
  const C = useColors();
  const max = scale ?? Math.max(1, ...values);
  const classic = useClassic();
  const pad = SAMPLES - values.length;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "end",
        gap: 2,
        height,
        backgroundColor: C.crust,
        padding: 4,
        ...(classic ? { bevel: "sunken" as const } : { borderRadius: 6 }),
      }}
    >
      {Array.from({ length: SAMPLES }, (_, i) => {
        const v = i < pad ? 0 : values[i - pad];
        return (
          <View
            key={i}
            style={{
              width: 7,
              height: `${(v / max) * 100}%`,
              minHeight: 1,
              backgroundColor: i < pad ? C.surface0 : color,
              borderRadius: 2,
            }}
          />
        );
      })}
    </View>
  );
}

/** Two columns of facts under a graph. */
function Facts({ facts }: { facts: [string, string][] }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 24 }}>
      {facts.map(([k, v]) => (
        <View key={k} style={{ flexDirection: "row", width: 198, height: 17 }}>
          <Text numberOfLines={1} style={{ ...SEVEN_TEXT, flexGrow: 1 }}>
            {k}
          </Text>
          <Text numberOfLines={1} style={SEVEN_TEXT}>
            {v}
          </Text>
        </View>
      ))}
    </View>
  );
}

function Monitor7({
  busy,
  heap,
  count,
}: {
  busy: number[];
  heap: number[];
  /** How many samples there were: the graphs' grid moves with them. */
  count: number;
}) {
  const g = gcStats();
  const m = machineInfo();
  const times = renderStats.times;
  const avg = times.length
    ? times.reduce((a, b) => a + b, 0) / times.length
    : 0;
  const load = busy.length === 0 ? 0 : Math.round(busy[busy.length - 1]);
  const graph = { flexGrow: 1, flexBasis: 0, minHeight: 60, paddingX: 8 };
  return (
    <Ground.Provider value={0xffffff}>
      <View style={{ flexGrow: 1, backgroundColor: 0xffffff, ...SEVEN_TEXT }}>
        <View style={{ flexGrow: 1, padding: 11, gap: 8 }}>
          <Group label="CPU Usage History" style={graph}>
            <Graph values={busy} count={count} max={100} color={GREEN} />
          </Group>
          <Group label="Heap Usage History" style={graph}>
            <Graph
              values={heap}
              count={count}
              max={Math.max(1, g.heap, ...heap)}
              color={BLUE_7}
            />
            <View style={{ height: 6 }} />
            <Facts
              facts={[
                ["In use", bytes(g.inUse)],
                ["Heap", bytes(g.heap)],
                ["Collections", String(g.collections)],
                ["Live after the last", bytes(g.live)],
              ]}
            />
          </Group>
          <Group label="Frame Time History" style={graph}>
            <Graph
              values={times}
              count={renderStats.frames}
              max={Math.max(16, ...times)}
              color={0xffff00}
            />
            <View style={{ height: 6 }} />
            <Facts
              facts={[
                ["Frames", String(renderStats.frames)],
                ["On average", `${Math.round(avg * 10) / 10} ms`],
                [
                  "Last repainted",
                  `${Math.round(renderStats.repainted * 1000) / 10}% of the screen`,
                ],
              ]}
            />
          </Group>
          <View style={{ flexDirection: "row", justifyContent: "end" }}>
            <PushButton
              label="Collect garbage"
              width={110}
              onClick={() => gc()}
              testID="monitor-gc"
            />
          </View>
        </View>
        <StatusBar
          parts={[
            { text: `CPU Usage: ${load}%`, width: 131 },
            { text: `Memory: ${bytes(m.memory)}`, width: 131 },
            { text: `Up Time: ${formatDuration(performance.now())}` },
          ]}
          grip
        />
      </View>
    </Ground.Provider>
  );
}

export function Monitor(_props: AppProps) {
  const C = useColors();
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  const seven = useSeven();
  // Bars on a black well: bright ones in the classic look.
  const bars = classic
    ? { cpu: 0x00ff00, heap: 0x00ffff, frame: 0xffff00 }
    : { cpu: C.green, heap: theme.accent, frame: C.peach };
  const [heap, setHeap] = useState<number[]>([]);
  const [busy, setBusy] = useState<number[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    // CPU load: the share of each second the CPU wasn't halted in the event loop.
    let last = { at: performance.now(), idle: idleTime() };
    const sample = () => {
      const now = { at: performance.now(), idle: idleTime() };
      const span = now.at - last.at;
      // Computed here: React runs the updater later, after `last` has moved on.
      const load = Math.max(
        0,
        Math.min(100, 100 - ((now.idle - last.idle) / span) * 100),
      );
      if (span > 0) setBusy((b) => [...b.slice(1 - SAMPLES_7), load]);
      last = now;
      setHeap((h) => [...h.slice(1 - SAMPLES_7), gcStats().inUse]);
      setTick((t) => t + 1);
    };
    sample();
    const t = setInterval(sample, 1000);
    return () => clearInterval(t);
  }, []);
  if (seven) return <Monitor7 busy={busy} heap={heap} count={tick} />;
  const g = gcStats();
  const m = machineInfo();
  const times = renderStats.times;
  const avg = times.length
    ? times.reduce((a, b) => a + b, 0) / times.length
    : 0;
  return (
    <View style={{ flexGrow: 1, padding: 14, gap: 6 }}>
      <Heading>Machine</Heading>
      <Row label="CPU">{m.cpu}</Row>
      <Row label="Memory">{`${bytes(m.memory)} usable`}</Row>
      <Row label="Uptime">{formatDuration(performance.now())}</Row>
      <Row label="CPU load">
        {busy.length
          ? `${Math.round(busy[busy.length - 1])}% busy, halted the rest (waiting for interrupts)`
          : "measuring..."}
      </Row>
      <Chart
        values={busy.slice(-SAMPLES)}
        color={bars.cpu}
        height={46}
        scale={100}
      />
      <View style={{ height: 4 }} />
      <Heading>Garbage collector</Heading>
      <Row label="In use">{`${bytes(g.inUse)} of a ${bytes(g.heap)} heap`}</Row>
      <Row label="Collections">{`${g.collections} (live after the last: ${bytes(g.live)})`}</Row>
      <Chart values={heap.slice(-SAMPLES)} color={bars.heap} height={54} />
      <View style={{ height: 4 }} />
      <Heading>Renderer</Heading>
      <Row label="Frames">{`${renderStats.frames}, last repainted ${Math.round(renderStats.repainted * 1000) / 10}% of the screen`}</Row>
      <Row label="Frame time">{`${Math.round(avg * 10) / 10} ms on average`}</Row>
      <Chart values={times.slice(-SAMPLES)} color={bars.frame} height={46} />
      <View style={{ flexDirection: "row", justifyContent: "end" }}>
        <Button testID="monitor-gc" onClick={() => gc()} color={C.surface1}>
          Collect garbage
        </Button>
      </View>
    </View>
  );
}
