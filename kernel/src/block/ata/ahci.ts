// AHCI, the Serial ATA Advanced Host Controller Interface (1.3.1): Intel's
// ICH9 (q35's, where QEMU's -cdrom and -drive if=ide go) and every SATA
// controller in a PC since about 2008. PCI class 01/06/01, registers in BAR
// 5 (the ABAR): the HBA's, then 0x80 bytes per port from 0x100.
//
// Each port has a command list (32 headers, of which this uses slot 0: one
// command at a time per port, as ATA without NCQ has it) and a received-FIS
// area where the device's answers land. A command is a command table: the
// command FIS (the ATA registers), an ATAPI packet, and a PRDT, the list of
// memory regions its data goes to or comes from (one here: the port's own
// bounce buffer, 128 KiB). Setting the slot's bit in PxCI issues it; the
// HBA clears the bit when it's done and interrupts. A device error (TFES)
// or a bus one (HBFS, IFS, ...) sets PxIS's error bits instead: the port is
// stopped, the error cleared, the device reset if it stays busy, and the
// port started again.
//
// Bring-up: the BIOS hands the HBA over (BOHC, when CAP2 says it can), the
// HBA is reset (GHC.HR) and put in AHCI mode (GHC.AE), then every
// implemented port is stopped, given its memory, spun up (staggered spin-up)
// and, with a device there (PxSSTS.DET 3), started once the device is ready.
// The signature says what it is: an ATA disk, an ATAPI drive, or a port
// multiplier or enclosure (not driven). Devices are identified on all
// ports at once, then added in port order, so sda is always the first.
import { print } from "jsos:intrinsics";
import { Device, addDevice } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep, timer } from "@/hw/wait";
import { AtaError, ST_BSY, ST_DRQ, ST_ERR, identifyDrive } from "./ata";
import type { AtaDrive, AtaTransport, Direction, TaskFile } from "./ata";

// HBA registers.
const CAP = 0x00;
const GHC = 0x04;
const IS = 0x08;
const PI = 0x0c;
const VS = 0x10;
const CAP2 = 0x24;
const BOHC = 0x28;

const CAP_S64A = 1 << 31;
const CAP_SSS = 1 << 27;
const CAP_SCLO = 1 << 24;
const GHC_AE = 1 << 31;
const GHC_IE = 1 << 1;
const GHC_HR = 1 << 0;
const CAP2_BOH = 1 << 0;
const BOHC_BOS = 1 << 0;
const BOHC_OOS = 1 << 1;
const BOHC_BB = 1 << 4;

// Port registers, from the port's base.
const P_CLB = 0x00;
const P_CLBU = 0x04;
const P_FB = 0x08;
const P_FBU = 0x0c;
const P_IS = 0x10;
const P_IE = 0x14;
const P_CMD = 0x18;
const P_TFD = 0x20;
const P_SIG = 0x24;
const P_SSTS = 0x28;
const P_SCTL = 0x2c;
const P_SERR = 0x30;
const P_CI = 0x38;

const CMD_ST = 1 << 0;
const CMD_SUD = 1 << 1;
const CMD_POD = 1 << 2;
const CMD_CLO = 1 << 3;
const CMD_FRE = 1 << 4;
const CMD_FR = 1 << 14;
const CMD_CR = 1 << 15;
const CMD_ATAPI = 1 << 24;
const CMD_ICC_ACTIVE = 1 << 28;

// PxIS: what's an error, and what's asked for.
const IS_DHRS = 1 << 0;
const IS_PSS = 1 << 1;
const IS_DSS = 1 << 2;
const IS_SDBS = 1 << 3;
const IS_DPS = 1 << 5;
const IS_PCS = 1 << 6;
const IS_PRCS = 1 << 22;
const IS_OFS = 1 << 24;
const IS_INFS = 1 << 26;
const IS_IFS = 1 << 27;
const IS_HBDS = 1 << 28;
const IS_HBFS = 1 << 29;
const IS_TFES = 1 << 30;
const IS_ERRORS = IS_TFES | IS_HBFS | IS_HBDS | IS_IFS | IS_INFS | IS_OFS;
const IS_WANTED =
  IS_ERRORS | IS_DHRS | IS_PSS | IS_DSS | IS_SDBS | IS_DPS | IS_PCS | IS_PRCS;

const SIG_ATA = 0x00000101;
const SIG_ATAPI = 0xeb140101;
const SIG_SEMB = 0xc33c0101;
const SIG_PM = 0x96690101;

const FIS_H2D = 0x27;
const FIS_AREA = 256;
const TABLE = 0x80 + 16; // the command FIS, the packet, one PRD entry
const BOUNCE = 128 * 1024;
const TWO_32 = 4294967296;

const SPEEDS = ["", "1.5 Gb/s", "3 Gb/s", "6 Gb/s"];

/** Polls `done` every millisecond for up to `ms`: whether it came true. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (let i = 0; i <= ms; i++) {
    if (done()) return true;
    await sleep(1);
  }
  return done();
}

type Pending = { resolve: () => void; reject: (e: Error) => void };

class AhciPort implements AtaTransport {
  readonly where: string;
  readonly maxBytes = BOUNCE;
  private readonly base: number;
  private list: DmaBuffer | null = null;
  private fis: DmaBuffer | null = null;
  private table: DmaBuffer | null = null;
  private bounce: DmaBuffer | null = null;
  private pending: Pending | null = null;
  /** Commands wait their turn here: one at a time per port. */
  private turn: Promise<void> = Promise.resolve();
  drive: AtaDrive | null = null;
  node: Device | null = null;
  /** What it is: "ATA disk", "no device", ... */
  found = "not looked at";

  constructor(
    private readonly hba: Ahci,
    readonly index: number,
    /** Linux's global port number: ata1, ata2, ... */
    readonly ata: number,
  ) {
    this.base = 0x100 + index * 0x80;
    this.where = `AHCI port ${index}`;
  }

  private r(off: number): number {
    return this.hba.regs.u32(this.base + off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.hba.regs.w32(this.base + off, v >>> 0);
  }

  get speed(): string {
    return SPEEDS[(this.r(P_SSTS) >>> 4) & 0xf] ?? "";
  }

  private present(): boolean {
    return (this.r(P_SSTS) & 0xf) === 3;
  }

  /** Stops command processing (ST), and FIS receive too if `fis`. */
  private async stop(fis: boolean): Promise<void> {
    this.w(P_CMD, this.r(P_CMD) & ~CMD_ST);
    if (!(await until(() => (this.r(P_CMD) & CMD_CR) === 0, 500)))
      throw new Error(`${this.where} didn't stop`);
    if (!fis) return;
    this.w(P_CMD, this.r(P_CMD) & ~CMD_FRE);
    if (!(await until(() => (this.r(P_CMD) & CMD_FR) === 0, 500)))
      throw new Error(`${this.where}'s FIS receive didn't stop`);
  }

  private startCommands(): void {
    let cmd = this.r(P_CMD) | CMD_ST;
    if (this.drive !== null && this.drive.identity.atapi) cmd |= CMD_ATAPI;
    this.w(P_CMD, cmd);
  }

  /** Waits for the device to be ready (its TFD neither busy nor asking for data). */
  private ready(ms: number): Promise<boolean> {
    return until(() => (this.r(P_TFD) & (ST_BSY | ST_DRQ)) === 0, ms);
  }

  /** Gives the port its memory and looks for a device: whether one is there and ready. */
  async init(): Promise<boolean> {
    await this.stop(true);
    const s64 = (this.hba.cap & CAP_S64A) !== 0;
    this.list = dmaChunk(1024, 1024, !s64);
    this.fis = dmaChunk(FIS_AREA, 256, !s64);
    this.table = dmaChunk(TABLE, 128, !s64);
    this.bounce = dmaPages(BOUNCE, !s64);
    this.w(P_CLB, this.list.phys % TWO_32);
    this.w(P_CLBU, Math.floor(this.list.phys / TWO_32));
    this.w(P_FB, this.fis.phys % TWO_32);
    this.w(P_FBU, Math.floor(this.fis.phys / TWO_32));
    this.w(P_SERR, 0xffffffff);
    this.w(P_IS, 0xffffffff);
    // Powered, spun up (staggered spin-up leaves that to us), link active, FIS receive on.
    let cmd = this.r(P_CMD) | CMD_POD | CMD_FRE;
    if (this.hba.cap & CAP_SSS) cmd |= CMD_SUD;
    this.w(P_CMD, (cmd & ~(0xf << 28)) | CMD_ICC_ACTIVE);
    // A device answers within 10 ms of spin-up (the PHY's COMINIT).
    if (!(await until(() => this.present(), 20))) {
      if ((this.r(P_SSTS) & 0xf) === 0) return false;
      await this.comreset();
      if (!this.present()) return false;
    }
    this.w(P_SERR, 0xffffffff);
    if (!(await this.ready(5000))) {
      await this.comreset();
      if (!(await this.ready(5000)))
        throw new Error(`the device on ${this.where} stays busy`);
    }
    return true;
  }

  /** The device's signature (from its first D2H FIS after reset). */
  signature(): number {
    return this.r(P_SIG);
  }

  /** Interrupts on; commands accepted. */
  run(): void {
    this.w(P_IS, 0xffffffff);
    this.w(P_IE, IS_WANTED);
    this.startCommands();
  }

  /** A COMRESET through SControl: the link and the device start over. ST must be clear. */
  private async comreset(): Promise<void> {
    const sctl = this.r(P_SCTL) & ~0xf;
    this.w(P_SCTL, sctl | 1);
    await sleep(2);
    this.w(P_SCTL, sctl);
    await until(() => this.present(), 1000);
    this.w(P_SERR, 0xffffffff);
  }

  /** After an error: stopped, errors cleared, the device reset if it stays busy, started again. */
  private async recover(hard: boolean): Promise<void> {
    await this.stop(false).catch(() => {});
    this.w(P_SERR, 0xffffffff);
    this.w(P_IS, 0xffffffff);
    if (hard) await this.comreset();
    if (!(await this.ready(100))) {
      if (this.hba.cap & CAP_SCLO) {
        this.w(P_CMD, this.r(P_CMD) | CMD_CLO);
        await until(() => (this.r(P_CMD) & CMD_CLO) === 0, 500);
      }
      if (!(await this.ready(100))) {
        await this.comreset();
        await this.ready(5000);
      }
    }
    this.w(P_IS, 0xffffffff);
    this.startCommands();
  }

  reset(): Promise<void> {
    return this.exclusive(() => this.recover(true));
  }

  /** The interrupt: what PxIS says (cleared), and whether the command in slot 0 is done. */
  service(): void {
    const is = this.r(P_IS);
    this.w(P_IS, is);
    const p = this.pending;
    if (p === null) return;
    if (is & IS_ERRORS) {
      this.pending = null;
      const tfd = this.r(P_TFD);
      const status = tfd & 0xff,
        error = (tfd >>> 8) & 0xff;
      const bus = is & (IS_HBFS | IS_HBDS | IS_IFS | IS_INFS | IS_OFS);
      p.reject(
        new AtaError(
          status | (bus ? 0 : ST_ERR),
          error,
          false,
          bus
            ? `${this.where}: a bus error (PxIS ${is.toString(16)}, SError ${this.r(P_SERR).toString(16)})`
            : undefined,
        ),
      );
      return;
    }
    if ((this.r(P_CI) & 1) === 0) {
      this.pending = null;
      p.resolve();
    }
  }

  /** Runs `f` when the port's earlier commands are done. */
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.turn.then(f);
    this.turn = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  command(
    tf: TaskFile,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<void> {
    return this.exclusive(() => this.issue(tf, null, dir, data, ms));
  }

  packet(
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    dma: boolean,
    ms: number,
  ): Promise<void> {
    // PACKET: features' bit 0 says DMA; for PIO, LBA 8..23 is the byte count per DRQ block.
    const bytes = data !== null ? Math.min(data.length, 0xfffe) : 0;
    return this.exclusive(() =>
      this.issue(
        { command: 0xa0, features: dma ? 1 : 0, lba: bytes << 8 },
        cdb,
        dir,
        data,
        ms,
      ),
    );
  }

  private async issue(
    tf: TaskFile,
    cdb: Uint8Array | null,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<void> {
    const list = this.list!,
      table = this.table!,
      bounce = this.bounce!;
    const bytes = data !== null && dir !== "none" ? data.length : 0;
    if (bytes > BOUNCE || bytes & 1)
      throw new AtaError(
        0,
        0,
        false,
        `${this.where}: a transfer of ${bytes} bytes`,
      );
    if (dir === "out" && data !== null) bounce.u8.set(data);

    // The command FIS: a Register Host to Device FIS, its C bit set.
    table.clear();
    const f = table.u8;
    const lba = tf.lba ?? 0;
    const lo = lba % 0x1000000,
      hi = Math.floor(lba / 0x1000000);
    const count = tf.count ?? 0,
      features = tf.features ?? 0;
    f[0] = FIS_H2D;
    f[1] = 0x80;
    f[2] = tf.command;
    f[3] = features & 0xff;
    f[4] = lo & 0xff;
    f[5] = (lo >>> 8) & 0xff;
    f[6] = (lo >>> 16) & 0xff;
    f[7] = tf.device ?? 0;
    f[8] = hi & 0xff;
    f[9] = (hi >>> 8) & 0xff;
    f[10] = (hi >>> 16) & 0xff;
    f[11] = (features >>> 8) & 0xff;
    f[12] = count & 0xff;
    f[13] = (count >>> 8) & 0xff;
    if (cdb !== null) f.set(cdb, 0x40);
    if (bytes > 0) {
      table.w64(0x80, bounce.phys);
      table.w32(0x8c, bytes - 1);
    }
    // Slot 0's header: the FIS's length in words, ATAPI, write, the PRDT's length; the table.
    list.w32(
      0,
      5 |
        (cdb !== null ? 1 << 5 : 0) |
        (dir === "out" ? 1 << 6 : 0) |
        ((bytes > 0 ? 1 : 0) << 16),
    );
    list.w32(4, 0);
    list.w64(8, table.phys);

    const done = new Promise<void>(
      (resolve, reject) => (this.pending = { resolve, reject }),
    );
    let late = false;
    const watchdog = timer(ms);
    const timeout = watchdog.done.then(() => (late = true));
    dmaBarrier();
    this.w(P_CI, 1);
    try {
      await Promise.race([done, timeout]);
      if (late && this.pending !== null) {
        // A lost interrupt, or a device that never answered.
        this.service();
        if (this.pending !== null) {
          this.pending = null;
          throw new AtaError(
            this.r(P_TFD) & 0xff,
            0,
            true,
            `${this.where}: command ${tf.command.toString(16)} timed out`,
          );
        }
      }
      await done;
    } catch (e) {
      await this.recover(e instanceof AtaError && e.timeout);
      throw e;
    } finally {
      watchdog.cancel();
    }
    dmaBarrier();
    if (dir === "in" && data !== null) {
      // PRDBC: what came; ATAPI may send less than asked (the rest stays zero).
      const got = list.r32(4);
      if (cdb === null && got !== bytes)
        throw new AtaError(
          0,
          0,
          false,
          `${this.where}: ${got} of ${bytes} bytes came`,
        );
      data.set(bounce.u8.subarray(0, Math.min(got, bytes)));
      if (got < bytes) data.fill(0, got);
    }
  }

  halt(): void {
    this.w(P_IE, 0);
    this.w(P_CMD, this.r(P_CMD) & ~CMD_ST);
    const p = this.pending;
    this.pending = null;
    if (p !== null)
      p.reject(new AtaError(0, 0, false, `${this.where} was stopped`));
  }
}

let nextAta = 1;

class Ahci {
  readonly regs: Phys;
  cap = 0;
  ports: AhciPort[] = [];
  private vectors: PciVectors | null = null;
  private stopped = false;
  problem: string | null = null;
  private version = "";
  private started = false;

  constructor(private readonly dev: Device) {
    dev.pciEnable(true);
    this.regs = dev.memBar(5);
  }

  private r(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }

  async start(): Promise<void> {
    // The firmware lets go of it first, where it can say it has it.
    this.w(GHC, this.r(GHC) | GHC_AE);
    if (this.r(CAP2) & CAP2_BOH && this.r(BOHC) & BOHC_BOS) {
      this.w(BOHC, this.r(BOHC) | BOHC_OOS);
      await until(() => (this.r(BOHC) & BOHC_BOS) === 0, 25);
      if (this.r(BOHC) & BOHC_BB)
        await until(() => (this.r(BOHC) & (BOHC_BB | BOHC_BOS)) === 0, 2000);
    }
    // Some HBAs forget PI in the reset: it's written back (as Linux does).
    const pi = this.r(PI);
    this.w(GHC, this.r(GHC) | GHC_HR);
    if (!(await until(() => (this.r(GHC) & GHC_HR) === 0, 1000)))
      throw new Error("the HBA didn't come out of reset");
    this.w(GHC, GHC_AE);
    if (this.r(PI) === 0 && pi !== 0) this.w(PI, pi);
    this.cap = this.r(CAP);
    const vs = this.r(VS);
    this.version = `${vs >>> 16}.${(vs >>> 8) & 0xff}${vs & 0xff ? vs & 0xff : ""}`;

    const implemented = this.r(PI);
    for (let i = 0; i < 32; i++)
      if (implemented & (1 << i))
        this.ports.push(new AhciPort(this, i, nextAta++));
    this.vectors = pciVectors(this.dev, "ahci", () => this.service(), {
      kinds: ["msi", "intx"],
    });
    this.w(IS, 0xffffffff);
    this.w(GHC, GHC_AE | GHC_IE);

    // Every port at once: what's there, ready and identified.
    await Promise.all(this.ports.map((p) => this.probe(p)));
    if (this.stopped) return;
    this.started = true;
    for (const p of this.ports) {
      if (p.drive === null) continue;
      const port = addDevice(
        this.dev,
        new Device(
          "ata",
          `ata${p.ata}`,
          `SATA port ${p.index}${p.speed ? ` (${p.speed})` : ""}`,
        ),
      );
      const node = new Device(
        "ata",
        `ata${p.ata}.00`,
        p.drive.identity.model || "ATA device",
      );
      node.ids = [p.drive.identity.atapi ? "atapi-cdrom" : "ata-disk"];
      p.node = addDevice(port, node);
      await p.drive.attach(p.node);
    }
  }

  private async probe(p: AhciPort): Promise<void> {
    try {
      if (!(await p.init())) {
        p.found = "no device";
        return;
      }
      const sig = p.signature();
      if (sig !== SIG_ATA && sig !== SIG_ATAPI) {
        p.found =
          sig === SIG_PM
            ? "a port multiplier (not driven)"
            : sig === SIG_SEMB
              ? "an enclosure bridge (not driven)"
              : `signature ${sig.toString(16)}`;
        return;
      }
      p.run();
      const drive = await identifyDrive(p, sig === SIG_ATAPI);
      p.found =
        drive === null
          ? "a device this doesn't drive"
          : sig === SIG_ATAPI
            ? "ATAPI"
            : "ATA";
      p.drive = drive;
    } catch (e) {
      p.found = `failed: ${e instanceof Error ? e.message : String(e)}`;
      print(`ahci ${this.dev.name}: port ${p.index}: ${p.found}`);
    }
  }

  private service(): void {
    const is = this.r(IS);
    if (is === 0) return;
    for (const p of this.ports) if (is & (1 << p.index)) p.service();
    this.w(IS, is);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const p of this.ports) {
      if (p.drive !== null) p.drive.detach();
      p.halt();
    }
    this.w(GHC, this.r(GHC) & ~GHC_IE);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    if (!this.started) return this.stopped ? "stopped" : "starting";
    const used = this.ports.filter((p) => p.drive !== null).length;
    const irq =
      this.vectors !== null
        ? `, ${describeVectors(this.dev, this.vectors)}`
        : "";
    return `AHCI ${this.version}, ${this.ports.length} ports (${used} in use), ${(this.cap & CAP_S64A) !== 0 ? "64" : "32"}-bit DMA${irq}`;
  }
}

export const ahciDriver: Driver = {
  name: "ahci",
  matches: [{ pci: { classCode: 0x01, subclass: 0x06, progIf: 0x01 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const a = new Ahci(dev);
    const ready = a.start().catch((err: unknown) => {
      a.problem = `ahci: ${err instanceof Error ? err.message : String(err)}`;
      print(`ahci ${dev.name}: ${a.problem}`);
      a.stop();
    });
    return { status: () => a.status(), remove: () => a.stop(), ready };
  },
};
