// Intel High Definition Audio (HDA), after the High Definition Audio
// Specification 1.0a: the controller (PCI class 04/03: Intel's ICH6 and
// later, QEMU's `intel-hda` and `ich9-intel-hda`, and AMD's, NVIDIA's, ...)
// and the codecs on its link (Realtek's, QEMU's hda-output/duplex/micro).
//
// The controller is in BAR 0. It moves two things over the link:
//
// - Verbs, to the codecs: commands go in the CORB (command outbound ring
//   buffer, 4-byte entries) and their answers come back in the RIRB
//   (response inbound ring buffer, 8 bytes each), both DMA rings with a
//   write pointer each. A verb is codec address, node ID, verb and payload
//   in one word. Here they're sent one at a time and the RIRB polled.
// - Samples, in streams: an output stream descriptor plays a buffer list
//   (BDL: address, length, interrupt on completion) round and round,
//   tagged with a stream number on the link; the codec's converter (DAC)
//   set to that number and format takes them.
//
// A codec is a tree of nodes: the root, function groups (the audio one),
// and its widgets: converters (DACs, ADCs), mixers, selectors, pin
// complexes (jacks, speakers), each listing what feeds it (its connection
// list), with amplifiers on their inputs and outputs. Playing means a path
// from a DAC through mixers and selectors to an output pin: each one set to
// take its input from the next, its amplifiers unmuted, the pin's output
// enabled (and its external amplifier, EAPD). The pins' configuration
// defaults (what the board maker says is wired: line out, speaker,
// headphone, color, location) say which pins to use.
//
// It knows nothing of mixing or apps: it's a Pcm (aud/pcm.ts), a ring that
// plays, to whatever takes it (aud/mixer.ts).
import { bootOption, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { hex } from "@/hw/io";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep } from "@/hw/wait";
import { addPcm, audioLog, removePcm } from "@/aud/pcm";
import type { Pcm, PcmFormat } from "@/aud/pcm";

// Controller registers.
const GCAP = 0x00;
const VMIN = 0x02;
const VMAJ = 0x03;
const GCTL = 0x08;
const STATESTS = 0x0e;
const INTCTL = 0x20;
const INTSTS = 0x24;
const CORBLBASE = 0x40;
const CORBUBASE = 0x44;
const CORBWP = 0x48;
const CORBRP = 0x4a;
const CORBCTL = 0x4c;
const CORBSIZE = 0x4e;
const RIRBLBASE = 0x50;
const RIRBUBASE = 0x54;
const RIRBWP = 0x58;
const RINTCNT = 0x5a;
const RIRBCTL = 0x5c;
const RIRBSTS = 0x5d;
const RIRBSIZE = 0x5e;
const SD_BASE = 0x80;
const SD_SIZE = 0x20;
// Stream descriptor registers (from its base).
const SD_CTL = 0x00; // 3 bytes: byte 0 control, byte 2 the stream number (bits 7:4)
const SD_STS = 0x03;
const SD_LPIB = 0x04;
const SD_CBL = 0x08;
const SD_LVI = 0x0c;
const SD_FMT = 0x12;
const SD_BDPL = 0x18;
const SD_BDPU = 0x1c;

const GCAP_64OK = 1 << 0;
const GCTL_CRST = 1 << 0;
const INTCTL_GIE = 1 << 31;
const CORBRP_RST = 1 << 15;
const RIRBWP_RST = 1 << 15;
const DMA_RUN = 1 << 1;
const RIRB_RINTCTL = 1 << 0;
const SD_SRST = 1 << 0;
const SD_RUN = 1 << 1;
const SD_IOCE = 1 << 2;
const SD_FEIE = 1 << 3;
const SD_DEIE = 1 << 4;
const STS_BCIS = 1 << 2;
const STS_FIFOE = 1 << 3;
const STS_DESE = 1 << 4;

// Verbs (12-bit ones take an 8-bit payload, 4-bit ones a 16-bit payload).
const GET_PARAMETER = 0xf00;
const GET_CONNECTION_LIST = 0xf02;
const SET_CONNECTION_SELECT = 0x701;
const SET_POWER_STATE = 0x705;
const SET_STREAM_CHANNEL = 0x706;
const SET_PIN_CONTROL = 0x707;
const SET_EAPD = 0x70c;
const GET_CONFIG_DEFAULT = 0xf1c;
const SET_FORMAT = 0x2;
const SET_AMP = 0x3;

// Parameters.
const P_VENDOR = 0x00;
const P_NODES = 0x04;
const P_FG_TYPE = 0x05;
const P_WIDGET_CAPS = 0x09;
const P_PCM = 0x0a;
const P_PIN_CAPS = 0x0c;
const P_IN_AMP = 0x0d;
const P_CONN_LEN = 0x0e;
const P_OUT_AMP = 0x12;

// Widget types (capabilities bits 23:20).
const W_DAC = 0;
const W_MIXER = 2;
const W_SELECTOR = 3;
const W_PIN = 4;

const CAP_STEREO = 1 << 0;
const CAP_IN_AMP = 1 << 1;
const CAP_OUT_AMP = 1 << 2;
const CAP_AMP_OVERRIDE = 1 << 3;
const CAP_FORMAT_OVERRIDE = 1 << 4;
const CAP_CONN_LIST = 1 << 8;
const CAP_DIGITAL = 1 << 9;
const CAP_POWER = 1 << 10;

const PIN_OUT = 1 << 4;
const PIN_HP = 1 << 3;
const PIN_EAPD = 1 << 16;
const PINCTL_OUT = 0x40;
const PINCTL_HP = 0x80;

const AMP_OUT = 0x8000;
const AMP_IN = 0x4000;
const AMP_BOTH = 0x3000;
const AMP_MUTE = 0x80;

/** P_PCM's rate bits, in order. */
const RATES = [
  8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 176400, 192000,
  384000,
];
/** The stream format's rate bits (BASE, MULT, DIV) for each. */
const RATE_FORMAT: Record<number, number> = {
  8000: 0x0500,
  11025: 0x4300,
  16000: 0x0200,
  22050: 0x4100,
  32000: 0x0a00,
  44100: 0x4000,
  48000: 0x0000,
  88200: 0x4800,
  96000: 0x0800,
  176400: 0x5800,
  192000: 0x1800,
};
const FORMAT_16BIT = 1 << 4;
const PCM_16BIT = 1 << 17;

const DEVICE_NAMES = [
  "Line Out",
  "Speaker",
  "Headphone",
  "CD",
  "S/PDIF Out",
  "Digital Out",
  "Modem Line",
  "Modem Handset",
  "Line In",
  "Aux",
  "Mic In",
  "Telephony",
  "S/PDIF In",
  "Digital In",
  "Reserved",
  "Other",
];
const COLORS = [
  "",
  "black",
  "grey",
  "blue",
  "green",
  "red",
  "orange",
  "yellow",
  "purple",
  "pink",
  "",
  "",
  "",
  "",
  "white",
  "",
];
const LOCATIONS = [
  "",
  "rear",
  "front",
  "left",
  "right",
  "top",
  "bottom",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
];

const VENDORS: Record<number, string> = {
  0x1002: "AMD",
  0x1013: "Cirrus Logic",
  0x1057: "Motorola",
  0x1095: "Silicon Image",
  0x10de: "NVIDIA",
  0x10ec: "Realtek",
  0x1106: "VIA",
  0x111d: "IDT",
  0x11c1: "LSI",
  0x11d4: "Analog Devices",
  0x13f6: "C-Media",
  0x14f1: "Conexant",
  0x17e8: "Chrontel",
  0x1854: "LG",
  0x1aec: "Wolfson",
  0x434d: "C-Media",
  0x8086: "Intel",
  0x8384: "SigmaTel",
};
const QEMU_CODECS: Record<number, string> = {
  0x12: "hda-output",
  0x22: "hda-duplex",
  0x32: "hda-micro",
};

/** Where in configuration space DMA is made coherent, by vendor (as FreeBSD and Linux do it). */
const SNOOP: Record<number, { at: number; mask: number; value: number }> = {
  0x1002: { at: 0x42, mask: 0x07, value: 0x02 },
  0x1022: { at: 0x42, mask: 0x07, value: 0x02 },
  0x10de: { at: 0x4e, mask: 0x0f, value: 0x0f },
};

const TWO_32 = 4294967296;
/** The stream number on the link (1-15; 0 is "none"). */
const STREAM_TAG = 1;

type Amp = { offset: number; steps: number; mute: boolean };

type Widget = {
  nid: number;
  type: number;
  caps: number;
  conns: number[];
  pinCaps: number;
  config: number;
  inAmp: Amp | null;
  outAmp: Amp | null;
};

/** Pin to DAC: the nodes, and which of its connections each takes (the next node's index in its list). */
type Path = { nodes: Widget[]; picks: number[] };

/**
 * What plays: the codec, its DAC, the paths to the pins, and which nodes'
 * output amplifiers are the volume (none: a path has no such) and the mute.
 */
type Output = {
  codec: Codec;
  dac: Widget;
  paths: Path[];
  volumes: Set<Widget>;
  mutes: Set<Widget>;
};

type Codec = {
  addr: number;
  vendor: number;
  afg: number;
  widgets: Map<number, Widget>;
  rates: number[];
};

function amp(v: number): Amp | null {
  const steps = (v >>> 8) & 0x7f;
  const mute = v >>> 31 !== 0;
  return steps === 0 && !mute ? null : { offset: v & 0x7f, steps, mute };
}

function codecName(vendor: number): string {
  const v = vendor >>> 16,
    d = vendor & 0xffff;
  const id = `${v.toString(16).padStart(4, "0")}:${d.toString(16).padStart(4, "0")}`;
  if (v === 0x1af4 && QEMU_CODECS[d] !== undefined)
    return `QEMU ${QEMU_CODECS[d]} (${id})`;
  if (v === 0x10ec) return `Realtek ALC${d.toString(16)} (${id})`;
  return VENDORS[v] !== undefined
    ? `${VENDORS[v]} codec (${id})`
    : `codec ${id}`;
}

function pinName(w: Widget): string {
  const c = w.config;
  const what = DEVICE_NAMES[(c >>> 20) & 0xf];
  const jack = c >>> 30 === 0 || c >>> 30 === 3;
  const where = [LOCATIONS[(c >>> 24) & 0xf], COLORS[(c >>> 12) & 0xf]]
    .filter((s) => s !== "")
    .join(" ");
  return jack && where !== "" ? `${what} (${where} jack)` : what;
}

function spin(done: () => boolean, ms: number): boolean {
  const until = timeNow() + ms;
  while (!done()) {
    // (A last look: another agent may have run since the one before.)
    if (timeNow() > until) return done();
    dmaBarrier();
  }
  return true;
}

class Hda {
  private readonly regs: Phys;
  private corb: DmaBuffer | null = null;
  private rirb: DmaBuffer | null = null;
  private corbEntries = 0;
  private rirbEntries = 0;
  private rirbRead = 0;
  private vectors: PciVectors | null = null;
  private stopped = false;
  /** The first output stream descriptor's index (they come after the input ones). */
  private sd = 0;
  private outputStreams = 0;
  /** Whether it takes 32-bit addresses only. */
  private below4G = false;
  private codecs: Codec[] = [];
  private out: Output | null = null;
  private ring: DmaBuffer | null = null;
  private bdl: DmaBuffer | null = null;
  private frameBytes = 4;
  private playing = false;
  private streamErrors = 0;
  pcm: Pcm | null = null;
  problem: string | null = null;
  version = "";

  constructor(private readonly dev: Device) {
    dev.pciEnable(false); // its BARs decode (bus mastering waits for the reset)
    this.regs = dev.memBar(0);
  }

  private r8(off: number): number {
    return this.regs.u8(off);
  }
  private r16(off: number): number {
    return this.regs.u16(off);
  }
  private r32(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w8(off: number, v: number): void {
    this.regs.w8(off, v & 0xff);
  }
  private w16(off: number, v: number): void {
    this.regs.w16(off, v & 0xffff);
  }
  private w32(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }

  async start(): Promise<void> {
    const f = this.dev.pci!;
    this.dev.pciEnable(true);
    // Intel's: traffic class 0 (TCSEL), as Linux sets it; some boards' firmware leave another and the link clicks.
    if (f.vendorId === 0x8086) f.config.w8(0x44, f.config.u8(0x44) & 0xf8);
    // Its DMA sees what's in the CPU's caches only where a register of the maker's says so.
    const snoop = SNOOP[f.vendorId];
    if (snoop !== undefined)
      f.config.w8(
        snoop.at,
        (f.config.u8(snoop.at) & ~snoop.mask) | snoop.value,
      );

    // Reset: DMA engines off, CRST low then high, then the codecs say they're there.
    this.w8(CORBCTL, 0);
    this.w8(RIRBCTL, 0);
    this.w32(INTCTL, 0);
    this.w32(GCTL, this.r32(GCTL) & ~GCTL_CRST);
    for (let i = 0; this.r32(GCTL) & GCTL_CRST; i++) {
      if (i === 100) throw new Error("it didn't go into reset");
      await sleep(1);
      if (this.stopped) return;
    }
    await sleep(1);
    if (this.stopped) return;
    this.w32(GCTL, this.r32(GCTL) | GCTL_CRST);
    for (let i = 0; (this.r32(GCTL) & GCTL_CRST) === 0; i++) {
      if (i === 100) throw new Error("it didn't come out of reset");
      await sleep(1);
      if (this.stopped) return;
    }
    // Codecs ask for an address within 521 us of the reset ending.
    await sleep(2);
    if (this.stopped) return;
    const present = this.r16(STATESTS) & 0x7fff;
    this.w16(STATESTS, present);

    const gcap = this.r16(GCAP);
    this.below4G = (gcap & GCAP_64OK) === 0;
    const iss = (gcap >>> 8) & 0xf;
    this.outputStreams = (gcap >>> 12) & 0xf;
    this.sd = iss;
    this.version = `HDA ${this.r8(VMAJ)}.${this.r8(VMIN)}`;
    if (this.outputStreams === 0) throw new Error("no output streams");

    if (!present) throw new Error("no codecs on the link");
    this.startCommands();
    for (let a = 0; a < 15; a++) {
      if (!(present & (1 << a))) continue;
      try {
        const c = this.probeCodec(a);
        if (c !== null) this.codecs.push(c);
      } catch (e) {
        audioLog(
          `hda ${this.dev.name}`,
          `codec ${a}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    this.vectors = pciVectors(this.dev, "hda", () => this.service(), {
      kinds: ["msi", "intx"],
    });
    if (this.stopped) {
      // (Removed while it asked agent 0 for them.)
      for (const l of this.dev.lines.splice(0)) l.free();
      return;
    }
    this.w32(INTCTL, INTCTL_GIE);
    const irq = describeVectors(this.dev, this.vectors);
    const codecs = this.codecs
      .map((c) => `codec ${c.addr}: ${codecName(c.vendor)}`)
      .join(", ");
    audioLog(
      `hda ${this.dev.name}`,
      `${this.version}, ${this.outputStreams} output streams, ${codecs || "no audio codecs"}, ${irq}`,
    );

    for (const c of this.codecs) {
      const o = this.findOutput(c);
      if (o === null) continue;
      this.out = o;
      break;
    }
    if (this.out === null) {
      this.problem = "no analog output on any codec";
      return;
    }
    this.setUpPaths();
    const o = this.out;
    this.pcm = addPcm(this.dev, {
      describe: () =>
        `${codecName(o.codec.vendor).replace(/ \(.*\)$/, "")}, ${o.paths.map((p) => pinName(p.nodes[0])).join(" + ")}`,
      rates: o.codec.rates.length ? orderRates(o.codec.rates) : [48000],
      channels: ((o.dac.caps >>> 13) & 7) * 2 + (o.dac.caps & CAP_STEREO) + 1,
      start: (fmt, frames, period) => this.startStream(fmt, frames, period),
      position: () =>
        Math.floor(
          this.r32(SD_BASE + this.sd * SD_SIZE + SD_LPIB) / this.frameBytes,
        ),
      stop: () => this.stopStream(),
      setVolume: o.volumes.size ? (v, m) => this.setVolume(v, m) : undefined,
    });
    if (this.stopped) {
      // (Removed while agent 0 added it.)
      removePcm(this.pcm);
      this.pcm = null;
    }
  }

  // ---- verbs

  private startCommands(): void {
    // The biggest ring each takes (CORBSIZE/RIRBSIZE bits 7:4 say which of 2, 16, 256 entries).
    const size = (reg: number): number => {
      const cap = this.r8(reg) >>> 4;
      const [entries, code] = cap & 4 ? [256, 2] : cap & 2 ? [16, 1] : [2, 0];
      this.w8(reg, (this.r8(reg) & ~3) | code);
      return entries;
    };
    this.corbEntries = size(CORBSIZE);
    this.rirbEntries = size(RIRBSIZE);
    const corb = (this.corb = dmaChunk(1024, 128, this.below4G));
    const rirb = (this.rirb = dmaChunk(2048, 128, this.below4G));
    this.w32(CORBLBASE, corb.phys % TWO_32);
    this.w32(CORBUBASE, Math.floor(corb.phys / TWO_32));
    this.w32(RIRBLBASE, rirb.phys % TWO_32);
    this.w32(RIRBUBASE, Math.floor(rirb.phys / TWO_32));
    // The read pointer's reset bit reads back set on real controllers (not QEMU's): wait for it a moment, then clear it.
    this.w16(CORBRP, CORBRP_RST);
    spin(() => (this.r16(CORBRP) & CORBRP_RST) !== 0, 1);
    this.w16(CORBRP, 0);
    if (!spin(() => (this.r16(CORBRP) & CORBRP_RST) === 0, 1))
      throw new Error("the CORB read pointer stayed in reset");
    this.w16(CORBWP, 0);
    this.w16(RIRBWP, RIRBWP_RST);
    this.w16(RINTCNT, 1);
    this.rirbRead = 0;
    dmaBarrier();
    this.w8(CORBCTL, DMA_RUN);
    // The response interrupt stays off at INTCTL (CIE), but its status bit
    // must be on: QEMU's controller sends no more verbs after RINTCNT
    // responses until that bit is set and cleared (verb() clears it).
    this.w8(RIRBCTL, DMA_RUN | RIRB_RINTCTL);
  }

  /** Sends a verb and waits for its answer. */
  private verb(
    codec: number,
    nid: number,
    verb: number,
    payload: number,
  ): number {
    const word =
      verb > 0xf
        ? (codec << 28) | (nid << 20) | (verb << 8) | (payload & 0xff)
        : (codec << 28) | (nid << 20) | (verb << 16) | (payload & 0xffff);
    const corb = this.corb!,
      rirb = this.rirb!;
    const wp = (this.r16(CORBWP) + 1) % this.corbEntries;
    corb.w32(wp * 4, word >>> 0);
    dmaBarrier();
    // What's there already is an answer that came too late for its verb.
    this.rirbRead = this.r16(RIRBWP) & 0xff;
    this.w16(CORBWP, wp);
    let got = -1;
    const answered = spin(() => {
      const at = this.r16(RIRBWP) & 0xff;
      if (at === this.rirbRead) return false;
      dmaBarrier(); // the answer is read after the pointer that says it's there
      this.rirbRead = (this.rirbRead + 1) % this.rirbEntries;
      const ex = rirb.r32(this.rirbRead * 8 + 4);
      // Unsolicited responses (jack events) aren't asked for yet: skipped, as another codec's late answer is.
      if (ex & 0x10 || (ex & 0xf) !== codec) return false;
      got = rirb.r32(this.rirbRead * 8) >>> 0;
      return true;
    }, 20);
    this.w8(RIRBSTS, 0x05);
    if (!answered)
      throw new Error(
        `codec ${codec} didn't answer verb ${hex(verb)} to node ${nid}`,
      );
    return got;
  }

  private param(codec: number, nid: number, p: number): number {
    return this.verb(codec, nid, GET_PARAMETER, p);
  }

  // ---- codecs

  /** The codec's audio function group and its widgets; null if it has none (a modem). */
  private probeCodec(addr: number): Codec | null {
    const vendor = this.param(addr, 0, P_VENDOR);
    const top = this.param(addr, 0, P_NODES);
    let afg = -1;
    for (let n = (top >>> 16) & 0xff, end = n + (top & 0xff); n < end; n++)
      if ((this.param(addr, n, P_FG_TYPE) & 0xff) === 1) afg = n;
    if (afg < 0) return null;
    this.verb(addr, afg, SET_POWER_STATE, 0);
    const fgPcm = this.param(addr, afg, P_PCM);
    const fgIn = this.param(addr, afg, P_IN_AMP),
      fgOut = this.param(addr, afg, P_OUT_AMP);
    const widgets = new Map<number, Widget>();
    const sub = this.param(addr, afg, P_NODES);
    for (
      let nid = (sub >>> 16) & 0xff, end = nid + (sub & 0xff);
      nid < end;
      nid++
    ) {
      const caps = this.param(addr, nid, P_WIDGET_CAPS);
      const type = (caps >>> 20) & 0xf;
      const override = (caps & CAP_AMP_OVERRIDE) !== 0;
      widgets.set(nid, {
        nid,
        type,
        caps,
        conns: caps & CAP_CONN_LIST ? this.connections(addr, nid) : [],
        pinCaps: type === W_PIN ? this.param(addr, nid, P_PIN_CAPS) : 0,
        config:
          type === W_PIN ? this.verb(addr, nid, GET_CONFIG_DEFAULT, 0) : 0,
        inAmp:
          caps & CAP_IN_AMP
            ? amp(override ? this.param(addr, nid, P_IN_AMP) : fgIn)
            : null,
        outAmp:
          caps & CAP_OUT_AMP
            ? amp(override ? this.param(addr, nid, P_OUT_AMP) : fgOut)
            : null,
      });
    }
    // The rates: the first analog DAC's (or the group's), with 16-bit samples.
    let rates: number[] = [];
    for (const w of widgets.values()) {
      if (w.type !== W_DAC || w.caps & CAP_DIGITAL) continue;
      const p =
        w.caps & CAP_FORMAT_OVERRIDE ? this.param(addr, w.nid, P_PCM) : fgPcm;
      if (p & PCM_16BIT)
        rates = RATES.filter(
          (r, i) => p & (1 << i) && RATE_FORMAT[r] !== undefined,
        );
      break;
    }
    return { addr, vendor, afg, widgets, rates };
  }

  /** A widget's connection list: node IDs, with ranges expanded. */
  private connections(addr: number, nid: number): number[] {
    const len = this.param(addr, nid, P_CONN_LEN);
    const n = len & 0x7f,
      long = (len & 0x80) !== 0;
    const per = long ? 2 : 4,
      bits = long ? 16 : 8;
    const out: number[] = [];
    let prev = 0;
    for (let i = 0; i < n; i += per) {
      const v = this.verb(addr, nid, GET_CONNECTION_LIST, i);
      for (let k = 0; k < per && i + k < n; k++) {
        const e = (v >>> (k * bits)) & ((1 << bits) - 1);
        const id = e & ((1 << (bits - 1)) - 1);
        if (e & (1 << (bits - 1)) && prev !== 0)
          for (let r = prev + 1; r < id; r++) out.push(r);
        out.push(id);
        prev = id;
      }
    }
    return out;
  }

  /** A path from `w` down to an analog DAC (`want`, if given), through mixers and selectors. */
  private pathFrom(
    c: Codec,
    w: Widget,
    want: Widget | null,
    depth: number,
    seen: Set<number>,
  ): Path | null {
    if (w.type === W_DAC)
      return (want === null || w === want) && !(w.caps & CAP_DIGITAL)
        ? { nodes: [w], picks: [] }
        : null;
    if (depth > 6 || seen.has(w.nid)) return null;
    seen.add(w.nid);
    for (let i = 0; i < w.conns.length; i++) {
      const next = c.widgets.get(w.conns[i]);
      if (
        next === undefined ||
        (next.type !== W_DAC &&
          next.type !== W_MIXER &&
          next.type !== W_SELECTOR)
      )
        continue;
      const rest = this.pathFrom(c, next, want, depth + 1, seen);
      if (rest !== null)
        return { nodes: [w, ...rest.nodes], picks: [i, ...rest.picks] };
    }
    seen.delete(w.nid);
    return null;
  }

  /**
   * The output: the board's analog output pins (line out, speaker,
   * headphone: what's wired, by the configuration defaults), the first
   * one's DAC, and every one of them that DAC reaches.
   */
  private findOutput(c: Codec): Output | null {
    const pins = [...c.widgets.values()].filter((w) => {
      if (w.type !== W_PIN || !(w.pinCaps & PIN_OUT) || w.caps & CAP_DIGITAL)
        return false;
      const device = (w.config >>> 20) & 0xf;
      return w.config >>> 30 !== 1 && device <= 2;
    });
    // By association and sequence, as the board maker grouped them (0 is "unassociated": last).
    const key = (w: Widget): number =>
      ((w.config >>> 4) & 0xf || 16) * 16 + (w.config & 0xf);
    pins.sort((a, b) => key(a) - key(b));
    let dac: Widget | null = null;
    const paths: Path[] = [];
    for (const pin of pins) {
      const p = this.pathFrom(c, pin, dac, 0, new Set());
      if (p === null) continue;
      dac = p.nodes[p.nodes.length - 1];
      paths.push(p);
    }
    if (dac === null) return null;
    // On each path, the amplifier nearest the DAC with steps to it is the volume, and the nearest that can mute the mute.
    const volumes = new Set<Widget>(),
      mutes = new Set<Widget>();
    let all = true;
    for (const p of paths) {
      const amps = p.nodes.filter((w) => w.outAmp !== null).reverse();
      const volume = amps.find((w) => w.outAmp!.steps > 0);
      const mute = amps.find((w) => w.outAmp!.mute);
      if (volume !== undefined) volumes.add(volume);
      else all = false;
      if (mute !== undefined) mutes.add(mute);
    }
    // (A path without one would stay as loud as ever: the mixer does the volume then.)
    if (!all) volumes.clear();
    return { codec: c, dac, paths, volumes, mutes };
  }

  /** Powers every node on the paths, picks their inputs, unmutes their amplifiers (at 0 dB), enables the pins. */
  private setUpPaths(): void {
    const o = this.out!;
    const a = o.codec.addr;
    for (const p of o.paths) {
      p.nodes.forEach((w, i) => {
        if (w.caps & CAP_POWER) this.verb(a, w.nid, SET_POWER_STATE, 0);
        if (i < p.picks.length) {
          const pick = p.picks[i];
          // A mixer sums its inputs (their amps say which); a selector or pin takes the one it's set to.
          if (w.type === W_MIXER) {
            if (w.inAmp !== null)
              this.verb(
                a,
                w.nid,
                SET_AMP,
                AMP_IN | AMP_BOTH | (pick << 8) | w.inAmp.offset,
              );
          } else {
            if (w.conns.length > 1)
              this.verb(a, w.nid, SET_CONNECTION_SELECT, pick);
            if (w.inAmp !== null)
              this.verb(
                a,
                w.nid,
                SET_AMP,
                AMP_IN | AMP_BOTH | (pick << 8) | w.inAmp.offset,
              );
          }
        }
        if (w.outAmp !== null)
          this.verb(a, w.nid, SET_AMP, AMP_OUT | AMP_BOTH | w.outAmp.offset);
      });
      const pin = p.nodes[0];
      const hp =
        ((pin.config >>> 20) & 0xf) === 2 && (pin.pinCaps & PIN_HP) !== 0;
      this.verb(a, pin.nid, SET_PIN_CONTROL, PINCTL_OUT | (hp ? PINCTL_HP : 0));
      if (pin.pinCaps & PIN_EAPD) this.verb(a, pin.nid, SET_EAPD, 0x02);
    }
  }

  private setVolume(v: number, muted: boolean): void {
    const o = this.out!;
    for (const w of new Set([...o.volumes, ...o.mutes])) {
      const amp = w.outAmp!;
      // 100% is 0 dB (the offset), not the top of the range: codecs' DAC amps may boost past it and clip.
      const gain = o.volumes.has(w)
        ? Math.round(v * (amp.offset > 0 ? amp.offset : amp.steps))
        : amp.offset;
      const mute = amp.mute && (muted || v === 0);
      this.verb(
        o.codec.addr,
        w.nid,
        SET_AMP,
        AMP_OUT | AMP_BOTH | (mute ? AMP_MUTE : 0) | gain,
      );
    }
  }

  // ---- the output stream

  private startStream(
    fmt: PcmFormat,
    frames: number,
    period: number,
  ): Int16Array {
    if (this.stopped) throw new Error("the controller is stopped");
    const rateBits = RATE_FORMAT[fmt.rate];
    if (rateBits === undefined) throw new Error(`no ${fmt.rate} Hz`);
    this.stopStream();
    const o = this.out!;
    const sd = SD_BASE + this.sd * SD_SIZE;
    const frameBytes = (this.frameBytes = fmt.channels * 2);
    const bytes = frames * frameBytes,
      periodBytes = period * frameBytes;
    const periods = frames / period;
    if (periods < 2 || periods > 256 || periodBytes % 128 !== 0)
      throw new Error(`${periods} periods of ${periodBytes} bytes`);
    // DMA memory is never freed: the ring is kept and reused while it's big enough.
    // Shared memory: the mixer (agent 0's) writes into it.
    if (this.ring === null || this.ring.size < bytes)
      this.ring = dmaPages(bytes, this.below4G, true);
    if (this.bdl === null) this.bdl = dmaChunk(256 * 16, 128, this.below4G);
    const ring = this.ring,
      bdl = this.bdl;
    ring.u8.fill(0, 0, bytes);

    // Reset the descriptor: SRST set until it reads set, then clear until it reads clear.
    this.w8(sd + SD_CTL, SD_SRST);
    if (!spin(() => (this.r8(sd + SD_CTL) & SD_SRST) !== 0, 10))
      throw new Error("the stream didn't go into reset");
    this.w8(sd + SD_CTL, 0);
    if (!spin(() => (this.r8(sd + SD_CTL) & SD_SRST) === 0, 10))
      throw new Error("the stream didn't come out of reset");

    for (let i = 0; i < periods; i++) {
      bdl.w64(i * 16, ring.phys + i * periodBytes);
      bdl.w32(i * 16 + 8, periodBytes);
      bdl.w32(i * 16 + 12, 1); // interrupt on completion
    }
    dmaBarrier();
    const format = rateBits | FORMAT_16BIT | (fmt.channels - 1);
    this.w32(sd + SD_BDPL, bdl.phys % TWO_32);
    this.w32(sd + SD_BDPU, Math.floor(bdl.phys / TWO_32));
    this.w32(sd + SD_CBL, bytes);
    this.w16(sd + SD_LVI, periods - 1);
    this.w16(sd + SD_FMT, format);
    this.w8(sd + SD_CTL + 2, STREAM_TAG << 4);
    this.w8(sd + SD_STS, STS_BCIS | STS_FIFOE | STS_DESE);

    // The DAC takes stream STREAM_TAG, channels from 0, in the same format.
    this.verb(o.codec.addr, o.dac.nid, SET_FORMAT, format);
    this.verb(o.codec.addr, o.dac.nid, SET_STREAM_CHANNEL, STREAM_TAG << 4);

    this.w32(INTCTL, this.r32(INTCTL) | INTCTL_GIE | (1 << this.sd));
    this.w8(sd + SD_CTL, SD_RUN | SD_IOCE | SD_FEIE | SD_DEIE);
    this.playing = true;
    return new Int16Array(ring.u8.buffer, ring.u8.byteOffset, bytes / 2);
  }

  private stopStream(): void {
    if (!this.playing) return;
    this.playing = false;
    const sd = SD_BASE + this.sd * SD_SIZE;
    this.w8(sd + SD_CTL, 0);
    spin(() => (this.r8(sd + SD_CTL) & SD_RUN) === 0, 10);
    this.w8(sd + SD_STS, STS_BCIS | STS_FIFOE | STS_DESE);
    this.w32(INTCTL, this.r32(INTCTL) & ~(1 << this.sd));
    const o = this.out;
    if (o !== null && !this.stopped)
      this.verb(o.codec.addr, o.dac.nid, SET_STREAM_CHANNEL, 0);
  }

  /** The interrupt: which streams (INTSTS), and why (their status, cleared by writing it back). */
  private service(): void {
    if (this.stopped) return;
    const ints = this.r32(INTSTS);
    if (ints === 0) return;
    if (ints & (1 << this.sd)) {
      const sd = SD_BASE + this.sd * SD_SIZE;
      const sts = this.r8(sd + SD_STS);
      this.w8(sd + SD_STS, sts & (STS_BCIS | STS_FIFOE | STS_DESE));
      if (sts & (STS_FIFOE | STS_DESE) && this.streamErrors++ === 0)
        audioLog(
          `hda ${this.dev.name}`,
          `stream ${sts & STS_DESE ? "descriptor error" : "FIFO error"}`,
        );
      if (sts & STS_BCIS) this.pcm?.elapsed();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true; // (first: the codec isn't asked for anything any more, as it may not answer)
    if (this.pcm !== null) removePcm(this.pcm);
    this.pcm = null;
    this.stopStream();
    this.w32(INTCTL, 0);
    this.w8(CORBCTL, 0);
    this.w8(RIRBCTL, 0);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    if (this.pcm === null) return this.stopped ? "stopped" : "starting";
    const irq =
      this.vectors !== null
        ? `, ${describeVectors(this.dev, this.vectors)}`
        : "";
    return `${this.pcm.name}, ${this.playing ? "playing" : "idle"}${irq}`;
  }
}

/** 48 kHz, then 44.1 kHz, then the rest from the highest. */
function orderRates(rates: number[]): number[] {
  const rank = (r: number): number =>
    r === 48000 ? -2 : r === 44100 ? -1 : -r / 1e6;
  return [...rates].sort((a, b) => rank(a) - rank(b));
}

export const hdaDriver: Driver = {
  name: "hda",
  matches: [{ pci: { classCode: 0x04, subclass: 0x03 } }],
  about: {
    title: "High Definition Audio Controller",
    manufacturer: "(Standard system devices)",
    class: "Media",
  },
  // (Of a card whose display another driver has, the sound of its HDMI: nobody
  // powers it as it needs once drivers/arc sets modes, and at arc=look nothing
  // of the card is written. No option, or one there isn't, is `look`, as it is
  // there. It has no sound then.)
  accepts: (dev) =>
    !(
      dev.pci?.vendorId === 0x8086 &&
      dev.pci.deviceId === 0xe2f7 &&
      bootOption("arc")?.trim().toLowerCase() !== "off"
    ),
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const h = new Hda(dev);
    const ready = h.start().catch((err: unknown) => {
      h.problem = `hda: ${err instanceof Error ? err.message : String(err)}`;
      audioLog(`hda ${dev.name}`, h.problem);
      h.stop();
    });
    return { status: () => h.status(), remove: () => h.stop(), ready };
  },
};
