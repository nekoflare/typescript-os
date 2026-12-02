// Sound, as programs have it: OSS 4's /dev/dsp (and /dev/dspN, the Nth output). Only
// playing: there's nothing to record from, and no mixer, as that's the desktop's. What's
// written goes to the desktop's agent (soundservice.ts), which mixes it with everything
// else there is to hear, in a session of the program's own.
import { io, ior, iow, iowr, Layout } from "./abi";
import { ENOTSUP, EAGAIN, EINVAL, EIO, ENXIO, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import type { FromSound, SoundOutput, ToSound } from "./protocol";
import {
  O_ACCMODE,
  O_NONBLOCK,
  O_RDONLY,
  OpenFile,
  POLLERR,
  POLLOUT,
  WaitQueue,
  bytesOf,
} from "./vfs";
import type { Inode } from "./vfs";

const VERSION = 0x040100;

// ------------------------------------------------------------ requests, and what goes with them

const INFO = new Layout("oss_audioinfo", {
  dev: "int",
  name: "char[64]",
  busy: "int",
  pid: "int",
  caps: "int",
  iformats: "int",
  oformats: "int",
  magic: "int",
  cmd: "char[64]",
  card_number: "int",
  port_number: "int",
  mixer_dev: "int",
  legacy_device: "int",
  enabled: "int",
  flags: "int",
  min_rate: "int",
  max_rate: "int",
  min_channels: "int",
  max_channels: "int",
  binding: "int",
  rate_source: "int",
  handle: "char[32]",
  nrates: "unsigned int",
  rates: "unsigned int[20]",
  song_name: "char[64]",
  label: "char[16]",
  latency: "int",
  devnode: "char[32]",
  next_play_engine: "int",
  next_rec_engine: "int",
  filler: "int[184]",
});
const SYSTEM = new Layout("oss_sysinfo", {
  product: "char[32]",
  version: "char[32]",
  versionnum: "int",
  options: "char[128]",
  numaudios: "int",
  openedaudio: "int[8]",
  numsynths: "int",
  nummidis: "int",
  numtimers: "int",
  nummixers: "int",
  openedmidi: "int[8]",
  numcards: "int",
  numaudioengines: "int",
  license: "char[16]",
  revision_info: "char[256]",
  filler: "int[172]",
});
const CARD = new Layout("oss_card_info", {
  card: "int",
  shortname: "char[16]",
  longname: "char[128]",
  flags: "int",
  hw_info: "char[400]",
  intr_count: "int",
  ack_count: "int",
  filler: "int[154]",
});
const NAMES = new Layout("oss_mixer_enuminfo", {
  dev: "int",
  ctrl: "int",
  nvalues: "int",
  version: "int",
  strindex: "short[255]",
  strings: "char[3000]",
});
const SPACE = new Layout("audio_buf_info", {
  fragments: "int",
  fragstotal: "int",
  fragsize: "int",
  bytes: "int",
});
const POINTER = new Layout("count_info", {
  bytes: "unsigned int",
  blocks: "int",
  ptr: "int",
});
const COUNT = new Layout("oss_count_t", {
  samples: "long",
  fifo_samples: "int",
  filler: "int[32]",
});
const ERRORS = new Layout("audio_errinfo", { errors: "int[26]" });

const GET_VERSION = ior("M", 118, 4);
const SYSINFO = ior("X", 1, SYSTEM.size);
const NRMIX = ior("X", 2, 4);
const AUDIOINFO = iowr("X", 7, INFO.size);
const CARDINFO = iowr("X", 11, CARD.size);
const ENGINEINFO = iowr("X", 12, INFO.size);
const AUDIOINFO_EX = iowr("X", 13, INFO.size);
const SETSONG = iow("Y", 2, 64);
const GETSONG = ior("Y", 2, 64);
const SETNAME = iow("Y", 3, 64);
const SETLABEL = iow("Y", 4, 16);
const GETLABEL = ior("Y", 4, 16);
const dsp = {
  HALT: io("P", 0),
  SYNC: io("P", 1),
  SPEED: iowr("P", 2, 4),
  STEREO: iowr("P", 3, 4),
  GETBLKSIZE: iowr("P", 4, 4),
  SETFMT: iowr("P", 5, 4),
  CHANNELS: iowr("P", 6, 4),
  POST: io("P", 8),
  SUBDIVIDE: iowr("P", 9, 4),
  SETFRAGMENT: iowr("P", 10, 4),
  GETFMTS: ior("P", 11, 4),
  GETOSPACE: ior("P", 12, SPACE.size),
  NONBLOCK: io("P", 14),
  GETCAPS: ior("P", 15, 4),
  GETTRIGGER: ior("P", 16, 4),
  SETTRIGGER: iow("P", 16, 4),
  GETOPTR: ior("P", 18, POINTER.size),
  PROFILE: iow("P", 23, 4),
  GETODELAY: ior("P", 23, 4),
  GETPLAYVOL: ior("P", 24, 4),
  SETPLAYVOL: iowr("P", 24, 4),
  GETERROR: ior("P", 25, ERRORS.size),
  COOKEDMODE: iow("P", 30, 4),
  SILENCE: io("P", 31),
  SKIP: io("P", 32),
  HALT_OUTPUT: io("P", 34),
  LOW_WATER: iow("P", 34, 4),
  CURRENT_OPTR: ior("P", 36, COUNT.size),
  GET_PLAYTGT_NAMES: ior("P", 39, NAMES.size),
  GET_PLAYTGT: ior("P", 40, 4),
  SET_PLAYTGT: iowr("P", 40, 4),
  GET_CHNORDER: ior("P", 42, 8),
  SET_CHNORDER: iowr("P", 42, 8),
  GETOPEAKS: ior("P", 44, 256),
  POLICY: iow("P", 45, 4),
  GETCHANNELMASK: iowr("P", 64, 4),
  BIND_CHANNEL: iowr("P", 65, 4),
};

const CAP_MULTI = 0x4000;
const CAP_OUTPUT = 0x20000;
const CAP_VIRTUAL = 0x40000;
const CAP_FREERATE = 0x10000000;
const CAP_DEFAULT = 0x40000000;
const ENABLE_OUTPUT = 2;
const BIND_FRONT = 1;
/** The channels in the order they come in, as everywhere. */
const ORDER_LO = 0x87654321;
/** An output's volume, left and right: programs' own, on top of the desktop's. */
const VOLUME_MAX = 100;

// ------------------------------------------------------------ formats

type Read = (d: DataView, at: number) => number;
/** How a sample is read, from -1 to 1 (what has at most 16 bits: -32768 to 32767), by its AFMT_ number. */
type Format = { bytes: number; wide: boolean; read: Read };

function muLaw(b: number): number {
  const v = ~b & 0xff;
  const m = (((v & 15) << 3) + 0x84) << ((v >> 4) & 7);
  return v & 0x80 ? 0x84 - m : m - 0x84;
}
function aLaw(b: number): number {
  const v = b ^ 0x55;
  const e = (v >> 4) & 7;
  const m =
    e === 0 ? ((v & 15) << 4) + 8 : (((v & 15) << 4) + 0x108) << (e - 1);
  return v & 0x80 ? m : -m;
}
const U8 = 8;
const FORMATS = new Map<number, Format>([
  [0x1, { bytes: 1, wide: false, read: (d, at) => muLaw(d.getUint8(at)) }],
  [0x2, { bytes: 1, wide: false, read: (d, at) => aLaw(d.getUint8(at)) }],
  [U8, { bytes: 1, wide: false, read: (d, at) => (d.getUint8(at) - 128) << 8 }],
  [0x10, { bytes: 2, wide: false, read: (d, at) => d.getInt16(at, true) }],
  [0x20, { bytes: 2, wide: false, read: (d, at) => d.getInt16(at, false) }],
  [0x40, { bytes: 1, wide: false, read: (d, at) => d.getInt8(at) << 8 }],
  [
    0x80,
    { bytes: 2, wide: false, read: (d, at) => d.getUint16(at, true) - 32768 },
  ],
  [
    0x100,
    { bytes: 2, wide: false, read: (d, at) => d.getUint16(at, false) - 32768 },
  ],
  [
    0x1000,
    {
      bytes: 4,
      wide: true,
      read: (d, at) => d.getInt32(at, true) / 2147483648,
    },
  ],
  [
    0x2000,
    {
      bytes: 4,
      wide: true,
      read: (d, at) => d.getInt32(at, false) / 2147483648,
    },
  ],
  [0x4000, { bytes: 4, wide: true, read: (d, at) => d.getFloat32(at, true) }],
  // (24 bits of 32, the low ones.)
  [
    0x8000,
    {
      bytes: 4,
      wide: true,
      read: (d, at) => (d.getInt32(at, true) << 8) / 2147483648,
    },
  ],
  [
    0x10000,
    {
      bytes: 4,
      wide: true,
      read: (d, at) => (d.getInt32(at, false) << 8) / 2147483648,
    },
  ],
  [
    0x40000,
    {
      bytes: 3,
      wide: true,
      read: (d, at) =>
        ((d.getUint16(at, true) << 8) | (d.getUint8(at + 2) << 24)) /
        2147483648,
    },
  ],
]);
const S16 = 0x10;
const ALL_FORMATS = [...FORMATS.keys()].reduce((a, b) => a | b, 0);

/** Whole samples of what a program wrote, as the mixer takes them. */
function samples(data: Uint8Array, f: Format): Int16Array | Float32Array {
  const n = data.length / f.bytes;
  const d = new DataView(data.buffer, data.byteOffset, data.length);
  const out = f.wide ? new Float32Array(n) : new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = f.read(d, i * f.bytes);
  return out;
}

// ------------------------------------------------------------ the devices

const RATE_MIN = 4000;
const RATE_MAX = 192000;
const CHANNELS_MAX = 8;
/** What's written and not played yet, at most: ms, and in how many pieces (fragments) of how many bytes. */
const BUFFER_MAX = 500;
const PIECES_MAX = 256;
const PIECE_MIN = 64;
/** How much a piece is, unless it's asked for otherwise, and how many there are, by SNDCTL_DSP_POLICY's number: ms. */
const POLICIES: readonly (readonly [number, number])[] = [
  [2, 4],
  [3, 4],
  [5, 4],
  [5, 6],
  [8, 6],
  [10, 8],
  [15, 8],
  [20, 8],
  [30, 8],
  [40, 8],
  [50, 8],
];
const POLICY = 5;
/** Streams there can be. */
const STREAMS_MAX = 64;

export class Sound {
  /** What there is to play on. */
  outputs: SoundOutput[] = [];
  private readonly streams = new Map<number, DspOpen>();
  private nextId = 1;
  /** Streams that are open. */
  opened = 0;

  constructor(
    readonly kernel: Kernel,
    readonly send: ((m: ToSound) => void) | undefined,
  ) {}

  open(node: Inode, t: Thread | null, flags: number, output: number): OpenFile {
    if (
      this.send === undefined ||
      this.outputs[output] === undefined ||
      t === null
    )
      return fail(ENXIO);
    if ((flags & O_ACCMODE) === O_RDONLY) fail(ENOTSUP);
    if (this.opened >= this.kernel.room(STREAMS_MAX)) fail(EAGAIN);
    return new DspOpen(this, node, flags, output, t.proc.pid, t.proc.name);
  }
  /** A stream begins, in the desktop's agent. */
  begin(
    s: DspOpen,
    m: Omit<Extract<ToSound, { type: "sound-open" }>, "type" | "id">,
  ): number {
    const id = this.nextId++;
    this.streams.set(id, s);
    this.send!({ type: "sound-open", id, ...m });
    return id;
  }
  end(id: number): void {
    this.streams.delete(id);
  }
  receive(m: FromSound): void {
    if (m.type === "sound-outputs") this.outputs = m.outputs;
    else this.streams.get(m.id)?.heard(m);
  }
  /** What's known of an output. */
  info(n: number): Uint8Array {
    const o = this.outputs[n];
    if (o === undefined) return fail(ENXIO);
    return INFO.encode({
      dev: n,
      name: bytesOf(o.description.slice(0, 63)),
      caps:
        CAP_OUTPUT |
        CAP_VIRTUAL |
        CAP_MULTI |
        CAP_FREERATE |
        (n === 0 ? CAP_DEFAULT : 0),
      oformats: ALL_FORMATS,
      mixer_dev: -1,
      legacy_device: n,
      enabled: 1,
      pid: -1,
      card_number: n,
      min_rate: RATE_MIN,
      max_rate: RATE_MAX,
      min_channels: 1,
      max_channels: CHANNELS_MAX,
      rate_source: n,
      handle: o.name,
      latency: -1,
      devnode: `/dev/dsp${n}`,
      next_play_engine: n,
      next_rec_engine: -1,
    });
  }
}

class DspOpen extends OpenFile {
  private rate = 8000;
  private channels = 1;
  private format = U8;
  private policy = POLICY;
  /** Pieces as they were asked for (null: they weren't). */
  private asked: { size: number; count: number } | null = null;
  /** The stream in the desktop's agent (0: nothing was written yet). */
  private id = 0;
  private gone = false;
  /** What was written and isn't a whole frame yet. */
  private rest = new Uint8Array(0);
  /** Bytes written since it began, and of them, those the mixer has. */
  private written = 0;
  private taken = 0;
  /** Frames the mixer had and hadn't played, and when. */
  private waiting = 0;
  private waitingAt = 0;
  /** Frames played that aren't counted above. */
  private before = 0;
  private lastBlocks = 0;
  private volume = VOLUME_MAX | (VOLUME_MAX << 8);
  private enabled = true;
  private song = "";
  private label = "";
  private drains = 0;
  private drained = 0;
  private readonly canWrite = new WaitQueue();
  private readonly silent = new WaitQueue();

  constructor(
    private readonly sound: Sound,
    node: Inode,
    flags: number,
    private readonly output: number,
    private readonly pid: number,
    private readonly program: string,
  ) {
    super(node, flags);
    sound.opened++;
  }
  private get frame(): number {
    return FORMATS.get(this.format)!.bytes * this.channels;
  }
  private get second(): number {
    return this.frame * this.rate;
  }
  /** How big a piece is, and how many there are. */
  private get pieces(): { size: number; count: number } {
    const most = Math.max(2 * PIECE_MIN, (this.second * BUFFER_MAX) / 1000);
    if (this.asked !== null) {
      let size = this.asked.size;
      while (size * 2 > most && size > PIECE_MIN) size /= 2;
      return {
        size,
        count: Math.max(
          2,
          Math.min(this.asked.count, PIECES_MAX, Math.floor(most / size)),
        ),
      };
    }
    const [ms, count] = POLICIES[this.policy];
    let size = PIECE_MIN;
    while (size < (this.second * ms) / 1000) size *= 2;
    return { size, count };
  }
  private get room(): number {
    const { size, count } = this.pieces;
    return Math.max(
      0,
      size * count - (this.written - this.taken) - this.rest.length,
    );
  }
  /** Frames written that weren't heard yet: those here, and the mixer's. */
  private get behind(): number {
    const passed =
      ((this.sound.kernel.now() - this.waitingAt) * this.rate) / 1000;
    return Math.round(
      (this.written - this.taken) / this.frame +
        (this.enabled ? Math.max(0, this.waiting - passed) : this.waiting),
    );
  }
  private get played(): number {
    return Math.max(0, this.written / this.frame - this.behind);
  }

  read(): number {
    return fail(ENOTSUP);
  }
  write(t: Thread, data: Uint8Array): number {
    let done = t.call.done ?? 0;
    for (;;) {
      if (this.gone) return done > 0 ? done : fail(EIO);
      const n = Math.min(this.room, data.length - done);
      if (n > 0) {
        this.put(data.subarray(done, done + n));
        done += n;
        t.call.done = done;
      }
      if (done === data.length) return done;
      if (this.flags & O_NONBLOCK) return done > 0 ? done : fail(EAGAIN);
      t.block([this.canWrite]);
    }
  }
  private put(data: Uint8Array): void {
    let all = data;
    if (this.rest.length > 0) {
      all = new Uint8Array(this.rest.length + data.length);
      all.set(this.rest);
      all.set(data, this.rest.length);
    }
    const whole = all.length - (all.length % this.frame);
    this.rest = all.slice(whole);
    if (whole === 0) return;
    if (this.id === 0) {
      this.id = this.sound.begin(this, {
        output: this.output,
        rate: this.rate,
        channels: this.channels,
        pid: this.pid,
        program: this.program,
      });
      this.sendVolume();
      if (!this.enabled) this.sendPause();
    }
    this.written += whole;
    this.sound.send!({
      type: "sound-data",
      id: this.id,
      bytes: whole,
      samples: samples(all.subarray(0, whole), FORMATS.get(this.format)!),
    });
  }
  /** The desktop's agent says something of the stream. */
  heard(m: Exclude<FromSound, { type: "sound-outputs" }>): void {
    switch (m.type) {
      case "sound-taken":
        this.taken += m.bytes;
        this.waiting = m.waiting;
        this.waitingAt = this.sound.kernel.now();
        this.canWrite.wake();
        return;
      case "sound-drained":
        this.drained++;
        this.waiting = 0;
        this.silent.wake();
        return;
      case "sound-gone":
        this.gone = true;
        this.sound.end(this.id);
        this.id = 0;
        this.drained = this.drains;
        this.taken = this.written;
        this.waiting = 0;
        this.canWrite.wake();
        this.silent.wake();
    }
  }
  /** The stream is over (what was written is still played, if it's to be); another begins with the next write. */
  private over(play: boolean): void {
    this.rest = new Uint8Array(0);
    if (this.id === 0) return;
    this.sound.send!({ type: "sound-close", id: this.id, play });
    this.sound.end(this.id);
    this.id = 0;
    // (Who waits for its end waits no more.)
    this.drained = this.drains;
    this.before += play ? this.written / this.frame : this.played;
    this.written = this.taken = this.waiting = 0;
    this.lastBlocks = 0;
    this.canWrite.wake();
    this.silent.wake();
  }
  private sendVolume(): void {
    const [l, r] = [this.volume & 255, this.volume >> 8];
    if (this.id !== 0)
      this.sound.send!({
        type: "sound-volume",
        id: this.id,
        volume: (l + r) / 2 / VOLUME_MAX,
      });
  }
  private sendPause(): void {
    if (this.id !== 0)
      this.sound.send!({
        type: "sound-pause",
        id: this.id,
        paused: !this.enabled,
      });
  }
  /** Waits until all of it was heard. */
  private sync(t: Thread): number {
    const mine = t.call.drain as number | undefined;
    if (mine === undefined) {
      if (this.id === 0) return 0;
      t.call.drain = ++this.drains;
      this.sound.send!({ type: "sound-drain", id: this.id });
    } else if (this.drained >= mine || this.id === 0) return 0;
    return t.block([this.silent]);
  }
  /** How it sounds changes. */
  private setUp(change: () => void): void {
    this.over(true);
    change();
  }

  override control(t: Thread, request: number, data: Uint8Array): number {
    const d = new DataView(data.buffer);
    const value = data.length >= 4 ? d.getInt32(0, true) : 0;
    const give = (v: number): number => {
      d.setInt32(0, v, true);
      return 0;
    };
    const put = (b: Uint8Array): number => {
      data.set(b);
      return 0;
    };
    const { size, count } = this.pieces;
    switch (request) {
      case GET_VERSION:
        return give(VERSION);
      case SYSINFO: {
        const n = this.sound.outputs.length;
        return put(
          SYSTEM.encode({
            product: "OSS/TypeScriptOS",
            version: "4.1",
            versionnum: VERSION,
            numaudios: n,
            numcards: n,
            numaudioengines: n,
            license: "MIT",
          }),
        );
      }
      case NRMIX:
        return give(0);
      case AUDIOINFO:
      case AUDIOINFO_EX:
      case ENGINEINFO:
        return put(this.sound.info(value < 0 ? this.output : value));
      case CARDINFO: {
        const o = this.sound.outputs[value];
        return o === undefined
          ? fail(ENXIO)
          : put(
              CARD.encode({
                card: value,
                shortname: o.name.slice(0, 15),
                longname: bytesOf(o.description.slice(0, 127)),
              }),
            );
      }
      case SETSONG:
        this.song = text(data);
        return 0;
      case GETSONG:
        return put(named(this.song, data.length));
      case SETLABEL:
        this.label = text(data);
        return 0;
      case GETLABEL:
        return put(named(this.label, data.length));
      // (Programs' names are what the system calls them.)
      case SETNAME:
      case dsp.PROFILE:
      case dsp.COOKEDMODE:
      case dsp.LOW_WATER:
      case dsp.POST:
      case dsp.SET_CHNORDER:
        return 0;

      case dsp.SPEED:
        if (value !== 0 && value !== this.rate)
          this.setUp(
            () => (this.rate = Math.max(RATE_MIN, Math.min(RATE_MAX, value))),
          );
        return give(this.rate);
      case dsp.STEREO:
        if ((value !== 0 ? 2 : 1) !== this.channels)
          this.setUp(() => (this.channels = value !== 0 ? 2 : 1));
        return give(this.channels - 1);
      case dsp.CHANNELS:
        if (value !== 0 && value !== this.channels)
          this.setUp(
            () => (this.channels = Math.max(1, Math.min(CHANNELS_MAX, value))),
          );
        return give(this.channels);
      case dsp.SETFMT:
        if (value !== 0 && value !== this.format)
          this.setUp(() => (this.format = FORMATS.has(value) ? value : S16));
        return give(this.format);
      case dsp.GETFMTS:
        return give(ALL_FORMATS);
      case dsp.SETFRAGMENT: {
        const [n, s] = [(value >>> 16) & 0x7fff, value & 0xffff];
        if (s < 4 || s > 30 || n < 2) return fail(EINVAL);
        this.asked = {
          size: Math.max(PIECE_MIN, 1 << Math.min(s, 16)),
          count: n,
        };
        return give(value);
      }
      case dsp.SUBDIVIDE:
        if (value !== 0 && value !== 1 && value !== 2 && value !== 4)
          return fail(EINVAL);
        return give(Math.max(1, value));
      case dsp.POLICY:
        if (value < 0 || value >= POLICIES.length) return fail(EIO);
        this.policy = value;
        this.asked = null;
        return 0;
      case dsp.GETBLKSIZE:
        return give(size);
      case dsp.GETOSPACE:
        return put(
          SPACE.encode({
            fragments: Math.floor(this.room / size),
            fragstotal: count,
            fragsize: size,
            bytes: this.room,
          }),
        );
      case dsp.GETODELAY:
        return give(this.behind * this.frame);
      case dsp.GETOPTR: {
        const bytes = Math.floor(this.played) * this.frame;
        const blocks = Math.floor(bytes / size);
        const since = blocks - this.lastBlocks;
        this.lastBlocks = blocks;
        return put(
          POINTER.encode({
            bytes: bytes % 0x80000000,
            blocks: since,
            ptr: bytes % (size * count),
          }),
        );
      }
      case dsp.CURRENT_OPTR: {
        const queued = Math.round((this.written - this.taken) / this.frame);
        return put(
          COUNT.encode({
            samples: Math.floor(this.before + this.played),
            fifo_samples: Math.max(0, this.behind - queued),
          }),
        );
      }
      case dsp.GETCAPS:
        return give(CAP_OUTPUT | CAP_VIRTUAL | CAP_MULTI | CAP_FREERATE);
      case dsp.GETTRIGGER:
        return give(this.enabled ? ENABLE_OUTPUT : 0);
      case dsp.SETTRIGGER:
        this.enabled = (value & ENABLE_OUTPUT) !== 0;
        this.sendPause();
        return 0;
      case dsp.NONBLOCK:
        this.flags |= O_NONBLOCK;
        return 0;
      case dsp.SYNC:
        return this.sync(t);
      case dsp.HALT:
      case dsp.HALT_OUTPUT:
      case dsp.SILENCE:
      case dsp.SKIP:
        this.over(false);
        return 0;
      case dsp.GETPLAYVOL:
        return give(this.volume);
      case dsp.SETPLAYVOL: {
        const level = (v: number): number =>
          Math.max(0, Math.min(VOLUME_MAX, v));
        this.volume = level(value & 255) | (level((value >> 8) & 255) << 8);
        this.sendVolume();
        return give(this.volume);
      }
      case dsp.GETERROR:
        return put(ERRORS.encode({}));
      case dsp.GET_PLAYTGT_NAMES:
        return put(NAMES.encode({ nvalues: 1, strings: "default" }));
      case dsp.GET_PLAYTGT:
        return give(0);
      case dsp.SET_PLAYTGT:
        return value === 0 ? give(0) : fail(EIO);
      case dsp.GET_CHNORDER:
        d.setUint32(0, ORDER_LO, true);
        d.setUint32(4, 0, true);
        return 0;
      case dsp.GETOPEAKS:
        return put(new Uint8Array(data.length));
      case dsp.GETCHANNELMASK:
      case dsp.BIND_CHANNEL:
        return give(BIND_FRONT);
    }
    // (As OSS says of what it doesn't know.)
    return fail(EINVAL);
  }
  override poll(t: Thread | null): number {
    t?.watch(this.canWrite);
    if (this.gone) return POLLERR | POLLOUT;
    return this.room >= this.pieces.size ? POLLOUT : 0;
  }
  protected override closed(): void {
    this.sound.opened--;
    this.over(this.enabled);
  }
}

const text = (b: Uint8Array): string => {
  const end = b.indexOf(0);
  let s = "";
  for (const c of end < 0 ? b : b.subarray(0, end)) s += String.fromCharCode(c);
  return s;
};
function named(s: string, length: number): Uint8Array {
  const b = new Uint8Array(length);
  for (let i = 0; i < Math.min(s.length, length - 1); i++)
    b[i] = s.charCodeAt(i);
  return b;
}
