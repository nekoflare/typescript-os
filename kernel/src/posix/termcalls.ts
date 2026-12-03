// System calls on terminals.
import { TC, TERMIOS, TIOCM, TTY, WINSIZE } from "./abi";
import { fdFlags, fileOf, install, int, newFd, ulong } from "./calls";
import { EINVAL, ENOTTY, ERANGE, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { SIG } from "./signals";
import { isMaster, ttyOf } from "./tty";
import type { Ptys, Tty } from "./tty";
import { O_NONBLOCK, O_RDWR, bytesOf } from "./vfs";

const tty = (t: Thread, fd: number): Tty =>
  ttyOf(fileOf(t, fd)) ?? fail(ENOTTY);
/** The caller's controlling terminal, or a master. */
const own = (t: Thread, fd: number): Tty => {
  const x = tty(t, fd);
  return isMaster(fileOf(t, fd)) || t.proc.session.tty === x ? x : fail(ENOTTY);
};
const foreground = (t: Thread, fd: number): number =>
  own(t, fd).foreground || 0x7fffffff;
const sessionOf = (t: Thread, fd: number): number =>
  own(t, fd).session?.id ?? fail(ENOTTY);
const setSize = (t: Thread, fd: number, b: Uint8Array): void =>
  tty(t, fd).resize(WINSIZE.get(b, "ws_row"), WINSIZE.get(b, "ws_col"));
const size = (t: Thread, fd: number): Uint8Array => {
  const x = tty(t, fd);
  return WINSIZE.encode({ ws_row: x.rows, ws_col: x.cols });
};
/** The session has no terminal any more. */
function leave(t: Thread): void {
  const p = t.proc;
  const x = p.session.tty;
  if (x === null) return fail(ENOTTY);
  if (p.session.id === p.pid) x.sessionEnded();
  p.session.tty = null;
}

/** What terminals are asked by ioctl: whether it's that. */
export function terminalControl(
  t: Thread,
  fd: number,
  request: number,
  data: Uint8Array,
): boolean {
  const d = new DataView(data.buffer);
  switch (request) {
    case TTY.TIOCGWINSZ:
      data.set(size(t, fd));
      return true;
    case TTY.TIOCSWINSZ:
      setSize(t, fd, data);
      return true;
    case TTY.TIOCGPGRP:
      d.setInt32(0, foreground(t, fd), true);
      return true;
    case TTY.TIOCSPGRP:
      tty(t, fd).setForeground(t, d.getInt32(0, true));
      return true;
    case TTY.TIOCGSID:
      d.setInt32(0, sessionOf(t, fd), true);
      return true;
    case TTY.TIOCOUTQ:
      d.setInt32(0, tty(t, fd).output.length, true);
      return true;
    case TTY.TIOCSCTTY:
      tty(t, fd).attach(t.proc);
      return true;
    case TTY.TIOCNOTTY:
      tty(t, fd);
      leave(t);
      return true;
    case TTY.TIOCMGET:
      d.setInt32(0, tty(t, fd).modemLines(), true);
      return true;
    case TTY.TIOCMSET:
      tty(t, fd).setModemLines(d.getInt32(0, true));
      return true;
    case TTY.TIOCMBIS:
    case TTY.TIOCMBIC:
    case TTY.TIOCSDTR:
    case TTY.TIOCCDTR: {
      const x = tty(t, fd);
      const lines =
        request === TTY.TIOCSDTR || request === TTY.TIOCCDTR
          ? TIOCM.TIOCM_DTR
          : d.getInt32(0, true);
      const was = x.modemLines();
      x.setModemLines(
        request === TTY.TIOCMBIS || request === TTY.TIOCSDTR
          ? was | lines
          : was & ~lines,
      );
      return true;
    }
    case TTY.TIOCSBRK:
    case TTY.TIOCCBRK:
      tty(t, fd).sendBreak(request === TTY.TIOCSBRK);
      return true;
  }
  return false;
}

export function terminalCalls(k: Kernel, ptys: Ptys): void {
  /** A background process may not change its terminal. */
  const changing = (t: Thread, fd: number): Tty => {
    const x = tty(t, fd);
    if (!isMaster(fileOf(t, fd))) x.background(t, SIG.TTOU);
    return x;
  };
  const master = (t: Thread, fd: number): Tty =>
    isMaster(fileOf(t, fd)) ? tty(t, fd) : fail(ENOTTY);
  const putName = (
    t: Thread,
    name: string,
    addr: number,
    room: number,
  ): number => {
    if (name.length + 1 > room) fail(ERANGE);
    t.writeBytes(addr, bytesOf(`${name}\0`));
    return 0;
  };
  install(k, {
    tcgetattr: (t, c) => {
      t.writeBytes(ulong(c, 1), tty(t, int(c, 0)).attributes());
      return 0;
    },
    tcsetattr: (t, c) => {
      const when = int(c, 1);
      if (when !== TC.TCSANOW && when !== TC.TCSADRAIN && when !== TC.TCSAFLUSH)
        fail(EINVAL);
      const x = changing(t, int(c, 0));
      const b = t.readBytes(ulong(c, 2), TERMIOS.size);
      if (when !== TC.TCSANOW) x.drain(t);
      x.setAttributes(b, when);
      return 0;
    },
    tcflow: (t, c) => {
      changing(t, int(c, 0)).flow(int(c, 1));
      return 0;
    },
    tcflush: (t, c) => {
      changing(t, int(c, 0)).flush(int(c, 1));
      return 0;
    },
    tcdrain: (t, c) => {
      changing(t, int(c, 0)).drain(t);
      return 0;
    },
    tcgetpgrp: (t, c) => foreground(t, int(c, 0)),
    tcsetpgrp: (t, c) => {
      tty(t, int(c, 0)).setForeground(t, int(c, 1));
      return 0;
    },
    tcgetsid: (t, c) => sessionOf(t, int(c, 0)),
    tcgetwinsize: (t, c) => {
      t.writeBytes(ulong(c, 1), size(t, int(c, 0)));
      return 0;
    },
    tcsetwinsize: (t, c) => {
      setSize(t, int(c, 0), t.readBytes(ulong(c, 1), WINSIZE.size));
      return 0;
    },
    ttyname: (t, c) => {
      const f = fileOf(t, int(c, 0));
      const x = tty(t, int(c, 0));
      if (isMaster(f) || (ptys.node(x) === undefined && x.node === null))
        fail(ENOTTY);
      return putName(t, x.path, ulong(c, 1), ulong(c, 2));
    },
    posix_openpt: (t, c) => {
      const flags = int(c, 0);
      if ((flags & 3) !== O_RDWR) fail(EINVAL);
      return newFd(
        t,
        ptys.openMaster(t, O_RDWR | (flags & O_NONBLOCK)),
        fdFlags(flags),
      );
    },
    ptsname: (t, c) =>
      putName(t, master(t, int(c, 0)).path, ulong(c, 1), ulong(c, 2)),
    unlockpt: (t, c) => {
      master(t, int(c, 0)).locked = false;
      return 0;
    },
  });
}
