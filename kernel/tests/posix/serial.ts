// A serial port, for the kernel's programs, with a loopback plug in it: what's written to it
// comes back after a while (a break too), its lines are as DTR and RTS make them (CTS is
// RTS; DSR and DCD are DTR), it does no more than 3 MBaud, and what it's asked is logged.
import type { LineEvent, LineSettings } from "../../src/serial";
import type { FromSerial, ToSerial } from "../../src/posix/protocol";

const describe = (l: LineSettings): string =>
  `${l.rate} ${l.dataBits}${l.parity[0].toUpperCase()}${l.stopBits}${l.rtscts ? " RTS/CTS" : ""}`;
const on = (v: boolean): string => (v ? "on" : "off");

export class Loopback {
  readonly log: string[] = [];
  private dtr = false;
  private rts = false;
  private line: LineSettings | null = null;

  constructor(
    private readonly later: (f: () => void) => void,
    private readonly tell: (m: FromSerial) => void,
  ) {}

  private status(id: number, events: LineEvent[] = []): void {
    this.tell({
      type: "serial-status",
      id,
      status: { cts: this.rts, dsr: this.dtr, dcd: this.dtr, ri: false },
      events,
    });
  }

  receive(m: ToSerial): void {
    switch (m.type) {
      case "serial-open":
        this.dtr = m.dtr;
        this.rts = m.rts;
        this.line = m.line;
        this.log.push(
          `opened ${m.name}: ${describe(m.line)}, DTR ${on(m.dtr)}, RTS ${on(m.rts)}`,
        );
        return this.later(() => this.status(m.id));
      case "serial-line": {
        const was = this.line;
        if (m.line.rate > 3000000 && was !== null) {
          this.log.push(`refused ${m.line.rate}`);
          return this.later(() =>
            this.tell({ type: "serial-line", id: m.id, line: was, n: m.n }),
          );
        }
        this.line = m.line;
        this.log.push(`line: ${describe(m.line)}`);
        return;
      }
      case "serial-modem":
        this.dtr = m.dtr;
        this.rts = m.rts;
        this.log.push(`DTR ${on(m.dtr)}, RTS ${on(m.rts)}`);
        return this.later(() => this.status(m.id));
      case "serial-break":
        this.log.push(`break ${on(m.on)}`);
        if (m.on) this.later(() => this.status(m.id, ["break"]));
        return;
      case "serial-write": {
        const data = m.data.slice();
        return this.later(() => {
          this.tell({ type: "serial-written", id: m.id, bytes: data.length });
          this.tell({ type: "serial-data", id: m.id, data });
        });
      }
      case "serial-drain":
        return this.later(() =>
          this.tell({ type: "serial-drained", id: m.id }),
        );
      case "serial-flush":
      case "serial-taken":
        return;
      case "serial-close":
        this.log.push(`closed${m.hangUp ? ", hung up" : ""}`);
        return;
    }
  }
}
