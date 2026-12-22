// A page's form fields as they are now: what's typed in the text fields,
// which boxes are ticked, which option each list shows; which field has the
// caret; and what a form sends when it's submitted (as IE 5.5: GET puts the
// fields in the address' query, POST sends them as
// application/x-www-form-urlencoded).
import type { DefaultTreeAdapterTypes } from "parse5";
import { attr, textOf } from "./style";
import type { Element, Node } from "./style";

/** Where a submitted form goes, and (POST) what it sends. */
export type Submission = { url: string; post: string | null };

/** The kind of field `el` is: an input's type ("text", "checkbox", ...), or "textarea", "select", "button-submit" (a <button>). */
export function fieldType(el: Element): string {
  if (el.tagName === "input") {
    const t = (attr(el, "type") ?? "text").toLowerCase();
    return KNOWN.has(t) ? t : "text";
  }
  if (el.tagName === "button")
    return `button-${(attr(el, "type") ?? "submit").toLowerCase()}`;
  return el.tagName;
}
const KNOWN = new Set([
  "text",
  "password",
  "checkbox",
  "radio",
  "submit",
  "reset",
  "button",
  "image",
  "hidden",
  "file",
]);

/** Whether `el` is typed in. */
export const isTextField = (el: Element) => {
  const t = fieldType(el);
  return t === "text" || t === "password" || t === "textarea";
};

/** Whether `el` sends its form. */
export const isSubmit = (el: Element) => {
  const t = fieldType(el);
  return t === "submit" || t === "image" || t === "button-submit";
};

const FIELDS = new Set(["input", "textarea", "select", "button"]);

const optionLabel = (o: Element) => textOf(o).replace(/\s+/g, " ").trim();

/** A select's options (in its optgroups too). */
export function optionsOf(el: Element): Element[] {
  const out: Element[] = [];
  for (const c of el.childNodes) {
    if (c.nodeName === "option") out.push(c as Element);
    else if (c.nodeName === "optgroup")
      for (const o of (c as Element).childNodes)
        if (o.nodeName === "option") out.push(o as Element);
  }
  return out;
}

export class FormState {
  private values = new Map<Element, string>();
  private checks = new Map<Element, boolean>();
  private choices = new Map<Element, number>();
  /** Each field's form (the one it's in, or for one a table took out of it, the form before it), in the page's order. */
  private owners: Map<Element, Element | null> | null = null;
  /** The field the keys go to. */
  focus: Element | null = null;
  /** Where in it the caret is. */
  caret = 0;
  /** The button held down. */
  pressed: Element | null = null;

  constructor(private readonly document: DefaultTreeAdapterTypes.Document) {}

  value(el: Element): string {
    const v = this.values.get(el);
    if (v !== undefined) return v;
    if (el.tagName === "textarea")
      return textOf(el)
        .replace(/^\r?\n/, "")
        .replace(/\r\n?/g, "\n");
    return (attr(el, "value") ?? "").replace(/[\r\n]/g, "");
  }

  setValue(el: Element, v: string): void {
    const max =
      el.tagName === "input" ? parseInt(attr(el, "maxlength") ?? "", 10) : NaN;
    this.values.set(el, Number.isNaN(max) || max < 0 ? v : v.slice(0, max));
  }

  /** What a field shows: the value, or dots for a password. */
  shown(el: Element): string {
    const v = this.value(el);
    return fieldType(el) === "password" ? "*".repeat(v.length) : v;
  }

  checked(el: Element): boolean {
    return this.checks.get(el) ?? attr(el, "checked") !== null;
  }

  /** A click on a check box (it flips) or a radio button (it's the one of its group). */
  click(el: Element): void {
    const t = fieldType(el);
    if (t === "checkbox") this.checks.set(el, !this.checked(el));
    else if (t === "radio") {
      const name = attr(el, "name");
      if (name !== null) {
        const owner = this.ownerOf(el);
        for (const f of this.fields())
          if (
            f !== el &&
            fieldType(f) === "radio" &&
            attr(f, "name") === name &&
            this.ownerOf(f) === owner
          )
            this.checks.set(f, false);
      }
      this.checks.set(el, true);
    }
  }

  /** A box ticked or not, whatever it was (a script's doing). */
  setChecked(el: Element, on: boolean): void {
    if (on && fieldType(el) === "radio") this.click(el);
    else this.checks.set(el, on);
  }

  /** The page's tree changed: which fields there are, and whose, is worked out again. */
  touched(): void {
    this.owners = null;
  }

  /** The option a (one line) select shows. */
  chosen(el: Element): number {
    const c = this.choices.get(el);
    if (c !== undefined) return c;
    const i = optionsOf(el).findIndex((o) => attr(o, "selected") !== null);
    return Math.max(0, i);
  }

  choose(el: Element, i: number): void {
    const n = optionsOf(el).length;
    if (n > 0) this.choices.set(el, Math.max(0, Math.min(n - 1, i)));
  }

  chosenLabel(el: Element): string {
    const o = optionsOf(el)[this.chosen(el)];
    return o === undefined ? "" : optionLabel(o);
  }

  /** The form `el` belongs to. */
  ownerOf(el: Element): Element | null {
    return this.ownerMap().get(el) ?? null;
  }

  /** Every field on the page, in its order. */
  fields(): Element[] {
    return [...this.ownerMap().keys()];
  }

  /** A Reset button: `el`'s form's fields back as the page had them. */
  reset(el: Element): void {
    const owner = this.ownerOf(el);
    for (const f of this.fields())
      if (this.ownerOf(f) === owner) {
        this.values.delete(f);
        this.checks.delete(f);
        this.choices.delete(f);
      }
    if (this.focus !== null) this.caret = this.value(this.focus).length;
  }

  /**
   * What sending `el`'s form gives, `submitter` the button that sent it (null:
   * Enter in a text field; for a picture button, where on it it was clicked).
   * `resolve` makes the action an address; `here` is the page's own (an empty action).
   */
  submission(
    el: Element,
    submitter: Element | null,
    here: string,
    resolve: (ref: string) => string | null,
    at: { x: number; y: number } | null = null,
  ): Submission | null {
    const form = el.tagName === "form" ? el : this.ownerOf(el);
    if (form === null) return null;
    const pairs: [string, string][] = [];
    for (const f of this.fields()) {
      if (this.ownerOf(f) !== form || attr(f, "disabled") !== null) continue;
      const name = attr(f, "name");
      const t = fieldType(f);
      if (t === "image") {
        if (f !== submitter) continue;
        const p = name === null || name === "" ? "" : `${name}.`;
        pairs.push(
          [`${p}x`, String(Math.round(at?.x ?? 0))],
          [`${p}y`, String(Math.round(at?.y ?? 0))],
        );
        continue;
      }
      if (name === null || name === "") continue;
      if (t === "checkbox" || t === "radio") {
        if (this.checked(f)) pairs.push([name, attr(f, "value") ?? "on"]);
      } else if (t === "submit" || t === "button-submit") {
        if (f === submitter)
          pairs.push([
            name,
            attr(f, "value") ?? (t === "submit" ? "Submit Query" : ""),
          ]);
      } else if (t === "select") {
        const opts = optionsOf(f);
        const sel =
          attr(f, "multiple") !== null || Number(attr(f, "size") ?? "1") > 1
            ? opts.filter((o) => attr(o, "selected") !== null)
            : opts.length > 0
              ? [opts[this.chosen(f)]]
              : [];
        for (const o of sel)
          pairs.push([name, attr(o, "value") ?? optionLabel(o)]);
      } else if (t === "textarea")
        pairs.push([name, this.value(f).replace(/\n/g, "\r\n")]);
      else if (
        t === "text" ||
        t === "password" ||
        t === "hidden" ||
        t === "file"
      )
        pairs.push([name, this.value(f)]);
    }
    const encode = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
    const query = pairs.map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&");
    const action = (attr(form, "action") ?? "").trim();
    const target = action === "" ? here.replace(/#.*$/, "") : resolve(action);
    if (target === null) return null;
    const post =
      (attr(form, "method") ?? "get").trim().toLowerCase() === "post";
    if (post) return { url: target.replace(/#.*$/, ""), post: query };
    const hash = target.indexOf("#");
    const noHash = hash >= 0 ? target.slice(0, hash) : target;
    return { url: `${noHash.replace(/\?.*$/, "")}?${query}`, post: null };
  }

  private ownerMap(): Map<Element, Element | null> {
    if (this.owners !== null) return this.owners;
    const owners = new Map<Element, Element | null>();
    // The parser leaves a form that's between a table's rows empty, its fields
    // after it: they're the last form's.
    let last: Element | null = null;
    const walk = (n: Node, inForm: Element | null) => {
      if (!("childNodes" in n)) return;
      for (const c of n.childNodes) {
        if (!("tagName" in c)) continue;
        if (c.tagName === "form") {
          last = c;
          walk(c, c);
          continue;
        }
        if (FIELDS.has(c.tagName)) owners.set(c, inForm ?? last);
        if (c.tagName !== "select" && c.tagName !== "textarea") walk(c, inForm);
      }
    };
    walk(this.document, null);
    this.owners = owners;
    return owners;
  }
}

/** A page's fields, kept while it's in the history (Back shows what was typed). */
const states = new WeakMap<DefaultTreeAdapterTypes.Document, FormState>();
export function formStateOf(doc: DefaultTreeAdapterTypes.Document): FormState {
  let s = states.get(doc);
  if (s === undefined) {
    s = new FormState(doc);
    states.set(doc, s);
  }
  return s;
}
