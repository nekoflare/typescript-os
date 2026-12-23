// ./index, for who needs it seldom: here it's there from the start. Where
// parts of the kernel are DLLs, the build puts another module in this one's
// place, as it does in that of each directory's later.ts (tools/drivers.mjs):
// `now` is null in it, and `later` import()s ./index, which loads its DLL.
import * as all from "./index";

export type Webp = typeof all;

export const now: Webp | null = all;
export const later = (): Promise<Webp> => Promise.resolve(all);
