// Shows off React 19 (react + react-reconciler, unmodified from npm) running
// in the kernel: function components, hooks, context, keyed lists, effects
// with timers, automatic batching, and a component that throws. Rendered to
// the serial console by ./react-text.
import { print } from "jsos:intrinsics";
import { createContext, useContext, useEffect, useMemo, useReducer, useState } from "react";
import { clearTimeout, performance, runEventLoop, setTimeout } from "./globals";
import { render } from "./react-text";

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

const Bullet = createContext("*");

function TaskRow({ task }: { task: Task }) {
  const bullet = useContext(Bullet);
  return (
    <row>
      {bullet} {task.name.padEnd(8)} pid {task.pid} cpu {task.cpu}
    </row>
  );
}

function Uptime() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setTimeout(() => setSeconds(seconds + 1), 1000);
    return () => clearTimeout(id);
  }, [seconds]);
  return <row>uptime {seconds}s</row>;
}

function Panic(): never {
  throw new Error("kernel panic (just kidding)");
}

function App() {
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
      <box title=" React 19 in the jsos kernel ">
        <Uptime />
        <row>
          {tasks.length} tasks, {total} cpu, t={performance.now()}ms
        </row>
        <box title=" tasks ">
          {tasks.map((t) => (
            <TaskRow key={t.pid} task={t} />
          ))}
        </box>
        {step >= 5 && <Panic />}
      </box>
    </Bullet.Provider>
  );
}

export function reactDemo(): void {
  print("--- React 19, straight from npm ---");
  render(<App />, (error) => print(`React gave up on the tree: ${error}`));
  runEventLoop();
}
