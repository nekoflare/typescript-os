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
// A reset is a COMRESET, after which the device takes the time it takes (a
// disk may have to spin up). Nothing is sent before it's ready: its first
// FIS would end a command it never had. Then it's asked who it is, before
// anything else is: in the port may be another device by now, which gets
// nothing of what was meant for the first (whose disk goes). A link that
// went down and came back is the same: the next command begins with a reset.
//
// Bring-up: the BIOS hands the HBA over (BOHC, when CAP2 says it can), the
// HBA is reset (GHC.HR) and put in AHCI mode (GHC.AE), then every
// implemented port is stopped, given its memory, spun up (staggered spin-up)
// and, with a device there (PxSSTS.DET 3), started once the device is ready.
// The signature says what it is: an ATA disk, an ATAPI drive, or a port
// multiplier or enclosure (not driven). Devices are identified on all
// ports at once, then added in port order, so sda is always the first; but
// those that take long aren't waited for by the ones after them.
import { print } from "jsos:intrinsics";
import { Device, addDevice } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import type { PciFunction } from "@/hw/pci/pci";
import { sleep, timer } from "@/hw/wait";
import { GoneError } from "@/block/scsi";
import {
  AtaError,
  ST_BSY,
  ST_DF,
  ST_DRQ,
  ST_ERR,
  identify,
  identifyDrive,
  sameDevice,
} from "./ata";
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

/** PxSCTL: what isn't DET or IPM (the speed allowed); IPM: the link never sleeps, as leaving that is a PhyRdy change too. */
const SCTL_KEPT = 0xf0;
const SCTL_NO_SLEEP = 3 << 8;

/** PxSERR: PhyRdy changed, and COMINIT came: what PxIS's PRCS and PCS show, which go only when these are cleared. */
const SERR_N = 1 << 16;
const SERR_X = 1 << 26;

const SIG_ATA = 0x00000101;
const SIG_ATAPI = 0xeb140101;
const SIG_SEMB = 0xc33c0101;
const SIG_PM = 0x96690101;

const FIS_H2D = 0x27;
const FIS_AREA = 256;
const TABLE = 0x80 + 16; // the command FIS, the packet, one PRD entry
const BOUNCE = 128 * 1024;
const TWO_32 = 4294967296;

/** How long a device may take to be ready (a disk to spin up), and after a reset that didn't help (ms). */
const SPIN_UP_MS = 30000;
const AGAIN_MS = 10000;
/** How long after the start a port's disk is held back for those of the ports before it (ms). */
const ORDER_MS = 2500;

/** What some controllers can't do, though they say so (or don't say). */
type Quirks = {
  /** MSIs that don't arrive. */
  noMsi?: boolean;
  /** 64-bit addresses. */
  only32?: boolean;
  /** 256 sectors in a command. */
  max255?: boolean;
};
function quirksOf(f: PciFunction | null): Quirks {
  if (f === null) return {};
  switch (f.vendorId * 65536 + f.deviceId) {
    case 0x10024380: // ATI SB600
      return { noMsi: true, only32: true, max255: true };
    case 0x11ab6121: // Marvell 88SE6121
    case 0x11ab6145: // Marvell 88SE6145
    case 0x144d1600: // Samsung's SSDs in MacBooks
    case 0x144da800:
      return { noMsi: true };
  }
  // NVIDIA MCP65's first revisions.
  if (
    f.vendorId === 0x10de &&
    ((f.deviceId >= 0x044c && f.deviceId <= 0x044f) ||
      (f.deviceId >= 0x045c && f.deviceId <= 0x045f)) &&
    (f.revision === 0xa1 || f.revision === 0xa2)
  )
    return { noMsi: true };
  return {};
}

const SPEEDS = ["", "1.5 Gb/s", "3 Gb/s", "6 Gb/s"];

/** Polls `done` every millisecond for up to `ms`: whether it came true. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (let i = 0; i <= ms; i++) {
    if (done()) return true;
    await sleep(1);
  }
  return done();
}

type Pending = {
  /** An ATAPI packet's: DF isn't an error there (older drives have another bit in its place). */
  packet: boolean;
  resolve: () => void;
  reject: (e: Error) => void;
};

class AhciPort implements AtaTransport {
  readonly where: string;
  readonly maxBytes: number;
  private readonly base: number;
  private list: DmaBuffer | null = null;
  private fis: DmaBuffer | null = null;
  private table: DmaBuffer | null = null;
  private bounce: DmaBuffer | null = null;
  private pending: Pending | null = null;
  /** Commands wait their turn here: one at a time per port. */
  private turn: Promise<void> = Promise.resolve();
  /** The device has to be reset, and asked who it is, before it gets another command. */
  private unsure = false;
  /** Why it gets none any more. */
  private over: string | null = null;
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
    this.maxBytes = hba.quirks.max255 ? 255 * 512 : BOUNCE;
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

  /** Commands accepted, and interrupts on. */
  private startCommands(): void {
    if (this.over !== null) throw new GoneError(this.over);
    let cmd = this.r(P_CMD) | CMD_ST;
    if (this.drive !== null && this.drive.identity.atapi) cmd |= CMD_ATAPI;
    this.w(P_CMD, cmd);
    this.w(P_IE, IS_WANTED);
  }

  /** Waits for the device to be ready (its TFD neither busy nor asking for data). */
  private async ready(ms: number): Promise<boolean> {
    const free = (): boolean => (this.r(P_TFD) & (ST_BSY | ST_DRQ)) === 0;
    await until(() => free() || this.over !== null, ms);
    return free();
  }

  /** Gives the port its memory and looks for a device: whether one is there and ready. */
  async init(): Promise<boolean> {
    await this.stop(true);
    const s64 = this.hba.wide;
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
    if (this.hba.staggered) cmd |= CMD_SUD;
    this.w(P_SCTL, (this.r(P_SCTL) & SCTL_KEPT) | SCTL_NO_SLEEP);
    this.w(P_CMD, (cmd & ~(0xf << 28)) | CMD_ICC_ACTIVE);
    // A device answers within 10 ms of spin-up (the PHY's COMINIT).
    if (!(await until(() => this.present(), 20))) {
      if ((this.r(P_SSTS) & 0xf) === 0) return false;
      await this.comreset();
      if (!this.present()) return false;
    }
    this.w(P_SERR, 0xffffffff);
    if (!(await this.ready(SPIN_UP_MS))) {
      await this.comreset();
      if (!(await this.ready(AGAIN_MS)))
        throw new Error(`the device on ${this.where} stays busy`);
    }
    return true;
  }

  /** The device's signature (from its first D2H FIS after reset). */
  signature(): number {
    return this.r(P_SIG);
  }

  /** Starts it, with a device that's ready: what happens to the link from now on counts. */
  run(): void {
    this.w(P_SERR, 0xffffffff);
    this.w(P_IS, 0xffffffff);
    this.unsure = false;
    this.startCommands();
  }

  /** A COMRESET through SControl: the link and the device start over. ST must be clear. */
  private async comreset(): Promise<void> {
    const sctl = (this.r(P_SCTL) & SCTL_KEPT) | SCTL_NO_SLEEP;
    this.w(P_SCTL, sctl | 1);
    await sleep(2);
    this.w(P_SCTL, sctl);
    await until(() => this.present(), 1000);
    this.w(P_SERR, 0xffffffff);
  }

  /** After an error: stopped, errors cleared, the device reset if it stays busy (or `hard`), started again. */
  private async recover(hard: boolean): Promise<void> {
    await this.stop(false).catch(() => (hard = true));
    const link = this.r(P_SERR) & (SERR_N | SERR_X);
    if (hard || link || this.unsure || !(await this.ready(100)))
      return this.restart();
    this.w(P_SERR, 0xffffffff);
    this.w(P_IS, 0xffffffff);
    this.startCommands();
  }

  /**
   * Resets the device, and starts the port again once it's ready and known
   * to be the one it was. A GoneError: there's none, or it doesn't come
   * back (which the next command tries again).
   */
  private async restart(): Promise<void> {
    if (this.over !== null) throw new GoneError(this.over);
    this.unsure = true;
    // (A reset changes the link, which isn't news.)
    this.w(P_IE, 0);
    await this.stop(false).catch(() => {});
    await this.comreset();
    if (!this.present()) throw new GoneError(`${this.where}: no device`);
    if (!(await this.ready(SPIN_UP_MS)))
      throw new GoneError(
        `the device on ${this.where} stays busy after a reset`,
      );
    this.run();
    if (this.drive === null) return;
    let same: boolean;
    try {
      same = await this.same(this.drive);
    } catch (e) {
      this.unsure = true;
      if (e instanceof GoneError) throw e;
      throw new AtaError(
        0,
        0,
        true,
        `${this.where}: after a reset, IDENTIFY failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (same) return;
    this.halt("has another device now");
    this.found = "another device than at the start (not driven)";
    print(`${this.where}: ${this.found}`);
    this.drive.detach();
    throw new GoneError(this.over!);
  }

  /** Whether the device in the port is still `drive`. */
  private async same(drive: AtaDrive): Promise<boolean> {
    const { atapi } = drive.identity;
    if ((this.signature() === SIG_ATAPI) !== atapi) return false;
    const now = await identify(
      (tf, dir, data, ms) => this.send(tf, null, dir, data, ms),
      atapi,
    );
    return sameDevice(now, drive.identity);
  }

  reset(): Promise<void> {
    return this.exclusive(() => this.restart());
  }

  /** The interrupt: what PxIS says (cleared), and whether the command in slot 0 is done. */
  service(): void {
    const is = this.r(P_IS);
    const link = (is & (IS_PCS | IS_PRCS)) !== 0;
    if (link) {
      this.w(P_SERR, SERR_N | SERR_X);
      this.unsure = true;
    }
    this.w(P_IS, is);
    const p = this.pending;
    if (p === null) return;
    if (link) {
      // (That CI's bit is clear says nothing: a device that has just come clears it, too.)
      this.pending = null;
      p.reject(new AtaError(0, 0, true, `${this.where}: the link went down`));
      return;
    }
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
      // (A device fault alone, without ERR, is no error to the HBA.)
      const status = this.r(P_TFD) & 0xff;
      if (!p.packet && status & ST_DF) p.reject(new AtaError(status, 0, false));
      else p.resolve();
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
    return this.exclusive(async () => {
      await this.issue(tf, null, dir, data, ms);
    });
  }

  packet(
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    features: number,
    ms: number,
  ): Promise<number> {
    // PACKET: for PIO, LBA 8..23 is the byte count per DRQ block.
    const bytes = data !== null ? Math.min(data.length, 0xfffe) : 0;
    return this.exclusive(() =>
      this.issue(
        { command: 0xa0, features, lba: bytes << 8 },
        cdb,
        dir,
        data,
        ms,
      ),
    );
  }

  /** Sends a command, to a device that's known to be the right one; after a failure the port is as it should be for the next. */
  private async issue(
    tf: TaskFile,
    cdb: Uint8Array | null,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    if (this.over !== null) throw new GoneError(this.over);
    if (this.unsure) await this.restart();
    try {
      return await this.send(tf, cdb, dir, data, ms);
    } catch (e) {
      // (What this throws says that trying again is no use.)
      await this.recover(e instanceof AtaError && e.timeout);
      throw e;
    }
  }

  /** Sends a command and waits for its end: how many bytes came (`dir` "in"). */
  private async send(
    tf: TaskFile,
    cdb: Uint8Array | null,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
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
      (resolve, reject) =>
        (this.pending = { packet: cdb !== null, resolve, reject }),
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
    } finally {
      watchdog.cancel();
    }
    dmaBarrier();
    if (dir !== "in" || data === null) return 0;
    // PRDBC: what came; ATAPI may send less than asked (the rest is zeros).
    const got = Math.min(list.r32(4), bytes);
    if (cdb === null && got !== bytes)
      throw new AtaError(
        0,
        0,
        false,
        `${this.where}: ${got} of ${bytes} bytes came`,
      );
    data.set(bounce.u8.subarray(0, got));
    data.fill(0, got);
    return got;
  }

  /** Nothing is sent any more: what's under way and what's still to come fails. */
  halt(why: string): void {
    this.over ??= `${this.where} ${why}`;
    this.w(P_IE, 0);
    this.w(P_CMD, this.r(P_CMD) & ~CMD_ST);
    const p = this.pending;
    this.pending = null;
    if (p !== null) p.reject(new GoneError(this.over));
  }
}

let nextAta = 1;

class Ahci {
  readonly regs: Phys;
  readonly quirks: Quirks;
  private cap = 0;
  ports: AhciPort[] = [];
  private vectors: PciVectors | null = null;
  private stopped = false;
  problem: string | null = null;
  private version = "";
  private started = false;

  constructor(private readonly dev: Device) {
    dev.pciEnable(true);
    this.quirks = quirksOf(dev.pci);
    this.regs = dev.memBar(5);
  }

  private r(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }

  /** It takes 64-bit addresses. */
  get wide(): boolean {
    return (this.cap & CAP_S64A) !== 0 && !this.quirks.only32;
  }
  get staggered(): boolean {
    return (this.cap & CAP_SSS) !== 0;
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
      kinds: this.quirks.noMsi ? ["intx"] : ["msi", "intx"],
    });
    this.w(IS, 0xffffffff);
    this.w(GHC, GHC_AE | GHC_IE);

    // Every port at once: what's there, ready and identified. Then their
    // disks, in the ports' order, for as long as that's worth waiting.
    const late = sleep(ORDER_MS);
    let before: Promise<void> = Promise.resolve();
    for (const p of this.ports) {
      const turn = Promise.race([before, late]);
      before = Promise.all([
        before,
        this.probe(p)
          .then(() => turn)
          .then(() => this.add(p)),
      ]).then(() => {});
    }
    await before;
    this.started = true;
  }

  /** Adds the disk of a port that has one. */
  private async add(p: AhciPort): Promise<void> {
    if (p.drive === null || this.stopped) return;
    try {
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
    } catch (e) {
      p.drive = null;
      this.failed(p, e);
    }
  }

  private failed(p: AhciPort, e: unknown): void {
    if (this.stopped) return;
    p.found = `failed: ${e instanceof Error ? e.message : String(e)}`;
    print(`ahci ${this.dev.name}: port ${p.index}: ${p.found}`);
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
      this.failed(p, e);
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
      p.halt("was stopped");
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
    return `AHCI ${this.version}, ${this.ports.length} ports (${used} in use), ${this.wide ? "64" : "32"}-bit DMA${irq}`;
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
