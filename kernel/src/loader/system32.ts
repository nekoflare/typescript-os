// The parts of the kernel that are DLLs in /System32 (kernel/libraries.json,
// "system32"): where there are any, the build puts them here
// (tools/drivers.mjs). Elsewhere, and on the web, the kernel has it all.
export type SystemLibrary = {
  /** Its name there. */
  file: string;
  /** Loaded when something import()s a module of it, not as the system starts. */
  used: boolean;
};

export const libraries: SystemLibrary[] = [];
