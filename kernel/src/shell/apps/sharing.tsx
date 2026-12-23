// A folder's Sharing, as Windows 95's Sharing tab had it: not shared, or shared as a
// name (12 characters), with a comment, for reading only or for everything. What's
// shared is served while who shared it is logged on (shares.ts).
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { SheetPage } from "@/shell/aero/controls-explorer";
import { useState } from "react";
import { basename } from "@/fs/client";
import { Text, View } from "@/react-fb";
import { SHARE_NAME, share, shareOf, unshare } from "@/shares";
import { FormView, TextInput, useForm } from "@/shell/form";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import { FOLDER } from "@/shell/art";
import {
  BLACK,
  Etched,
  FACE,
  FONT,
  Group,
  PushButton,
  Radio,
} from "./paint/widgets";

/** A name for a share of that folder, as Windows 95 would have made it. */
const nameFor = (path: string): string =>
  basename(path)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "")
    .slice(0, 12)
    .toUpperCase() || "SHARE";

export function SharingDialog({
  path,
  onClose,
  failed,
}: {
  path: string;
  onClose: () => void;
  failed: (why: string) => void;
}) {
  const { FACE, FAMILY, BLACK, FONT } = useControlColors();
  const seven = useSeven();
  const was = shareOf(path);
  const form = useForm(["name", "comment"], "name");
  const [shared, setShared] = useState(was !== null);
  const [name, setName] = useState(was?.name ?? nameFor(path));
  const [comment, setComment] = useState(was?.comment ?? "");
  const [readOnly, setReadOnly] = useState(was?.readOnly ?? true);
  const ok = (): void => {
    void (async () => {
      try {
        if (shared) {
          if (!SHARE_NAME.test(name))
            throw new Error(
              "A share's name is 1 to 12 characters, none of \\ / : * ? \" < > |.",
            );
          await share(path, { name, readOnly, comment });
        } else if (was !== null) await unshare(path);
        onClose();
      } catch (e) {
        failed(e instanceof Error ? e.message : String(e));
      }
    })();
  };
  return (
    <OwnedWindow
      title={`${basename(path) || "/"} Properties`}
      width={seven ? 367 : 340}
      height={seven ? 340 : 300}
      onClose={onClose}
      testID="sharing"
    >
      <FormView
        form={form}
        onEnter={ok}
        onEscape={onClose}
        style={{
          padding: seven ? 7 : 12,
          gap: 8,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <SheetPage tab="Sharing">
          <View style={{ flexDirection: "row", gap: 14, alignItems: "center" }}>
            <AppIcon icon={FOLDER} size={32} />
            <Text numberOfLines={1} style={{ fontSize: FONT, flexShrink: 1 }}>
              {path}
            </Text>
          </View>
          <Etched />
          <Radio
            label="&Not Shared"
            on={!shared}
            onPick={() => setShared(false)}
            testID="sharing-not"
          />
          <Radio
            label="&Shared As:"
            on={shared}
            onPick={() => setShared(true)}
            testID="sharing-as"
          />
          <View style={{ paddingLeft: 20, gap: 6 }}>
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <View style={{ width: 82 }}>
                <Text
                  style={{ fontSize: FONT, color: shared ? BLACK : 0x808080 }}
                >
                  Share Name:
                </Text>
              </View>
              <TextInput
                form={form}
                name="name"
                value={name}
                onChange={(v) => setName(v.slice(0, 12))}
                width={150}
                disabled={!shared}
                testID="sharing-name"
              />
            </View>
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <View style={{ width: 82 }}>
                <Text
                  style={{ fontSize: FONT, color: shared ? BLACK : 0x808080 }}
                >
                  Comment:
                </Text>
              </View>
              <TextInput
                form={form}
                name="comment"
                value={comment}
                onChange={(v) => setComment(v.slice(0, 48))}
                width={190}
                disabled={!shared}
                testID="sharing-comment"
              />
            </View>
            <Group label="Access Type:">
              <Radio
                label="&Read-Only"
                on={readOnly}
                onPick={() => shared && setReadOnly(true)}
                testID="sharing-readonly"
              />
              <Radio
                label="&Full"
                on={!readOnly}
                onPick={() => shared && setReadOnly(false)}
                testID="sharing-full"
              />
            </Group>
            <Text style={{ fontSize: FONT, color: 0x808080 }}>
              Anybody on the network may use it, while you're logged on.
            </Text>
          </View>
        </SheetPage>
        {seven ? null : <View style={{ flexGrow: 1 }} />}
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
          <PushButton label="OK" isDefault onClick={ok} testID="sharing-ok" />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </FormView>
    </OwnedWindow>
  );
}
