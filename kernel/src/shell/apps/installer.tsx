// Install TypeScriptOS: a wizard, as Windows 95's are, that puts the system on a disk
// or a partition of this computer's (installer/install.ts does it), as root. In the
// aero look the same pages are in a wizard as Windows 7's are.
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { WizardPage } from "@/shell/aero/controls-pages";
import { useTitleBar } from "@/shell/aero/windows";
import { WIZARD_BAR_H, WizardBar } from "@/shell/aero/wizard";
import { useEffect, useRef, useState } from "react";
import { useAccounts } from "@/accounts";
import { formatSize } from "@/block/disk";
import { Files, FsError } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import {
  InstallError,
  REPOSITORY,
  choices,
  firmware,
  install,
} from "@/installer/install";
import type { Choice } from "@/installer/install";
import { Text, View } from "@/react-fb";
import { currentUser } from "@/session";
import type { AppProps } from "@/shell/app-list";
import { FormView, ListBox, TextInput, useForm } from "@/shell/form";
import { AppIcon } from "@/shell/ui";
import { Unlock } from "@/shell/unlock";
import { log as logLine } from "@/shell/log";
import { useWM } from "@/shell/wm";
import {
  BLACK,
  Etched,
  FACE,
  FONT,
  MessageBox,
  PushButton,
} from "./paint/widgets";
import type { MessageSpec } from "./paint/widgets";

type Page =
  "welcome" | "where" | "who" | "ready" | "working" | "done" | "failed";

const PAD = 12;
/** What each page is for, as Windows 7's wizards say over it. */
const HEADINGS: Record<Page, string> = {
  welcome: "Install TypeScriptOS on this computer",
  where: "Where should TypeScriptOS go?",
  who: "Name the computer and protect its accounts",
  ready: "Ready to install",
  working: "Installing TypeScriptOS",
  done: "TypeScriptOS is installed",
  failed: "TypeScriptOS couldn't be installed",
};
/** Lines of the programs' output kept to show. */
const LOG_LINES = 200;
const NAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function Installer({ id, width, height }: AppProps) {
  const { FONT, SUNKEN, BLACK, FACE, FAMILY } = useControlColors();
  const seven = useSeven();
  const wm = useWM();
  const locked =
    useAccounts((s) => s.users.find((u) => u.uid === 0)?.password ?? "none") !==
    "none";
  const [unlocked, setUnlocked] = useState(
    () => !locked || currentUser()?.uid === 0,
  );
  useTitleBar(id, { glassTop: unlocked ? WIZARD_BAR_H : 0, closeOnly: true });
  const fw = firmware();
  const [page, setPage] = useState<Page>("welcome");
  const [packages, setPackages] = useState<boolean | null>(null);
  const [list, setList] = useState<Choice[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [hostname, setHostname] = useState("tsos");
  const [rootPassword, setRootPassword] = useState("");
  const [rootAgain, setRootAgain] = useState("");
  const [userPassword, setUserPassword] = useState("");
  const [userAgain, setUserAgain] = useState("");
  const [step, setStep] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const partial = useRef("");
  /** The last of what the programs printed, for the log if it fails. */
  const last = useRef<string[]>([]);
  const order =
    page === "where"
      ? ["where"]
      : page === "who"
        ? ["hostname", "root", "root-again", "user", "user-again"]
        : ["none"];
  const form = useForm(order);
  useEffect(() => form.setFocus(order[0]), [page]);

  useEffect(() => {
    const files = new Files(ROOT);
    void files.find(REPOSITORY).then((s) => setPackages(s !== null));
    void files.readText("/etc/hostname").then(
      (t) => setHostname(t.trim() || "tsos"),
      (e: unknown) => {
        if (!(e instanceof FsError)) throw e;
      },
    );
  }, []);
  const refresh = (): void => void choices(fw).then(setList);
  useEffect(() => {
    if (page === "where") refresh();
  }, [page]);

  const choice = list.find((c) => c.name === chosen) ?? null;
  const area = { w: width, h: height };
  const close = (): void => wm.close(id);

  if (!unlocked)
    return (
      <Unlock
        text="Installing TypeScriptOS is the administrator's to do. Type the administrator's password:"
        onUnlock={() => setUnlocked(true)}
        onCancel={close}
      />
    );

  const output = (text: string): void => {
    const lines = (partial.current + text).split("\n");
    partial.current = lines.pop()!;
    if (lines.length === 0) return;
    last.current = [...last.current, ...lines].slice(-20);
    setLog((l) => [...l, ...lines].slice(-LOG_LINES));
  };
  const start = (): void => {
    if (choice === null) return;
    setPage("working");
    setLog([]);
    logLine("installer", `on ${choice.name}, for ${fw}`);
    const step = (s: string): void => {
      logLine("installer", s);
      setStep(s);
      output(`== ${s}\n`);
    };
    install(
      { choice, firmware: fw, hostname, rootPassword, userPassword },
      { step, output },
    ).then(
      () => setPage("done"),
      (e: unknown) => {
        const why =
          e instanceof InstallError ||
          e instanceof FsError ||
          e instanceof Error
            ? e.message
            : String(e);
        for (const l of last.current) logLine("installer", `| ${l}`);
        logLine("installer", `failed: ${why}`);
        setError(why);
        setPage("failed");
      },
    );
  };

  const whoProblem = !NAME.test(hostname)
    ? "The computer's name is letters, digits and hyphens (not first or last), 63 at most."
    : rootPassword !== rootAgain
      ? "The administrator's passwords aren't the same."
      : userPassword !== userAgain
        ? "user's passwords aren't the same."
        : null;
  const next = (): void => {
    if (page === "welcome") setPage("where");
    else if (page === "where") setPage("who");
    else if (page === "who") setPage("ready");
    else if (page === "ready")
      setMessage({
        title: "Install TypeScriptOS",
        text: choice?.whole
          ? `Everything on ${choice.name} will be lost. Install TypeScriptOS on it?`
          : `Everything on ${choice?.name} will be lost. Install TypeScriptOS on it?`,
        icon: "warning",
        buttons: [
          { label: "&Yes", onClick: start },
          { label: "&No", onClick: () => {} },
        ],
      });
  };
  const back = (): void =>
    setPage(page === "where" ? "welcome" : page === "who" ? "where" : "who");
  const canNext =
    page === "welcome"
      ? packages === true
      : page === "where"
        ? choice !== null && choice.why === null
        : page === "who"
          ? whoProblem === null
          : page === "ready";
  const scheme = fw === "uefi" ? "a GPT" : "an MBR";
  const text = (s: string, testID?: string) => (
    <Text testID={testID} style={{ fontSize: FONT }}>
      {s}
    </Text>
  );

  let body;
  if (page === "welcome")
    body = (
      <View style={{ gap: 10 }}>
        {text(
          "This puts TypeScriptOS on a disk of this computer's, or on a partition of one, with the programs this system has.",
        )}
        {text(
          `This computer started this system by ${fw === "uefi" ? "UEFI" : "BIOS"}, and the new one will start the same way: a whole disk gets ${scheme}, a boot partition with Limine and the kernel (/boot) and the root.`,
        )}
        {packages === false
          ? text(
              `This system has no packages to install (${REPOSITORY} isn't there): its image was made without them.`,
              "installer-nopackages",
            )
          : null}
        {text("Choose Next to go on.")}
      </View>
    );
  else if (page === "where") {
    const listW = width - (seven ? 70 : 2 * PAD + 70);
    body = (
      <View style={{ gap: 8 }}>
        {text(
          seven
            ? "What's there now will be erased."
            : "Where should TypeScriptOS go? What's there now will be erased.",
        )}
        <ListBox
          form={form}
          name="where"
          testID="installer-where"
          headers={["Where", "Size", "What"]}
          widths={[
            Math.floor(listW * 0.28),
            Math.floor(listW * 0.22),
            Math.floor(listW * 0.5),
          ]}
          rows={7}
          items={list.map((c) => ({
            id: c.name,
            icon: c.whole ? "dev_disk" : "dev_hdc",
            cells: [
              c.whole ? `${c.name} (whole disk)` : `  ${c.name}`,
              formatSize(c.size),
              c.what,
            ],
            dim: c.why !== null,
          }))}
          selected={chosen}
          onSelect={setChosen}
          onOpen={(n) => (
            setChosen(n),
            list.find((c) => c.name === n)?.why === null && setPage("who")
          )}
        />
        <View style={{ flexDirection: "row", gap: 8, alignItems: "start" }}>
          <View style={{ flexGrow: 1, flexShrink: 1, height: 34 }}>
            {text(
              choice === null
                ? "Choose a disk, or a partition."
                : (choice.why ??
                    (choice.whole
                      ? `All of ${choice.name} is erased: ${scheme}, a boot partition of 256 MiB and the root (ext2).`
                      : `${choice.name} is erased for the root (ext2); Limine and the kernel go on ${choice.boot}, which is kept.`)),
              "installer-why",
            )}
          </View>
          <PushButton
            label="&Refresh"
            onClick={refresh}
            testID="installer-refresh"
          />
        </View>
      </View>
    );
  } else if (page === "who") {
    const row = (
      label: string,
      field: string,
      value: string,
      set: (s: string) => void,
      password: boolean,
    ) => (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 190 }}>{text(label)}</View>
        <TextInput
          form={form}
          name={field}
          testID={`installer-${field}`}
          value={value}
          onChange={set}
          width={200}
          password={password}
        />
      </View>
    );
    body = (
      <View style={{ gap: 6 }}>
        {text(
          "The computer's name, and the passwords of its accounts, root and user (none, if left empty):",
        )}
        {row("Computer name:", "hostname", hostname, setHostname, false)}
        {row(
          "The administrator's (root's):",
          "root",
          rootPassword,
          setRootPassword,
          true,
        )}
        {row("Again:", "root-again", rootAgain, setRootAgain, true)}
        {row("user's:", "user", userPassword, setUserPassword, true)}
        {row("Again:", "user-again", userAgain, setUserAgain, true)}
        <View style={{ height: 30 }}>
          {whoProblem === null ? null : (
            <Text style={{ fontSize: FONT, color: 0x800000 }}>
              {whoProblem}
            </Text>
          )}
        </View>
      </View>
    );
  } else if (page === "ready")
    body = (
      <View style={{ gap: 10 }}>
        {text("TypeScriptOS is ready to be installed:")}
        {text(
          choice?.whole
            ? `On ${choice.name} (${choice.what}, ${formatSize(choice.size)}), erased: ${scheme}, a boot partition of 256 MiB and the root.`
            : `On ${choice?.name}, erased for the root; Limine and the kernel on ${choice?.boot}.`,
        )}
        {text(
          `Limine for ${fw === "uefi" ? "UEFI" : "BIOS"}; the computer's name is ${hostname}; root ${rootPassword === "" ? "has no password" : "has a password"}, user ${userPassword === "" ? "has none" : "has one"}.`,
        )}
        {text("Choose Install to begin.")}
      </View>
    );
  else
    body = (
      <View style={{ gap: 8, flexGrow: 1 }}>
        {text(
          page === "working"
            ? step
            : page === "done"
              ? `TypeScriptOS is installed on ${choice?.name}. Start the computer from that disk (take this system's away first, if it starts first).`
              : `TypeScriptOS couldn't be installed: ${error}`,
          "installer-status",
        )}
        <View
          style={{
            flexGrow: 1,
            flexBasis: 0,
            backgroundColor: 0xffffff,
            ...SUNKEN,
            padding: 3,
            overflow: "hidden",
            justifyContent: "end",
          }}
        >
          {log
            .slice(
              -Math.max(1, Math.floor((height - (seven ? 215 : 140)) / 13)),
            )
            .map((l, i) => (
              <Text
                key={i}
                numberOfLines={1}
                style={{ fontFamily: "monospace", fontSize: 11, color: BLACK }}
              >
                {l}
              </Text>
            ))}
        </View>
      </View>
    );

  const working = page === "working";
  const finished = page === "done" || page === "failed";
  const question =
    message !== null ? (
      <MessageBox spec={message} area={area} onClose={() => setMessage(null)} />
    ) : null;
  if (seven)
    return (
      <View testID="installer" style={{ flexGrow: 1 }}>
        <WizardBar
          icon="dev_disk"
          title="Install TypeScriptOS"
          back={working || finished || page === "welcome" ? null : back}
          testID="installer-back"
        />
        <FormView
          form={form}
          onEnter={canNext && !working && !finished ? next : undefined}
          onEscape={working ? undefined : close}
        >
          <WizardPage
            title={HEADINGS[page]}
            buttons={
              finished ? (
                <PushButton
                  label="Close"
                  isDefault
                  onClick={close}
                  testID="installer-close"
                />
              ) : (
                <>
                  <PushButton
                    label={page === "ready" ? "&Install" : "&Next"}
                    isDefault
                    disabled={working || !canNext}
                    onClick={next}
                    testID="installer-next"
                  />
                  <PushButton
                    label="Cancel"
                    disabled={working}
                    onClick={close}
                    testID="installer-cancel"
                  />
                </>
              )
            }
          >
            {body}
          </WizardPage>
        </FormView>
        {question}
      </View>
    );
  return (
    <View
      testID="installer"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
      }}
    >
      <FormView
        form={form}
        onEnter={canNext && !working && !finished ? next : undefined}
        onEscape={working ? undefined : close}
        style={{ flexGrow: 1, padding: PAD, flexDirection: "row", gap: PAD }}
      >
        <AppIcon icon="dev_disk" size={32} />
        <View style={{ flexGrow: 1, flexShrink: 1 }}>{body}</View>
      </FormView>
      <Etched />
      <View
        style={{
          flexDirection: "row",
          justifyContent: "end",
          gap: 6,
          padding: PAD,
          flexShrink: 0,
        }}
      >
        {finished ? (
          <PushButton
            label="Close"
            isDefault
            onClick={close}
            testID="installer-close"
          />
        ) : (
          <>
            <PushButton
              label="< &Back"
              disabled={working || page === "welcome"}
              onClick={back}
              testID="installer-back"
            />
            <PushButton
              label={page === "ready" ? "&Install" : "&Next >"}
              isDefault
              disabled={working || !canNext}
              onClick={next}
              testID="installer-next"
            />
            <PushButton
              label="Cancel"
              disabled={working}
              onClick={close}
              testID="installer-cancel"
            />
          </>
        )}
      </View>
      {question}
    </View>
  );
}
