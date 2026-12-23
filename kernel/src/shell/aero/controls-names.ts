// What Windows 7 calls the programs that Windows 95 has another name for, by
// the app's id: the one place where a look chooses its names, as ./icons.ts is
// for its icons. An app that isn't here is called the same in every look.
const AERO_NAMES: Readonly<Record<string, string>> = {
  network: "Network",
  dialup: "Network Connections",
  "dialup-status": "Network Connections",
  devices: "System",
  display: "Personalization",
  settings: "Control Panel",
  packages: "Programs and Features",
  users: "User Accounts",
  volume: "Volume Mixer",
  fonts: "Fonts",
};

/** App `id`'s name in the aero look; `name` is its own. */
export const aeroName = (id: string, name: string): string =>
  AERO_NAMES[id] ?? name;
