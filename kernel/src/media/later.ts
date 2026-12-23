// ./index, for who needs it seldom: here it's there from the start. Where
// parts of the kernel are DLLs, the build puts another module in this one's
// place (../webp/later.ts says what).
import * as all from "./index";

export type Media = typeof all;

export const now: Media | null = all;
export const later = (): Promise<Media> => Promise.resolve(all);
