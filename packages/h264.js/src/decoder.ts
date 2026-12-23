// The decoder: NAL units in, pictures out.
import { readUe } from "./bits.js";
import { Bits, Context } from "./context.js";
import { Dpb } from "./dpb.js";
import { damageText, H264Error } from "./errors.js";
import { Frame } from "./frame.js";
import { decodeSlice, isDecoded } from "./macroblock.js";
import { Filter, MbInfo } from "./mbinfo.js";
import { Nal, nextUnit, parseAvcC, stopBit, unescape } from "./nal.js";
import {
  type Pps,
  SliceHeader,
  SliceType,
  type Sps,
  Structure,
} from "./params.js";
import { memoryError, type Picture } from "./picture.js";
import { PocState, setPoc } from "./poc.js";
import { parsePps } from "./pps.js";
import { buildDequant } from "./quant.js";
import { buildRefLists, concealmentSource } from "./refs.js";
import { concealPicture as concealPicture8 } from "./samples/conceal.js";
import { deblockPicture as deblockPicture8 } from "./samples/deblock.js";
import { concealPicture as concealPicture16 } from "./samples16/conceal.js";
import { deblockPicture as deblockPicture16 } from "./samples16/deblock.js";
import { sliceGroupMap } from "./slicegroups.js";
import { hasMmco5, isNewPicture, parseSliceHeader } from "./sliceheader.js";
import { parseSps } from "./sps.js";

export interface DecoderOptions {
  /** Told of everything that's damaged, or missing, and was made up for. */
  onDamage?: (message: string) => void;
  /** False: pictures as they are before the loop filter (ffmpeg's -skip_loop_filter all). For tests: what's predicted from them differs then. */
  deblock?: boolean;
  /**
   * The largest pictures that are decoded, in luma samples as they're coded
   * (whole macroblocks); a stream of larger ones is an `H264Error`,
   * "unsupported". A few bytes can ask for pictures of 35 million samples,
   * and for 16 of them to be kept besides those that are the caller's; each
   * takes 1.5 to 6 bytes a sample, and about one more.
   */
  maxPixels?: number;
}

/** A parameter set as it came, without its emulation prevention bytes: to tell whether another one of its id is the same. */
class Unit {
  constructor(
    readonly data: Uint8Array,
    /** Where its rbsp_stop_one_bit is. */
    readonly end: number,
  ) {}

  same(data: Uint8Array, length: number): boolean {
    if (this.data.length !== length + 64) return false;
    for (let i = 0; i < length; i++) if (this.data[i] !== data[i]) return false;
    return true;
  }
}

/**
 * An H.264 decoder. `decode` takes a stream an access unit at a time,
 * `next` gives its pictures, in output order, and `release` takes their
 * memory back.
 */
export class Decoder {
  private readonly options: DecoderOptions;
  private readonly ctx = new Context();
  private readonly dpb = new Dpb();
  private readonly poc = new PocState();
  private readonly spss: (Sps | null)[] = new Array<Sps | null>(32).fill(null);
  /** Null also for those that aren't read yet: a PPS is when a slice first needs it, as how it's read depends on its SPS, which may come after it. */
  private readonly ppss: (Pps | null)[] = new Array<Pps | null>(256).fill(null);
  private readonly spsUnits: (Unit | null)[] = new Array<Unit | null>(32).fill(
    null,
  );
  private readonly ppsUnits: (Unit | null)[] = new Array<Unit | null>(256).fill(
    null,
  );
  /** The one of each id before, for where the new one turns out to be damaged. */
  private readonly ppssBefore: (Pps | null)[] = new Array<Pps | null>(256).fill(
    null,
  );
  /** What's not supported of an SPS: thrown when a slice uses it. */
  private readonly spsErrors: (H264Error | null)[] =
    new Array<H264Error | null>(32).fill(null);
  /** The bytes before each NAL unit that say its length; 0: Annex B. */
  private lengthSize = 0;
  /** The SPS in use: null before the first picture. */
  private sps: Sps | null = null;
  /** The picture being decoded. */
  private pic: Picture | null = null;
  /** The header of its first slice: what marks it when it's done. And the one the next slice's is read into. */
  private first = new SliceHeader();
  private spare = new SliceHeader();
  /** The number of its last slice. */
  private slice = 0;
  /** Whether any of its macroblocks was decoded. */
  private begun = false;
  /** Slices that were decoded in this call of `decode`, whatever came of them. */
  private slices = 0;
  /** The last slice group map, and what it was made of: every slice would make it anew else. */
  private groups: Uint8Array = new Uint8Array(0);
  private groupsPps: Pps | null = null;
  private groupsField = false;
  private groupsCycle = 0;
  private readonly found = new Int32Array(2);
  /** As `Context.bits`, for reading a parameter set while a slice is in there. */
  private readonly bits = new Int32Array(2);

  constructor(options: DecoderOptions = {}) {
    this.options = options;
  }

  /**
   * The avcC box of an MP4 file's track: its parameter sets, in place of
   * all there were, and that NAL units come with their lengths. Throws an
   * `H264Error` if its stream can't be decoded: none of its sequence
   * parameter sets can be used. (One without any is taken: they're in the
   * stream then, as in tracks of the kind avc3.)
   */
  configure(avcC: Uint8Array): void {
    const config = parseAvcC(avcC);
    this.finishPicture();
    this.lengthSize = config.lengthSize;
    this.spss.fill(null);
    this.ppss.fill(null);
    this.spsUnits.fill(null);
    this.ppsUnits.fill(null);
    this.ppssBefore.fill(null);
    this.spsErrors.fill(null);
    let count = 0;
    for (const unit of config.units) {
      const type = unit[0] & 31;
      if (type === Nal.SPS) count++;
      if (type === Nal.SPS || type === Nal.PPS)
        this.unit(unit, 0, unit.length, 0);
    }
    if (count === 0 || this.spss.some((sps) => sps !== null)) return;
    for (const error of this.spsErrors) if (error !== null) throw error;
    throw new H264Error(
      "damaged",
      "none of avcC's sequence parameter sets can be read",
    );
  }

  /**
   * Decode an access unit (a sample of an MP4 track), or several: Annex B,
   * or as `configure` was told. `time` is given back with its picture. The
   * picture is taken to be whole at the end. Then `next()` has those that
   * are due. (All of them: several access units in one call wait there with
   * all their pictures, each with memory of its own. Given one at a time,
   * and released, they share a few.)
   *
   * What's damaged, or not supported, is told `onDamage` and made up for,
   * and decoding goes on with the next NAL unit. A picture of which nothing
   * could be decoded isn't given. Throws an `H264Error` only if there's no
   * slice in `data` that could be decoded, and one or more that aren't
   * supported, or that there's no memory for. (It can go on after an error:
   * with what comes next.)
   */
  decode(data: Uint8Array, time = 0): void {
    const found = this.found;
    let at = 0;
    let error: H264Error | null = null;
    this.slices = 0;
    try {
      while (nextUnit(data, at, this.lengthSize, found)) {
        at = found[1];
        try {
          this.unit(data, found[0], at, time);
        } catch (e) {
          // A bit that's wrong can make a unit one of these: the others count.
          if (!(e instanceof H264Error)) throw e;
          this.damage(e.message);
          error ??= e;
        }
      }
    } finally {
      this.finishPicture();
    }
    if (error !== null && this.slices === 0) throw error;
  }

  /** The next picture in output order, or null if none is due yet. The caller's until `release`. */
  next(): Frame | null {
    const pic = this.dpb.ready.shift();
    return pic === undefined ? null : new Frame(pic);
  }

  /** Give a picture's memory back. (One that isn't is only not used again.) */
  release(frame: Frame): void {
    // (Its memory may be another picture's by now, if it was given back before.)
    if (frame.id === frame.picture.id) this.dpb.release(frame.picture);
  }

  /** The stream has ended: all pictures that are left are due. */
  flush(): void {
    this.finishPicture();
    this.dpb.flush();
  }

  /** Start anew somewhere else (a seek): nothing that was decoded counts any more. The parameter sets stay. */
  reset(): void {
    this.pic = null;
    this.sps = null;
    this.dpb.reset();
    this.poc.reset();
  }

  private damage(message: string): void {
    this.options.onDamage?.(message);
  }

  private unit(
    data: Uint8Array,
    start: number,
    end: number,
    time: number,
  ): void {
    const ctx = this.ctx;
    const type = data[start] & 31;
    const refIdc = (data[start] >> 5) & 3;
    if (type === 0 || (data[start] & 0x80) !== 0) return;
    if (type >= Nal.PARTITION_A && type <= Nal.PARTITION_C)
      throw new H264Error("unsupported", "slice data partitioning");
    if (
      type !== Nal.SLICE &&
      type !== Nal.IDR &&
      type !== Nal.SPS &&
      type !== Nal.PPS
    )
      return;
    if (ctx.rbsp.length < end - start + 64)
      ctx.rbsp = new Uint8Array((end - start) * 2 + 64);
    const length = unescape(data, start, end, ctx.rbsp);
    ctx.bits[Bits.POS] = 8;
    ctx.bits[Bits.END] = stopBit(ctx.rbsp, length);
    if (type === Nal.SPS) this.spsUnit(length);
    else if (type === Nal.PPS) this.ppsUnit(length);
    else this.sliceUnit(refIdc, type, time);
  }

  /** The SPS in `ctx.rbsp`. One that's the same as the last of its id changes nothing: streams repeat them, and another object is another sequence. */
  private spsUnit(length: number): void {
    const { rbsp, bits } = this.ctx;
    const id = this.idOf(rbsp, 32);
    if (id < 0 || id > 31) {
      this.damage(
        id < 0
          ? "a sequence parameter set that's cut short"
          : `a sequence parameter set whose id is ${id}`,
      );
      return;
    }
    if (this.spsUnits[id]?.same(rbsp, length)) return;
    let sps: Sps | null = null;
    let error: H264Error | null = null;
    try {
      sps = this.checkSize(parseSps(rbsp, bits));
    } catch (e) {
      if (!(e instanceof H264Error)) throw e;
      if (e.kind === "damaged") {
        // The one there was, if there was one, is the better guess.
        this.damage(e.message);
        return;
      }
      error = e;
    }
    this.spss[id] = sps;
    this.spsErrors[id] = error;
    this.spsUnits[id] = new Unit(rbsp.slice(0, length + 64), bits[Bits.END]);
    // What was read of PPSs by the old one isn't so any more.
    for (let i = 0; i < 256; i++) {
      if (this.ppss[i]?.spsId === id) this.ppss[i] = null;
      if (this.ppssBefore[i]?.spsId === id) this.ppssBefore[i] = null;
    }
  }

  /** `sps`, unless its pictures are larger than what's wanted. */
  private checkSize(sps: Sps): Sps {
    const width = sps.mbWidth * 16;
    const height = sps.mbHeight * 16;
    if (width * height > (this.options.maxPixels ?? Infinity))
      throw new H264Error(
        "unsupported",
        `pictures of ${width}x${height}, which are too large`,
      );
    return sps;
  }

  /** The PPS in `ctx.rbsp`: only kept. */
  private ppsUnit(length: number): void {
    const { rbsp, bits } = this.ctx;
    const id = this.idOf(rbsp, 8);
    if (id < 0 || id > 255) {
      this.damage(
        id < 0
          ? "a picture parameter set that's cut short"
          : `a picture parameter set whose id is ${id}`,
      );
      return;
    }
    if (this.ppsUnits[id]?.same(rbsp, length)) return;
    this.ppsUnits[id] = new Unit(rbsp.slice(0, length + 64), bits[Bits.END]);
    if (this.ppss[id] !== null) this.ppssBefore[id] = this.ppss[id];
    this.ppss[id] = null;
  }

  /** The ue(v) at bit `pos`: a parameter set's id. */
  private idOf(data: Uint8Array, pos: number): number {
    this.bits[Bits.POS] = pos;
    return readUe(data, this.bits);
  }

  /** Read the PPS that the slice in `ctx.rbsp` uses, if that wasn't done yet. Throws an `H264Error`. */
  private preparePps(): void {
    const bits = this.bits;
    const data = this.ctx.rbsp;
    bits[Bits.POS] = 8;
    readUe(data, bits); // first_mb_in_slice
    readUe(data, bits); // slice_type
    const id = readUe(data, bits);
    if (id < 0 || id > 255 || this.ppss[id] !== null) return;
    const unit = this.ppsUnits[id];
    if (unit === null) return;
    bits[Bits.POS] = 8;
    readUe(unit.data, bits);
    const error = this.spsErrors[readUe(unit.data, bits) & 31];
    if (error !== null) throw error;
    bits[Bits.POS] = 8;
    bits[Bits.END] = unit.end;
    try {
      this.ppss[id] = parsePps(unit.data, bits, this.spss);
    } catch (e) {
      const before = this.ppssBefore[id];
      if (before === null || !(e instanceof H264Error)) throw e;
      this.damage(e.message);
      this.ppss[id] = before;
    }
  }

  private sliceUnit(refIdc: number, type: number, time: number): void {
    const ctx = this.ctx;
    const sh = this.spare;
    try {
      this.preparePps();
      parseSliceHeader(
        ctx.rbsp,
        ctx.bits,
        refIdc,
        type,
        this.spss,
        this.ppss,
        sh,
      );
    } catch (e) {
      if (!(e instanceof H264Error) || e.kind !== "damaged") throw e;
      this.damage(e.message);
      return;
    }
    const pps = this.ppss[sh.ppsId]!;
    const sps = this.spss[pps.spsId]!;
    if (sh.redundantPicCnt !== 0) {
      if (!this.isNeeded(sh, sps)) return;
      this.damage("a redundant slice stands in for one that's missing");
    } else if (this.isStray(sh, sps, pps)) {
      this.damage(
        `a slice at macroblock ${sh.firstMb}, where this picture goes on, whose header is another picture's`,
      );
      return;
    }
    if (this.isNext(sh, sps)) {
      this.finishPicture();
      this.spare = this.first;
      this.first = sh;
      ctx.sh = sh;
      this.startPicture(sps, time);
    }
    ctx.sh = sh;
    if (sh.redundantPicCnt !== 0) ctx.pic.damaged = true;
    this.startSlice(pps);
    this.slices++;
    const damage = decodeSlice(ctx);
    // (What fails first is the slice's first macroblock.)
    const from = ctx.mbaff ? sh.firstMb * 2 : sh.firstMb;
    if (damage === 0 || ctx.mbAddr !== from) this.begun = true;
    if (damage !== 0) {
      ctx.pic.damaged = true;
      this.damage(
        `slice ${this.slice}: ${damageText(damage)}, at macroblock ${ctx.mbAddr}`,
      );
    }
  }

  /** Whether the slice with this header starts another picture than the one that's being decoded. */
  private isNext(sh: SliceHeader, sps: Sps): boolean {
    return (
      this.pic === null ||
      isNewPicture(this.first, sh, this.sps!, sps, isDecoded(this.ctx, 0))
    );
  }

  /**
   * Whether a redundant slice, another version of what the primary picture
   * has (7.4.3), is to be decoded, as what it's a version of isn't there:
   * its first macroblock, or the whole picture. Those come after all of the
   * primary picture's.
   */
  private isNeeded(sh: SliceHeader, sps: Sps): boolean {
    const { ctx, first } = this;
    if (this.sps === null) return true;
    // (Whichever parameter set it uses, it's of the same picture.)
    if (isNewPicture(first, sh, this.sps, sps, false))
      // An IDR picture's may be none itself, and resets by the operation.
      return !(first.idr && !sh.idr && hasMmco5(sh));
    if (this.pic === null) return false;
    return !isDecoded(ctx, ctx.mbaff ? sh.firstMb * 2 : sh.firstMb);
  }

  /**
   * Whether a slice whose header says it's another picture's is the next
   * one of this picture, and its header damaged: it starts at the very
   * macroblock this picture has come to. (Of a picture that really is
   * another one, and has lost its beginning, that's so only if this one
   * has lost its end from there on; then that slice is lost, too.)
   */
  private isStray(sh: SliceHeader, sps: Sps, pps: Pps): boolean {
    const ctx = this.ctx;
    if (
      this.pic === null ||
      sh.firstMb === 0 ||
      sps !== this.sps ||
      pps.sliceGroups !== 1 ||
      sh.structure !== ctx.structure ||
      !this.isNext(sh, sps)
    )
      return false;
    const at = ctx.mbaff ? sh.firstMb * 2 : sh.firstMb;
    return isDecoded(ctx, at - 1) && !isDecoded(ctx, at);
  }

  /** `ctx` for a new picture, whose first slice's header is in `ctx.sh`. */
  private startPicture(sps: Sps, time: number): void {
    const ctx = this.ctx;
    const sh = ctx.sh;
    if (sps !== this.sps) {
      this.dpb.activate(sps);
      this.sps = sps;
    }
    const mbs = sps.mbWidth * sps.mbHeight;
    if (ctx.mbs.mbs !== mbs)
      try {
        ctx.mbs = new MbInfo(mbs);
      } catch (e) {
        throw memoryError(e, sps);
      }
    const pic = this.dpb.begin(sps, sh, time, this.poc);
    if (this.dpb.lost !== 0)
      this.damage(`${this.dpb.lost} frames are missing before this one`);
    setPoc(this.poc, sps, sh, pic);
    const frameStarts = pic.fields === 0;
    ctx.sps = sps;
    ctx.pic = pic;
    ctx.maxY = (1 << sps.bitDepthY) - 1;
    ctx.maxC = (1 << sps.bitDepthC) - 1;
    ctx.chroma = sps.chroma;
    ctx.chromaBlocks = sps.chroma === 0 ? 0 : 2 << sps.chroma;
    ctx.mbWidth = sps.mbWidth;
    ctx.structure = sh.structure;
    ctx.mbCount = sh.structure === Structure.FRAME ? mbs : mbs >> 1;
    ctx.mbaff = sh.mbaff;
    if (frameStarts) ctx.mbs.slice.fill(-1);
    // A second field's slices go on counting: they share the frame's MbInfo.
    if (frameStarts) this.slice = 0;
    pic.fields |= sh.structure;
    this.pic = pic;
    this.begun = false;
  }

  /** `ctx` for the slice whose header is in `ctx.sh`. */
  private startSlice(pps: Pps): void {
    const ctx = this.ctx;
    const sh = ctx.sh;
    ctx.pps = pps;
    buildDequant(pps);
    ctx.slice = ++this.slice;
    ctx.sliceType = sh.type;
    ctx.filter =
      sh.deblocking |
      ((sh.alphaOffset + Filter.BIAS) << Filter.ALPHA_SHIFT) |
      ((sh.betaOffset + Filter.BIAS) << Filter.BETA_SHIFT) |
      ((pps.chromaQpOffsetCb + Filter.BIAS) << Filter.CB_SHIFT) |
      ((pps.chromaQpOffsetCr + Filter.BIAS) << Filter.CR_SHIFT);
    if (
      pps !== this.groupsPps ||
      sh.fieldPic !== this.groupsField ||
      sh.sliceGroupChangeCycle !== this.groupsCycle
    ) {
      this.groups = sliceGroupMap(ctx.sps, pps, sh);
      this.groupsPps = pps;
      this.groupsField = sh.fieldPic;
      this.groupsCycle = sh.sliceGroupChangeCycle;
    }
    ctx.sliceGroups = this.groups;
    if (sh.type !== SliceType.I) {
      const missing = buildRefLists(ctx, this.dpb);
      if (missing !== 0) {
        ctx.pic.damaged = true;
        this.damage(
          `slice ${ctx.slice}: ${missing} reference pictures are missing`,
        );
      }
    }
  }

  /** The picture that's being decoded, if there's one, has no more slices. */
  private finishPicture(): void {
    const pic = this.pic;
    if (pic === null) return;
    const ctx = this.ctx;
    this.pic = null;
    // (Of a frame that has its other field, that one counts, too.)
    if (pic.fields === ctx.structure) pic.empty = !this.begun;
    else if (this.begun) pic.empty = false;
    if (pic.empty && pic.fields === ctx.structure && this.first.refIdc === 0) {
      this.damage("a picture of which nothing could be decoded");
      this.dpb.drop(pic);
      return;
    }
    const from = concealmentSource(ctx, this.dpb);
    const high = (ctx.maxY | ctx.maxC) > 255;
    const missing = high
      ? concealPicture16(ctx, from, ++this.slice)
      : concealPicture8(ctx, from, ++this.slice);
    if (missing !== 0) {
      pic.damaged = true;
      this.damage(`${missing} macroblocks of ${ctx.mbCount} are missing`);
    }
    if (this.options.deblock !== false) {
      if (high) deblockPicture16(pic, ctx.mbs, ctx.structure);
      else deblockPicture8(pic, ctx.mbs, ctx.structure);
    }
    this.dpb.finish(this.sps!, this.first, pic);
    if (this.dpb.wrong !== 0)
      this.damage(
        `${this.dpb.wrong} references were to be marked that aren't there`,
      );
  }
}
