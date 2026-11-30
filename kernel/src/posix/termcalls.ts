// System calls on terminals.
import { TC, TERMIOS, WINSIZE } from "./abi";
import { fdFlags, fileOf, install, int, newFd, ulong } from "./calls";
import { EINVAL, ENOTTY, ERANGE, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { SIG } from "./signals";
import { isMaster, ttyOf } from "./tty";
import type { PtyFs, Tty } from "./tty";
import { O_NONBLOCK, O_RDWR, bytesOf } from "./vfs";

export function terminalCalls(k: Kernel, ptys: PtyFs): void {
  const tty = (t: Thread, fd: number): Tty => ttyOf(fileOf(t, fd)) ?? fail(ENOTTY);
  /** The caller's controlling terminal, or a master. */
  const own = (t: Thread, fd: number): Tty => {
    const x = tty(t, fd);
    return isMaster(fileOf(t, fd)) || t.proc.session.tty === x ? x : fail(ENOTTY);
  };
  /** A background process may not change its terminal. */
  const changing = (t: Thread, fd: number): Tty => {
    const x = tty(t, fd);
    if (!isMaster(fileOf(t, fd))) x.background(t, SIG.TTOU);
    return x;
  };
  const master = (t: Thread, fd: number): Tty => (isMaster(fileOf(t, fd)) ? tty(t, fd) : fail(ENOTTY));
  const putName = (t: Thread, name: string, addr: number, room: number): number => {
    if (name.length + 1 > room) fail(ERANGE);
    t.writeBytes(addr, bytesOf(`${name}\0`));
    return name.length;
  };
  install(k, {
    tcgetattr: (t, c) => {
      t.writeBytes(ulong(c, 1), tty(t, int(c, 0)).attributes());
      return 0;
    },
    tcsetattr: (t, c) => {
      const when = int(c, 1);
      if (when !== TC.TCSANOW && when !== TC.TCSADRAIN && when !== TC.TCSAFLUSH) fail(EINVAL);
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
    tcgetpgrp: (t, c) => {
      const x = own(t, int(c, 0));
      return x.foreground === 0 ? 0x7fffffff : x.foreground;
    },
    tcsetpgrp: (t, c) => {
      tty(t, int(c, 0)).setForeground(t, int(c, 1));
      return 0;
    },
    tcgetsid: (t, c) => own(t, int(c, 0)).session?.id ?? fail(ENOTTY),
    tcgetwinsize: (t, c) => {
      const x = tty(t, int(c, 0));
      t.writeBytes(ulong(c, 1), WINSIZE.encode({ ws_row: x.rows, ws_col: x.cols }));
      return 0;
    },
    tcsetwinsize: (t, c) => {
      const b = t.readBytes(ulong(c, 1), WINSIZE.size);
      tty(t, int(c, 0)).resize(WINSIZE.get(b, "ws_row"), WINSIZE.get(b, "ws_col"));
      return 0;
    },
    ttyname: (t, c) => {
      const f = fileOf(t, int(c, 0));
      const x = tty(t, int(c, 0));
      if (isMaster(f) || ptys.node(x) === undefined) fail(ENOTTY);
      return putName(t, x.path, ulong(c, 1), ulong(c, 2));
    },
    posix_openpt: (t, c) => {
      const flags = int(c, 0);
      if ((flags & 3) !== O_RDWR) fail(EINVAL);
      return newFd(t, ptys.openMaster(t, O_RDWR | (flags & O_NONBLOCK)), fdFlags(flags));
    },
    ptsname: (t, c) => putName(t, master(t, int(c, 0)).path, ulong(c, 1), ulong(c, 2)),
    unlockpt: (t, c) => {
      master(t, int(c, 0)).locked = false;
      return 0;
    },
    tcsetctty: (t, c) => {
      const p = t.proc;
      if (int(c, 0) !== -1) {
        tty(t, int(c, 0)).attach(p);
        return 0;
      }
      const x = p.session.tty;
      if (x === null) fail(ENOTTY);
      if (p.session.id === p.pid) x.sessionEnded();
      p.session.tty = null;
      return 0;
    },
  });
}
