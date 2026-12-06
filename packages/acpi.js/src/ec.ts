// The embedded controller (ACPI 6.5, chapter 12): the EmbeddedControl
// address space, by its protocol over two I/O ports (a command and status
// port and a data port), and its query events (_Qxx).
import type { AccessWidth, RegionHandler } from "./host.js";
import { errorText, type Interpreter } from "./interpreter.js";
import { evaluateNode } from "./namespace.js";
import {
  BUFFER,
  DEVICE,
  INTEGER,
  Node,
  PACKAGE,
  REFERENCE,
  REF_NAMED,
} from "./objects.js";
import type { Region } from "./objects.js";
import { decodeResources } from "./resources.js";
import type { Ecdt } from "./tables.js";
import { num } from "./u64.js";

// The status register's bits.
const OBF = 1;
const IBF = 2;
const SCI_EVT = 0x20;

// Commands.
const RD_EC = 0x80;
const WR_EC = 0x81;
const QR_EC = 0x84;

/** How long a step of a transaction may take, in milliseconds (Linux's ec_delay). */
const TIMEOUT_MS = 500;

/** The GPE an EC's events come on (_GPE): a GPE of the FADT's blocks, or a GPE block device's. */
export type EcGpe = { gpe: number; block: Node | null };

/**
 * An embedded controller: the handler of the EmbeddedControl address
 * space (installRegionHandler(aml, SPACE_EC, ec)), and its query events.
 * Its ports are the host's I/O ports (readIo, writeIo). A step that the
 * EC doesn't take in 500 ms throws, which fails what the AML was doing.
 */
export class EmbeddedController implements RegionHandler {
  /** Its device, once it's known (an ECDT's names it before the namespace is there). */
  device: Node | null;
  /** _GLK: the global lock is taken around each transaction. */
  useGlobalLock = false;

  constructor(
    readonly aml: Interpreter,
    /** Its command and status register's port, and its data register's. */
    readonly commandPort: number,
    readonly dataPort: number,
    device: Node | null = null,
  ) {
    this.device = device;
    if (device !== null) this.readGlk();
  }

  /**
   * The EC an ECDT describes (null if its registers aren't I/O ports); its
   * device is looked up if the namespace has it, else it's null (and its
   * _Qxx aren't found until it's set).
   */
  static fromEcdt(aml: Interpreter, ecdt: Ecdt): EmbeddedController | null {
    if (ecdt.control === null || ecdt.data === null) return null;
    if (ecdt.control.space !== 1 || ecdt.data.space !== 1) return null;
    // (An empty path would be the root: firmware leaves it so.)
    let device: Node | null = null;
    try {
      device = ecdt.path === "" ? null : aml.find(ecdt.path);
    } catch {
      device = null;
    }
    if (device !== null && device.obj.type !== DEVICE) device = null;
    return new EmbeddedController(
      aml,
      ecdt.control.address,
      ecdt.data.address,
      device,
    );
  }

  /**
   * The EC a PNP0C09 device is, by its _CRS: its first I/O port is the
   * data register, its second the command and status register. Null if
   * it hasn't both, or its _CRS is malformed (logged).
   */
  static fromDevice(aml: Interpreter, device: Node): EmbeddedController | null {
    const c = device.child("_CRS");
    if (c === undefined) return null;
    const crs = evaluateNode(aml, c);
    if (crs === null || crs.type !== BUFFER) return null;
    let ports;
    try {
      ports = decodeResources(crs.data).filter((r) => r.kind === "io");
    } catch (e) {
      aml.log(`${c.path()}: ${errorText(e)}`);
      return null;
    }
    if (ports.length < 2 || ports[0].kind !== "io" || ports[1].kind !== "io") {
      return null;
    }
    return new EmbeddedController(aml, ports[1].base, ports[0].base, device);
  }

  private readGlk(): void {
    const glk = this.device?.child("_GLK");
    if (glk === undefined) return;
    const v = evaluateNode(this.aml, glk);
    this.useGlobalLock = v !== null && v.type === INTEGER && num(v) !== 0;
  }

  /** The GPE its events come on (_GPE), or null if it has none (its events are polled, or there are none). */
  gpe(): EcGpe | null {
    const g = this.device?.child("_GPE");
    if (g === undefined) return null;
    const v = evaluateNode(this.aml, g);
    if (v === null) return null;
    if (v.type === INTEGER) return { gpe: num(v), block: null };
    if (v.type === PACKAGE && v.items.length >= 2) {
      const [b, n] = v.items;
      const block =
        b.type === REFERENCE && b.kind === REF_NAMED ? b.node : null;
      if (block !== null && n.type === INTEGER) {
        return { gpe: num(n), block };
      }
    }
    return null;
  }

  private status(): number {
    return this.host().readIo!(this.commandPort, 8);
  }

  private host() {
    const h = this.aml.host;
    if (h.readIo === undefined || h.writeIo === undefined) {
      throw new Error("the embedded controller needs I/O ports");
    }
    return h;
  }

  /** Waits until the status's `bit` is `set`. */
  private wait(bit: number, set: boolean, what: string): void {
    const host = this.host();
    const end = host.now() + TIMEOUT_MS;
    for (;;) {
      if (((this.status() & bit) !== 0) === set) return;
      if (host.now() > end) {
        throw new Error(`the embedded controller timed out ${what}`);
      }
      if (host.stall !== undefined) host.stall(10);
    }
  }

  private command(cmd: number): void {
    this.wait(IBF, false, "before a command");
    this.host().writeIo!(this.commandPort, 8, cmd);
  }

  private writeData(b: number): void {
    this.wait(IBF, false, "taking a byte");
    this.host().writeIo!(this.dataPort, 8, b & 0xff);
  }

  private readData(): number {
    this.wait(OBF, true, "giving a byte");
    return this.host().readIo!(this.dataPort, 8) & 0xff;
  }

  private locked<T>(f: () => T): T {
    // Through \_GL, which AML that reaches the EC may hold already.
    const lock = this.useGlobalLock;
    if (lock && !this.aml.acquireGlobalLock()) {
      throw new Error("the firmware didn't let go of the global lock");
    }
    try {
      return f();
    } finally {
      if (lock) this.aml.releaseGlobalLock();
    }
  }

  /** The byte at `address` (0-255) of the EC's space. */
  readByte(address: number): number {
    return this.locked(() => {
      this.command(RD_EC);
      this.writeData(address);
      return this.readData();
    });
  }

  /** Writes `value` to the byte at `address` of the EC's space. */
  writeByte(address: number, value: number): void {
    this.locked(() => {
      this.command(WR_EC);
      this.writeData(address);
      this.writeData(value);
      // Done once it's taken the byte.
      this.wait(IBF, false, "finishing a write");
    });
  }

  read(_region: Region, offset: number, width: AccessWidth): number {
    let v = 0;
    for (let i = 0; i < width / 8; i++) {
      v += this.readByte(offset + i) * 2 ** (8 * i);
    }
    return v;
  }

  write(
    _region: Region,
    offset: number,
    width: AccessWidth,
    value: number,
  ): void {
    for (let i = 0; i < width / 8; i++) {
      this.writeByte(offset + i, Math.floor(value / 2 ** (8 * i)) & 0xff);
    }
  }

  /** An event is pending (SCI_EVT). */
  eventPending(): boolean {
    return (this.status() & SCI_EVT) !== 0;
  }

  /** Asks which event is pending (QR_EC): its query number, 0 if none. */
  query(): number {
    return this.locked(() => {
      this.command(QR_EC);
      return this.readData();
    });
  }

  /**
   * What's run when its GPE fires (or it's polled): while an event is
   * pending, its query number's _Qxx (a method of the EC's device, xx in
   * upper case hex), if it has one. The query numbers handled, in order;
   * at most 256, so an EC that's stuck can't keep it here.
   */
  handleEvents(): number[] {
    const done: number[] = [];
    while (done.length < 256 && this.eventPending()) {
      const q = this.query();
      if (q === 0) break;
      done.push(q);
      const name = "_Q" + q.toString(16).toUpperCase().padStart(2, "0");
      const m = this.device?.child(name);
      if (m !== undefined) evaluateNode(this.aml, m);
    }
    return done;
  }
}
