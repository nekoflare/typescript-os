// Serial ports for the POSIX agent: what a program's terminal on one (serial.ts) asks goes to
// the port (src/serial.ts), and what comes from it goes back, as fast as the terminal takes
// it. Each port is opened by one terminal at a time; what's done to it happens in turn, so
// that a port that's closing has written what it had before it's opened again. A write waits
// for the turns before it (that it's open, that its line is set), but they aren't turns.
import { print } from "jsos:intrinsics";
import { clearTimeout, setTimeout } from "@/globals";
import { DEFAULT_LINE, allSerialPorts, findSerial, onSerial } from "@/serial";
import type {
  LineEvent,
  LineSettings,
  ModemStatus,
  SerialConsumer,
  SerialPort,
} from "@/serial";
import type { FromSerial, ToSerial } from "./protocol";

/** How long what was written has to go, at most, before a port that's closing is closed (ms). */
const DRAIN_MS = 30000;

type Opened = {
  port: SerialPort;
  /** Writes under way. */
  writes: Set<Promise<void>>;
  closing: boolean;
  /** The port is gone, or this is over: it isn't opened any more. */
  gone: boolean;
};

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const sameLine = (a: LineSettings, b: LineSettings): boolean =>
  a.rate === b.rate &&
  a.dataBits === b.dataBits &&
  a.parity === b.parity &&
  a.stopBits === b.stopBits &&
  a.rtscts === b.rtscts;

export class SerialService {
  private readonly opened = new Map<number, Opened>();
  /** What's done to each port, one thing after another. */
  private readonly turns = new Map<SerialPort, Promise<void>>();
  private readonly unwatch: () => void;

  constructor(private readonly post: (m: FromSerial) => void) {
    this.unwatch = onSerial(
      () => this.ports(),
      (port) => {
        for (const [id, o] of [...this.opened])
          if (o.port === port) {
            o.gone = true;
            this.opened.delete(id);
            this.post({ type: "serial-gone", id });
          }
        setTimeout(() => this.ports(), 0);
      },
    );
    this.ports();
  }

  private ports(): void {
    this.post({
      type: "serial-ports",
      names: allSerialPorts().map((p) => p.name),
    });
  }

  /** Runs `f` on `port` once what's before it is done. */
  private inTurn(port: SerialPort, f: () => Promise<void>): void {
    const run = (this.turns.get(port) ?? Promise.resolve()).then(f, f);
    const next = run.catch((e: unknown) =>
      print(`serial ${port.name}: ${message(e)}`),
    );
    this.turns.set(port, next);
    void next.then(() => {
      if (this.turns.get(port) === next) this.turns.delete(port);
    });
  }

  receive(m: ToSerial): void {
    if (m.type === "serial-open") return this.open(m);
    const o = this.opened.get(m.id);
    if (o === undefined || o.closing) return;
    const { port } = o;
    switch (m.type) {
      case "serial-line":
        return this.inTurn(port, async () => {
          let line: LineSettings;
          try {
            line = await port.setLine(m.line);
          } catch {
            // (What it can't do leaves it as it was.)
            line = port.line;
          }
          if (!sameLine(line, m.line) && this.opened.get(m.id) === o)
            this.post({ type: "serial-line", id: m.id, line, n: m.n });
        });
      case "serial-modem":
        return this.inTurn(port, () => port.setModem(m.dtr, m.rts));
      case "serial-break":
        return this.inTurn(port, () => port.setBreak(m.on));
      case "serial-write": {
        const bytes = m.data.length;
        const w: Promise<void> = (this.turns.get(port) ?? Promise.resolve())
          .then(() => port.write(m.data))
          .catch((e: unknown) => {
            if (!o.gone) print(`serial ${port.name}: writing: ${message(e)}`);
          })
          .then(() => {
            o.writes.delete(w);
            if (this.opened.get(m.id) === o)
              this.post({ type: "serial-written", id: m.id, bytes });
          });
        o.writes.add(w);
        return;
      }
      case "serial-drain":
        void this.sent(o).then(() => {
          if (this.opened.get(m.id) === o)
            this.post({ type: "serial-drained", id: m.id });
        });
        return;
      case "serial-flush":
        return this.inTurn(port, () => port.flush());
      case "serial-taken":
        return port.taken(m.bytes);
      case "serial-close":
        return this.close(m.id, o, m.hangUp);
    }
  }

  private open(m: Extract<ToSerial, { type: "serial-open" }>): void {
    const port = findSerial(m.name);
    if (port === null) return this.post({ type: "serial-gone", id: m.id });
    const o: Opened = {
      port,
      writes: new Set(),
      closing: false,
      gone: false,
    };
    this.opened.set(m.id, o);
    const consumer: SerialConsumer = {
      data: (bytes: Uint8Array): void => {
        // (Once it's closing, what comes isn't anybody's.)
        if (o.closing) port.taken(bytes.length);
        else this.post({ type: "serial-data", id: m.id, data: bytes });
      },
      status: (status: ModemStatus, events: readonly LineEvent[]): void => {
        if (!o.closing)
          this.post({
            type: "serial-status",
            id: m.id,
            status,
            events: [...events],
          });
      },
    };
    this.inTurn(port, async () => {
      // (Closed already, it's opened all the same: what was written meanwhile is to go.)
      if (o.gone) return;
      let line: LineSettings;
      try {
        line = await port.open(m.line, m.dtr, m.rts, consumer);
      } catch (e) {
        // A line it can't do (it was given before it was refused): opened as it is by default.
        try {
          line = await port.open(DEFAULT_LINE, m.dtr, m.rts, consumer);
        } catch {
          this.opened.delete(m.id);
          this.post({ type: "serial-gone", id: m.id });
          throw e;
        }
      }
      if (this.opened.get(m.id) !== o) return;
      if (!sameLine(line, m.line))
        this.post({ type: "serial-line", id: m.id, line, n: m.n });
      this.post({
        type: "serial-status",
        id: m.id,
        status: { ...port.status },
        events: [],
      });
    });
  }

  /** Waits until what was written is gone, from the port too, or DRAIN_MS has passed. */
  private async sent(o: Opened): Promise<void> {
    let timer = 0;
    await Promise.race([
      Promise.allSettled([...o.writes])
        .then(() => o.port.drain())
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(), DRAIN_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Closes a port once what was written to it is gone (or DRAIN_MS has passed), its modem lines dropped first if it's to hang up. */
  private close(id: number, o: Opened, hangUp: boolean): void {
    o.closing = true;
    this.opened.delete(id);
    this.inTurn(o.port, async () => {
      // (Nothing is sent during a break.)
      if (o.port.breaking) await o.port.setBreak(false).catch(() => {});
      await this.sent(o);
      if (hangUp) await o.port.setModem(false, false).catch(() => {});
      await o.port.close();
    });
  }

  /** The POSIX agent is gone: what it had open is closed. */
  stop(): void {
    this.unwatch();
    for (const [id, o] of [...this.opened]) {
      this.opened.delete(id);
      o.closing = o.gone = true;
      this.inTurn(o.port, () => o.port.close());
    }
  }
}
