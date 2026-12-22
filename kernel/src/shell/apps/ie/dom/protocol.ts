// What IE and the world a page's scripts run in tell each other. The world
// (./world) has the page's tree and runs its scripts; IE (../html/scripts)
// has a copy of the tree, which it lays out and draws, and the network, the
// keyboard and the mouse. All of it is structured clones, and nothing waits
// for an answer: the world can't. What comes from the world is a stranger's,
// whatever its type says here, and IE checks it.
import type { Asker, Url } from "../html/jar";

/** A node as it's told: an element with its attributes and children's ids (those that show in it: shadow trees are in their hosts, and slots have what's for them) and the element whose shadow tree it's in, if it's in one; or text. */
export type NodeRecord =
  | [
      id: number,
      tag: string,
      attrs: [string, string][],
      kids: number[],
      host?: number,
    ]
  | [id: number, text: string];

/** A field as scripts left it (null: not said). */
export type FieldRecord = [
  id: number,
  value: string | null,
  checked: boolean | null,
  chosen: number | null,
];

/** What changed in the tree since the last: nodes IE doesn't have, and what's new of those it has. */
export type Patch = {
  /** The first: all of it, and the document's id. */
  root: number | null;
  nodes: NodeRecord[];
  kids: [id: number, kids: number[]][];
  attrs: [id: number, attrs: [string, string][]][];
  text: [id: number, text: string][];
  fields: FieldRecord[];
  /** Style sheets came, went or changed. */
  sheets: boolean;
  title: string;
};

/** What changed on a canvas that's `width` x `height`: its pixels at (x, y), w x h of them, four bytes each (red, green, blue, alpha, as getImageData has them). */
export type CanvasPart = {
  id: number;
  width: number;
  height: number;
  x: number;
  y: number;
  w: number;
  h: number;
  pixels: Uint8ClampedArray;
};

/** A style sheet, for getComputedStyle: its text, address and media, and the ones @imports name. */
export type SheetSource = {
  text: string;
  url: string;
  media: string[];
  /** The element whose shadow tree it's for. */
  host?: number;
};

export type Modifiers = {
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
};

export type ToWorld =
  | {
      t: "start";
      html: string;
      url: string;
      /** What its links are against unless it says, and whose it is ("null": nobody's). */
      base: string;
      origin: string;
      referrer: string;
      /** Its window's number, and for a page in a frame its parent's and the outermost one's (null: it isn't in one). */
      win: number;
      parent: number | null;
      top: number | null;
      name: string;
      userAgent: string;
      /** Whether it may share memory with its workers: its site keeps it apart from others' pages. */
      isolated: boolean;
      width: number;
      height: number;
      storage: [string, string][];
      /** document.cookie, and where and who the page is, as those go by it (null: nobody's). */
      cookies: string;
      cookiesAt: { at: Url; who: Asker } | null;
    }
  /** What document.cookie is, having heard the first `heard` of those set and not answered yet. */
  | { t: "cookies"; text: string; heard: number }
  /** The patch is taken: another may come. */
  | { t: "ack" }
  /** So are the canvases', which are drawn: more may come. */
  | { t: "drawn" }
  /** What came of a WebSocket. */
  | ({ t: "ws"; id: number } & (
      | { event: "open"; protocol: string }
      | { event: "message"; data: string | Uint8Array }
      /** So much of what it was given to send has gone. */
      | { event: "sent"; bytes: number }
      | { event: "close"; code: number; reason: string; clean: boolean }
    ))
  | { t: "ping"; n: number }
  | ({
      t: "mouse";
      type: "mousedown" | "mouseup" | "click" | "mousemove" | "contextmenu";
      /** The element under the pointer. */
      id: number | null;
      /** On the page, and down it. */
      x: number;
      y: number;
      button: number;
      buttons: number;
    } & Modifiers)
  | ({
      t: "key";
      seq: number;
      type: "keydown" | "keyup";
      id: number | null;
      key: string;
      code: string;
      repeat: boolean;
    } & Modifiers)
  /** Text typed in a field; an option chosen; Enter in a text field; a button pressed by the keyboard. */
  | { t: "input"; id: number; value: string }
  | { t: "choose"; id: number; chosen: number }
  | { t: "enter"; id: number }
  | { t: "press"; id: number }
  | { t: "focus"; id: number | null }
  | { t: "scroll"; y: number }
  | { t: "view"; width: number; height: number }
  /** Where elements are: id, x, y, width, height, over and over; and the page's height. */
  | { t: "boxes"; boxes: Float64Array; height: number }
  | {
      t: "fetched";
      id: number;
      /** Why there's no answer (then nothing else is so). */
      error: string | null;
      url: string;
      status: number;
      statusText: string;
      headers: [string, string][];
      body: Uint8Array;
    }
  /** postMessage's, from window `from`: the frame of this page's `frame` is, if one is. */
  | {
      t: "message";
      data: unknown;
      origin: string;
      from: number;
      frame: number | null;
    }
  /** The page in frame `id` has loaded (or won't). */
  | { t: "frame"; id: number }
  /** The message box is closed. */
  | { t: "closed" }
  /** Another place on the same page. */
  | { t: "moved"; url: string }
  /** A picture: its size, or -1 for one there's no getting. */
  | { t: "picture"; url: string; width: number; height: number }
  | {
      t: "sheets";
      sheets: SheetSource[];
      imports: [url: string, text: string][];
    };

export type ToBrowser =
  /** The world is there, and waits for "start". */
  | { t: "ready" }
  | { t: "patch"; patch: Patch }
  | { t: "canvas"; parts: CanvasPart[] }
  /** A WebSocket's made, says something, and is closed (`now`: dropped). */
  | { t: "ws"; id: number; url: string; protocols: string[] }
  | { t: "wsSend"; id: number; data: string | Uint8Array }
  | {
      t: "wsClose";
      id: number;
      code: number | null;
      reason: string;
      now: boolean;
    }
  | { t: "pong"; n: number }
  /** A key's events are over: whether what it does is prevented. */
  | { t: "key"; seq: number; prevented: boolean }
  /** Whether keys are listened for. */
  | { t: "keys"; wanted: boolean }
  | {
      t: "fetch";
      id: number;
      url: string;
      method: string;
      headers: [string, string][];
      body: Uint8Array | null;
      /** For a <script src>: the page can have it from another site. */
      script: boolean;
      /** Whether cookies go with it. */
      credentials: string;
    }
  | { t: "abort"; id: number }
  | { t: "alert"; text: string }
  | {
      t: "navigate";
      url: string;
      replace: boolean;
      post: string | null;
      /** The window it's for, as a link's target says ("": this one). */
      target: string;
    }
  /** postMessage: to window `win`, or that of this page's frame `frame`, if it's `origin`'s ("*": whoever's). */
  | {
      t: "post";
      win: number | null;
      frame: number | null;
      data: unknown;
      origin: string;
    }
  /** The page's load event is over. */
  | { t: "loaded" }
  | { t: "history"; delta: number }
  | { t: "open"; url: string }
  /** The page's address, as history.pushState has it. */
  | { t: "address"; url: string }
  | { t: "focus"; id: number | null }
  | { t: "scroll"; y: number }
  | { t: "picture"; url: string }
  /** document.cookie was set to `text`. */
  | { t: "cookie"; text: string }
  /** localStorage: a key's value (null: gone; key null: all gone). */
  | { t: "store"; key: string | null; value: string | null }
  | { t: "status"; text: string }
  /** An exception nothing caught. */
  | { t: "error"; text: string };
