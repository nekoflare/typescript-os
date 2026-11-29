import { print } from "jsos:intrinsics";
// Bindings between modules: live, aliased, evaluated in import order, with
// an import cycle and a string literal shared by two modules.
import { count, increment, total as sum, tag } from "./counter.js";
import "./log.js";
import { makePoint, readX } from "./lib/points.js";
import { ping } from "./cycle-a.js";

print(["main runs"].join(" "));
print([count, sum].join(" "));
increment();
increment();
print([count, sum].join(" "));
const p = makePoint(3, 4);
print([p.x, p.y, readX({ x: 7 })].join(" "));
print([tag("main")].join(" "));
print([ping(3)].join(" "));
import { current, swap } from "./swap.js";
print(current());
swap();
print(current());
