// Shows off React 19 (react + react-reconciler, unmodified from npm) running
// in the kernel: function components, hooks, context, keyed lists, effects
// with timers and automatic batching, rendered to the serial console by
// ./react-text (which is what test.expected checks). App draws through the
// Frame/Line/Columns trio it gets from the UI context, so it could be drawn
// by another renderer too (the screen belongs to the desktop, ./shell).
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

export function reactDemo(): void {
  print("--- React 19, straight from npm ---");
  renderText(
    <UIContext.Provider value={serialUI}>
      <App />
    </UIContext.Provider>,
    (error) => print(`React gave up on the tree: ${error}`),
  );
  runEventLoop();
}
