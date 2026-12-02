// Root's password, asked for by what only root may do.
import { useState } from "react";
import { authenticate } from "@/accounts";
import { Text, View } from "@/react-fb";
import { rootUser } from "@/session";
import { KEYS } from "./art";
import { BLACK, FACE, FONT, PushButton } from "./apps/paint/widgets";
import { FormView, TextInput, useForm } from "./form";
import { AppIcon } from "./ui";

/** Calls onUnlock once it was typed. (Without onCancel there's no button for it.) */
export function Unlock({
  text,
  onUnlock,
  onCancel,
}: {
  text: string;
  onUnlock: () => void;
  onCancel: (() => void) | null;
}) {
  const form = useForm(["password"]);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = (): void => {
    if (busy) return;
    setBusy(true);
    setError("");
    authenticate(rootUser().name, password).then(
      (why) => {
        if (why === null) return onUnlock();
        setError(why);
        setPassword("");
        setBusy(false);
      },
      (e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setBusy(false);
      },
    );
  };
  return (
    <View
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        fontFamily: "pixel",
        color: BLACK,
      }}
    >
      <FormView
        form={form}
        onEnter={submit}
        onEscape={onCancel ?? undefined}
        style={{
          padding: 14,
          flexDirection: "row",
          gap: 14,
          alignItems: "start",
        }}
      >
        <AppIcon icon={KEYS} size={32} />
        <View style={{ gap: 8, width: 260 }}>
          <Text style={{ fontSize: FONT }}>{text}</Text>
          <TextInput
            form={form}
            name="password"
            testID="unlock-password"
            value={password}
            onChange={setPassword}
            width={250}
            password
          />
          <View style={{ height: 30 }}>
            <Text
              testID="unlock-error"
              style={{ fontSize: FONT, color: 0x800000 }}
            >
              {busy ? "Checking the password..." : error}
            </Text>
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            disabled={busy}
            onClick={submit}
            testID="unlock-ok"
          />
          {onCancel === null ? null : (
            <PushButton
              label="Cancel"
              onClick={onCancel}
              testID="unlock-cancel"
            />
          )}
        </View>
      </FormView>
    </View>
  );
}
