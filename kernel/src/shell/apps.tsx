// The apps the shell can open: how each looks, how big its window starts,
// and its component (which gets the size of its window's content area).
import type { ReactNode } from "react";
import { About } from "./apps/about";
import { BusyLoop } from "./apps/busyloop";
import { AdminBash, Bash } from "./apps/bash";
import { Calculator } from "./apps/calculator";
import { Chess } from "./apps/chess";
import { DeviceManagerWindow, Devices } from "./apps/devices";
import { DialUpNetworking, DialUpStatus } from "./apps/dialup";
import { DisplayProperties } from "./apps/display";
import { VolumeControl } from "./apps/volume";
import { DOOM_H, DOOM_W, Doom } from "./apps/doom";
import { DOOM_RT_H, DOOM_RT_W, DoomRT } from "./apps/doom-rt";
import { FileManager } from "./apps/files";
import { Fonts } from "./apps/fonts";
import { ImageViewer } from "./apps/imageview";
import { CHROMEBALL_H, CHROMEBALL_W, Chromeball } from "./apps/chromeball";
import { GPUINFO_H, GPUINFO_W, GpuInfo } from "./apps/gpuinfo";
import { graphicsCards } from "./apps/gpuinfo/cards";
import { Installer } from "./apps/installer";
import { InternetExplorer } from "./apps/internet-explorer";
import { Message } from "./apps/message";
import { Minesweeper } from "./apps/minesweeper";
import { Mirc } from "./apps/irc";
import { Monitor } from "./apps/monitor";
import { NetworkNeighborhood } from "./apps/network";
import { Notepad } from "./apps/notepad";
import { Packages } from "./apps/packages";
import { Paint } from "./apps/paint";
import { imitating } from "./apps/paint/widgets";
import { Settings } from "./apps/settings";
import { TaskManager } from "./apps/taskmgr";
import { Terminal } from "./apps/terminal";
import { Users } from "./apps/users";
import {
  ABOUT,
  APPEARANCE,
  BASH,
  CHESS,
  EXPLORER,
  MIRC,
  PERFORMANCE,
  PICTURES,
  SOUNDS,
  SWITCH_TO_AERO,
  SWITCH_TO_CLASSIC,
  USERS,
  VIDEOS,
} from "./art";
import { VideoPlayer } from "./apps/video";
import { AudioPlayer } from "./apps/audio";
import type { IconName, Surface } from "@/fb";
import { hasUserland } from "@/fs/service";
import { usePrograms } from "./programs";
import type { Program } from "./programs";
import { otherLook, sessionTheme, switchLook } from "./settings";
import { aeroName } from "./aero/controls-names";
import type { Look } from "./theme";

/** `arg` is what the window was opened with (WM's open), if anything. */
export type AppProps = {
  id: number;
  width: number;
  height: number;
  arg?: string;
};

export type App = {
  id: string;
  title: string;
  /** What the start menu says under the title. */
  blurb: string;
  /** A Windows 95 icon (../fb's ICONS). */
  icon: IconName | Surface;
  size: [number, number];
  /** The same in the aero look, if it's another: Windows 7's programs' own sizes. */
  aeroSize?: [number, number];
  /** Whether it's `fixed` in the aero look, if that's another. */
  aeroFixed?: boolean;
  /** One window at most: opening it again focuses that one. */
  single: boolean;
  /** The window fits the app's content (the app sizes it with the WM's `fit`): no grip, no maximize. */
  fixed?: boolean;
  /**
   * The app runs in an agent of its own (app-agent.ts): its own heap and
   * React tree, preemptively scheduled, drawing into memory its window
   * shows; End Task ends it. Not yet for apps that show popups over the
   * desktop (the WM's `popup`).
   */
  agent?: boolean;
  /** For an app in an agent of its own: what only the desktop's agent knows and it needs, asked as it starts: its `arg`, opened without one. */
  told?: () => string;
  /** Wayland clients' windows (wayland.ts): what's in them is theirs. */
  wayland?: boolean;
  /** Not in the start menu or on the desktop (open it by id: the terminal's `open`). */
  hidden?: boolean;
  component: (props: AppProps) => ReactNode;
  /** A program of the userland's, whose windows are its own: how it's started. */
  start?: () => void;
};

export const APPS: App[] = [
  // In the desktop's agent: it starts programs, and plays sounds.
  {
    id: "files",
    title: "Files",
    blurb: "What's on the system",
    icon: EXPLORER,
    size: [640, 440],
    aeroSize: [800, 560],
    single: false,
    component: FileManager,
  },
  {
    id: "terminal",
    title: "Terminal",
    blurb: "A shell in TypeScript",
    icon: "msdos",
    size: [640, 400],
    single: false,
    component: Terminal,
  },
  {
    id: "bash",
    title: "Bash",
    blurb: "GNU, in user mode",
    icon: BASH,
    size: [664, 424],
    single: false,
    component: Bash,
  },
  {
    id: "bash-admin",
    title: "Bash (Administrator)",
    blurb: "As root",
    icon: BASH,
    size: [664, 424],
    single: false,
    component: AdminBash,
  },
  {
    id: "notes",
    title: "Notepad",
    blurb: "Write something down",
    icon: "notepad",
    size: [480, 360],
    single: false,
    agent: true,
    component: Notepad,
  },
  {
    id: "calculator",
    title: "Calculator",
    blurb: "Numbers, as JS does them",
    icon: "calculator",
    size: [282, 406],
    aeroSize: [228, 323],
    single: true,
    agent: true,
    component: Calculator,
  },
  {
    id: "paint",
    title: "Paint",
    blurb: "Draw, as in 1995",
    icon: "paint",
    size: [640, 520],
    aeroSize: [954, 660],
    single: false,
    agent: true,
    component: Paint,
  },
  {
    id: "imageview",
    title: "Image Viewer",
    blurb: "Look at pictures",
    icon: PICTURES,
    size: [400, 300],
    aeroSize: [640, 520],
    single: false,
    agent: true,
    component: ImageViewer,
  },
  // In the desktop's agent: the network is there.
  {
    id: "ie",
    title: "Internet Explorer",
    blurb: "Browse the Web, as in 2000",
    icon: "ie",
    size: [640, 480],
    // (Internet Explorer 8's there.)
    aeroSize: [960, 640],
    single: false,
    component: InternetExplorer,
  },
  {
    id: "audio",
    title: "Audio Player",
    blurb: "Sounds, internet radio, HLS",
    icon: SOUNDS,
    size: [400, 230],
    aeroSize: [860, 560],
    single: false,
    component: AudioPlayer,
  },
  {
    id: "mirc",
    title: "mIRC",
    blurb: "Chat on IRC, as in 1997",
    icon: MIRC,
    size: [640, 460],
    single: false,
    component: imitating(Mirc),
  },
  {
    id: "network",
    title: "Network Neighborhood",
    blurb: "Other computers' files",
    icon: "dev_network",
    size: [520, 360],
    aeroSize: [760, 480],
    single: true,
    component: NetworkNeighborhood,
  },
  // The web's only network: a call to an access server (net/dialup.ts).
  {
    id: "dialup",
    title: "Dial-Up Networking",
    blurb: "Connect to the Internet",
    icon: "dialup",
    size: [420, 300],
    aeroSize: [760, 460],
    single: true,
    hidden: __JSOS_ARCH__ !== "web",
    component: DialUpNetworking,
  },
  {
    id: "dialup-status",
    title: "Dial-Up Networking",
    blurb: "The connection that's up",
    icon: "dialup_conn",
    size: [330, 150],
    single: true,
    fixed: true,
    hidden: true,
    component: DialUpStatus,
  },
  {
    id: "video",
    title: "Video Player",
    blurb: "WebM, VP8, over HTTP",
    icon: VIDEOS,
    size: [480, 394],
    single: false,
    component: VideoPlayer,
  },
  {
    id: "minesweeper",
    title: "Minesweeper",
    blurb: "Don't click the mines",
    icon: "minesweeper",
    size: [176, 260],
    aeroSize: [237, 282],
    single: true,
    fixed: true,
    aeroFixed: false,
    agent: true,
    component: Minesweeper,
  },
  {
    id: "chromeball",
    title: "Chromeball",
    blurb: "Break bricks, ray traced",
    icon: "joystick",
    size: [CHROMEBALL_W, CHROMEBALL_H],
    single: true,
    agent: true,
    component: Chromeball,
  },
  {
    id: "doom",
    title: "DOOM",
    blurb: "Rip and tear, shareware",
    icon: "doom",
    size: [DOOM_W, DOOM_H],
    single: true,
    fixed: true,
    agent: true,
    component: Doom,
  },
  {
    id: "doom-rt",
    title: "DOOM (RT)",
    blurb: "Hell, ray traced",
    icon: "doom",
    size: [DOOM_RT_W, DOOM_RT_H],
    single: true,
    agent: true,
    component: DoomRT,
  },
  {
    id: "chess",
    title: "Chess",
    blurb: "Play the js-chess-engine",
    icon: CHESS,
    size: [580, 410],
    aeroSize: [600, 450],
    single: true,
    agent: true,
    component: Chess,
  },
  {
    id: "monitor",
    title: "System Monitor",
    blurb: "Memory, GC, frames",
    icon: PERFORMANCE,
    size: [500, 570],
    single: true,
    component: Monitor,
  },
  {
    id: "taskmgr",
    title: "Task Manager",
    blurb: "Windows, CPU and memory",
    icon: "sysmon",
    size: [440, 500],
    single: true,
    component: TaskManager,
  },
  {
    id: "devices",
    title: "System Properties",
    blurb: "Device Manager",
    icon: "dev_computer",
    size: [409, 450],
    aeroSize: [800, 580],
    single: true,
    fixed: true,
    aeroFixed: false,
    component: Devices,
  },
  {
    id: "devmgr",
    title: "Device Manager",
    blurb: "The devices and their drivers",
    icon: "dev_hid",
    size: [409, 450],
    aeroSize: [560, 440],
    single: true,
    fixed: true,
    aeroFixed: false,
    hidden: true,
    component: DeviceManagerWindow,
  },
  // In the desktop's agent: the mixer is there. The tray's speaker opens it too.
  {
    id: "volume",
    title: "Volume Control",
    blurb: "Master, system and app volume",
    icon: "mixer",
    size: [300, 280],
    single: true,
    fixed: true,
    component: VolumeControl,
  },
  {
    id: "gpuinfo",
    title: "GPUInfo",
    blurb: "What draws, and how fast",
    icon: "graphics_card",
    size: [GPUINFO_W, GPUINFO_H],
    single: true,
    fixed: true,
    agent: true,
    told: () => JSON.stringify(graphicsCards()),
    component: GpuInfo,
  },
  {
    id: "packages",
    title: "Packages",
    blurb: "Every npm package in TypeScriptOS",
    icon: "package",
    size: [412, 477],
    aeroSize: [800, 528],
    single: true,
    fixed: true,
    aeroFixed: false,
    agent: true,
    component: Packages,
  },
  {
    id: "fonts",
    title: "Fonts & Scripts",
    blurb: "Text in many languages",
    icon: "fonts",
    size: [500, 470],
    aeroSize: [827, 537],
    single: true,
    agent: true,
    component: Fonts,
  },
  {
    id: "display",
    title: "Display Properties",
    blurb: "Wallpaper, saver and screen size",
    icon: APPEARANCE,
    size: [401, 420],
    aeroSize: [800, 600],
    single: true,
    fixed: true,
    aeroFixed: false,
    component: DisplayProperties,
  },
  // In the desktop's agent: the accounts are there.
  {
    id: "users",
    title: "Users",
    blurb: "Who may log on",
    icon: USERS,
    size: [480, 420],
    aeroSize: [827, 571],
    single: true,
    component: Users,
  },
  // In the desktop's agent: the disks and the POSIX programs are there.
  {
    id: "installer",
    title: "Install TypeScriptOS",
    blurb: "Put it on a disk",
    icon: "dev_disk",
    size: [560, 400],
    aeroSize: [628, 460],
    aeroFixed: true,
    single: true,
    component: Installer,
  },
  {
    id: "settings",
    title: "Settings",
    blurb: "Accent and wallpaper",
    icon: "settings",
    size: [420, 330],
    aeroSize: [800, 580],
    single: true,
    component: Settings,
  },
  {
    id: "wayland",
    title: "Wayland",
    blurb: "A Wayland client's window",
    icon: "programs",
    size: [640, 480],
    single: false,
    wayland: true,
    hidden: true,
    component: () => null,
  },
  {
    id: "message",
    title: "Message",
    blurb: "",
    icon: "help",
    size: [300, 100],
    single: false,
    fixed: true,
    hidden: true,
    component: Message,
  },
  {
    id: "busyloop",
    title: "Busy Loop",
    blurb: "An app that hangs",
    icon: "programs",
    size: [320, 160],
    single: true,
    agent: true,
    hidden: true,
    component: BusyLoop,
  },
  {
    id: "about",
    title: "About TypeScriptOS",
    blurb: "What this is",
    icon: ABOUT,
    size: [500, 440],
    aeroSize: [462, 404],
    single: true,
    aeroFixed: true,
    agent: true,
    component: About,
  },
];

/** The apps as the aero look calls them. */
const APPS_7 = APPS.map((a) => ({
  ...a,
  title: aeroName(a.id, a.title),
  fixed: a.aeroFixed ?? a.fixed,
}));
const named = (look: Look): App[] => (look === "aero" ? APPS_7 : APPS);
/** What app `id` is called in a look, if it's one of the desktop's own. */
export const titleIn = (look: Look, id: string): string | undefined =>
  named(look).find((a) => a.id === id)?.title;

let known: Program[] = [];
let started: App[] = [];
/** The userland's programs, as apps. */
function userland(): App[] {
  const { programs } = usePrograms.getState();
  if (programs !== known) {
    known = programs;
    started = programs.map((p) => ({
      id: `run:${p.id}`,
      title: p.title,
      blurb: p.blurb,
      icon: p.icon ?? "programs",
      size: [0, 0],
      single: false,
      component: () => null,
      start: p.start,
    }));
  }
  return started;
}

/**
 * What goes to the other look and back, on the desktop and in the menus: its
 * title says where to, and its icon is that one's.
 */
export function switchApp(look: Look): App {
  const aero = otherLook(look) === "aero";
  return {
    id: "switch-look",
    title: aero ? "Switch to W7" : "Switch to W95",
    blurb: aero ? "Glass, as in 2009" : "Gray, as in 1995",
    icon: aero ? SWITCH_TO_AERO : SWITCH_TO_CLASSIC,
    size: [0, 0],
    single: true,
    component: () => null,
    start: switchLook,
  };
}

/** The apps the desktop offers: Bash and the installer only with a userland. */
export const SHOWN_APPS = (look = sessionTheme().look): App[] =>
  named(look).filter(
    (a) =>
      a.hidden !== true &&
      ((a.id !== "bash" && a.id !== "bash-admin" && a.id !== "installer") ||
        hasUserland()),
  );
/** The apps the menus offer: those, the way to the other look, and the userland's. */
export const MENU_APPS = (): App[] => [
  ...SHOWN_APPS(),
  switchApp(sessionTheme().look),
  ...userland(),
];

export function app(id: string): App {
  const a =
    named(sessionTheme().look).find((x) => x.id === id) ??
    (id === "switch-look"
      ? switchApp(sessionTheme().look)
      : id.startsWith("run:")
        ? userland().find((x) => x.id === id)
        : undefined);
  if (a === undefined) throw new Error(`no app ${id}`);
  return a;
}
