// Shows off React 19 (react + react-reconciler, unmodified from npm) running
// in the kernel: function components, hooks, context, keyed lists, effects
// with timers and automatic batching. The same App
// is rendered twice: on the framebuffer by ./react-fb, and to the serial
// console by ./react-text (which is what test.expected checks). The two
// renderers have different host components, so App draws through the
// Frame/Line/Columns trio it gets from the UI context. The framebuffer also
// gets a panel of the fonts and scripts it can draw.
import { print } from "jsos:intrinsics";
import { createContext, useContext, useEffect, useMemo, useReducer, useState } from "react";
import type { ReactNode } from "react";
import { screen } from "./fb";
import { clearTimeout, performance, runEventLoop, setTimeout } from "./globals";
import { Text, View, render as renderFb } from "./react-fb";
import { render as renderText } from "./react-text";

type Task = { pid: number; name: string; cpu: number };
type Action = { type: "spawn"; name: string } | { type: "exit"; pid: number } | { type: "work" };

// Reducers must be pure (React may call them more than once).
function tasksReducer(tasks: Task[], action: Action): Task[] {
  switch (action.type) {
    case "spawn": {
      const pid = tasks.reduce((max, t) => (t.pid > max ? t.pid : max), 0) + 1;
      return [...tasks, { pid, name: action.name, cpu: 0 }];
    }
    case "exit":
      return tasks.filter((t) => t.pid !== action.pid);
    case "work":
      // Busy tasks float to the top: the keyed list gets reordered.
      return tasks.map((t, i) => ({ ...t, cpu: t.cpu + (i + 1) * 7 })).sort((a, b) => b.cpu - a.cpu);
  }
}

type FrameProps = { title: string; children?: ReactNode };
type LineProps = { children?: ReactNode };
type UI = {
  Frame: (props: FrameProps) => ReactNode;
  Line: (props: LineProps) => ReactNode;
  /** A line in a fixed-width font, so padded columns line up. */
  Columns: (props: LineProps) => ReactNode;
};

const BG = 0x1e1e2e;
const PANEL = 0x313244;
const BORDER = 0x89b4fa;

const fbUI: UI = {
  Frame: ({ title, children }) => (
    <View style={{ backgroundColor: PANEL, borderWidth: 2, borderColor: BORDER, borderRadius: 10, padding: 12, gap: 4 }}>
      <Text style={{ color: BORDER }}>{title.trim()}</Text>
      {children}
    </View>
  ),
  Line: ({ children }) => <Text>{children}</Text>,
  Columns: ({ children }) => <Text style={{ fontFamily: "monospace" }}>{children}</Text>,
};

const serialUI: UI = {
  Frame: ({ title, children }) => <box title={title}>{children}</box>,
  Line: ({ children }) => <row>{children}</row>,
  Columns: ({ children }) => <row>{children}</row>,
};

const UIContext = createContext(serialUI);
const Bullet = createContext("*");

function TaskRow({ task }: { task: Task }) {
  const { Columns } = useContext(UIContext);
  const bullet = useContext(Bullet);
  return (
    <Columns>
      {bullet} {task.name.padEnd(8)} pid {task.pid} cpu {task.cpu}
    </Columns>
  );
}

// How many (virtual) seconds the demo runs. Time is virtual until the kernel
// has a timer interrupt, so a timer that kept re-arming would never let the
// event loop (and the kernel) finish.
const SECONDS = 5;

function Uptime() {
  const { Line } = useContext(UIContext);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (seconds >= SECONDS) return;
    const id = setTimeout(() => setSeconds(seconds + 1), 1000);
    return () => clearTimeout(id);
  }, [seconds]);
  return <Line>uptime {seconds}s</Line>;
}

function App() {
  const { Frame, Line } = useContext(UIContext);
  const [tasks, dispatch] = useReducer(tasksReducer, [
    { pid: 1, name: "init", cpu: 0 },
    { pid: 2, name: "serial", cpu: 0 },
  ]);
  const [step, setStep] = useState(0);
  const total = useMemo(() => tasks.reduce((sum, t) => sum + t.cpu, 0), [tasks]);

  // One scripted change per (virtual) second. Each timer callback updates
  // state twice, but React batches them into one commit.
  useEffect(() => {
    const script: (() => void)[] = [
      () => dispatch({ type: "spawn", name: "react" }),
      () => dispatch({ type: "work" }),
      () => dispatch({ type: "exit", pid: 1 }),
      () => dispatch({ type: "spawn", name: "gc" }),
      () => {},
    ];
    if (step >= script.length) return;
    const id = setTimeout(() => {
      script[step]();
      setStep(step + 1);
    }, 1000);
    return () => clearTimeout(id);
  }, [step]);

  return (
    <Bullet.Provider value={step % 2 ? "o" : "*"}>
      <Frame title=" React 19 in the jsos kernel ">
        <Uptime />
        <Line>
          {tasks.length} tasks, {total} cpu, t={performance.now()}ms
        </Line>
        <Frame title=" tasks ">
          {tasks.map((t) => (
            <TaskRow key={t.pid} task={t} />
          ))}
        </Frame>
      </Frame>
    </Bullet.Provider>
  );
}

const MUTED = 0xa6adc8;
const ACCENT = 0xf9e2af;

/** One sample: what it shows, then the text. */
function Sample({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ width: 96 }}>
        <Text style={{ color: MUTED }}>{label}</Text>
      </View>
      {/* Fixed: flex items don't shrink, so text would not wrap to fit. */}
      <View style={{ width: 328 }}>{children}</View>
    </View>
  );
}

// Static, so it is drawn once: the panels next to it keep their width.
function Fonts() {
  const b = { fontWeight: "bold" } as const;
  const i = { fontStyle: "italic" } as const;
  return (
    <View style={{ width: 460, backgroundColor: PANEL, borderWidth: 2, borderColor: BORDER, borderRadius: 10, padding: 12, gap: 6 }}>
      <Text style={{ color: BORDER }}>fonts and scripts</Text>
      {(["sans-serif", "serif", "monospace"] as const).map((family) => (
        <Sample key={family} label={family}>
          <Text style={{ fontFamily: family }}>
            regular, <Text style={b}>bold</Text>, <Text style={i}>italic</Text>,{" "}
            <Text style={{ ...b, ...i, color: ACCENT }}>bold italic</Text>
          </Text>
        </Sample>
      ))}
      <Sample label="sizes">
        <View style={{ flexDirection: "row", gap: 8, alignItems: "end" }}>
          {[12, 16, 20, 28].map((size) => (
            <Text key={size} style={{ fontSize: size }}>
              {size}px
            </Text>
          ))}
        </View>
      </Sample>
      <Sample label="marks">
        <Text>{"cafe\u0301, nai\u0308ve, n\u0303, office, AVATAR"}</Text>
      </Sample>
      <Sample label="Arabic">
        <Text>مرحبا بالعالم</Text>
      </Sample>
      <Sample label="Hebrew">
        <Text>שלום עולם, גרסה 19!</Text>
      </Sample>
      <Sample label="mixed">
        <Text>
          React <Text style={{ color: ACCENT }}>يعمل في النواة</Text> on bare metal
        </Text>
      </Sample>
      <Sample label="Devanagari">
        <Text>नमस्ते दुनिया, हिन्दी</Text>
      </Sample>
      <Sample label="Thai">
        <Text>สวัสดีชาวโลก</Text>
      </Sample>
      <Sample label="wrapping">
        <Text style={{ fontFamily: "serif" }}>
          A paragraph long enough to wrap: words move to the next line at spaces, in <Text style={i}>any</Text>{" "}
          <Text style={b}>style</Text>.
        </Text>
      </Sample>
    </View>
  );
}

export function reactDemo(): void {
  print("--- React 19, straight from npm ---");
  const s = screen();
  if (s !== null) {
    const area = s.width * s.height;
    renderFb(
      <UIContext.Provider value={fbUI}>
        <View style={{ flexGrow: 1, padding: 24, flexDirection: "row", gap: 24, alignItems: "start" }}>
          <Fonts />
          <App />
        </View>
      </UIContext.Provider>,
      {
        background: BG,
        onCommit: ({ commit, rects, pixels }) =>
          print(`fb commit ${commit}: repainted ${rects} rects, ${Math.round((pixels / area) * 1000) / 10}% of the screen`),
      },
    );
  }
  renderText(
    <UIContext.Provider value={serialUI}>
      <App />
    </UIContext.Provider>,
    (error) => print(`React gave up on the tree: ${error}`),
  );
  runEventLoop();
}
