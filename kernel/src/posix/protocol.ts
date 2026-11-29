// What the desktop's agent and the POSIX agent say to each other.

export type ToPosix =
  | { type: "open"; id: number; rows: number; cols: number; path: string; args: string[]; cwd: string }
  | { type: "input"; id: number; data: Uint8Array }
  | { type: "resize"; id: number; rows: number; cols: number }
  /** So many bytes of output were taken: more may come. */
  | { type: "ack"; id: number; bytes: number }
  | { type: "close"; id: number };

export type FromPosix =
  | { type: "output"; id: number; data: Uint8Array }
  /** The program started on it ended, or couldn't start. */
  | { type: "exit"; id: number; message: string }
  | { type: "log"; line: string }
  | { type: "shutdown"; restart: boolean };
