// Shows off React 19 (react + react-reconciler, unmodified from npm) running
// in the kernel: function components, hooks, context, keyed lists, effects
// with timers, automatic batching, and a component that throws. The same App
// is rendered twice: on the framebuffer by ./react-fb, and to the serial
// console by ./react-text (which is what test.expected checks). The two
// renderers have different host components, so App draws through the
// Frame/Line pair it gets from the UI context.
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
type UI = { Frame: (props: FrameProps) => ReactNode; Line: (props: LineProps) => ReactNode };

const BG = 0x1e1e2e;
const PANEL = 0x313244;
const BORDER = 0x89b4fa;

const fbUI: UI = {
  Frame: ({ title, children }) => (
    <View style={{ backgroundColor: PANEL, borderWidth: 2, borderColor: BORDER, padding: 12, gap: 4 }}>
      <Text style={{ color: BORDER }}>{title.trim()}</Text>
      {children}
    </View>
  ),
  Line: ({ children }) => <Text>{children}</Text>,
};

const serialUI: UI = {
  Frame: ({ title, children }) => <box title={title}>{children}</box>,
  Line: ({ children }) => <row>{children}</row>,
};

const UIContext = createContext(serialUI);
const Bullet = createContext("*");

function TaskRow({ task }: { task: Task }) {
  const { Line } = useContext(UIContext);
  const bullet = useContext(Bullet);
  return (
    <Line>
      {bullet} {task.name.padEnd(8)} pid {task.pid} cpu {task.cpu}
    </Line>
  );
}

function Uptime() {
  const { Line } = useContext(UIContext);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setTimeout(() => setSeconds(seconds + 1), 1000);
    return () => clearTimeout(id);
  }, [seconds]);
  return <Line>uptime {seconds}s</Line>;
}

function Panic(): never {
  throw new Error("kernel panic (just kidding)");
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
        {step >= 5 && <Panic />}
      </Frame>
    </Bullet.Provider>
  );
}

// What the screen shows once React has unmounted App.
function PanicScreen({ error }: { error: unknown }) {
  return (
    <View style={{ flexGrow: 1, alignItems: "center", justifyContent: "center" }}>
      <View style={{ backgroundColor: 0xf38ba8, padding: 16, gap: 8 }}>
        <Text style={{ color: BG }}>React gave up on the tree</Text>
        <Text style={{ color: BG }}>{String(error)}</Text>
      </View>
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
        <View style={{ flexGrow: 1, padding: 24, alignItems: "start" }}>
          <App />
        </View>
      </UIContext.Provider>,
      {
        background: BG,
        onUncaughtError: (error) => renderFb(<PanicScreen error={error} />, { background: BG }),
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
