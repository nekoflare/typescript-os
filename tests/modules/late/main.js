// Modules in libraries (NAME.dll/), which are linked in while the program
// runs: imported as any others, by the program and by each other.
import { libraryRegister, setImportHook } from "jsos:intrinsics";
import { log } from "./log.js";

setImportHook((file, module) => {
  log(`hook: ${file}, ${module}`);
  if (module === undefined) throw new Error("only modules");
  return Promise.resolve().then(() => {
    if (file.endsWith("d.dll") || !libraryRegister(file)) throw new Error(`${file}: there's no such file`);
    return module;
  });
});
const failed = (e) => log(`${e.message}${e.cause ? ` (${e.cause.message})` : ""}`);

// What needs a library that isn't there throws, each time, and says which.
import("./early.js")
  .catch(failed)
  .then(() => import("./early.js").catch(failed))
  .then(() => {
    log(`register: ${libraryRegister("/libraries/a.dll")} ${libraryRegister("/libraries/b.dll")}, again ${libraryRegister("/libraries/a.dll")}`);
    return import("./user.js");
  })
  .then((user) => {
    log(Object.keys(user).join());
    return import("./c.dll/lazy.js");
  })
  .then((lazy) => {
    log(`${lazy.lazy()} ${Object.keys(lazy)}`);
    // (It's loaded now: no hook.)
    return import("./c.dll/lazy.js");
  })
  .then((lazy) => log(lazy.lazy()))
  .then(() => import("./d.dll/none.js"))
  .catch(failed)
  .then(() => log("done"));
