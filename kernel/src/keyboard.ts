// The keyboard's layout (US): what its keys type. Keys are named as
// KeyboardEvent.code names them.

/** What printable keys type, unshifted and shifted (the letters are their own). */
export const PRINTABLE: Record<string, [string, string]> = {
  Backquote: ["`", "~"], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"],
  Backslash: ["\\", "|"], Semicolon: [";", ":"], Quote: ["'", '"'], Comma: [",", "<"], Period: [".", ">"],
  Slash: ["/", "?"], Space: [" ", " "], IntlBackslash: ["\\", "|"],
  Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"], Digit5: ["5", "%"],
  Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("], Digit0: ["0", ")"],
  NumpadDivide: ["/", "/"], NumpadMultiply: ["*", "*"], NumpadSubtract: ["-", "-"], NumpadAdd: ["+", "+"],
  NumpadDecimal: [".", "."],
};

/** What the keypad's keys are with Num Lock off. */
export const NUMPAD_NAV: Record<string, string> = {
  Numpad0: "Insert", Numpad1: "End", Numpad2: "ArrowDown", Numpad3: "PageDown", Numpad4: "ArrowLeft",
  Numpad5: "Clear", Numpad6: "ArrowRight", Numpad7: "Home", Numpad8: "ArrowUp", Numpad9: "PageUp", NumpadDecimal: "Delete",
};

/** A held key repeats after so many ms, every so many (PS/2's default typematic; Windows' are close). */
export const REPEAT_DELAY = 500;
export const REPEAT_EVERY = 92;
