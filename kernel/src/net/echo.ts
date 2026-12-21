// Echo requests that wait for their replies, ICMP's and ICMPv6's alike
// (stack.ts's ping sends them; its icmpInput and ip6.ts's say what came).
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import type { IpAddress } from "./addr";

export type PingResult =
  | { kind: "reply"; from: IpAddress; ttl: number; bytes: number; ms: number }
  | { kind: "error"; from: IpAddress; message: string }
  | { kind: "timeout" };

type Waiter = {
  dst: IpAddress;
  /** Whether anyone may answer: it went to a group, or was broadcast. */
  anyone: boolean;
  resolve: (r: PingResult) => void;
  sent: number;
};
const waiting = new Map<number, Waiter>();
const keyOf = (id: number, seq: number): number =>
  ((id & 0xffff) << 16) | (seq & 0xffff);

/** Sends an echo request with `send` and waits up to `timeout` ms for what comes of it. */
export async function echo(
  dst: IpAddress,
  anyone: boolean,
  id: number,
  seq: number,
  timeout: number,
  send: () => Promise<void>,
): Promise<PingResult> {
  const key = keyOf(id, seq);
  let resolve!: (r: PingResult) => void;
  const result = new Promise<PingResult>((res) => (resolve = res));
  const sent = timeNow();
  waiting.set(key, { dst, anyone, resolve, sent });
  try {
    await send();
  } catch (e) {
    waiting.delete(key);
    throw e;
  }
  const left = Math.max(0, timeout - (timeNow() - sent));
  void sleep(left).then(() => {
    if (waiting.get(key)?.resolve === resolve) {
      waiting.delete(key);
      resolve({ kind: "timeout" });
    }
  });
  return result;
}

export function echoReplied(
  id: number,
  seq: number,
  from: IpAddress,
  ttl: number,
  bytes: number,
): void {
  const key = keyOf(id, seq);
  const w = waiting.get(key);
  if (w === undefined || (w.dst !== from && !w.anyone)) return;
  waiting.delete(key);
  w.resolve({ kind: "reply", from, ttl, bytes, ms: timeNow() - w.sent });
}

/** The request that went to `dst` didn't get there, `from` says. */
export function echoFailed(
  id: number,
  seq: number,
  dst: IpAddress,
  from: IpAddress,
  message: string,
): void {
  const key = keyOf(id, seq);
  const w = waiting.get(key);
  if (w === undefined || w.dst !== dst) return;
  waiting.delete(key);
  w.resolve({ kind: "error", from, message });
}
