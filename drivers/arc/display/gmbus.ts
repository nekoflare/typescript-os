// The monitor's EDID, by the display's I²C controller (display/intel_gmbus.c),
// at 100 kHz, polled. It can only read: the monitor is told which byte to
// begin at by the controller's own index cycle, and nothing is ever written
// to what's behind the wires (an EDID's memory may well be writable). So
// blocks past the second, which want a segment written to another address
// first, aren't read.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import { hex8 } from "../log";
import { GMBUS0, GMBUS1, GMBUS2, GMBUS3, GMBUS4 } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import { DDC_PIN } from "./state";
import type { PortName } from "./state";

const EDID_ADDRESS = 0x50;
const BLOCK = 128;
/** As many as can be read without a segment. */
const MAX_BLOCKS = 2;

// GMBUS1's.
const CLEAR = 0x80000000; // GMBUS_SW_CLR_INT
const GO = 0x40000000; // GMBUS_SW_RDY
const WAIT = 0x02000000; // GMBUS_CYCLE_WAIT
const INDEX = 0x04000000; // GMBUS_CYCLE_INDEX
const STOP = 0x08000000; // GMBUS_CYCLE_STOP
const READ = 1;
// GMBUS2's.
const WAITING = 1 << 14; // GMBUS_HW_WAIT_PHASE
const READY = 1 << 11; // GMBUS_HW_RDY
const NOBODY = 1 << 10; // GMBUS_SATOER
const ACTIVE = 1 << 9; // GMBUS_ACTIVE

/** Nobody acknowledged. */
class Unanswered extends Error {}

/** gmbus_wait (:390): `bit` within 50 ms. */
async function waitFor(card: Card, bit: number): Promise<void> {
  const { regs } = card;
  const start = timeNow();
  for (;;) {
    const late = timeNow() - start >= 50;
    const v = regs.quietly(() => regs.read(GMBUS2));
    if ((v & NOBODY) !== 0) throw new Unanswered("nobody answers");
    if ((v & bit) !== 0) return;
    if (late)
      throw new ArcError(`GMBUS2 is ${hex8(v)} after 50 ms: no ${hex8(bit)}`);
    await sleep(0.5);
  }
}

/** One block, by do_gmbus_xfer (:637). The controller is idle and let go of after, whatever happened. */
async function readBlock(
  card: Card,
  port: PortName,
  n: number,
): Promise<Uint8Array> {
  const { regs } = card;
  const out = new Uint8Array(BLOCK);
  try {
    regs.write(GMBUS4, 0);
    regs.write(GMBUS0, DDC_PIN[port]);
    regs.write(
      GMBUS1,
      GO +
        WAIT +
        INDEX +
        BLOCK * 65536 +
        n * BLOCK * 256 +
        EDID_ADDRESS * 2 +
        READ,
    );
    for (let i = 0; i < BLOCK; i += 4) {
      await waitFor(card, READY);
      const v = regs.quietly(() => regs.read(GMBUS3));
      for (let k = 0; k < 4; k++) out[i + k] = (v >>> (8 * k)) & 0xff;
    }
    await waitFor(card, WAITING);
    regs.write(GMBUS1, STOP + GO);
    await regs.wait(GMBUS2, ACTIVE, 0, 10);
    return out;
  } catch (e) {
    if (regs.gone) throw e;
    // First idle, and only then the error cleared: else the bus stays busy.
    try {
      await regs.wait(GMBUS2, ACTIVE, 0, 10);
    } catch (late) {
      if (regs.gone) throw late;
      card.log.say(`the DDC stays busy: ${(late as Error).message}`);
    }
    regs.write(GMBUS1, CLEAR);
    regs.write(GMBUS1, 0);
    throw e;
  } finally {
    if (!regs.gone) regs.write(GMBUS0, 0);
  }
}

const adds = (b: Uint8Array): boolean =>
  b.reduce((a, v) => a + v, 0) % 256 === 0;

/** Block 0 and the one that follows it if it says so, each checked (its sum), tried twice; null if nobody answers. The controller is idle after, whatever happened. */
export async function readEdid(
  card: Card,
  port: PortName,
): Promise<Uint8Array | null> {
  const blocks: Uint8Array[] = [];
  let count = 1;
  for (let n = 0; n < count; n++) {
    let good: Uint8Array | null = null;
    let why = "";
    for (let tries = 0; tries < 2 && good === null; tries++) {
      try {
        const b = await readBlock(card, port, n);
        if (adds(b) && (n > 0 || (b[0] === 0 && b[1] === 0xff))) good = b;
        else why = "it doesn't add up";
      } catch (e) {
        if (card.regs.gone) throw e;
        why = (e as Error).message;
        if (e instanceof Unanswered && tries > 0 && n === 0) {
          card.log.say(`${port}'s DDC: nobody answers`);
          return null;
        }
      }
    }
    if (good === null) {
      if (n === 0) throw new ArcError(`${port}'s EDID: ${why}`);
      card.log.say(`${port}'s EDID: block ${n} is left out: ${why}`);
      break;
    }
    blocks.push(good);
    if (n === 0) {
      count = Math.min(MAX_BLOCKS, 1 + good[126]!);
      if (1 + good[126]! > MAX_BLOCKS)
        card.log.say(`${port}'s EDID has ${1 + good[126]!} blocks: 2 are read`);
    }
  }
  const all = new Uint8Array(blocks.length * BLOCK);
  blocks.forEach((b, i) => all.set(b, i * BLOCK));
  return all;
}
