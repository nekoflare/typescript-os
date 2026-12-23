// Made by kernel/tools/sdk.mjs of packages/driver-sdk/ (abi.txt, api/).

/** What tsos:driver exports, by the number of the interface: NAMES[n] is what's in n. */
export const NAMES: readonly (readonly string[])[] = [
  [],
  [
    "addNetwork",
    "addSerial",
    "addSound",
    "barrier",
    "defineDriver",
    "defineUsbDriver",
    "kernelInterface",
    "log",
    "now",
    "sleep",
    "timer",
  ],
];
/** The newest interface this kernel has: it has those before it, too. */
export const NEWEST = 1;
