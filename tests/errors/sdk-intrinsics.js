// sdk error 2:25: `jsos:intrinsics` is the kernel's own: a driver has only "tsos:driver"
import { mapPhys } from "jsos:intrinsics";
mapPhys(0, 1, true);
