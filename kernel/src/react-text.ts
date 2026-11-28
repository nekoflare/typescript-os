// A React renderer for the serial console, built on react-reconciler (the
// same package React DOM and React Native are built on). Host components:
//   <box title="...">children</box>   a frame around its children
//   <row>text</row>                 one line of text
// After every commit the whole tree is drawn again.
import { print } from "jsos:intrinsics";
import type { ReactNode } from "react";
import Reconciler from "react-reconciler";
import { clearTimeout, console, queueMicrotask, setTimeout } from "./globals";

type Props = { title?: string; children?: ReactNode };
type Text = { kind: "text"; text: string; hidden: boolean };
type Element = { kind: "element"; type: string; props: Props; children: Node[]; hidden: boolean };
type Node = Text | Element;
type Container = { children: Node[]; commits: number };

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      box: { title?: string; children?: ReactNode };
      row: { children?: ReactNode };
    }
  }
}

function remove(list: Node[], child: Node): void {
  const i = list.indexOf(child);
  if (i >= 0) list.splice(i, 1);
}

function insert(list: Node[], child: Node, before: Node): void {
  remove(list, child);
  list.splice(list.indexOf(before), 0, child);
}

function append(list: Node[], child: Node): void {
  remove(list, child);
  list.push(child);
}

function textOf(n: Node): string {
  if (n.hidden) return "";
  return n.kind === "text" ? n.text : n.children.map(textOf).join("");
}

function draw(nodes: Node[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.hidden) continue;
    if (n.kind === "text" || n.type === "row") {
      out.push(textOf(n));
      continue;
    }
    const inner = draw(n.children);
    const title = n.props.title ?? "";
    const width = Math.max(title.length + 2, ...inner.map((l) => l.length));
    out.push("┌─" + title + "─".repeat(width - title.length) + "┐");
    for (const l of inner) out.push("│ " + l.padEnd(width) + "│");
    out.push("└" + "─".repeat(width + 1) + "┘");
  }
  return out;
}

const NoEventPriority = 0;
const DefaultEventPriority = 32;
let updatePriority = NoEventPriority;

// What react-reconciler asks of a renderer that mutates its host tree in
// place (supportsMutation), without hydration, persistence or resources.
const hostConfig = {
  rendererPackageName: "jsos-react-text",
  rendererVersion: "0.1.0",
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  isPrimaryRenderer: true,
  noTimeout: -1,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  scheduleMicrotask: queueMicrotask,
  NotPendingTransition: null,
  HostTransitionContext: null as unknown,

  createInstance: (type: string, props: Props): Element => ({ kind: "element", type, props, children: [], hidden: false }),
  createTextInstance: (text: string): Text => ({ kind: "text", text, hidden: false }),
  appendInitialChild: (parent: Element, child: Node) => append(parent.children, child),
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  getRootHostContext: () => null,
  getChildHostContext: (parent: null) => parent,
  getPublicInstance: (instance: Node) => instance,
  prepareForCommit: () => null,
  resetAfterCommit: (container: Container) => {
    container.commits++;
    print(`-- commit ${container.commits} --`);
    const lines = draw(container.children);
    for (const l of lines) print(l);
    if (!lines.length) print("(nothing on screen)");
  },
  preparePortalMount: () => {},

  appendChild: (parent: Element, child: Node) => append(parent.children, child),
  appendChildToContainer: (c: Container, child: Node) => append(c.children, child),
  insertBefore: (parent: Element, child: Node, before: Node) => insert(parent.children, child, before),
  insertInContainerBefore: (c: Container, child: Node, before: Node) => insert(c.children, child, before),
  removeChild: (parent: Element, child: Node) => remove(parent.children, child),
  removeChildFromContainer: (c: Container, child: Node) => remove(c.children, child),
  clearContainer: (c: Container) => {
    c.children = [];
  },
  commitUpdate: (instance: Element, _type: string, _old: Props, props: Props) => {
    instance.props = props;
  },
  commitTextUpdate: (text: Text, _old: string, value: string) => {
    text.text = value;
  },
  resetTextContent: () => {},
  hideInstance: (n: Node) => {
    n.hidden = true;
  },
  unhideInstance: (n: Node) => {
    n.hidden = false;
  },
  hideTextInstance: (n: Node) => {
    n.hidden = true;
  },
  unhideTextInstance: (n: Node) => {
    n.hidden = false;
  },
  detachDeletedInstance: () => {},
  commitMount: () => {},

  setCurrentUpdatePriority: (p: number) => {
    updatePriority = p;
  },
  getCurrentUpdatePriority: () => updatePriority,
  resolveUpdatePriority: () => (updatePriority !== NoEventPriority ? updatePriority : DefaultEventPriority),
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  trackSchedulerEvent: () => {},
  shouldAttemptEagerTransition: () => false,
  requestPostPaintCallback: () => {},
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  preloadInstance: () => true,
  startSuspendingCommit: () => {},
  suspendInstance: () => {},
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
  resetFormInstance: () => {},
  getInstanceFromNode: () => null,
  beforeActiveInstanceBlur: () => {},
  afterActiveInstanceBlur: () => {},
  prepareScopeUpdate: () => {},
  getInstanceFromScope: () => null,
  bindToConsole: (methodName: "log" | "warn" | "error", args: unknown[]) => () => console[methodName](...args),
};

// react-reconciler's types lag behind its host config; it is checked by running it.
const reconciler = Reconciler(hostConfig as any);
const ConcurrentRoot = 1;

/** Renders `element` into a fresh root that draws on the serial console. */
export function render(element: ReactNode, onUncaughtError: (error: unknown) => void): void {
  const container: Container = { children: [], commits: 0 };
  const root = (reconciler.createContainer as any)(
    container,
    ConcurrentRoot,
    null, // hydration callbacks
    false, // strict mode
    null, // concurrentUpdatesByDefault
    "", // identifier prefix
    onUncaughtError,
    (error: unknown) => print(`caught: ${error}`),
    (error: unknown) => print(`recoverable: ${error}`),
    () => {}, // default transition indicator
  );
  reconciler.updateContainer(element, root, null, null);
}
