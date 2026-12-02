// Memory, the garbage collector and the renderer, sampled every second.
import { gc, gcStats, machineInfo } from "jsos:intrinsics";
import { useEffect, useState } from "react";
import { Text, View } from "@/react-fb";
import { performance } from "@/globals";
import { idleTime } from "@/input";
import type { AppProps } from "@/shell/apps";
import { formatDuration } from "@/shell/clock";
import { renderStats } from "@/shell/stats";
import { useClassic, useTheme, useColors } from "@/shell/theme";
import { Button, Heading, Row, bytes } from "@/shell/ui";

const SAMPLES = 40;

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

export function Monitor(_props: AppProps) {
  const C = useColors();
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  // Bars on a black well: bright ones in the classic look.
  const bars = classic
    ? { cpu: 0x00ff00, heap: 0x00ffff, frame: 0xffff00 }
    : { cpu: C.green, heap: theme.accent, frame: C.peach };
  const [heap, setHeap] = useState<number[]>([]);
  const [busy, setBusy] = useState<number[]>([]);
  const [, setTick] = useState(0);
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
      if (span > 0) setBusy((b) => [...b.slice(-(SAMPLES - 1)), load]);
      last = now;
      setHeap((h) => [...h.slice(-(SAMPLES - 1)), gcStats().inUse]);
      setTick((t) => t + 1);
    };
    sample();
    const t = setInterval(sample, 1000);
    return () => clearInterval(t);
  }, []);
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
      <Chart values={busy} color={bars.cpu} height={46} scale={100} />
      <View style={{ height: 4 }} />
      <Heading>Garbage collector</Heading>
      <Row label="In use">{`${bytes(g.inUse)} of a ${bytes(g.heap)} heap`}</Row>
      <Row label="Collections">{`${g.collections} (live after the last: ${bytes(g.live)})`}</Row>
      <Chart values={heap} color={bars.heap} height={54} />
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
