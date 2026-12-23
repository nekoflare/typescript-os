// System calls about the system itself.
import { POWER, SYSTEM, UTSNAME } from "./abi";
import { install, int, privileged, ulong } from "./calls";
import { EINVAL, fail } from "./errno";
import { PAGE } from "./pool";
import { State } from "./process";
import type { Kernel } from "./process";
import { stringOf } from "./vfs";

export function systemCalls(k: Kernel): void {
  install(k, {
    getentropy: (t, c) => {
      if (ulong(c, 1) > 256) fail(EINVAL);
      const b = new Uint8Array(ulong(c, 1));
      k.host.random(b);
      t.writeBytes(ulong(c, 0), b);
      return 0;
    },
    uname: (t, c) => {
      t.writeBytes(
        ulong(c, 0),
        UTSNAME.encode({
          sysname: "TypeScriptOS",
          nodename: k.hostname,
          release: "0.1",
          version: "1",
          machine: __JSOS_USER_ARCH__,
        }),
      );
      return 0;
    },
    sethostname: (t, c) => {
      privileged(t);
      if (ulong(c, 1) > 255) fail(EINVAL);
      k.hostname = stringOf(t.readBytes(ulong(c, 0), ulong(c, 1)));
      k.onHostname?.(k.hostname);
      return 0;
    },
    system: (t, c) => {
      let runnable = 0;
      for (const n of k.threads.values())
        if (n.state === State.Runnable) runnable++;
      t.writeBytes(
        ulong(c, 0),
        SYSTEM.encode({
          // (What the machine has; and what of it programs can still get.)
          memory: k.host.physical ?? k.pool.frames * PAGE,
          memory_free: k.pool.available * PAGE,
          processes: k.processes.size,
          runnable,
          cpus: 1,
        }),
      );
      return 0;
    },
    power: (t, c) => {
      privileged(t);
      const what = int(c, 0);
      if (what !== POWER.off && what !== POWER.restart) fail(EINVAL);
      k.onShutdown?.(what === POWER.restart);
      return 0;
    },
  });
}
