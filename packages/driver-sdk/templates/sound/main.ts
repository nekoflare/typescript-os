// A sound output's driver: an AC'97 controller, Intel's 82801AA, which QEMU has
// as AC97. The controller plays a list of 32 buffers over and over, each a
// period of the ring that the system fills.
import { addSound, barrier, defineDriver, now, sleep } from "tsos:driver";
import type { SoundStream } from "tsos:driver";

// The codec's registers, in BAR 0 (AC'97 2.3).
const RESET = 0x00;
const MASTER_VOLUME = 0x02;
const PCM_VOLUME = 0x18;
const MUTE = 0x8000;
const EXTENDED_ID = 0x28;
const EXTENDED_CONTROL = 0x2a;
const VARIABLE_RATE = 1;
const PCM_RATE = 0x2c;

// The controller's, in BAR 1: those of its PCM output, then its own.
const LIST = 0x10; // the list's address
const CURRENT = 0x14; // the entry it's playing
const LAST = 0x15; // the last one it may play
const STATUS = 0x16;
const STATUS_ALL = 0x1c; // what's cleared by writing it
const LEFT = 0x18; // samples left of that entry
const CONTROL = 0x1b;
const CONTROL_RUN = 1 << 0;
const CONTROL_RESET = 1 << 1;
const CONTROL_INTERRUPT = 1 << 4; // at an entry's end, if that says so
const GLOBAL_CONTROL = 0x2c;
const GLOBAL_NO_RESET = 1 << 1;
const GLOBAL_STATUS = 0x30;
const GLOBAL_READY = 1 << 8;

const ENTRIES = 32;
const ENTRY_INTERRUPT = 2 ** 31;

defineDriver({
  name: "mydriver",
  title: "Intel 82801AA AC'97 Audio",
  manufacturer: "Intel",
  class: "Media",
  matches: [{ vendor: 0x8086, device: 0x2415 }],

  async start(dev) {
    const codec = dev.bar(0);
    const regs = dev.bar(1);
    dev.busMaster();
    regs.write32(GLOBAL_CONTROL, GLOBAL_NO_RESET);
    const end = now() + 1000;
    while (!(regs.read32(GLOBAL_STATUS) & GLOBAL_READY)) {
      if (now() > end) throw new Error("the codec doesn't answer");
      await sleep(1);
    }
    codec.write16(RESET, 0);
    codec.write16(PCM_VOLUME, 0x0808); // 0 dB
    const variable = (codec.read16(EXTENDED_ID) & VARIABLE_RATE) !== 0;
    if (variable) codec.write16(EXTENDED_CONTROL, VARIABLE_RATE);

    const list = dev.dma(ENTRIES * 8);
    let stream: SoundStream | null = null;
    /** Which period of the ring each entry of the list is. */
    const periods = new Uint32Array(ENTRIES);
    /** The entry that's written next, and the period it gets. */
    let entry = 0;
    let period = 0;

    /** Writes entries up to the one that's being played. */
    const fill = (s: SoundStream): void => {
      const current = regs.read8(CURRENT);
      const samples = s.period * s.channels;
      while ((entry + 1) % ENTRIES !== current) {
        periods[entry] = period;
        list.words[entry * 2] = s.ring.address + period * samples * 2;
        list.words[entry * 2 + 1] = ENTRY_INTERRUPT + samples;
        period = (period + 1) % (s.frames / s.period);
        entry = (entry + 1) % ENTRIES;
      }
      barrier();
      regs.write8(LAST, (entry + ENTRIES - 1) % ENTRIES);
    };
    const halt = (): void => {
      stream = null;
      regs.write8(CONTROL, 0);
      regs.write8(CONTROL, CONTROL_RESET);
      regs.write16(STATUS, STATUS_ALL);
    };
    halt();

    const sound = addSound(dev, {
      description: "Intel AC'97",
      rates: variable ? [48000, 44100] : [48000],
      channels: 2,
      start(s) {
        halt();
        if (variable) codec.write16(PCM_RATE, s.rate);
        for (const end = now() + 10; regs.read8(CONTROL) & CONTROL_RESET;)
          if (now() > end) throw new Error("the controller doesn't reset");
        entry = 0;
        period = 0;
        regs.write32(LIST, list.address);
        fill(s);
        stream = s;
        regs.write8(CONTROL, CONTROL_RUN | CONTROL_INTERRUPT);
      },
      position() {
        if (stream === null) return 0;
        // (Both of the same entry.)
        let current: number;
        let left: number;
        do {
          current = regs.read8(CURRENT);
          left = regs.read16(LEFT);
        } while (current !== regs.read8(CURRENT));
        const played = stream.period - left / stream.channels;
        return (periods[current] * stream.period + played) % stream.frames;
      },
      stop: halt,
      setVolume(volume, muted) {
        // 31 steps of 1.5 dB down, for the left and for the right.
        const steps = Math.round((1 - volume) * 31);
        const off = muted || volume === 0;
        codec.write16(MASTER_VOLUME, off ? MUTE : (steps << 8) | steps);
      },
    });

    const irq = dev.interrupts(() => {
      const why = regs.read16(STATUS) & STATUS_ALL;
      if (why === 0) return; // the line is shared: it was another device
      regs.write16(STATUS, why);
      if (stream === null) return;
      fill(stream);
      sound.elapsed();
    });

    return {
      status: () =>
        `${sound.name}, ${stream ? `playing at ${stream.rate} Hz` : "silent"}, ${irq.description}`,
      stop: halt,
    };
  },
});
