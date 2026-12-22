// Events, as the DOM and IE 5.5 have them: targets, listeners (attachEvent's
// too), on... handlers (properties, and attributes whose code is compiled
// when it's first wanted), and the way an event goes, down to its target
// and up again.

type Listener = {
  type: string;
  fn: unknown;
  capture: boolean;
  once: boolean;
  passive: boolean;
  /** attachEvent's: called with `this` the window. */
  attached: boolean;
};

const listeners = new WeakMap<object, Listener[]>();
/** on... handlers set by scripts, by type. */
const handlers = new WeakMap<object, Map<string, unknown>>();

const targetOf = (t: unknown): object => (t ?? globalThis) as object;

/** What ./nodes and ./window know: the way an event goes from a target, a handler's attribute, what's to be done with an exception. */
export const eventHost = {
  /** What an event at `t` passes on its way up (out of shadow trees, if it's `composed`). */
  parents: (_t: object, _type: string, _composed: boolean): object[] => [],
  /** The element whose shadow tree `t` is, and whether it's a closed one (null: it's none). */
  shadow: (_t: object): { host: object; closed: boolean } | null => null,
  /** The code in `t`'s on... attribute, compiled. */
  attribute: (_t: object, _type: string): unknown => null,
  failed: (e: unknown): void => console.error(e),
  /** Somebody listens for `type`. */
  listened: (_type: string): void => {},
};

const NativeTarget = (globalThis as any).EventTarget as
  (new () => object) | undefined;
const isInstance = Function.prototype[Symbol.hasInstance];

export class EventTarget {
  /** (Workers and message ports are the engine's own.) */
  static [Symbol.hasInstance](o: unknown): boolean {
    return (
      isInstance.call(this, o) ||
      (this === EventTarget &&
        NativeTarget !== undefined &&
        isInstance.call(NativeTarget, o))
    );
  }
  addEventListener(type: string, fn: unknown, options?: unknown): void {
    if (fn === null || fn === undefined) return;
    const o = (
      typeof options === "object" && options !== null
        ? options
        : { capture: options }
    ) as {
      capture?: unknown;
      once?: unknown;
      passive?: unknown;
      signal?: AbortSignal;
    };
    const me = targetOf(this);
    if (o.signal?.aborted) return;
    add(me, {
      type: String(type),
      fn,
      capture: Boolean(o.capture),
      once: Boolean(o.once),
      passive: Boolean(o.passive),
      attached: false,
    });
    o.signal?.addEventListener("abort", () =>
      drop(me, String(type), fn, Boolean(o.capture)),
    );
  }

  removeEventListener(type: string, fn: unknown, options?: unknown): void {
    const capture =
      typeof options === "object" && options !== null
        ? Boolean((options as { capture?: unknown }).capture)
        : Boolean(options);
    drop(targetOf(this), String(type), fn, capture);
  }

  dispatchEvent(e: Event): boolean {
    return dispatch(targetOf(this), e);
  }

  /** IE's. */
  attachEvent(type: string, fn: unknown): boolean {
    add(targetOf(this), {
      type: String(type).replace(/^on/i, "").toLowerCase(),
      fn,
      capture: false,
      once: false,
      passive: false,
      attached: true,
    });
    return true;
  }
  detachEvent(type: string, fn: unknown): void {
    drop(
      targetOf(this),
      String(type).replace(/^on/i, "").toLowerCase(),
      fn,
      false,
    );
  }
}

function add(t: object, l: Listener): void {
  let list = listeners.get(t);
  if (list === undefined) listeners.set(t, (list = []));
  if (
    list.some(
      (x) => x.type === l.type && x.fn === l.fn && x.capture === l.capture,
    )
  )
    return;
  list.push(l);
  eventHost.listened(l.type);
}

function drop(t: object, type: string, fn: unknown, capture: boolean): void {
  const list = listeners.get(t);
  if (list !== undefined)
    listeners.set(
      t,
      list.filter(
        (x) => !(x.type === type && x.fn === fn && x.capture === capture),
      ),
    );
}

/** `t`'s on`type` handler: what a script set, else its attribute's. */
export function handlerOf(t: object, type: string): unknown {
  const m = handlers.get(t);
  if (m !== undefined && m.has(type)) return m.get(type);
  return eventHost.attribute(t, type);
}

export function setHandler(t: object, type: string, f: unknown): void {
  let m = handlers.get(t);
  if (m === undefined) handlers.set(t, (m = new Map()));
  m.set(type, typeof f === "function" || typeof f === "object" ? f : null);
  if (f !== null) eventHost.listened(type);
}

/** The attribute was set again: it's the handler, whatever a script had set. */
export function forgetHandler(t: object, type: string): void {
  handlers.get(t)?.delete(type);
}

export const EVENTS = (
  "click dblclick mousedown mouseup mousemove mouseover mouseout mouseenter mouseleave contextmenu wheel " +
  "keydown keyup keypress input change submit reset focus blur focusin focusout select scroll load unload " +
  "beforeunload error abort resize hashchange popstate message online offline storage pageshow pagehide " +
  "readystatechange propertychange selectstart dragstart drag dragend drop dragover paste copy cut " +
  "touchstart touchmove touchend pointerdown pointerup pointermove transitionend animationend"
).split(" ");

/** Gives `proto` its on... properties. */
export function addHandlers(proto: object, types = EVENTS): void {
  for (const type of types)
    Object.defineProperty(proto, `on${type}`, {
      get(this: object) {
        return handlerOf(targetOf(this), type);
      },
      set(this: object, f: unknown) {
        setHandler(targetOf(this), type, f);
      },
      configurable: true,
      enumerable: true,
    });
}

type EventInit = {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
};

export class Event {
  static NONE = 0;
  static CAPTURING_PHASE = 1;
  static AT_TARGET = 2;
  static BUBBLING_PHASE = 3;
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  composed: boolean;
  target: object | null = null;
  currentTarget: object | null = null;
  eventPhase = 0;
  defaultPrevented = false;
  isTrusted = false;
  timeStamp = performance.now();
  _path: object[] = [];
  _stopped = false;
  _now = false;

  constructor(type: string, init: EventInit = {}) {
    this.type = String(type);
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    this.composed = Boolean(init?.composed);
  }
  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this._stopped = true;
  }
  stopImmediatePropagation(): void {
    this._stopped = this._now = true;
  }
  composedPath(): object[] {
    // (From out of a closed shadow tree, what's in it isn't told.)
    let from = 0;
    const here = this._path.indexOf(this.currentTarget as object);
    for (let i = 0; i < here; i++)
      if (eventHost.shadow(this._path[i])?.closed) from = i + 1;
    return this._path.slice(from);
  }
  initEvent(type: string, bubbles = false, cancelable = false): void {
    this.type = String(type);
    this.bubbles = Boolean(bubbles);
    this.cancelable = Boolean(cancelable);
  }
  get srcElement(): object | null {
    return this.target;
  }
  get returnValue(): boolean {
    return !this.defaultPrevented;
  }
  set returnValue(v: unknown) {
    if (v === false) this.preventDefault();
  }
  get cancelBubble(): boolean {
    return this._stopped;
  }
  set cancelBubble(v: unknown) {
    if (v) this._stopped = true;
  }
}

/** An event class whose init's fields are its own (with what they are if they aren't given). */
function eventClass(
  name: string,
  base: typeof Event,
  fields: Record<string, unknown>,
): typeof Event {
  const c = {
    [name]: class extends base {
      constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init as EventInit);
        for (const k of Object.keys(fields))
          Object.defineProperty(this, k, {
            value: init?.[k] ?? fields[k],
            writable: true,
            enumerable: true,
            configurable: true,
          });
      }
    },
  }[name];
  return c as unknown as typeof Event;
}

export const CustomEvent = eventClass("CustomEvent", Event, { detail: null });
Object.defineProperty(CustomEvent.prototype, "initCustomEvent", {
  value(this: any, type: string, b: boolean, c: boolean, detail: unknown) {
    this.initEvent(type, b, c);
    this.detail = detail;
  },
});
export const UIEvent = eventClass("UIEvent", Event, { view: null, detail: 0 });
const KEYS = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
export const MouseEvent = eventClass("MouseEvent", UIEvent, {
  ...KEYS,
  clientX: 0,
  clientY: 0,
  pageX: 0,
  pageY: 0,
  screenX: 0,
  screenY: 0,
  offsetX: 0,
  offsetY: 0,
  button: 0,
  buttons: 0,
  relatedTarget: null,
});
Object.defineProperties(MouseEvent.prototype, {
  which: {
    get(this: any) {
      return this.button + 1;
    },
    configurable: true,
  },
  fromElement: {
    get(this: any) {
      return this.type === "mouseover" ? this.relatedTarget : this.target;
    },
  },
  toElement: {
    get(this: any) {
      return this.type === "mouseout" ? this.relatedTarget : this.target;
    },
  },
});
for (const [k, from] of [
  ["x", "clientX"],
  ["y", "clientY"],
])
  Object.defineProperty(MouseEvent.prototype, k, {
    get(this: any) {
      return this[from];
    },
  });
Object.defineProperty(MouseEvent.prototype, "initMouseEvent", {
  value(this: any, type: string, b: boolean, c: boolean) {
    this.initEvent(type, b, c);
  },
});
export const KeyboardEvent = eventClass("KeyboardEvent", UIEvent, {
  ...KEYS,
  key: "",
  code: "",
  location: 0,
  repeat: false,
  isComposing: false,
  keyCode: 0,
  charCode: 0,
});
Object.defineProperty(KeyboardEvent.prototype, "which", {
  get(this: any) {
    return this.keyCode;
  },
});
export const PointerEvent = eventClass("PointerEvent", MouseEvent, {
  pointerId: 0,
  pointerType: "",
  isPrimary: false,
  width: 1,
  height: 1,
  pressure: 0,
  tangentialPressure: 0,
  tiltX: 0,
  tiltY: 0,
  twist: 0,
});
export const WheelEvent = eventClass("WheelEvent", MouseEvent, {
  deltaX: 0,
  deltaY: 0,
  deltaZ: 0,
  deltaMode: 0,
});
export const DragEvent = eventClass("DragEvent", MouseEvent, {
  dataTransfer: null,
});
export const ClipboardEvent = eventClass("ClipboardEvent", Event, {
  clipboardData: null,
});
export const AnimationEvent = eventClass("AnimationEvent", Event, {
  animationName: "",
  elapsedTime: 0,
  pseudoElement: "",
});
export const TransitionEvent = eventClass("TransitionEvent", Event, {
  propertyName: "",
  elapsedTime: 0,
  pseudoElement: "",
});
export const PageTransitionEvent = eventClass("PageTransitionEvent", Event, {
  persisted: false,
});
export const StorageEvent = eventClass("StorageEvent", Event, {
  key: null,
  oldValue: null,
  newValue: null,
  url: "",
  storageArea: null,
});
export const MediaQueryListEvent = eventClass("MediaQueryListEvent", Event, {
  media: "",
  matches: false,
});
export const FocusEvent = eventClass("FocusEvent", UIEvent, {
  relatedTarget: null,
});
export const InputEvent = eventClass("InputEvent", UIEvent, {
  data: null,
  inputType: "",
});
export const ErrorEvent = eventClass("ErrorEvent", Event, {
  message: "",
  filename: "",
  lineno: 0,
  colno: 0,
  error: null,
});
export const SubmitEvent = eventClass("SubmitEvent", Event, {
  submitter: null,
});
export const ProgressEvent = eventClass("ProgressEvent", Event, {
  lengthComputable: false,
  loaded: 0,
  total: 0,
});
export const HashChangeEvent = eventClass("HashChangeEvent", Event, {
  oldURL: "",
  newURL: "",
});
export const PopStateEvent = eventClass("PopStateEvent", Event, {
  state: null,
});
export const CloseEvent = eventClass("CloseEvent", Event, {
  code: 0,
  reason: "",
  wasClean: false,
});
export const MessageEvent = eventClass("MessageEvent", Event, {
  data: null,
  origin: "",
  source: null,
  ports: [],
});

const keyCodes: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ";": 186,
  "=": 187,
  ",": 188,
  "-": 189,
  ".": 190,
  "/": 191,
  "`": 192,
  "[": 219,
  "\\": 220,
  "]": 221,
  "'": 222,
};
/** keydown's keyCode, as IE has it. */
export function keyCodeOf(key: string, code: string): number {
  const m = /^(?:Key([A-Z])|(?:Digit|Numpad)([0-9]))$/.exec(code);
  if (m !== null) return (m[1] ?? m[2]).charCodeAt(0);
  const f = /^F(\d{1,2})$/.exec(key);
  if (f !== null) return 111 + Number(f[1]);
  return (
    keyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
  );
}

function call(t: object, e: Event, l: Listener): void {
  const f = l.fn as { handleEvent?: unknown };
  try {
    if (typeof f === "function")
      (f as (e: Event) => void).call(l.attached ? globalThis : t, e);
    else if (typeof f.handleEvent === "function") f.handleEvent(e);
  } catch (x) {
    eventHost.failed(x);
  }
}

/** One stop on an event's way: `t`'s listeners, and on the way up its handler. */
function visit(t: object, e: Event, capture: boolean): void {
  e.currentTarget = t;
  if (!capture) {
    const h = handlerOf(t, e.type);
    if (typeof h === "function")
      try {
        const args =
          t === globalThis && e.type === "error"
            ? [
                (e as any).message,
                (e as any).filename,
                (e as any).lineno,
                (e as any).colno,
                (e as any).error,
              ]
            : [e];
        const r: unknown = h.apply(t, args);
        // (window.onerror says true when it dealt with it.)
        if (args.length > 1 ? r === true : r === false) e.preventDefault();
      } catch (x) {
        eventHost.failed(x);
      }
  }
  for (const l of listeners.get(t) ?? []) {
    if (e._now) return;
    if (l.type !== e.type || l.capture !== capture) continue;
    if (l.once) drop(t, l.type, l.fn, l.capture);
    call(t, e, l);
  }
}

/** Sends `e` to `t`: false if what it does by default was prevented. */
export function dispatch(t: object, e: Event): boolean {
  const up = eventHost.parents(t, e.type, e.composed);
  // Out of a shadow tree, what it's at is the element that has that.
  let seen = t;
  const targets = up.map((o, i) => {
    const s = eventHost.shadow(i === 0 ? t : up[i - 1]);
    if (s !== null && s.host === o) seen = o;
    return seen;
  });
  const pass = (i: number, capture: boolean): void => {
    e.target = targets[i];
    visit(up[i], e, capture);
  };
  const window = globalThis as unknown as { event?: unknown };
  const before = window.event;
  e.target = t;
  e._path = [t, ...up];
  window.event = e;
  try {
    e.eventPhase = 1;
    for (let i = up.length - 1; i >= 0 && !e._stopped; i--) pass(i, true);
    e.eventPhase = 2;
    e.target = t;
    if (!e._stopped) visit(t, e, true);
    if (!e._stopped) visit(t, e, false);
    e.eventPhase = 3;
    if (e.bubbles)
      for (let i = 0; i < up.length && !e._stopped; i++) pass(i, false);
  } finally {
    window.event = before;
    e.target = targets.at(-1) ?? t;
    e.eventPhase = 0;
    e.currentTarget = null;
  }
  return !e.defaultPrevented;
}
