// Open and Save As, for every app: the system's files, as who's logged on has them.
import { useControlColors } from "@/shell/aero/controls";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FsError, basename, dirname, join } from "@/fs/client";
import type { Entry } from "@/fs/client";
import { extension } from "@/fs/names";
import { Text, View } from "@/react-fb";
import { currentUser, sessionFiles } from "@/session";
import { FOLDER, HOME } from "./art";
import { fileTime } from "./clock";
import { artOf, byName, kindOf, sizeText } from "./filetypes";
import { FormView, ListBox, TextInput, useForm } from "./form";
import { OwnedWindow } from "./owned-window";
import { AppIcon } from "./ui";
import { ComboBox } from "./apps/display/controls";
import {
  BLACK,
  FACE,
  FONT,
  MessageBox,
  Mnemonic,
  PushButton,
} from "./apps/paint/widgets";
import type { MessageSpec } from "./apps/paint/widgets";

/** What's listed: names with one of those endings (none: every name). */
export type Filter = { label: string; endings: readonly string[] };
export const ALL_FILES: Filter = { label: "All Files", endings: [] };

/** Where apps start looking for files: who's logged on's home. */
export const homeFolder = (): string => currentUser()?.home ?? "/";

const W = 470;

export function FileDialog({
  mode,
  folder,
  name = "",
  filters,
  onOk,
  onClose,
  testID = "filedlg",
}: {
  mode: "open" | "save";
  /** Where it starts. */
  folder: string;
  /** The name that's there at first. */
  name?: string;
  filters: readonly Filter[];
  onOk: (path: string) => void;
  onClose: () => void;
  testID?: string;
}) {
  const { FACE, FAMILY, BLACK, FONT } = useControlColors();
  const form = useForm(["name", "list"]);
  const [dir, setDir] = useState(folder);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [file, setFile] = useState(name);
  const [filter, setFilter] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const say = (text: string): void => {
    if (alive.current)
      setMessage({
        title: mode === "open" ? "Open" : "Save As",
        text,
        icon: "warning",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
  };
  const trouble = (e: unknown): void => {
    if (!(e instanceof FsError)) throw e;
    say(e.message);
  };
  const show = (path: string): void => {
    sessionFiles()
      .list(path)
      .then((all) => {
        if (!alive.current) return;
        setDir(path);
        setSelected(null);
        setEntries(all.filter((e) => !e.name.startsWith(".")).sort(byName));
      })
      .catch((e: unknown) => {
        trouble(e);
        // (Where it was to start can't be looked into.)
        if (entries.length === 0 && path === folder && path !== "/")
          show(dirname(path));
      });
  };
  useEffect(() => show(folder), []);

  const { endings } = filters[filter];
  const listed = entries.filter(
    (e) =>
      kindOf(e) === "folder" ||
      endings.length === 0 ||
      endings.includes(extension(e.name)),
  );
  const go = (typed: string): void => {
    const t = typed.trim();
    if (t === "") return;
    let path = join(
      dir,
      t === "~" || t.startsWith("~/") ? homeFolder() + t.slice(1) : t,
    );
    const finish = async (): Promise<void> => {
      const files = sessionFiles();
      const there = await files.find(path);
      if (there !== null && (there.mode & 0o170000) === 0o040000) {
        setFile(mode === "save" ? name : "");
        return show(path);
      }
      if (mode === "open") {
        if (there === null)
          return say(`${path}\nis not there. Check the name and the folder.`);
        return onOk(path);
      }
      // What has no ending gets the first of its kind's.
      if (there === null && endings.length > 0 && extension(path) === "")
        path += endings[0];
      if ((await files.find(path)) !== null)
        return setMessage({
          title: "Save As",
          text: `${path}\nalready exists.\nDo you want to replace it?`,
          icon: "warning",
          buttons: [
            { label: "&Yes", onClick: () => onOk(path) },
            { label: "&No", onClick: () => {} },
          ],
        });
      onOk(path);
    };
    finish().catch(trouble);
  };
  const open = (id: string): void => {
    const e = entries.find((x) => x.name === id);
    if (e === undefined) return;
    if (kindOf(e) === "folder") show(join(dir, id));
    else go(id);
  };
  const newFolder = (): void => {
    const files = sessionFiles();
    files
      .freeName(dir, "New Folder")
      .then((path) => files.mkdir(path).then(() => show(dir)))
      .catch(trouble);
  };

  // The folders it's in, and home.
  const above: string[] = [];
  for (let p = dir; ; p = dirname(p)) {
    above.unshift(p);
    if (p === "/") break;
  }
  const places = [...new Set([...above, homeFolder()])];
  const label = (text: string): ReactNode => (
    <View style={{ width: 76, flexShrink: 0 }}>
      <Mnemonic label={text} />
    </View>
  );
  return (
    <OwnedWindow
      title={mode === "open" ? "Open" : "Save As"}
      width={W}
      height={296}
      onClose={onClose}
      testID={testID}
    >
      <FormView
        form={form}
        onEnter={() =>
          form.focus === "list" && selected !== null ? open(selected) : go(file)
        }
        onEscape={onClose}
        style={{
          padding: 10,
          gap: 8,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {label(mode === "open" ? "Look &in:" : "Save &in:")}
          <ComboBox
            items={places}
            value={Math.max(0, places.indexOf(dir))}
            onChange={(i) => show(places[i])}
            width={236}
            testID={`${testID}-place`}
            render={(i, hot) => (
              <View
                style={{ flexDirection: "row", gap: 4, alignItems: "center" }}
              >
                <AppIcon
                  icon={places[i] === homeFolder() ? HOME : FOLDER}
                  size={16}
                />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: FONT, color: hot ? 0xffffff : BLACK }}
                >
                  {places[i]}
                </Text>
              </View>
            )}
          />
          <PushButton
            label="&Up"
            width={34}
            onClick={() => show(dirname(dir))}
            disabled={dir === "/"}
            testID={`${testID}-up`}
          />
          <PushButton
            label="New &Folder"
            width={78}
            onClick={newFolder}
            testID={`${testID}-newfolder`}
          />
        </View>
        <ListBox
          form={form}
          name="list"
          testID={`${testID}-list`}
          headers={["Name", "Size", "Modified"]}
          widths={[224, 70, 146]}
          rows={8}
          items={listed.map((e) => ({
            id: e.name,
            icon: artOf(e),
            cells: [
              e.name,
              kindOf(e) === "folder" ? "" : sizeText(e.stat.size),
              fileTime(e.stat.mtime),
            ],
          }))}
          selected={selected}
          onSelect={(id) => {
            setSelected(id);
            const e = entries.find((x) => x.name === id);
            if (e !== undefined && kindOf(e) !== "folder") setFile(id);
          }}
          onOpen={open}
        />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {label("File &name:")}
          <TextInput
            form={form}
            name="name"
            value={file}
            onChange={setFile}
            width={276}
            testID={`${testID}-name`}
          />
          <PushButton
            label={mode === "open" ? "&Open" : "&Save"}
            isDefault
            onClick={() => go(file)}
            testID={`${testID}-ok`}
            width={80}
          />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {label(mode === "open" ? "Files of &type:" : "Save as &type:")}
          <ComboBox
            items={filters.map((f) =>
              f.endings.length === 0
                ? f.label
                : `${f.label} (${f.endings
                    .slice(0, 4)
                    .map((e) => `*${e}`)
                    .join(", ")}${f.endings.length > 4 ? ", ..." : ""})`,
            )}
            value={filter}
            onChange={setFilter}
            width={276}
          />
          <PushButton
            label="Cancel"
            onClick={onClose}
            testID={`${testID}-cancel`}
            width={80}
          />
        </View>
      </FormView>
      {message !== null ? (
        <MessageBox
          spec={message}
          area={{ w: W, h: 296 }}
          onClose={() => setMessage(null)}
        />
      ) : null}
    </OwnedWindow>
  );
}

export { basename, dirname };
