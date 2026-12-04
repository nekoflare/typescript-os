// error 4:5: asm: the template must be a string literal
import { asm } from "jsos:intrinsics";
const t = "nop";
asm(t);
