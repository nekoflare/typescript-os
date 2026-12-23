// What the desktop's agent and the POSIX agent say to each other.
import type { Ip6, IpAddress } from "@/net/addr";
import type { Address6 } from "@/net/iface";
import type { LineEvent, LineSettings, ModemStatus } from "@/serial";
import type { FromWayland, ToWayland } from "@/wayland/messages";

/** Whom programs run as. */
export type User = {
  name: string;
  uid: number;
  gid: number;
  groups: number[];
  home: string;
  shell: string;
};

/** The first message: the filesystem's agent, and the memory it has. */
export type Start = {
  type: "start";
  files: number;
  memory: { lo: number; hi: number; bytes: number };
  hostname: string;
};

export type ToPosix =
  | Start
  /** Somebody's session begins; it's over. */
  | { type: "log-on"; session: number; user: User }
  | { type: "log-off" }
  /** Everything ends: answered by stopped. */
  | { type: "stop" }
  | { type: "hostname"; name: string }
  /** A terminal with somebody's shell, or with a program: its path, and argv. */
  | {
      type: "open";
      id: number;
      rows: number;
      cols: number;
      user: User;
      argv?: string[];
      cwd?: string;
    }
  | { type: "input"; id: number; data: Uint8Array }
  | { type: "resize"; id: number; rows: number; cols: number }
  /** So many bytes of output were taken: more may come. */
  | { type: "ack"; id: number; bytes: number }
  | { type: "close"; id: number }
  /** Starts a program that has windows of its own, or one of the system's (`system`: no session's end ends it). */
  | {
      type: "launch";
      path: string;
      args: string[];
      user: User;
      cwd?: string;
      system?: boolean;
    }
  /** There's another GPU. */
  | { type: "gpu" }
  | ToWayland
  | FromNet
  | FromSound
  | FromSerial;

export type FromPosix =
  | { type: "output"; id: number; data: Uint8Array }
  /** The program started on it ended, or couldn't start. */
  | { type: "exit"; id: number; message: string }
  | { type: "log"; line: string }
  | { type: "shutdown"; restart: boolean }
  | { type: "stopped" }
  /** A program has given the system another name. */
  | { type: "hostname"; name: string }
  /** So many GPUs have a device now (drm.ts). */
  | { type: "gpus"; count: number }
  /** (start.ts's:) the POSIX kernel couldn't be loaded: there's nobody here. */
  | { type: "missing"; why: string }
  | FromWayland
  | ToNet
  | ToSound
  | ToSerial;

// The network stack is the desktop's agent's (netservice.ts); the POSIX kernel
// (network.ts) opens connections and ports there. Connections have numbers,
// even ones where the POSIX kernel opened them and odd ones where a peer did;
// listeners and UDP sockets are named by their port. Both sides send no more
// data than the other has room for.

/** Bytes of a connection that may be on their way, not yet taken, in each direction. */
export const TCP_WINDOW = 128 * 1024;
/** The same for a UDP port, where a datagram counts for UDP_COST more than its data. */
export const UDP_WINDOW = 256 * 1024;
export const UDP_COST = 128;

export type ToNet =
  /** Asks for a net-config. */
  | { type: "net-query" }
  /** (localPort 0: any that's free.) */
  | {
      type: "tcp-connect";
      id: number;
      ip: IpAddress;
      port: number;
      /** (null: whichever suits.) */
      localIp: IpAddress | null;
      localPort: number;
    }
  /** Takes connections to a port (or changes how many may wait); answered by tcp-listening. Listeners have numbers, as a port may have several, for different addresses. */
  | {
      type: "tcp-listen";
      listener: number;
      port: number;
      ip: IpAddress;
      backlog: number;
    }
  | { type: "tcp-unlisten"; listener: number }
  /** A connection that came was accepted: one more may wait. */
  | { type: "tcp-accepted"; listener: number }
  | { type: "tcp-send"; id: number; data: Uint8Array }
  /** So many bytes were read. */
  | { type: "tcp-taken"; id: number; bytes: number }
  /** There's no more to send. */
  | { type: "tcp-end"; id: number }
  /** That, and nobody reads any more. */
  | { type: "tcp-close"; id: number }
  | { type: "tcp-abort"; id: number }
  /** Takes datagrams to a port; answered by udp-opened. */
  | { type: "udp-open"; port: number }
  | { type: "udp-close"; port: number }
  | {
      type: "udp-send";
      port: number;
      /** (null: whichever suits.) */
      from: IpAddress | null;
      ip: IpAddress;
      toPort: number;
      /** (null: what's usual there.) */
      ttl: number | null;
      data: Uint8Array;
    }
  | { type: "udp-taken"; port: number; bytes: number };

export type FromNet =
  | { type: "net-config"; ifaces: NetIface[] }
  | { type: "tcp-listening"; listener: number; errno: number }
  /** A peer has connected. */
  | {
      type: "tcp-incoming";
      listener: number;
      id: number;
      ip: IpAddress;
      fromPort: number;
      localIp: IpAddress;
    }
  | { type: "tcp-open"; id: number; localIp: IpAddress }
  | { type: "tcp-data"; id: number; data: Uint8Array }
  /** So many bytes were taken: more may come. */
  | { type: "tcp-sent"; id: number; bytes: number }
  | { type: "tcp-eof"; id: number }
  /** It's over (errno 0: both sides closed it). */
  | { type: "tcp-gone"; id: number; errno: number }
  | { type: "udp-opened"; port: number; errno: number }
  | {
      type: "udp-data";
      port: number;
      ip: IpAddress;
      fromPort: number;
      dst: IpAddress;
      data: Uint8Array;
    }
  | { type: "udp-sent"; port: number; bytes: number }
  /** A datagram to there wasn't delivered. */
  | {
      type: "udp-error";
      port: number;
      ip: IpAddress;
      toPort: number;
      errno: number;
    };

// Sound is the desktop's agent's, too (soundservice.ts); what programs play comes as streams,
// by numbers of the POSIX kernel's (oss.ts), which sends no more than was taken makes room for.

export type SoundOutput = { name: string; description: string };
export type ToSound =
  | {
      type: "sound-open";
      id: number;
      output: number;
      rate: number;
      channels: number;
      pid: number;
      program: string;
    }
  | {
      type: "sound-data";
      id: number;
      bytes: number;
      samples: Int16Array | Float32Array;
    }
  /** Answered by sound-drained, once all of it was heard. */
  | { type: "sound-drain"; id: number }
  | { type: "sound-pause"; id: number; paused: boolean }
  | { type: "sound-volume"; id: number; volume: number }
  /** It's over: at once, or once it was heard. */
  | { type: "sound-close"; id: number; play: boolean };
export type FromSound =
  | { type: "sound-outputs"; outputs: SoundOutput[] }
  /** So much of it the mixer has; so many frames in all it has that weren't heard yet. */
  | { type: "sound-taken"; id: number; bytes: number; waiting: number }
  | { type: "sound-drained"; id: number }
  /** There's nothing it could be heard on any more. */
  | { type: "sound-gone"; id: number };

// Serial ports are the desktop's agent's, too (serialservice.ts): a terminal of the POSIX
// kernel's (serial.ts) opens one by its name, with a number of its own for each time it's
// opened. What comes is sent no faster than it's taken (as the port allows: src/serial.ts),
// and the POSIX kernel writes no more than it's been told is gone, and SERIAL_UNSENT. The
// lines it asks for are numbered (`n`, the one it's opened with too), so that an answer to
// one isn't taken for the next one's.

/** What the POSIX kernel has written to a port that isn't gone yet, at most (bytes): as much as one of the port's writes may be. */
export const SERIAL_UNSENT = 16384;

export type ToSerial =
  | {
      type: "serial-open";
      id: number;
      name: string;
      line: LineSettings;
      n: number;
      dtr: boolean;
      rts: boolean;
    }
  | { type: "serial-line"; id: number; line: LineSettings; n: number }
  | { type: "serial-modem"; id: number; dtr: boolean; rts: boolean }
  | { type: "serial-break"; id: number; on: boolean }
  | { type: "serial-write"; id: number; data: Uint8Array }
  /** To be told once what was written has left the port, too (or a while has gone by). */
  | { type: "serial-drain"; id: number }
  /** What was written and isn't sent yet is thrown away. */
  | { type: "serial-flush"; id: number }
  /** So many bytes of what came were taken: more may come. */
  | { type: "serial-taken"; id: number; bytes: number }
  /** It's over once what was written is gone (or a while has gone by), its modem lines dropped first if it's to hang up. */
  | { type: "serial-close"; id: number; hangUp: boolean };
export type FromSerial =
  | { type: "serial-ports"; names: string[] }
  /** The modem lines that come in, as they are now, and what happened on the line. */
  | {
      type: "serial-status";
      id: number;
      status: ModemStatus;
      events: LineEvent[];
    }
  | { type: "serial-data"; id: number; data: Uint8Array }
  /** So many bytes of what was written are gone: more may be written. */
  | { type: "serial-written"; id: number; bytes: number }
  | { type: "serial-drained"; id: number }
  /** The line as it's set, where that isn't what was asked (by the `n`th). */
  | { type: "serial-line"; id: number; line: LineSettings; n: number }
  /** It's gone, or couldn't be opened. */
  | { type: "serial-gone"; id: number };

/** A network interface; its IPv4 addresses are numbers (0: none). */
export type NetIface = {
  /** (1: lo.) */
  index: number;
  name: string;
  mac: Uint8Array;
  mtu: number;
  up: boolean;
  ip: number;
  prefix: number;
  gateway: number;
  /** Its IPv6 addresses, those that link-local ones are on it with their zone, and which of them are to be used no more for what's new (preferred: 0). */
  ip6: Address6[];
  /** The prefixes that are on the link, and whether there's a router to the rest. */
  prefixes: { ip: Ip6; length: number }[];
  router6: boolean;
  mtu6: number;
  rxBytes: number;
  rxPackets: number;
  rxDropped: number;
  txBytes: number;
  txPackets: number;
  txDropped: number;
};
