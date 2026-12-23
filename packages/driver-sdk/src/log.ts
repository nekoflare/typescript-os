// The system's log, as far as it says how a driver did. What's read of it here is
// promised (../handbook/versions.md): a kernel that's newer than the SDK writes it so,
// too. (kernel/tests/sdktest.mjs has lines of both.)

/** What a line of the log says of the driver `name`: that it has started, or what's wrong. */
export function said(
  name: string,
  line: string,
): { ok: boolean; why: string } | null {
  const own = line.startsWith(`${name}: `) ? line.slice(name.length + 2) : null;
  if (own !== null) {
    const m = /^(\/\S+): (.*)$/.exec(own);
    if (m !== null) {
      const [, device, what] = m;
      if (what === "started") return { ok: true, why: `started, on ${device}` };
      if (/^(failed|problem): /.test(what))
        return { ok: false, why: `${what} (${device})` };
      // (What a function of the driver's threw, that the system called.)
      const threw = /^([\w ()]+): (\w*Error\b.*)$/.exec(what);
      if (threw) return { ok: false, why: `${threw[1]} threw ${threw[2]}` };
    }
    if (/^(Uncaught |timer: )/.test(own)) return { ok: false, why: own };
  }
  if (own === "it hangs, and is ended") return { ok: false, why: own };
  // The files weren't taken: "drivers: /boot/drivers/other/NAME.inf: line 3: ...".
  const file = `/boot/drivers/other/${name}.`;
  for (const start of [`drivers: ${file}`, `devices: ${name} failed on `])
    if (line.startsWith(start))
      return { ok: false, why: line.slice(line.indexOf(": ") + 2) };
  if (/^jsos trap: /.test(line))
    return { ok: false, why: `the system crashed: ${line.slice(11)}` };
  return null;
}
