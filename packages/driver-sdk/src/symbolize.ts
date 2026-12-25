// The addresses in a kernel's log that are in a driver's code, as lines of its
// TypeScript. A crash is logged as
//
//   CPU exception 0xe (page fault) at rip 0xffffffffc0023c1a, ...
//   backtrace: 0xffffffffc0023c1a 0xffffffff80112233 ...
//
// and where the driver's code is was said when it was loaded. What its lines
// are, dist/NAME.sys.debug knows.
import fs from "node:fs";
import path from "node:path";
import { link } from "./check.ts";
import { BuildError, run, tool } from "./tools.ts";

const LOADED =
  /drivers: loaded \/boot\/drivers\/other\/(\S+)\.sys at (0x[0-9a-f]+), (\d+) bytes of code/i;

type Frame = { FunctionName: string; FileName: string; Line: number };
type Code = { from: bigint; to: bigint; debug: string };

/** The driver's name for a function whose name in C jsc made (jsc/src/cbuild.ts's mangle). */
function nameOf(c: string): string {
  // (jsosc is what jsc was called.)
  if (c === "jsc_body" || c === "jsosc_body") return "top level";
  const m = /^js_Z(.*?)_Z\d+(_co)?$/.exec(c);
  if (m === null) return c;
  return m[1].replace(/__|_([0-9a-f]{4})/g, (_, code?: string) =>
    code === undefined ? "_" : String.fromCharCode(parseInt(code, 16)),
  );
}

export class Symbolizer {
  private readonly loaded = new Map<string, Code>();
  private readonly dist: string;

  constructor(dir: string) {
    this.dist = path.join(dir, "dist");
  }

  /** What there's to say of a line of the log: further lines. */
  line(text: string): string[] {
    const load = LOADED.exec(text);
    if (load !== null) return this.load(load[1], load[2], Number(load[3]));
    if (this.loaded.size === 0) return [];
    // (A backtrace's are where calls return to: the call is before that.)
    const back = text.startsWith("backtrace:") ? 1n : 0n;
    const out: string[] = [];
    for (const [address] of text.matchAll(/\b0x[0-9a-f]{9,16}\b/gi)) {
      const at = BigInt(address);
      const code = [...this.loaded.values()].find(
        (c) => at >= c.from && at < c.to,
      );
      if (code === undefined) continue;
      const where = this.where(code, at - code.from - back);
      if (where === null) return out;
      out.push(`    ${address} ${where}`);
    }
    return out;
  }

  private load(name: string, at: string, size: number): string[] {
    const sys = path.join(this.dist, `${name}.sys`);
    // (Another driver's, which isn't this folder's.)
    if (!fs.existsSync(sys) || !fs.existsSync(`${sys}.debug`)) return [];
    const from = BigInt(at);
    this.loaded.set(name, {
      from,
      to: from + BigInt(size),
      debug: `${sys}.debug`,
    });
    const now = link(fs.readFileSync(sys)).segments[0].bytes.length;
    return now === size
      ? []
      : [
          `    (dist/${name}.sys has been built anew since, so the lines may be others)`,
        ];
  }

  private where(code: Code, offset: bigint): string | null {
    // (The driver's code is one section, .text, at its beginning.)
    const out = run(
      tool.symbolizer(),
      [
        `--obj=${code.debug}`,
        "--output-style=JSON",
        "--relativenames",
        `0x${offset.toString(16)}`,
      ],
      "naming an address",
      this.dist,
    );
    const [{ Symbol: frames = [] }] = JSON.parse(out) as { Symbol?: Frame[] }[];
    // What the SDK's C has was inlined into the driver's: that's what's looked for.
    const own = (x: Frame): boolean => !/(^|\/)tsos-driver\//.test(x.FileName);
    const f = frames.find(own) ?? frames[0];
    if (f === undefined || !f.FileName) return "somewhere in the driver";
    const file = path.normalize(f.FileName);
    return `${nameOf(f.FunctionName)} (${file}${f.Line > 0 ? `:${f.Line}` : ""})`;
  }
}

/** A log with those lines put into it. */
export function symbolize(log: string, dir: string): string {
  const s = new Symbolizer(dir);
  let known = false;
  const out: string[] = [];
  for (const line of log.split("\n")) {
    out.push(line, ...s.line(line.replace(/\r$/, "")));
    known ||= LOADED.test(line);
  }
  if (!known)
    throw new BuildError(
      `error: the log doesn't say where a driver is ("drivers: loaded /boot/drivers/other/NAME.sys at 0x..."): it has to be there from the start`,
    );
  return out.join("\n");
}
