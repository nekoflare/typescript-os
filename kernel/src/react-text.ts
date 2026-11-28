// A React renderer for the serial console, built on react-reconciler (the
// same package React DOM and React Native are built on). Host components:
//   <box title="...">children</box>   a frame around its children
//   <row>text</row>                 one line of text
// After every commit the whole tree is drawn again. The parts every renderer
// needs are in ./react-host.
import { print } from "jsos:intrinsics";
import type { ReactNode } from "react";
import Reconciler from "react-reconciler";
import { baseHostConfig, renderRoot } from "./react-host";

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

const hostConfig = {
  // Secondary: ./react-fb is the kernel's main renderer.
  ...baseHostConfig("jsos-react-text", false),

  createInstance: (type: string, props: Props): Element => ({ kind: "element", type, props, children: [], hidden: false }),
  createTextInstance: (text: string): Text => ({ kind: "text", text, hidden: false }),
  appendInitialChild: (parent: Element, child: Node) => append(parent.children, child),
  getRootHostContext: () => null,
  getChildHostContext: (parent: null) => parent,
  resetAfterCommit: (container: Container) => {
    container.commits++;
    print(`-- commit ${container.commits} --`);
    const lines = draw(container.children);
    for (const l of lines) print(l);
    if (!lines.length) print("(nothing on screen)");
  },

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
};

// react-reconciler's types lag behind its host config; it is checked by running it.
const reconciler = Reconciler(hostConfig as any);

/** Renders `element` into a fresh root that draws on the serial console. */
export function render(element: ReactNode, onUncaughtError: (error: unknown) => void): void {
  renderRoot(reconciler, { children: [], commits: 0 }, element, onUncaughtError);
}
