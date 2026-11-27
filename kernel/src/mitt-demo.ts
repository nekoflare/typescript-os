// Shows off mitt (https://github.com/developit/mitt), an unmodified npm
// event emitter, as a tiny kernel event bus. It needs closures, functions
// as values, method calls and Map.
import { print } from "jsos:intrinsics";
import mitt from "mitt";

type Events = {
  irq: number;
  log: { level: string; msg: string };
  shutdown: undefined;
};

export function mittDemo(): void {
  print("--- mitt, straight from npm ---");
  const bus = mitt<Events>();

  // A handler that keeps state in a closure.
  let ticks = 0;
  const onIrq = (n: number) => {
    ticks++;
    print(`irq ${n} (tick ${ticks})`);
  };
  bus.on("irq", onIrq);
  bus.on("log", (e) => print(`[${e.level}] ${e.msg}`));

  // A wildcard listener sees every event with its type.
  const counts = new Map<string, number>();
  bus.on("*", (type) => counts.set(String(type), (counts.get(String(type)) ?? 0) + 1));

  bus.emit("irq", 0);
  bus.emit("log", { level: "info", msg: "timer armed" });
  bus.emit("irq", 1);

  // Unsubscribe, then emit again: only the wildcard hears it.
  bus.off("irq", onIrq);
  bus.emit("irq", 2);

  // A one-shot handler that removes itself while the event is being emitted.
  const once = () => {
    print("shutting down (once)");
    bus.off("shutdown", once);
  };
  bus.on("shutdown", once);
  bus.emit("shutdown");
  bus.emit("shutdown");

  const summary: string[] = [];
  counts.forEach((n, type) => summary.push(`${type}=${n}`));
  print(`events seen: ${summary.join(" ")}; ${bus.all.size} types registered`);
}
