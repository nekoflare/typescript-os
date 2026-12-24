// What a driver knows of its device, for people (GPU Info shows graphics
// cards'): facts, which stay as they are, and sensors, which are read when
// they're asked for. Both are lists of names, values and units. So what
// shows them knows no driver, and a driver nothing of who looks: it has
// facts() and sensors() in its instance (device.ts), and its agent answers
// (driver-agent.ts) whoever asks:
//
//   const agent = await driverOf(path);
//   const facts = agent === null ? [] : await factsOf(agent, path);
//
// A driver leaves out what it doesn't know (yet): nothing's guessed.
import { ask } from "./link";

/** What a number is of. None: it's a count. */
export type Unit = "B" | "Hz" | "°C" | "%" | "bit";

/**
 * One that many devices have is called the same by every driver:
 * "Architecture", "Memory Size", "Memory Type", "Bus Width", "Resizable BAR",
 * "Firmware". Others are the driver's own. Those that say most of the
 * device come first.
 */
export type Fact = {
  readonly name: string;
  readonly value: string | number;
  readonly unit?: Unit;
};

export type Sensor = {
  readonly name: string;
  readonly unit?: Unit;
  /** Null: it can't be said now. */
  readonly value: number | null;
  /** The most it can be, if there's such a thing. */
  readonly most?: number;
};

/** The agent whose driver has that device; null: none, or one of agent 0's own. */
export async function driverOf(path: string): Promise<number | null> {
  return (await ask(0, "driver.agent", path)) as number | null;
}
export async function factsOf(agent: number, path: string): Promise<Fact[]> {
  return (await ask(agent, "driver.facts", path)) as Fact[];
}
export async function sensorsOf(
  agent: number,
  path: string,
): Promise<Sensor[]> {
  return (await ask(agent, "driver.sensors", path)) as Sensor[];
}
