// What the desktop itself has to say: a message and OK, in a window of its own.
import { useEffect } from "react";
import { Text, View } from "../../react-fb";
import type { AppProps } from "../apps";
import { systemSound } from "../../aud/sounds";
import { useWM } from "../wm";
import type { WM } from "../wm";
import { useForm, FormView } from "../form";
import { BLACK, FACE, FONT, Pixels, PushButton, messageIcon } from "./paint/widgets";

const LINE = 13;

/** Says that something went wrong. */
export function showError(wm: WM, title: string, text: string): void {
  const lines = text.split("\n");
  wm.openSized("message", text, title, Math.max(240, 80 + Math.max(...lines.map((l) => l.length)) * 6), 78 + lines.length * LINE, {});
}

export function Message({ id, arg }: AppProps) {
  const wm = useWM();
  const form = useForm(["ok"]);
  useEffect(() => systemSound("chord"), []);
  const close = (): void => wm.close(id);
  return (
    <View style={{ flexGrow: 1, backgroundColor: FACE, fontFamily: "pixel", color: BLACK }}>
      <FormView form={form} onEnter={close} onEscape={close} style={{ padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", gap: 14, flexGrow: 1, alignItems: "center" }}>
          <Pixels img={messageIcon("error")} />
          <View style={{ flexGrow: 1, flexShrink: 1 }}>
            {(arg ?? "").split("\n").map((l, i) => (
              <Text key={i} style={{ fontSize: FONT }}>
                {l || " "}
              </Text>
            ))}
          </View>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "center" }}>
          <PushButton label="OK" isDefault onClick={close} testID="message-ok" />
        </View>
      </FormView>
    </View>
  );
}
