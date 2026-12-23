# A sound output

A sound driver plays a ring of samples round and round, and says when it has got a piece further. The system's mixer fills the ring, ahead of where the hardware reads; programs, volumes and rates are its business.

The device here is an AC'97 controller, Intel's of old chipsets, which QEMU has as `AC97`. As before the pieces of code are the whole driver, and it was tried in QEMU only. (`--template sound` is another for it.)

## The device

It has two BARs, both I/O ports: the codec's registers (volumes), and the controller's (DMA). The controller goes round a list of 32 descriptors, each a buffer's address and the number of samples in it.

```ts ac97/src/main.ts
import { addSound, barrier, defineDriver, sleep } from "tsos:driver";
import type { Dma, Registers, SoundStream } from "tsos:driver";

// The codec's.
const RESET = 0x00;
const MASTER = 0x02;
const PCM = 0x18;
// The controller's, of its output.
const LIST = 0x10;
const CURRENT = 0x14;
const LAST = 0x15;
const STATUS = 0x16;
const LEFT = 0x18;
const CONTROL = 0x1b;
const GLOBAL_CONTROL = 0x2c;
const GLOBAL_STATUS = 0x30;

const EVENTS = 0x1c; // of STATUS: what there may be an interrupt for
const RUN = 1; // of CONTROL, as are the next two
const RESET_OUTPUT = 2;
const INTERRUPTS = 0x10;
const MUTE = 0x8000;
const DESCRIPTORS = 32;
```

## Playing

```ts ac97/src/main.ts
class Output {
  private stream: SoundStream | null = null;
  /** Which period of the ring each descriptor plays. */
  private readonly plays = new Uint32Array(DESCRIPTORS);
  /** The next descriptor to fill, and what it will play. */
  private free = 0;
  private nextPeriod = 0;

  constructor(
    private readonly codec: Registers,
    private readonly regs: Registers,
    private readonly list: Dma,
  ) {}

  start(stream: SoundStream): void {
    const { regs } = this;
    this.stop();
    this.stream = stream;
    this.free = this.nextPeriod = 0;
    regs.write32(LIST, this.list.address);
    this.queue(DESCRIPTORS - 1);
    regs.write8(CONTROL, RUN | INTERRUPTS);
  }

  stop(): void {
    this.stream = null;
    this.regs.write8(CONTROL, 0);
    this.regs.write8(CONTROL, RESET_OUTPUT);
    this.regs.write16(STATUS, EVENTS);
  }

  /** Has it play the ring's next periods, one a descriptor. */
  private queue(count: number): void {
    const { ring, period, channels, frames } = this.stream!;
    const samples = period * channels;
    for (let i = 0; i < count; i++) {
      const at = this.free;
      this.plays[at] = this.nextPeriod;
      this.list.words[at * 2] = ring.address + this.nextPeriod * samples * 2;
      this.list.words[at * 2 + 1] = samples | (1 << 31); // with an interrupt
      this.nextPeriod = (this.nextPeriod + 1) % (frames / period);
      this.free = (at + 1) % DESCRIPTORS;
    }
    barrier();
    this.regs.write8(LAST, (this.free + DESCRIPTORS - 1) % DESCRIPTORS);
  }
```

`start` is given a ring, which the system made: `frames` frames of `channels` samples of 16 bits, in memory the device reaches (`addressBits` of what `addSound` is given, 32 without). It's `frames / period` periods long, 2 to 32, and at most 1 MiB; a period's bytes are a multiple of 128. Hardware that can't do with that needs a list of descriptors as this one has, or can't be driven. The hardware is to play it over and over from its beginning, until `stop`.

`start` may be called again after `stop`, with another rate or another ring. It throws if it can't play that. Like all functions of a sound output it does its work at once: the system waits for it.

## Where it is

```ts ac97/src/main.ts
  /** The frame of the ring that it's reading. */
  position(): number {
    const { stream, regs } = this;
    if (stream === null) return 0;
    // The two belong together only if no descriptor ended in between.
    let current = regs.read8(CURRENT);
    let left = regs.read16(LEFT);
    for (let again = regs.read8(CURRENT); again !== current; ) {
      current = again;
      left = regs.read16(LEFT);
      again = regs.read8(CURRENT);
    }
    const { period, channels, frames } = stream;
    const into = period - left / channels;
    return (this.plays[current] * period + into) % frames;
  }

  /** Whether the interrupt was for a period that went by. */
  interrupt(): boolean {
    const events = this.regs.read16(STATUS) & EVENTS;
    if (events === 0) return false;
    this.regs.write16(STATUS, events);
    if (this.stream === null) return false;
    const last = this.regs.read8(CURRENT);
    this.queue((last + DESCRIPTORS - 1 - this.free) % DESCRIPTORS);
    return true;
  }
```

`position` is the frame the hardware is reading, from a register where there is one. It's asked for many times a second and has 50 ms to answer. It decides how the sound is: the mixer writes 60 ms ahead of it, so one that jumps or lags is heard as crackling.

## Volume

```ts ac97/src/main.ts
  /** Both of its amplifiers have steps of 1.5 dB, downwards. */
  setVolume(volume: number, muted: boolean): void {
    const step = Math.round((1 - volume) * 31);
    const both = (step << 8) | step;
    this.codec.write16(MASTER, muted || volume === 0 ? MUTE : both);
  }
}
```

`setVolume` is for devices with amplifiers: 1 is 0 dB, and lower is that fraction of the amplifier's steps. Without it the mixer scales the samples, and nothing is missing.

## The start

```ts ac97/src/main.ts
defineDriver({
  name: "ac97",
  title: "Intel AC'97 Audio",
  manufacturer: "Intel",
  class: "Media",
  matches: [{ vendor: 0x8086, device: 0x2415 }],
  async start(dev) {
    const codec = dev.bar(0);
    const regs = dev.bar(1);
    dev.busMaster();
    regs.write32(GLOBAL_CONTROL, 2); // out of its reset
    for (let i = 0; !(regs.read32(GLOBAL_STATUS) & 0x100); i++) {
      if (i === 100) throw new Error("its codec isn't ready");
      await sleep(10);
    }
    codec.write16(RESET, 0);
    codec.write16(PCM, 0x0808); // 0 dB

    const list = dev.dma(DESCRIPTORS * 8);
    const output = new Output(codec, regs, list);
    output.stop();
    const irq = dev.interrupts(() => {
      if (output.interrupt()) sound.elapsed();
    });
    const sound = addSound(dev, {
      description: "Intel AC'97, line out",
      rates: [48000],
      channels: 2,
      start: (stream) => output.start(stream),
      stop: () => output.stop(),
      position: () => output.position(),
      setVolume: (volume, muted) => output.setVolume(volume, muted),
    });
    return {
      status: () => `${sound.name}, ${irq.description}`,
      stop: () => output.stop(),
    };
  },
});
```

`elapsed` is called every time a period went by, from the interrupt handler: that's when the mixer fills the ring. `rates` are those the hardware plays by itself, the best first; the mixer converts programs' sound to 48000 if that's there, else to 44100, else to the first.

## Trying it

`-audiodev pipewire,id=s` (or `pa`, or `alsa`) is what you hear; `wav` writes a file instead:

```json ac97/package.json
{
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe",
    "qemu": [
      "-audiodev",
      "wav,id=s,path=sound.wav",
      "-device",
      "AC97,audiodev=s"
    ]
  }
}
```

```console image
$ cd ac97
$ npm run build
ac97.sys: 33 KB, driver interface 1
$ npx tsos-driver try --headless
...
ac97: /PCI0/00:04.0: started
...
```

Without `--headless`: `beep` in the Terminal plays a tone, `audio` says how the outputs are doing. Its underruns are times the hardware got to the end of what was written.
