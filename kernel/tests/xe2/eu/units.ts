// The units that messages go to: memory (LSC), the sampler, the render cache
// and the URB, as far as shaders here have use for them. What a descriptor's
// bits say is from Mesa: brw_eu.h, brw_eu_defines.h, gen_enums.h,
// brw_sampler.c (which parameters a sampler message has, and in which order).
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import { SFID } from "../../../src/gfx/xe2/machine";
import type { Send } from "../../../src/gfx/xe2/machine";
import { key, sampled, texel, word } from "../world";
import type { Picture, World } from "../world";
import { handleOf, SCRATCH, toFloat } from "./start";

const bits = (x: number, high: number, low: number): number =>
  (x >>> low) & (2 ** (high - low + 1) - 1);

/** What a unit has to do with registers. */
export type Port = {
  /** Lanes the message is for: a bit each. */
  mask: number;
  /** Of how many: 1 for one that's for all lanes. */
  exec: number;
  noMask: boolean;
  /** A word (or half of one, by its byte) of the payload's nth register. */
  word(nth: number, i: number): number;
  half(nth: number, i: number): number;
  /** Puts a word into the nth register that comes back. */
  give(nth: number, i: number, value: number): void;
  /** Says it isn't as it should be. */
  fault(what: string): void;
};

export class Units {
  readonly scratch: Uint32Array;
  /** By lane, a vertex's entry. */
  readonly urb: Uint32Array[];
  /** By target, component and lane. */
  readonly targets: Uint32Array[][] = [];
  /** Lanes whose pixels were written, and the samples of each. */
  written = 0;
  readonly samples = new Uint32Array(16).fill(15);

  constructor(
    private readonly shader: CompiledShader,
    private readonly world: World,
    private readonly several: boolean,
    private readonly exact: boolean,
  ) {
    this.scratch = new Uint32Array(shader.scratch / 4).fill(0xbadc0de5);
    const slots = shader.vertex?.entrySlots ?? 0;
    this.urb = Array.from({ length: 16 }, () => new Uint32Array(slots * 4));
  }

  /** `ex`: the extended descriptor, wherever it's from. */
  send(s: Send, desc: number, ex: number, p: Port): void {
    const payload = s.lengths[0] + s.lengths[1];
    if (payload === 0) p.fault("a message without a payload");
    if (s.sfid === SFID.UGM) this.memory(s, desc, ex, p);
    else if (s.sfid === SFID.URB) this.vertices(s, desc, ex, p);
    else if (s.sfid === SFID.SAMPLER) this.sampler(s, desc, p);
    else if (s.sfid === SFID.RENDER) this.pixels(s, desc, ex, p);
    else p.fault(`unit ${s.sfid} isn't known here`);
  }

  // -------------------------------------------------------------- memory

  /** What the bits of a message to the load/store unit say; null if that's nothing we know. */
  private access(desc: number, s: Send, p: Port) {
    const op = bits(desc, 5, 0);
    const store = op === 4 || op === 6;
    const masked = op === 2 || op === 6;
    if (op !== 0 && !store && !masked) {
      p.fault(`operation ${op} of memory isn't known here`);
      return null;
    }
    const transposed = !masked && bits(desc, 15, 15) === 1;
    const comps = masked
      ? [0, 1, 2, 3].filter((i) => (desc & (0x1000 << i)) !== 0)
      : Array.from(
          { length: [1, 2, 3, 4, 8, 16, 32, 64][bits(desc, 14, 12)] },
          (_, i) => i,
        );
    if (bits(desc, 11, 9) !== 2) p.fault("only 32 bits are known here");
    if (bits(desc, 8, 7) !== 2) p.fault("only addresses of 32 bits are known");
    if (bits(desc, 6, 6) !== 0) p.fault("a bit that has to be 0 is set");
    if (transposed && (p.exec !== 1 || !p.noMask))
      p.fault("a block is for one lane, whichever run");
    if (!transposed && comps.length > 4 && s.sfid !== SFID.URB)
      p.fault(`${comps.length} values for each lane`);
    const registers = transposed ? Math.ceil(comps.length / 16) : comps.length;
    const [address, data, back] = s.lengths;
    if (address !== 1) p.fault(`${address} registers of addresses`);
    if (data !== (store ? registers : 0))
      p.fault(`${data} registers of data, not ${store ? registers : 0}`);
    if (back !== (store ? 0 : registers))
      p.fault(`${back} registers come back, not ${store ? 0 : registers}`);
    return { store, transposed, comps, how: bits(desc, 30, 29) };
  }

  private memory(s: Send, desc: number, ex: number, p: Port): void {
    const a = this.access(desc, s, p);
    if (a === null) return;
    let load: (at: number) => number;
    let store: ((at: number, x: number) => void) | null = null;
    let offset = 0;
    if (a.how === 3) {
      // A slot of the binding table, and 12 bits to add.
      const slot = ex >>> 24;
      offset = (ex << 8) >> 20;
      if (s.exFrom !== null || (ex & 0x83f) !== 0)
        p.fault("the extended descriptor of a buffer isn't one");
      const use = this.shader.surfaces[slot];
      if (
        use === undefined ||
        use.kind === "target" ||
        use.kind === "texture"
      ) {
        p.fault(`slot ${slot} has no buffer`);
        return;
      }
      const buffer = this.world.buffers.get(key(use));
      if (buffer === undefined)
        throw new Error(`nothing's bound at ${key(use)}`);
      load = (at) => word(buffer, at);
    } else if (a.how === 2) {
      // Scratch memory, by its surface's place, which is in r0.
      if (ex !== SCRATCH >>> 4)
        p.fault(`scratch memory isn't at ${ex.toString(16)}`);
      const x = s.exExtra;
      offset = (((bits(x, 31, 19) << 4) | bits(x, 15, 12)) << 15) >> 15;
      const inside = (at: number): boolean => {
        if (at + 4 <= this.scratch.length * 4) return true;
        p.fault(`byte ${at} of ${this.scratch.length * 4} of scratch memory`);
        return false;
      };
      load = (at) => (inside(at) ? this.scratch[at >> 2] : 0xbadbad);
      store = (at, v) => {
        if (inside(at)) this.scratch[at >> 2] = v;
      };
    } else {
      p.fault(`memory of kind ${a.how} isn't known here`);
      return;
    }
    if (a.store && store === null) {
      p.fault("buffers are only read");
      return;
    }
    const address = (lane: number): number => {
      const at = (p.word(0, lane) + offset) >>> 0;
      if (at % 4 !== 0) p.fault(`address ${at} of 32 bits`);
      return at;
    };
    if (a.transposed) {
      const at = address(0);
      a.comps.forEach((c) => {
        const [r, i] = [c >> 4, c & 15];
        if (a.store) store!(at + 4 * c, p.word(1 + r, i));
        else p.give(r, i, load(at + 4 * c));
      });
      return;
    }
    for (let lane = 0; lane < 16; lane++) {
      if ((p.mask & (1 << lane)) === 0) continue;
      const at = address(lane);
      a.comps.forEach((c, n) => {
        const to = (at + 4 * c) >>> 0;
        if (a.store) store!(to, p.word(1 + n, lane));
        else p.give(n, lane, load(to));
      });
    }
  }

  private vertices(s: Send, desc: number, ex: number, p: Port): void {
    const a = this.access(desc, s, p);
    if (a === null) return;
    if (
      this.shader.stage !== "vertex" ||
      !a.store ||
      a.transposed ||
      a.how !== 0
    )
      return p.fault("a message to the URB that isn't a vertex");
    // (Where it's by the register is a lane's handle, and more.)
    const offset = ex >> 12;
    if ((ex & 0x83f) !== 0) p.fault("bits of the URB's that aren't known");
    for (let lane = 0; lane < 16; lane++) {
      if ((p.mask & (1 << lane)) === 0) continue;
      const at = p.word(0, lane) - handleOf(lane) + offset;
      a.comps.forEach((c, n) => {
        const i = at / 4 + c;
        if (!Number.isInteger(i) || i < 0 || i >= this.urb[lane].length)
          p.fault(
            `byte ${at + 4 * c} of a vertex of ${this.urb[lane].length * 4}`,
          );
        else this.urb[lane][i] = p.word(1 + n, lane);
      });
    }
  }

  // -------------------------------------------------------------- the sampler

  private sampler(s: Send, desc: number, p: Port): void {
    const slot = bits(desc, 7, 0);
    const which = bits(desc, 11, 8);
    const type = bits(desc, 16, 12) | (bits(desc, 31, 31) << 5);
    const mode = bits(desc, 18, 17) | (bits(desc, 29, 29) << 2);
    if (mode !== 1 && mode !== 5) p.fault(`the sampler's mode ${mode}`);
    if (bits(desc, 30, 30) !== 0) p.fault("16 bits coming back");
    // Floats have to be of 32 bits; whole coordinates may be of 16, which are the lower half of a register.
    const header = bits(desc, 19, 19);
    const small = mode === 5;
    const all = s.lengths[0] + s.lengths[1] - header;
    const raw = (n: number, lane: number): number => {
      if (n >= all) return 0;
      if (small) return (p.half(n + header, lane) << 16) >> 16;
      return p.word(n + header, lane);
    };
    const whole = (n: number, lane: number): number => raw(n, lane) | 0;
    const real = (n: number, lane: number): number =>
      toFloat(raw(n, lane) >>> 0);
    // (Components that a header says nobody wants don't come back.)
    const wanted = [0, 1, 2, 3].filter(
      (c) => header === 0 || (p.word(0, 2) & (0x1000 << c)) === 0,
    );
    const back = wanted.slice(0, s.lengths[2]);
    if (s.lengths[2] > wanted.length || s.lengths[2] === 0)
      p.fault(`${s.lengths[2]} registers come back from the sampler`);
    const use = this.shader.surfaces[slot];
    if (use === undefined || use.kind !== "texture")
      return p.fault(`slot ${slot} has no texture`);
    const t = this.world.textures.get(key(use));
    if (t === undefined) throw new Error(`nothing's bound at ${key(use)}`);
    const least = (n: number): void => {
      if (all < n) p.fault(`${all} parameters, where ${n} are the least`);
    };
    let one: (lane: number) => number[];
    const at = (u: number, v: number, lod: number, lane: number): number[] => {
      const k = this.shader.samplers[which];
      const how = k === undefined ? undefined : this.world.samplers.get(key(k));
      if (how === undefined) {
        p.fault(`there's no sampler ${which}`);
        return [0, 0, 0, 0];
      }
      if (small) p.fault("coordinates between texels of 16 bits");
      if (t.samples > 1 || t.scalar !== "f32")
        p.fault("a texture that can't be sampled");
      void lod;
      return sampled(t, how.linear, real(u, lane), real(v, lane), this.exact);
    };
    const load = (t: Picture, x: number, y: number, lod: number, sample = 0) =>
      lod === 0 ? texel(t, x, y, sample) : [0, 0, 0, 0];
    const single = (): void => {
      if (t.samples > 1)
        p.fault("a texture of several samples, read as of one");
    };
    switch (type) {
      case 0: // sample: u, v, r, ai, mlod
      case 24: // sample_lz: u, v, r, ai
        least(2);
        one = (l) => at(0, 1, -1, l);
        break;
      case 2: // sample_l: lod, u, v, r (with no more than that; else it's packed)
        least(3);
        one = (l) => at(1, 2, 0, l);
        break;
      case 7: // ld: u, v, lod, r
        least(3);
        single();
        one = (l) => load(t, whole(0, l), whole(1, l), whole(2, l));
        break;
      case 26: // ld_lz: u, v, r
        least(2);
        single();
        one = (l) => load(t, whole(0, l), whole(1, l), 0);
        break;
      case 10: // resinfo: lod
        least(1);
        one = (l) =>
          whole(0, l) === 0 ? [t.width, t.height, 0, 1] : [0, 0, 0, 1];
        break;
      case 28: // ld2dms_w: si, mcs0 to mcs3, u, v, r, lod
        least(7);
        if (!small) p.fault("sample numbers are of 16 bits");
        if (t.samples === 1)
          p.fault("a texture of one sample, read as of many");
        // (What isn't compressed has no use for MCS.)
        one = (l) => texel(t, whole(5, l), whole(6, l), whole(0, l));
        break;
      case 29: // ld_mcs: u, v, r, lod
        least(2);
        one = () => [0, 0, 0, 0];
        break;
      default:
        return p.fault(`message ${type} of the sampler isn't known here`);
    }
    for (let lane = 0; lane < 16; lane++) {
      if ((p.mask & (1 << lane)) === 0) continue;
      const four = one(lane);
      back.forEach((c, n) => p.give(n, lane, four[c]));
    }
  }

  // -------------------------------------------------------------- pixels

  private pixels(s: Send, desc: number, ex: number, p: Port): void {
    const kind = bits(desc, 17, 14);
    const how = bits(desc, 10, 8);
    if (this.shader.stage !== "fragment" || kind !== 12 || how !== 0)
      return p.fault("a message to the render cache that isn't pixels");
    const last = bits(desc, 12, 12) === 1;
    if (s.eot !== last) p.fault("the last target isn't the thread's end");
    if (bits(desc, 19, 18) !== 0)
      p.fault("bits of a target's that aren't known");
    const target = bits(desc, 7, 0);
    if (ex >>> 21 !== target)
      p.fault(`target ${ex >>> 21} by one descriptor, ${target} by the other`);
    const nobody = bits(ex, 20, 20) === 1;
    const alpha = bits(ex, 15, 15);
    const masked = bits(ex, 12, 12);
    if (bits(ex, 14, 13) !== 0) p.fault("depth or stencil that nobody has");
    if (this.shader.surfaces[target]?.kind !== "target")
      p.fault(`slot ${target} is no target`);
    if (masked === 1 && !this.several)
      p.fault("a sample mask for a target with one sample");
    const registers = 4 + alpha + masked;
    const has = s.lengths[0] + s.lengths[1];
    if (has !== registers)
      p.fault(`${has} registers for pixels, not ${registers}`);
    if (s.lengths[2] !== 0) p.fault("nothing comes back of pixels");
    if (nobody) return;
    const colors = (this.targets[target] ??= [0, 1, 2, 3].map(
      () => new Uint32Array(16),
    ));
    for (let lane = 0; lane < 16; lane++) {
      if ((p.mask & (1 << lane)) === 0) continue;
      // (Its alpha for coverage, the mask, and then the color.)
      if (masked === 1) this.samples[lane] = p.half(alpha, lane);
      for (let c = 0; c < 4; c++)
        colors[c][lane] = p.word(alpha + masked + c, lane);
      this.written |= 1 << lane;
    }
  }
}
