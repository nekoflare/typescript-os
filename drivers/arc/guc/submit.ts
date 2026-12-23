// Contexts at GuC (xe/xe_guc_submit.c): registered, given to run, stopped,
// forgotten. No doorbells: every submission is a message. Never two "let it
// run" or "stop it" for one while the first isn't answered.
import { timer } from "@/hw/wait";
import { ArcError } from "../types";
import { ROOM } from "./channel";
import type { Channel } from "./channel";
import type { Guc, Priority } from "./guc";

/** What a context gets unless somebody says otherwise: 1 ms at a time, and 640 ms to let go of the engine. */
export const QUANTUM_US = 1000;
export const PREEMPT_US = 640000;
/** How long GuC may take to stop one (ms): then it's lost. */
export const STOP_MS = 5000;

/** Actions (xe/abi/guc_actions_abi.h). */
const RUN = 0x1000;
const SET_MODE = 0x1001;
const SET_POLICIES = 0x100b;
const REGISTER = 0x4502;
const FORGET = 0x4503;
/** Policies' keys (xe/abi/guc_klvs_abi.h:139), each with one word. */
const POLICY = {
  quantum: 0x2001,
  preempt: 0x2002,
  priority: 0x2003,
  clock: 0x2005,
} as const;
/** It's a context of the kernel driver's, not a virtual function's. */
const FLAG_DRIVERS = 1;
/** GUC_ID_MAX; and what GuC says where it doesn't know whose something is. */
const IDS = 65535;
const NOBODY = 0xffffffff;
/** The type of a bad address where the hardware doesn't say one. */
const NO_TYPE = 0xdeadbeef;

type Context = {
  /** It was given to run; `starting` until GuC says so. */
  on: boolean;
  starting: boolean;
  /** It's being stopped: what stop() gave, which everybody after gets, too. */
  end: Promise<void> | null;
  /** "Stop it" was said, and isn't answered. */
  stopping: boolean;
  /** Who waits for the next thing GuC says of it. */
  heard: () => void;
};

export type Contexts = Pick<Guc, "register" | "submit" | "stop"> & {
  /** GuC is lost: whoever waits hears why, and so does everybody after. */
  fail(why: string): void;
  readonly count: number;
};

/** Guc's register, submit and stop, over that channel; what GuC says of contexts goes to `lost` and `reset`. */
export function contexts(
  channel: Channel,
  reset: (id: number, why: string) => void,
  lost: (why: string) => void,
  say: (line: string) => void,
): Contexts {
  const all = new Map<number, Context>();
  let failed: string | null = null;

  const known = (id: number): Context => {
    if (failed !== null) throw new ArcError(failed);
    const c = all.get(id);
    if (c === undefined) throw new ArcError(`GuC doesn't have context ${id}`);
    return c;
  };
  const policies = (
    id: number,
    list: readonly (readonly [number, number])[],
  ): number[] => [
    SET_POLICIES,
    id,
    ...list.flatMap(([key, value]) => [key * 65536 + 1, value]),
  ];

  /** Until GuC has said something of it that makes `is` so; if it takes too long, GuC is lost. */
  const until = async (
    c: Context,
    is: () => boolean,
    what: string,
  ): Promise<void> => {
    const t = timer(STOP_MS);
    let late = false;
    try {
      while (!is()) {
        if (failed !== null) throw new ArcError(failed);
        if (late) {
          const why = `GuC doesn't ${what} in ${STOP_MS} ms`;
          lost(why);
          throw new ArcError(why);
        }
        const heard = new Promise<void>((done) => (c.heard = done));
        await Promise.race([
          heard,
          t.done.then(() => {
            late = true;
          }),
        ]);
      }
    } finally {
      t.cancel();
    }
  };

  /** What's done once GuC has forgotten one. */
  const forgotten = new Map<number, () => void>();
  const end = async (id: number, c: Context, now: boolean): Promise<void> => {
    let gone = false;
    forgotten.set(id, () => (gone = true));
    if (c.on) {
      if (now) await channel.tell(policies(id, [[POLICY.preempt, 1]]));
      await until(c, () => !c.starting, `start context ${id}`);
      c.stopping = true;
      // Its answer is answered with "forget it" where it's heard, so there
      // has to be room for that one's, too, from now on.
      await channel.tell([SET_MODE, id, 0], ROOM.ran + ROOM.forgotten);
    } else await channel.tell([FORGET, id], ROOM.forgotten);
    await until(c, () => gone, `forget context ${id}`);
    forgotten.delete(id);
    all.delete(id);
  };

  channel.news.set(0x1002, ([id, state]) => {
    const c = all.get(id);
    if (c !== undefined && state === 1 && c.starting) c.starting = false;
    else if (c !== undefined && state === 0 && c.stopping) {
      c.stopping = false;
      channel.tell([FORGET, id]).catch(() => {});
    } else {
      say(`GuC says context ${id} is ${state ? "on" : "off"}, unasked`);
      return;
    }
    c.heard();
  });
  channel.news.set(0x4600, ([id]) => {
    const gone = forgotten.get(id);
    if (gone === undefined) {
      say(`GuC forgot context ${id}, unasked`);
      return;
    }
    gone();
    all.get(id)?.heard();
  });
  /** One that's being stopped anyway is nobody's any more. */
  const bad = (id: number, why: string): void => {
    const c = all.get(id);
    if (c === undefined) say(`context ${id}, which there isn't: ${why}`);
    else if (c.end === null) reset(id, why);
  };
  channel.news.set(0x1008, ([id]) => bad(id, "GuC reset the engine under it"));
  channel.news.set(0x6000, ([id, type]) => {
    const kind =
      type === undefined || type === NO_TYPE ? "" : ` (type ${type})`;
    if (id === NOBODY)
      say(`an address led nowhere, and GuC doesn't know whose${kind}`);
    else bad(id, `an address of its led nowhere${kind}`);
  });
  channel.news.set(0x1009, ([kind, instance, reason]) =>
    lost(
      `GuC can't reset engine ${kind}:${instance} (${(reason ?? 0).toString(16)})`,
    ),
  );
  // There are no spaces whose faults are mended: whoever has one hangs, and
  // is stopped for it.
  channel.news.set(0x6002, ([a = 0, b = 0, c = 0, d = 0]) =>
    say(
      `a page fault: engine ${(a >>> 25) & 7}:${(a >>> 19) & 63}, space ${b >>> 12}, ` +
        `address ${(d * 1048576 + (c >>> 12)).toString(16)}000, access ${c & 3}, kind ${(c >>> 2) & 3}, level ${a & 7}`,
    ),
  );

  return {
    get count() {
      return all.size;
    },
    async register({ id, gucClass, mask, descriptor, priority }) {
      if (failed !== null) throw new ArcError(failed);
      if (!Number.isInteger(id) || id < 0 || id >= IDS || all.has(id))
        throw new ArcError(`context ${id} can't be registered`);
      if (mask === 0) throw new ArcError(`context ${id} is for no engine`);
      all.set(id, {
        on: false,
        starting: false,
        end: null,
        stopping: false,
        heard: () => {},
      });
      const flags = FLAG_DRIVERS;
      const low = descriptor % 4294967296;
      const high = Math.floor(descriptor / 4294967296);
      // Both are put in line at once: nothing comes between them.
      const both = [
        // prettier-ignore
        channel.tell([REGISTER, flags, id, gucClass, mask, 0, 0, 0, 0, 0, low, high]),
        channel.tell(startPolicies(id, priority)),
      ];
      try {
        await Promise.all(both);
      } catch (e) {
        all.delete(id);
        throw e;
      }
    },
    async submit(id) {
      const c = known(id);
      if (c.end !== null) throw new ArcError(`context ${id} is being stopped`);
      if (c.on) return channel.tell([RUN, id]);
      c.on = true;
      c.starting = true;
      return channel.tell([SET_MODE, id, 1], ROOM.ran);
    },
    stop(id, now) {
      const c = known(id);
      c.end ??= end(id, c, now);
      return c.end;
    },
    fail(why) {
      if (failed !== null) return;
      failed = why;
      for (const c of all.values()) c.heard();
    },
  };

  function startPolicies(id: number, priority: Priority): number[] {
    return policies(id, [
      [POLICY.priority, priority],
      [POLICY.quantum, QUANTUM_US],
      [POLICY.preempt, PREEMPT_US],
      [POLICY.clock, 0],
    ]);
  }
}
