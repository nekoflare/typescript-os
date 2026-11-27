// Shows off tinyqueue (https://github.com/mourner/tinyqueue), an unmodified
// npm binary-heap priority queue, as a kernel run queue and timer list. It
// needs classes and destructuring.
import { print } from "jsos:intrinsics";
import TinyQueue from "tinyqueue";

class Task {
  static nextPid = 1;
  readonly pid = Task.nextPid++;
  runs = 0;

  constructor(
    readonly name: string,
    public priority: number,
  ) {}

  get label(): string {
    return `${this.name}#${this.pid}`;
  }

  static compare(a: Task, b: Task): number {
    return a.priority - b.priority || a.pid - b.pid;
  }
}

type Timer = { at: number; what: string };

export function tinyqueueDemo(): void {
  print("--- tinyqueue, straight from npm ---");

  // The run queue: the lowest priority value runs first, ties in pid order.
  const runQueue = new TinyQueue<Task>([], Task.compare);
  const spawn: [string, number][] = [["idle", 9], ["init", 0], ["shell", 2], ["logger", 3], ["net", 2]];
  spawn.forEach(([name, priority]) => runQueue.push(new Task(name, priority)));
  print(`${runQueue.length} tasks queued, next up: ${runQueue.peek()!.label}`);

  // Each time slice, the shell drops one priority level and is requeued
  // until it has had three slices.
  const slices: string[] = [];
  while (runQueue.length > 0) {
    const task = runQueue.pop()!;
    const { label, runs } = task;
    slices.push(label);
    task.runs = runs + 1;
    if (task.name === "shell" && task.runs < 3) {
      task.priority += 2;
      runQueue.push(task);
    }
  }
  print(`schedule: ${slices.join(" ")}`);

  // Timers, soonest deadline first.
  const timers = new TinyQueue<Timer>(
    [
      { at: 250, what: "blink cursor" },
      { at: 10, what: "poll keyboard" },
      { at: 1000, what: "flush log" },
      { at: 60, what: "gc tick" },
    ],
    (a, b) => a.at - b.at,
  );
  timers.push({ at: 5, what: "watchdog" });
  let now = 0;
  while (timers.length > 0) {
    const { at, what: name } = timers.pop()!;
    print(`t+${String(at - now).padStart(4)}ms ${name}`);
    now = at;
  }

  // Heap sort with the default comparator; the constructor heapifies.
  const heap = new TinyQueue([42, 7, 19, 3, 88, 1, 23]);
  const sorted: number[] = [];
  while (heap.length) sorted.push(heap.pop()!);
  const [min, second, ...rest] = sorted;
  print(`sorted: min=${min} second=${second} rest=${rest.join(",")}`);
  print(`TinyQueue is a ${typeof TinyQueue}; a heap is a TinyQueue: ${heap instanceof TinyQueue}`);
}
