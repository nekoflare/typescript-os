// The apps the shell can open: how each looks, how big its window starts,
// and its component (which gets the size of its window's content area).
import type { ReactNode } from "react";
import { About } from "./apps/about";
import { BusyLoop } from "./apps/busyloop";
import { AdminBash, Bash } from "./apps/bash";
import { Calculator } from "./apps/calculator";
import { Chess } from "./apps/chess";
import { Devices } from "./apps/devices";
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
import { MIRC_ICON } from "./apps/irc/art";
import { Monitor } from "./apps/monitor";
import { NetworkNeighborhood } from "./apps/network";
import { Notepad } from "./apps/notepad";
import { Packages } from "./apps/packages";
import { Paint } from "./apps/paint";
import { Settings } from "./apps/settings";
import { TaskManager } from "./apps/taskmgr";
import { Terminal } from "./apps/terminal";
import { Users } from "./apps/users";
import { FOLDER, USERS } from "./art";
import { VideoPlayer } from "./apps/video";
import { AudioPlayer } from "./apps/audio";
import type { IconName, Surface } from "@/fb";
import { hasUserland } from "@/fs/service";
import { usePrograms } from "./programs";
import type { Program } from "./programs";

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
    icon: FOLDER,
    size: [640, 440],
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
    icon: "msdos",
    size: [664, 424],
    single: false,
    component: Bash,
  },
  {
    id: "bash-admin",
    title: "Bash (Administrator)",
    blurb: "As root",
    icon: "msdos",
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
    single: false,
    agent: true,
    component: Paint,
  },
  {
    id: "imageview",
    title: "Image Viewer",
    blurb: "Look at pictures",
    icon: "paint",
    size: [400, 300],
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
    single: false,
    component: InternetExplorer,
  },
  {
    id: "audio",
    title: "Audio Player",
    blurb: "Sounds, internet radio, HLS",
    icon: "mixer",
    size: [400, 230],
    single: false,
    component: AudioPlayer,
  },
  {
    id: "mirc",
    title: "mIRC",
    blurb: "Chat on IRC, as in 1997",
    icon: MIRC_ICON,
    size: [640, 460],
    single: false,
    component: Mirc,
  },
  {
    id: "network",
    title: "Network Neighborhood",
    blurb: "Other computers' files",
    icon: "dev_network",
    size: [520, 360],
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
    icon: "dev_cdrom",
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
    single: true,
    fixed: true,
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
    icon: "programs",
    size: [580, 410],
    single: true,
    agent: true,
    component: Chess,
  },
  {
    id: "monitor",
    title: "System Monitor",
    blurb: "Memory, GC, frames",
    icon: "sysmon",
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
    single: true,
    fixed: true,
    component: Devices,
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
    single: true,
    fixed: true,
    agent: true,
    component: Packages,
  },
  {
    id: "fonts",
    title: "Fonts & Scripts",
    blurb: "Text in many languages",
    icon: "fonts",
    size: [500, 470],
    single: true,
    agent: true,
    component: Fonts,
  },
  {
    id: "display",
    title: "Display Properties",
    blurb: "Wallpaper, saver and screen size",
    icon: "dev_display",
    size: [401, 420],
    single: true,
    fixed: true,
    component: DisplayProperties,
  },
  // In the desktop's agent: the accounts are there.
  {
    id: "users",
    title: "Users",
    blurb: "Who may log on",
    icon: USERS,
    size: [480, 420],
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
    single: true,
    component: Installer,
  },
  {
    id: "settings",
    title: "Settings",
    blurb: "Accent and wallpaper",
    icon: "settings",
    size: [420, 330],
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
    icon: "help",
    size: [500, 440],
    single: true,
    agent: true,
    component: About,
  },
];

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

/** The apps the desktop offers: Bash and the installer only with a userland. */
export const SHOWN_APPS = (): App[] =>
  APPS.filter(
    (a) =>
      a.hidden !== true &&
      ((a.id !== "bash" && a.id !== "bash-admin" && a.id !== "installer") ||
        hasUserland()),
  );
/** The apps the menus offer: those, and the userland's. */
export const MENU_APPS = (): App[] => [...SHOWN_APPS(), ...userland()];

export function app(id: string): App {
  const a =
    APPS.find((x) => x.id === id) ??
    (id.startsWith("run:") ? userland().find((x) => x.id === id) : undefined);
  if (a === undefined) throw new Error(`no app ${id}`);
  return a;
}
