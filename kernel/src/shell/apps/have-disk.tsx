// Installing a driver from a disk, from the Device Manager (./devices.tsx,
// ./system.tsx): for a device (Update Driver), or for whatever it's for (Add).
// As Windows has it: a list of models with Have Disk, the folder the
// manufacturer's files are in, and the models its .inf files are for. In the
// aero look it's Windows 7's wizard, otherwise Windows 95's dialogs. What's
// done with the files is loader/install.ts's.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAccounts } from "@/accounts";
import { useDrives } from "@/drives";
import { FsError, dirname, join } from "@/fs/client";
import { suits } from "@/hw/device";
import type { Device } from "@/hw/device";
import {
  InstallError,
  install,
  installedModels,
  modelsIn,
  plan,
} from "@/loader/install";
import type { Installed, Model, Plan } from "@/loader/install";
import { Text, View } from "@/react-fb";
import { currentUser, sessionFiles } from "@/session";
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { PageText, WizardPage } from "@/shell/aero/controls-pages";
import { FileDialog, homeFolder } from "@/shell/file-dialog";
import { FormView, ListBox, TextInput, useForm } from "@/shell/form";
import { log } from "@/shell/log";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import { Unlock } from "@/shell/unlock";
import { shutDown } from "@/shutdown";
import { deviceTitle, iconOf } from "./devices";
import type { Area } from "./devices";
import { CheckBox, MessageBox, Mnemonic, PushButton } from "./paint/widgets";
import type { MessageSpec } from "./paint/widgets";

/** Whether this system has drivers that are files. */
export const canInstall = __JSOS_ARCH__ === "x86_64";

const TRUST =
  "A driver can do all that the system itself can. Install only one whose maker you trust.";

/** Text for a message box, whose lines aren't wrapped. */
const wrap = (text: string, at = 64): string =>
  text
    .split("\n")
    .flatMap((line) => {
      const out = [""];
      for (const word of line.split(" ")) {
        const last = out[out.length - 1];
        if (last !== "" && last.length + 1 + word.length > at) out.push(word);
        else out[out.length - 1] = last === "" ? word : `${last} ${word}`;
      }
      return out;
    })
    .join("\n");

/** How a device goes that a driver was just installed for. */
const state = (d: Device): string =>
  d.problem !== null
    ? d.problem
    : d.driver === null
      ? "It has no driver: none took it."
      : `It works, with the driver ${d.driver.name}.`;

type Source = { models: Model[]; wrong: string[]; disk: boolean };

export function HaveDisk({
  device,
  area,
  onClose,
}: {
  /** The device to find a driver for; null: whatever the driver's for. */
  device: Device | null;
  area: Area;
  /** `changed`: something was installed. */
  onClose: (changed: boolean) => void;
}) {
  const locked =
    useAccounts((s) => s.users.find((u) => u.uid === 0)?.password ?? "none") !==
    "none";
  const [unlocked, setUnlocked] = useState(
    () => !locked || currentUser()?.uid === 0,
  );
  const seven = useSeven();
  const [source, setSource] = useState<Source | null>(null);
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Installed | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const title =
    device !== null
      ? `${seven ? "Update Driver Software" : "Update Driver"} - ${deviceTitle(device)}`
      : seven
        ? "Add Hardware"
        : "Add New Hardware";
  const say = (text: string): void => {
    if (alive.current)
      setMessage({
        title: seven ? title : "Select Device",
        text: wrap(text),
        icon: "warning",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
  };
  /** What a user can do something about is said; anything else is a mistake of ours. */
  const trouble = (e: unknown): void => {
    if (!(e instanceof InstallError || e instanceof FsError)) throw e;
    say(e.message);
  };
  const fits = (m: Model): boolean =>
    device === null || suits(device, m.matches);
  const show = (s: Source): void => {
    if (!alive.current) return;
    setSource(s);
    const first = device !== null || s.disk ? s.models.findIndex(fits) : -1;
    setChosen(first < 0 ? null : `${first}`);
  };

  useEffect(() => {
    installedModels().then(
      (s) => show({ ...s, disk: false }),
      (e: unknown) => {
        // (Without /boot/drivers, installing says so.)
        if (!(e instanceof FsError)) throw e;
        show({ models: [], wrong: [], disk: false });
      },
    );
  }, []);

  /** Reads the folder that was given; what's wrong with it is said, and it's asked for again. */
  const look = async (typed: string): Promise<void> => {
    const path = join(homeFolder(), typed.trim());
    const folder = /\.inf$/i.test(path) ? dirname(path) : path;
    const found = await modelsIn(sessionFiles(), folder);
    log("devices", `${folder}: ${found.models.length} models`);
    if (!found.models.some(fits))
      return say(
        [
          "The specified location does not contain information about your hardware.",
          ...(found.models.length > 0
            ? [`What's there is for ${found.models[0].name}.`]
            : found.wrong.slice(0, 3)),
        ].join("\n"),
      );
    if (!alive.current) return;
    setAsking(false);
    setAll(false);
    show({ ...found, disk: true });
  };

  const put = async (p: Plan): Promise<void> => {
    if (alive.current) setBusy(true);
    try {
      const r = await install(p);
      if (alive.current) setDone(r);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const start = async (m: Model): Promise<void> => {
    const p = await plan(sessionFiles(), m.from);
    log("devices", `installing ${m.driver.file} for ${m.name}`);
    if (p.replaces.length === 0) return put(p);
    if (alive.current)
      setMessage({
        title: seven ? title : "Confirm File Replace",
        text: wrap(
          `The system has ${p.replaces.join(" and ")} already.\nDo you want to replace what's there?`,
        ),
        icon: "question",
        buttons: [
          { label: "&Yes", onClick: () => void put(p).catch(trouble) },
          { label: "&No", onClick: () => {} },
        ],
      });
  };
  const next = (): void => {
    const m = chosen === null ? undefined : source?.models[Number(chosen)];
    if (m === undefined || busy) return;
    if (fits(m)) return void start(m).catch(trouble);
    setMessage({
      title: seven ? title : "Update Driver Warning",
      text: wrap(
        `The driver for ${m.name} isn't for this device, which won't use it.\nDo you want to install it anyway, for the devices that it's for?`,
      ),
      icon: "warning",
      buttons: [
        { label: "&Yes", onClick: () => void start(m).catch(trouble) },
        { label: "&No", onClick: () => {} },
      ],
    });
  };

  if (!unlocked)
    return (
      <OwnedWindow
        title={title}
        width={seven ? 460 : 410}
        height={seven ? 230 : 120}
        onClose={() => onClose(false)}
        testID="hd-unlock"
      >
        <Unlock
          text="Installing a driver is the administrator's to do. Type the administrator's password:"
          onUnlock={() => setUnlocked(true)}
          onCancel={() => onClose(false)}
        />
      </OwnedWindow>
    );
  const over =
    message === null ? null : (
      <MessageBox spec={message} area={area} onClose={() => setMessage(null)} />
    );
  if (done !== null)
    return (
      <Done title={title} done={done} area={area} close={() => onClose(true)} />
    );
  return (
    <SelectModel
      title={title}
      device={device}
      source={source}
      fits={fits}
      all={all}
      setAll={setAll}
      chosen={chosen}
      setChosen={setChosen}
      busy={busy}
      onDisk={() => setAsking(true)}
      onOk={next}
      onClose={() => {
        // (What's being copied is copied.)
        if (!busy) onClose(false);
      }}
    >
      {asking ? (
        <InstallFromDisk
          onOk={(folder) => void look(folder).catch(trouble)}
          onClose={() => setAsking(false)}
        >
          {over}
        </InstallFromDisk>
      ) : (
        over
      )}
    </SelectModel>
  );
}

// ------------------------------------------------------------ the models

const LIST_W = 440;

function SelectModel({
  title,
  device,
  source,
  fits,
  all,
  setAll,
  chosen,
  setChosen,
  busy,
  onDisk,
  onOk,
  onClose,
  children,
}: {
  title: string;
  device: Device | null;
  source: Source | null;
  fits: (m: Model) => boolean;
  all: boolean;
  setAll: (all: boolean) => void;
  chosen: string | null;
  setChosen: (id: string | null) => void;
  busy: boolean;
  onDisk: () => void;
  onOk: () => void;
  onClose: () => void;
  /** The windows over this one. */
  children: ReactNode;
}) {
  const { FACE, FAMILY, BLACK, FONT } = useControlColors();
  const seven = useSeven();
  const form = useForm(["models"]);
  const disk = source?.disk ?? false;
  const items = (source?.models ?? [])
    .map((m, i) => ({ m, id: `${i}` }))
    .filter((x) => all || fits(x.m))
    .map(({ m, id }) => ({
      id,
      cells: [m.name, m.manufacturer, m.driver.file],
    }));
  const compatible = (): void => {
    const now = source?.models[Number(chosen)];
    if (all && now !== undefined && !fits(now)) setChosen(null);
    setAll(!all);
  };
  const list = (
    <ListBox
      form={form}
      name="models"
      testID="hd-models"
      headers={["Model", "Manufacturer", "File"]}
      widths={[LIST_W - 230, 130, 100]}
      rows={8}
      items={items}
      selected={chosen}
      onSelect={setChosen}
      onOpen={onOk}
    />
  );
  const only =
    device === null ? null : (
      <CheckBox
        label="Show &compatible hardware"
        on={!all}
        onToggle={compatible}
        testID="hd-compatible"
      />
    );
  const have = (
    <PushButton
      label="&Have Disk..."
      width={90}
      disabled={busy}
      onClick={onDisk}
      testID="hd-disk"
    />
  );
  const buttons = (
    <>
      <PushButton
        label={seven ? "Next" : "OK"}
        isDefault
        disabled={busy || chosen === null}
        onClick={onOk}
        testID="hd-ok"
      />
      <PushButton
        label="Cancel"
        disabled={busy}
        onClick={onClose}
        testID="hd-cancel"
      />
    </>
  );
  const what = busy
    ? "Installing the driver..."
    : disk
      ? "This list shows only what was found on the installation disk."
      : "If you have a disk that contains the driver you want to install, click Have Disk.";
  if (seven)
    return (
      <OwnedWindow
        title={title}
        width={LIST_W + 70}
        height={390}
        onClose={onClose}
        testID="hd-select"
      >
        <FormView form={form} onEnter={onOk} onEscape={onClose}>
          <WizardPage
            title={
              busy
                ? "Installing driver software..."
                : "Select the device driver you want to install for this hardware."
            }
            buttons={buttons}
            style={{ paddingBottom: 0 }}
          >
            <PageText testID="hd-text">
              {busy ? "This can take a moment." : what}
            </PageText>
            <View style={{ height: 10 }} />
            {only}
            <View style={{ height: 6 }} />
            {list}
            <View
              style={{
                flexDirection: "row",
                gap: 12,
                paddingTop: 10,
                width: LIST_W,
                alignItems: "center",
              }}
            >
              <View style={{ flexGrow: 1, flexShrink: 1 }}>
                {disk ? <PageText gray>{TRUST}</PageText> : null}
              </View>
              {have}
            </View>
          </WizardPage>
        </FormView>
        {children}
      </OwnedWindow>
    );
  return (
    <OwnedWindow
      title="Select Device"
      width={LIST_W + 28}
      height={device === null ? 341 : 367}
      onClose={onClose}
      testID="hd-select"
    >
      <FormView
        form={form}
        onEnter={onOk}
        onEscape={onClose}
        style={{
          padding: 12,
          gap: 8,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <View style={{ flexDirection: "row", gap: 14, height: 48 }}>
          <AppIcon
            icon={device === null ? "dev_hid" : iconOf(device)}
            size={32}
          />
          <View style={{ flexGrow: 1, flexShrink: 1 }}>
            <Text testID="hd-text" style={{ fontSize: FONT }}>
              {`Click the device that matches your hardware, and then click OK. ${what}`}
            </Text>
          </View>
        </View>
        <Mnemonic label="Mo&dels:" />
        {list}
        {only}
        <View style={{ height: 30 }}>
          {disk ? <Text style={{ fontSize: FONT }}>{TRUST}</Text> : null}
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {have}
          <View style={{ flexGrow: 1 }} />
          {buttons}
        </View>
      </FormView>
      {children}
    </OwnedWindow>
  );
}

// ------------------------------------------------------------ the disk

/** Where to look at first: a disk that was mounted, or home. */
const firstFolder = (): string =>
  useDrives.getState().drives.find((d) => d.mounted !== null)?.mounted ??
  homeFolder();

function InstallFromDisk({
  onOk,
  onClose,
  children,
}: {
  onOk: (folder: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { FACE, FAMILY, BLACK, FONT } = useControlColors();
  const form = useForm(["folder"]);
  const [folder, setFolder] = useState(firstFolder);
  const [browsing, setBrowsing] = useState(false);
  return (
    <OwnedWindow
      title="Install From Disk"
      width={430}
      height={146}
      onClose={onClose}
      testID="hd-from"
    >
      <FormView
        form={form}
        onEnter={() => onOk(folder)}
        onEscape={onClose}
        style={{
          padding: 12,
          flexDirection: "row",
          gap: 14,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <AppIcon icon="dev_floppy" size={32} />
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          <Text style={{ fontSize: FONT }}>
            Insert the manufacturer's installation disk, open it, and then make
            sure that the folder with its .inf file is given below.
          </Text>
          <View style={{ flexGrow: 1 }} />
          <Mnemonic label="&Copy manufacturer's files from:" />
          <View style={{ height: 4 }} />
          <TextInput
            form={form}
            name="folder"
            value={folder}
            onChange={setFolder}
            width={270}
            testID="hd-folder"
          />
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={() => onOk(folder)}
            testID="hd-from-ok"
          />
          <PushButton
            label="Cancel"
            onClick={onClose}
            testID="hd-from-cancel"
          />
          <View style={{ flexGrow: 1 }} />
          <PushButton
            label="&Browse..."
            onClick={() => setBrowsing(true)}
            testID="hd-browse"
          />
        </View>
      </FormView>
      {browsing ? (
        <FileDialog
          mode="open"
          folder={join(homeFolder(), folder)}
          filters={[{ label: "Setup Information", endings: [".inf"] }]}
          onOk={(path) => {
            setFolder(dirname(path));
            setBrowsing(false);
          }}
          onClose={() => setBrowsing(false)}
          testID="hd-locate"
        />
      ) : null}
      {children}
    </OwnedWindow>
  );
}

// ------------------------------------------------------------ the end

function Done({
  title,
  done,
  area,
  close,
}: {
  title: string;
  done: Installed;
  area: Area;
  close: () => void;
}) {
  const seven = useSeven();
  const form = useForm(["none"]);
  const { devices, kept, restart } = done;
  const bad = devices.some((d) => d.problem !== null);
  useEffect(
    () =>
      log(
        "devices",
        `installed${restart ? ", for the next start" : ""}: ${devices.map((d) => `${d.path()}: ${state(d)}`).join("; ") || "no device yet"}`,
      ),
    [],
  );
  const facts = restart
    ? [
        "You must restart your computer before the new driver is used.",
        "Do you want to restart your computer now?",
      ]
    : devices.length === 0
      ? ["No device it's for is there now. It starts when there's one."]
      : devices.map(
          (d) =>
            `${deviceTitle(d)}\n${kept.includes(d) ? "The system's own driver has this device, and keeps it." : state(d)}`,
        );
  if (seven)
    return (
      <OwnedWindow
        title={title}
        width={LIST_W + 70}
        height={260}
        onClose={close}
        testID="hd-done"
      >
        <FormView form={form} onEnter={close} onEscape={close}>
          <WizardPage
            title={
              bad && !restart
                ? "The driver is installed, but there was a problem"
                : "The driver software is installed"
            }
            buttons={
              <>
                {restart ? (
                  <PushButton
                    label="Restart Now"
                    width={90}
                    onClick={() => shutDown(true)}
                    testID="hd-restart"
                  />
                ) : null}
                <PushButton
                  label={restart ? "Later" : "Close"}
                  isDefault
                  onClick={close}
                  testID="hd-close"
                />
              </>
            }
          >
            <View style={{ gap: 10 }} testID="hd-result">
              {facts.map((f, i) => (
                <PageText key={i}>{f}</PageText>
              ))}
            </View>
          </WizardPage>
        </FormView>
      </OwnedWindow>
    );
  return (
    <MessageBox
      area={area}
      spec={{
        title: restart ? "System Settings Change" : title,
        text: wrap(facts.join("\n\n")),
        icon: restart ? "question" : bad ? "warning" : "info",
        buttons: restart
          ? [
              { label: "&Yes", onClick: () => shutDown(true) },
              { label: "&No", onClick: () => {} },
            ]
          : [{ label: "OK", onClick: () => {} }],
      }}
      onClose={close}
    />
  );
}
