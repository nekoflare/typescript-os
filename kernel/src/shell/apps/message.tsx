// What the desktop itself has to say: a message and OK, or a question and its
// answers, in a window of its own.
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { useEffect, useRef } from "react";
import { Text, View } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { systemSound } from "@/aud/sounds";
import { sessionTheme } from "@/shell/settings";
import { useWM } from "@/shell/wm";
import type { WM } from "@/shell/wm";
import { useForm, FormView } from "@/shell/form";
import {
  BLACK,
  FACE,
  FONT,
  Pixels,
  PushButton,
  messageIcon,
  SevenMessage,
  messageHeight,
  messageWidth,
} from "./paint/widgets";

const LINE = 13;

type Icon = "error" | "warning" | "question" | "info";
/** The questions asked, by the argument their window was opened with: their icon, their buttons (the first is the default; the last is what closing it is), and who hears the answer. */
const questions = new Map<
  string,
  { icon: Icon; buttons: string[]; answer: (b: string) => void }
>();
let asked = 0;

const sizeOf = (text: string, buttons: number): [number, number] => {
  const lines = text.split("\n");
  if (sessionTheme().look === "aero")
    return [
      Math.max(240, messageWidth(lines, true), buttons * 84 + 20),
      messageHeight(lines.length),
    ];
  return [
    Math.max(240, messageWidth(lines) - 6 + 4, buttons * 84 + 20),
    78 + lines.length * LINE,
  ];
};

/** Says that something went wrong. */
export function showError(wm: WM, title: string, text: string): void {
  const [w, h] = sizeOf(text, 1);
  wm.openSized("message", text, title, w, h, {});
}

/** Asks something, with these buttons (labels with & for their keys): the one pressed, or the last if it was closed. */
export function askQuestion(
  wm: WM,
  title: string,
  text: string,
  buttons: string[],
  icon: Icon = "question",
): Promise<string> {
  return new Promise((resolve) => {
    // (The text, made unique: two questions alike are two windows.)
    const key = `${text}\u0000${++asked}`;
    questions.set(key, { icon, buttons, answer: resolve });
    const [w, h] = sizeOf(text, buttons.length);
    wm.openSized("message", key, title, w, h, {});
  });
}

export function Message({ id, arg }: AppProps) {
  const { FACE, FAMILY, BLACK, FONT } = useControlColors();
  const wm = useWM();
  const seven = useSeven();
  const q = questions.get(arg ?? "");
  const text = (arg ?? "").split("\u0000")[0];
  const buttons = q?.buttons ?? ["OK"];
  const form = useForm(buttons);
  const answered = useRef(false);
  const answer = (b: string): void => {
    if (!answered.current) {
      answered.current = true;
      q?.answer(b);
      questions.delete(arg ?? "");
    }
    wm.close(id);
  };
  useEffect(() => {
    if (q === undefined || q.icon === "error" || q.icon === "warning")
      systemSound("chord");
    // Closed by its title bar's button: the last answer.
    return () => {
      if (!answered.current) q?.answer(buttons[buttons.length - 1]);
      questions.delete(arg ?? "");
    };
  }, []);
  const idOf = (b: string): string =>
    q === undefined
      ? "message-ok"
      : `message-${b.replace("&", "").toLowerCase()}`;
  if (seven)
    return (
      <FormView
        form={form}
        onEnter={() => answer(buttons[0])}
        onEscape={() => answer(buttons[buttons.length - 1])}
      >
        <SevenMessage
          lines={text.split("\n")}
          icon={q?.icon ?? "error"}
          buttons={buttons.map((b) => ({
            label: b,
            testID: idOf(b),
            press: () => answer(b),
          }))}
        />
      </FormView>
    );
  return (
    <View
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        fontFamily: FAMILY,
        color: BLACK,
      }}
    >
      <FormView
        form={form}
        onEnter={() => answer(buttons[0])}
        onEscape={() => answer(buttons[buttons.length - 1])}
        style={{ padding: 12, gap: 10 }}
      >
        <View
          style={{
            flexDirection: "row",
            gap: 14,
            flexGrow: 1,
            alignItems: "center",
          }}
        >
          <Pixels img={messageIcon(q?.icon ?? "error")} />
          <View style={{ flexGrow: 1, flexShrink: 1 }}>
            {text.split("\n").map((l, i) => (
              <Text key={i} style={{ fontSize: FONT }}>
                {l || " "}
              </Text>
            ))}
          </View>
        </View>
        <View
          style={{ flexDirection: "row", justifyContent: "center", gap: 6 }}
        >
          {buttons.map((b, i) => (
            <PushButton
              key={b}
              label={b}
              isDefault={i === 0}
              onClick={() => answer(b)}
              testID={idOf(b)}
            />
          ))}
        </View>
      </FormView>
    </View>
  );
}
