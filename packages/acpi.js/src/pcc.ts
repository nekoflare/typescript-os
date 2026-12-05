// The Platform Communications Channel (ACPI 6.5, chapter 14): commands
// sent to the platform (a BMC, firmware on another processor) through a
// PCCT subspace's shared memory and doorbell. PccHandler is the PCC
// address space's handler: AML fills a PCC region (installRegionHandler(
// aml, SPACE_PCC, handler)), and writing its command sends it.
import type { Register } from "./devices.js";
import type { Host, RegionHandler } from "./host.js";
import type { Interpreter } from "./interpreter.js";
import { SPACE_IO, SPACE_MEMORY } from "./objects.js";
import type { Region } from "./objects.js";
import type { Mask, PccRegister, PccSubspace, Pcct } from "./tables.js";
import { num } from "./u64.js";

// A generic subspace's (types 0-2) shared memory: its signature, then a
// 16-bit command and a 16-bit status, whose bit 0 is "command complete"
// and bit 2 "error". An extended one's (types 3 and 4): its signature,
// flags, length and command, 32 bits each, then a 32-bit status; its
// completion and errors are registers of the PCCT's.
const SIGNATURE = 0x50434300;
const GENERIC_STATUS = 6;
const COMPLETE = 1;
const ERROR = 4;

/** How many times its nominal latency a command may take before it's given up. */
const LATENCY_TIMES = 500;
/** And at least this long, in milliseconds. */
const MIN_TIMEOUT_MS = 10;

/** A register's width in bits (its access size's, else its own). */
function widthOf(r: Register): number {
  if (r.accessSize >= 1 && r.accessSize <= 4) return 8 << (r.accessSize - 1);
  return r.bitWidth;
}

/** Reads a SystemMemory or SystemIO register, of up to 64 bits (two accesses past 32), as halves. */
export function readRegister(host: Host, r: Register): Mask {
  const w = widthOf(r);
  if (w === 64) {
    return {
      lo: access(host, r.space, r.address, 32, null),
      hi: access(host, r.space, r.address + 4, 32, null),
    };
  }
  return { lo: access(host, r.space, r.address, w, null), hi: 0 };
}

/** Writes a SystemMemory or SystemIO register, of up to 64 bits. */
export function writeRegister(host: Host, r: Register, v: Mask): void {
  const w = widthOf(r);
  if (w === 64) {
    access(host, r.space, r.address, 32, v.lo);
    access(host, r.space, r.address + 4, 32, v.hi);
  } else {
    access(host, r.space, r.address, w, v.lo);
  }
}

function access(
  host: Host,
  space: number,
  address: number,
  width: number,
  value: number | null,
): number {
  if (width !== 8 && width !== 16 && width !== 32) {
    throw new Error(`a register of ${width} bits`);
  }
  if (space === SPACE_MEMORY) {
    if (value === null) {
      if (host.readMemory === undefined) throw new Error("no memory access");
      return host.readMemory(address, width) >>> 0;
    }
    if (host.writeMemory === undefined) throw new Error("no memory access");
    host.writeMemory(address, width, value >>> 0);
    return 0;
  }
  if (space === SPACE_IO) {
    if (value === null) {
      if (host.readIo === undefined) throw new Error("no I/O ports");
      return host.readIo(address, width) >>> 0;
    }
    if (host.writeIo === undefined) throw new Error("no I/O ports");
    host.writeIo(address, width, value >>> 0);
    return 0;
  }
  throw new Error(`a register in address space ${space}`);
}

/** A PCC register's read, kept where its preserve mask says, with its set mask's bits set, written back. */
function ring(host: Host, p: PccRegister): void {
  if (p.register === null) return;
  const v = readRegister(host, p.register);
  writeRegister(host, p.register, {
    lo: ((v.lo & p.preserve.lo) | p.set.lo) >>> 0,
    hi: ((v.hi & p.preserve.hi) | p.set.hi) >>> 0,
  });
}

/** Whether a register has any of the mask's bits set (false if there's no register). */
function anySet(host: Host, check: { register: Register | null; mask: Mask }) {
  if (check.register === null) return false;
  const v = readRegister(host, check.register);
  return (v.lo & check.mask.lo) !== 0 || (v.hi & check.mask.hi) !== 0;
}

/**
 * The PCC address space's handler, for the subspaces of a PCCT
 * (parsePcct): a PCC region's buffer is copied into its subspace's shared
 * memory after the signature, the command is sent by the doorbell, waited
 * for (polled: by the status's "command complete" bit, or an extended
 * subspace's command complete register), and what the platform left in the
 * shared memory is copied back into the buffer. The subspace's minimum
 * turnaround is kept between commands; a command that isn't done in 500
 * times its nominal latency (10 ms at least), or that the platform says
 * failed, throws, which fails what the AML was doing.
 */
export class PccHandler implements RegionHandler {
  private mapped = new Set<number>();
  /** When each subspace's last command was done (host.now()). */
  private lastDone = new Map<number, number>();

  constructor(
    readonly aml: Interpreter,
    readonly pcct: Pcct,
  ) {}

  read(region: Region): number {
    throw new Error(`${region.node.path()}: PCC is read through its buffer`);
  }

  write(region: Region): void {
    throw new Error(`${region.node.path()}: PCC is written through its buffer`);
  }

  send(region: Region, buffer: Uint8Array): void {
    this.command(num(region.offset), buffer);
  }

  /**
   * Sends a command through subspace `index`: `buffer` is what's in its
   * shared memory after the signature (command, status, its own space,
   * as its type lays them out), and is replaced with what's there once
   * the command is done.
   */
  command(index: number, buffer: Uint8Array): void {
    const s = this.pcct.subspaces[index];
    if (s === undefined) throw new Error(`no PCC subspace ${index}`);
    if (s.type > 4 || s.base === 0 || s.length < 8) {
      throw new Error(`PCC subspace ${index} can't take commands`);
    }
    const host = this.aml.host;
    if (host.readMemory === undefined || host.writeMemory === undefined) {
      throw new Error("PCC needs memory access");
    }
    if (!this.mapped.has(index)) {
      if (host.mapMemory !== undefined) host.mapMemory(s.base, s.length, true);
      this.mapped.add(index);
    }
    const n = Math.min(buffer.length, s.length - 4);
    const extended = s.type >= 3;
    // Its turnaround since the last command first. (Each is waited for, so
    // none is still in flight; firmware needn't have set "command
    // complete" before the first.)
    const last = this.lastDone.get(index);
    if (last !== undefined) {
      const until = last + s.minTurnaround / 1000;
      while (host.now() < until) {
        if (host.stall !== undefined) host.stall(1);
      }
    }
    host.writeMemory(s.base, 32, (SIGNATURE | index) >>> 0);
    for (let i = 0; i < n; i++) host.writeMemory(s.base + 4 + i, 8, buffer[i]);
    if (extended) {
      if (s.commandUpdate !== null) ring(host, s.commandUpdate);
    } else {
      // Not complete until the platform says so.
      const st = host.readMemory(s.base + GENERIC_STATUS, 16);
      host.writeMemory(s.base + GENERIC_STATUS, 16, st & ~COMPLETE & 0xffff);
    }
    if (s.doorbell !== null) ring(host, s.doorbell);
    this.waitDone(s);
    this.lastDone.set(index, host.now());
    for (let i = 0; i < n; i++) buffer[i] = host.readMemory(s.base + 4 + i, 8);
    const failed = extended
      ? s.errorStatus !== null && anySet(host, s.errorStatus)
      : (host.readMemory(s.base + GENERIC_STATUS, 16) & ERROR) !== 0;
    if (failed) throw new Error(`PCC subspace ${index}: the command failed`);
  }

  private done(s: PccSubspace): boolean {
    const host = this.aml.host;
    if (s.type >= 3) {
      // Without a register to check, it's done when it's been rung.
      return s.commandComplete === null || s.commandComplete.register === null
        ? true
        : anySet(host, s.commandComplete);
    }
    return (host.readMemory!(s.base + GENERIC_STATUS, 16) & COMPLETE) !== 0;
  }

  private waitDone(s: PccSubspace): void {
    const host = this.aml.host;
    const end =
      host.now() + Math.max(MIN_TIMEOUT_MS, (s.latency * LATENCY_TIMES) / 1000);
    for (;;) {
      if (this.done(s)) return;
      if (host.now() > end) {
        throw new Error(`PCC subspace ${s.index}'s command timed out`);
      }
      if (host.stall !== undefined) host.stall(10);
    }
  }
}
