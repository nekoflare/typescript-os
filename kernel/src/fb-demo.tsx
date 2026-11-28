// A React app on the framebuffer (./react-fb): panels laid out with flexbox,
// wrapped text with colored spans, and a scripted task list that changes once
// per (virtual) second. Each commit prints how much of the screen it had to
// repaint.
import { print } from "jsos:intrinsics";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { GLYPH_HEIGHT, GLYPH_WIDTH, screen } from "./fb";
import { runEventLoop, setTimeout, clearTimeout } from "./globals";
import { Text, View, render } from "./react-fb";

const BG = 0x1e1e2e;
const PANEL = 0x313244;
const BORDER = 0x89b4fa;
const FG = 0xcdd6f4;
const DIM = 0x7f849c;
const BAR = 0xa6e3a1;
const PALETTE = [0xf38ba8, 0xfab387, 0xf9e2af, 0xa6e3a1, 0x94e2d5, 0x89b4fa, 0xcba6f7, 0xf5c2e7];

type Task = { pid: number; name: string; cpu: number };

// One change per second; the list is sorted busiest first, so rows move.
const SCRIPT: ((tasks: Task[]) => Task[])[] = [
  (ts) => [...ts, { pid: 3, name: "react", cpu: 5 }],
  (ts) => ts.map((t) => (t.name === "react" ? { ...t, cpu: 60 } : t)),
  (ts) => ts.filter((t) => t.pid !== 2),
  (ts) => [...ts, { pid: 4, name: "gc", cpu: 25 }],
  (ts) => ts,
];

function Panel({ title, grow, width, children }: { title: string; grow?: number; width?: number; children?: ReactNode }) {
  return (
    <View style={{ backgroundColor: PANEL, borderWidth: 2, borderColor: BORDER, padding: 10, gap: 6, flexGrow: grow, width }}>
      <Text style={{ color: BORDER }}>{title}</Text>
      {children}
    </View>
  );
}

function TaskRow({ task }: { task: Task }) {
  return (
    <View style={{ flexDirection: "row", gap: 16, alignItems: "center" }}>
      <Text style={{ width: 8 * GLYPH_WIDTH }}>{task.name}</Text>
      <Text style={{ width: 8 * GLYPH_WIDTH, color: DIM }}>pid {task.pid}</Text>
      <View style={{ flexGrow: 1, height: 10, backgroundColor: BG, flexDirection: "row" }}>
        <View style={{ width: task.cpu * 4, backgroundColor: BAR }} />
      </View>
      <Text style={{ width: 4 * GLYPH_WIDTH }}>{String(task.cpu).padStart(3)}%</Text>
    </View>
  );
}

function App({ width, height }: { width: number; height: number }) {
  const [step, setStep] = useState(0);
  const [tasks, setTasks] = useState<Task[]>([
    { pid: 1, name: "init", cpu: 10 },
    { pid: 2, name: "serial", cpu: 30 },
  ]);

  useEffect(() => {
    if (step >= SCRIPT.length) return;
    const id = setTimeout(() => {
      setTasks((ts) => SCRIPT[step](ts).sort((a, b) => b.cpu - a.cpu));
      setStep(step + 1);
    }, 1000);
    return () => clearTimeout(id);
  }, [step]);

  return (
    <View style={{ flexGrow: 1, padding: 24, gap: 16 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", backgroundColor: PANEL, paddingX: 12, paddingY: 8 }}>
        <Text>
          JSOS <Text style={{ color: DIM }}>a kernel in TypeScript, compiled ahead of time</Text>
        </Text>
        <Text style={{ color: DIM }}>uptime {step}s</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 16, flexGrow: 1 }}>
        <View style={{ width: 400, gap: 16 }}>
          <Panel title="about">
            <Text>
              screen <Text style={{ color: DIM }}>{`${width} x ${height}, ${width / GLYPH_WIDTH} x ${height / GLYPH_HEIGHT} cells`}</Text>
            </Text>
            <Text>
              font <Text style={{ color: DIM }}>Spleen 8x16</Text>
            </Text>
            <Text>
              ui <Text style={{ color: DIM }}>React 19 + react-reconciler, laid out and painted by src/react-fb.ts</Text>
            </Text>
          </Panel>
          <Panel title="text" grow={1}>
            <Text>
              Text wraps at spaces to the width of its box. Spans can have{" "}
              <Text style={{ color: PALETTE[0] }}>their</Text> <Text style={{ color: PALETTE[2] }}>own</Text>{" "}
              <Text style={{ color: PALETTE[5] }}>colors</Text> and{" "}
              <Text style={{ color: BG, backgroundColor: PALETTE[3] }}> backgrounds </Text>; Latin-1 and box drawing are
              in the font: ünï çødé ┌─┬─┐ ░▒▓█
            </Text>
          </Panel>
        </View>
        <Panel title={`tasks (${tasks.length})`} grow={1}>
          {tasks.map((t) => (
            <TaskRow key={t.pid} task={t} />
          ))}
        </Panel>
      </View>
      <View style={{ flexDirection: "row", height: 32 }}>
        {PALETTE.map((c) => (
          <View key={c} style={{ flexGrow: 1, backgroundColor: c }} />
        ))}
      </View>
    </View>
  );
}

export function fbDemo(): void {
  print("--- React on the framebuffer ---");
  const s = screen();
  if (s === null) {
    print("no framebuffer");
    return;
  }
  print(`framebuffer: ${s.width}x${s.height}`);
  const area = s.width * s.height;
  render(<App width={s.width} height={s.height} />, {
    background: BG,
    onCommit: ({ commit, rects, pixels }) =>
      print(`commit ${commit}: repainted ${rects} rects, ${Math.round((pixels / area) * 1000) / 10}% of the screen`),
  });
  runEventLoop();
}
