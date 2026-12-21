// speedtest: how fast the connection is, against Cloudflare's speed test
// (speed.cloudflare.com, whose __down?bytes=N sends N bytes and whose __up
// takes them), as speedtest-cli says it. The latency is TCP's: the time a
// connection takes (SYN to SYN-ACK), the median of a few, and its jitter
// the mean difference between one and the next. Downloads and uploads grow
// tenfold until one takes long enough to have left slow start behind; the
// rate is the best of those that took a second or more. A download's time
// is from the response's head to its end; an upload's from the request's
// first byte to the response's head, less a round trip. https: isn't
// checked yet (http.ts), which doesn't matter for bytes that mean nothing.
import { formatIp } from "@/net/addr";
import { DnsError, lookup } from "@/net/dns";
import { request } from "@/net/http";
import type { HttpResponse } from "@/net/http";
import { TcpSocket } from "@/net/socket";
import { performance } from "@/globals";
import type { Ctx } from "./terminal";

const HOST = "speed.cloudflare.com";
const PINGS = 5;
const DOWN_SIZES = [1e5, 1e6, 1e7, 2.5e7, 5e7];
const UP_SIZES = [1e5, 1e6, 1e7, 2.5e7];
/** A transfer this long (ms) is long enough: no bigger one. */
const LONG_ENOUGH = 4000;
/** A direction's tests start no new transfer after this long (ms). */
const PHASE_MAX = 12000;
/** How often the rate shown is updated (ms). */
const SHOW_EVERY = 100;
const CHUNK = 64 * 1024;

const USAGE = [
  "usage: speedtest [--no-download] [--no-upload]",
  `  Measures latency, download and upload speed against ${HOST}.`,
];

class Interrupted extends Error {}

const mbps = (bytes: number, ms: number) =>
  (bytes * 8) / Math.max(ms, 1) / 1000;
const fmt = (rate: number) => rate.toFixed(2);

export async function speedtestCommand(a: string[], c: Ctx): Promise<void> {
  let down = true,
    up = true;
  for (const f of a) {
    if (f === "--no-download") down = false;
    else if (f === "--no-upload") up = false;
    else if (f === "-h" || f === "--help")
      return USAGE.forEach((l) => c.out(l));
    else {
      c.out(`speedtest: unknown option ${f}`, "red");
      return c.out(USAGE[0], "red");
    }
  }

  // Ctrl+C: the socket in use aborts, and whatever's awaited ends.
  let sock: TcpSocket | null = null;
  let stopWith: ((e: Error) => void) | null = null;
  const stopped = new Promise<never>((_, reject) => (stopWith = reject));
  stopped.catch(() => {});
  c.job.stop = () => {
    sock?.abort("Interrupted");
    stopWith?.(new Interrupted("Interrupted"));
  };
  const race = <T>(p: Promise<T>): Promise<T> => {
    p.catch(() => {});
    return Promise.race([p, stopped]);
  };
  const onSocket = (s: TcpSocket) => {
    sock = s;
    if (c.job.cancelled) s.abort("Interrupted");
  };
  const now = () => performance.now();

  /** A line whose text changes as a test goes. */
  const live = (text: string) => {
    c.out(text);
    const line = c.st.lines[c.st.lines.length - 1];
    let shown = 0;
    return (t: string, force = false) => {
      if (c.redirected && !force) return;
      if (!force && now() - shown < SHOW_EVERY) return;
      shown = now();
      line.text = t;
      c.redraw();
    };
  };

  /** Reads a body to its end, telling `tick` the bytes so far. */
  const drain = async (res: HttpResponse, tick?: (n: number) => void) => {
    const it = res.body[Symbol.asyncIterator]();
    let n = 0;
    for (;;) {
      const next = await race(it.next());
      if (next.done) return n;
      n += next.value.length;
      tick?.(n);
    }
  };

  const check = (res: HttpResponse) => {
    if (res.status !== 200)
      throw new Error(
        `${HOST} answered ${res.status} ${res.statusText}`.trim(),
      );
  };

  try {
    c.out(`Retrieving ${HOST} configuration...`);
    const { addresses } = await race(lookup(HOST));
    const meta = await race(
      request({
        url: `https://${HOST}/__down?bytes=0`,
        insecure: true,
        onSocket,
        timeout: 15000,
      }),
    );
    check(meta);
    await drain(meta);
    const from = meta.header("cf-meta-ip");
    let city = meta.header("city");
    try {
      if (city !== null) city = decodeURIComponent(city);
    } catch {
      // As it came, then.
    }
    const place = [city, meta.header("country")].filter((x) => x).join(", ");
    if (from !== null)
      c.out(`Testing from ${from}${place ? ` (${place})` : ""}...`);
    // Which of Cloudflare's data centers answered: also the end of CF-RAY.
    const colo =
      meta.header("colo") ??
      /-([A-Z]{3})$/.exec(meta.header("cf-ray") ?? "")?.[1];

    // Latency: how long a TCP connection takes.
    const times: number[] = [];
    // (The address that's to be measured is whichever answers.)
    const first = await race(
      TcpSocket.connect(addresses, 443, { timeout: 10000 }),
    );
    const ip = first.remoteAddress;
    first.close();
    for (let k = 0; k < PINGS; k++) {
      const t0 = now();
      const s = await race(TcpSocket.connect(ip, 443, { timeout: 10000 }));
      times.push(now() - t0);
      s.close();
    }
    const sorted = [...times].sort((x, y) => x - y);
    const rtt = sorted[sorted.length >> 1];
    let jitter = 0;
    for (let k = 1; k < times.length; k++)
      jitter += Math.abs(times[k] - times[k - 1]);
    jitter /= times.length - 1;
    c.out(
      `Hosted by Cloudflare${colo ? ` (${colo})` : ""} [${formatIp(ip)}]: ${rtt.toFixed(1)} ms (jitter ${jitter.toFixed(1)} ms)`,
    );

    /** One direction: transfers of each size until one is long enough; the best rate. */
    const phase = async (
      label: string,
      sizes: number[],
      run: (
        size: number,
        show: (rate: number) => void,
      ) => Promise<[bytes: number, ms: number]>,
    ) => {
      const set = live(`${label}: ...`);
      const started = now();
      let best = 0,
        last = 0;
      for (const size of sizes) {
        const [bytes, ms] = await run(size, (r) =>
          set(`${label}: ${fmt(r)} Mbit/s ...`),
        );
        last = mbps(bytes, ms);
        if (ms >= 1000) best = Math.max(best, last);
        if (ms >= LONG_ENOUGH || now() - started > PHASE_MAX) break;
      }
      set(`${label}: ${fmt(best > 0 ? best : last)} Mbit/s`, true);
    };

    if (down)
      await phase("Download", DOWN_SIZES, async (size, show) => {
        const res = await race(
          request({
            url: `https://${HOST}/__down?bytes=${size}`,
            insecure: true,
            onSocket,
            timeout: 15000,
          }),
        );
        check(res);
        const t0 = now();
        const n = await drain(res, (got) => show(mbps(got, now() - t0)));
        return [n, now() - t0];
      });

    if (up)
      await phase("Upload", UP_SIZES, async (size, show) => {
        let t0 = 0;
        const zeros = new Uint8Array(CHUNK);
        async function* body() {
          for (let sent = 0; sent < size;) {
            const n = Math.min(CHUNK, size - sent);
            yield zeros.subarray(0, n);
            sent += n;
            show(mbps(sent, now() - t0));
          }
        }
        const res = await race(
          request({
            url: `https://${HOST}/__up`,
            method: "POST",
            headers: [
              ["Content-Type", "application/octet-stream"],
              ["Content-Length", String(size)],
            ],
            body: body(),
            insecure: true,
            onSocket,
            onConnected: () => (t0 = now()),
            timeout: 15000,
          }),
        );
        const ms = now() - t0 - rtt;
        check(res);
        await drain(res);
        return [size, ms];
      });
  } catch (e) {
    (sock as TcpSocket | null)?.abort("Interrupted");
    if (e instanceof Interrupted || c.job.cancelled) return;
    if (e instanceof DnsError)
      return c.out(`speedtest: could not resolve ${HOST}: ${e.message}`, "red");
    c.out(`speedtest: ${e instanceof Error ? e.message : String(e)}`, "red");
  } finally {
    c.job.stop = null;
  }
}
