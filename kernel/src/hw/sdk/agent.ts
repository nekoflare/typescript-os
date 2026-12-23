// The entry of an agent whose driver comes from outside this repository
// (loader/sdk.ts starts it): it's the kernel's own code, which is told which
// file has the driver and which interface that was made for, runs it with that
// interface's tsos:driver and built-ins (hide.ts), and serves what it defined as
// any driver's agent does (hw/driver-agent.ts).
import "@/globals";
import { sdkRun } from "jsos:intrinsics";
import type { Driver } from "@/hw/device";
import { beforeIdle, serveDrivers } from "@/hw/driver-agent";
import { handle } from "@/hw/link";
import { BUILTINS } from "./builtins";
import { describe } from "./check";
import { hideOthers } from "./hide";
import { serveUsb } from "./usb";
import { interface1 } from "./v1";

/** Every interface there has been, by number: a driver gets the one it was made for. */
const INTERFACES = [null, interface1] as const;

function driverIn(file: string, name: string, version: number): Driver {
  if (__JSOS_ARCH__ !== "x86_64")
    throw new Error("only x86-64 has drivers that are files");
  const make = INTERFACES[version];
  if (!make) throw new Error(`there's no driver interface ${version}`);
  const made = make(name);
  hideOthers(globalThis, BUILTINS, version);
  sdkRun(file, made.module);
  const driver = made.driver();
  if (driver === null) throw new Error("it doesn't call defineDriver");
  if (driver.name !== name)
    throw new Error(
      `its .inf says it's the driver ${name}, but it's ${driver.name}`,
    );
  return driver;
}

handle(
  "sdk.start",
  (from, file: string, name: string, version: number): void => {
    if (from !== 0) return;
    let driver: Driver;
    try {
      driver = driverIn(file, name, version);
    } catch (e) {
      // Its devices say why.
      const why = `${file}: ${describe(e)}`;
      driver = {
        name,
        matches: [],
        probe() {
          throw new Error(why);
        },
      };
    }
    serveDrivers([driver]);
    serveUsb(driver, beforeIdle);
  },
);
