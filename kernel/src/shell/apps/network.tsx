// Network Neighborhood: the computers on the LAN (those that announce themselves, as
// Windows 95's did), and a computer's shares; opening a share mounts it on
// /net/COMPUTER/SHARE and shows it in Files. A computer that doesn't announce itself is
// reached by typing its name (\\NAME) or address. In the aero look it's a folder of
// Windows 7's Explorer: the address on the glass, tiles, and details at the bottom.
import { aeroName } from "@/shell/aero/controls-names";
import { rowStyle, useControlColors, useSeven } from "@/shell/aero/controls";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "@/react-fb";
import { lookForComputers, mountShare, sharesOf, useShares } from "@/shares";
import type { Share } from "@/shares";
import type { AppProps } from "@/shell/app-list";
import { FOLDER } from "@/shell/art";
import type { Art } from "@/shell/art";
import { FormView, TextInput, useForm } from "@/shell/form";
import { AppIcon, ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import {
  FACE,
  FONT,
  MessageBox,
  NAVY,
  PushButton,
  WHITE,
} from "./paint/widgets";
import type { MessageSpec } from "./paint/widgets";
import type { IconName } from "@/fb";
import { PAGE_BAR_H, PageBar, PageTile } from "@/shell/aero/controls-pages";
import { CommandBar, DetailsPane } from "@/shell/aero/controls-explorer";
import { useGlassTop } from "@/shell/aero/windows";

const TOOL_H = 30;
const ADDRESS_H = 26;
const STATUS_H = 22;
const ICON_W = 78;
const ICON_H = 74;

const LOOKING =
  "Looking for computers on the network: those that share files show up here within a minute or so. Type \\\\NAME or an address above to reach one that doesn't.";

type Item = {
  key: string;
  title: string;
  comment: string;
  icon: IconName | Art;
  open: () => void;
};

export function NetworkNeighborhood({ id, width, height }: AppProps) {
  const { FACE, FAMILY, FONT, WHITE, SUNKEN, NAVY, STATUS } =
    useControlColors();
  const seven = useSeven();
  /** What the list of all computers is called. */
  const all = seven
    ? aeroName("network", "Network Neighborhood")
    : "Network Neighborhood";
  const wm = useWM();
  const computers = useShares((s) => s.computers);
  /** The computer whose shares are shown (null: the network's computers). */
  const [computer, setComputer] = useState<string | null>(null);
  const [shares, setShares] = useState<Share[]>([]);
  const [busy, setBusy] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const form = useForm(["none", "address"], "none");
  const [address, setAddress] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    lookForComputers();
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    wm.setTitle(id, computer === null ? all : computer);
    setAddress(computer === null ? all : `\\\\${computer}`);
    setSel(null);
  }, [computer, all]);

  const say = (title: string, text: string): void => {
    if (alive.current)
      setMessage({
        title,
        text,
        icon: "error",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
  };
  const openComputer = (name: string): void => {
    setBusy(`Looking at \\\\${name}...`);
    sharesOf(name)
      .then((s) => {
        if (!alive.current) return;
        setShares(s);
        setComputer(name.toUpperCase());
      })
      .catch((e: unknown) =>
        say(
          `\\\\${name}`,
          `\\\\${name} is not accessible.\n\n${e instanceof Error ? e.message : String(e)}`,
        ),
      )
      .finally(() => alive.current && setBusy(""));
  };
  const openShare = (c: string, s: string): void => {
    setBusy(`Opening \\\\${c}\\${s}...`);
    mountShare(c, s)
      .then((place) => wm.open("files", place))
      .catch((e: unknown) =>
        say(
          `\\\\${c}\\${s}`,
          `\\\\${c}\\${s} is not accessible.\n\n${e instanceof Error ? e.message : String(e)}`,
        ),
      )
      .finally(() => alive.current && setBusy(""));
  };
  const refresh = (): void => {
    if (computer === null) lookForComputers();
    else openComputer(computer);
  };
  const go = (address: string): void => {
    form.setFocus("none");
    const parts = address
      .replace(/^[\\/]+/, "")
      .split(/[\\/]+/)
      .filter((p) => p !== "");
    if (parts.length === 0 || address === all) return setComputer(null);
    if (parts.length === 1) return openComputer(parts[0]);
    openShare(parts[0], parts[1]);
  };

  const items: Item[] =
    computer === null
      ? computers.map((c) => ({
          key: c.name,
          title: c.name,
          comment: c.comment,
          icon: "dev_computer" as IconName,
          open: () => openComputer(c.name),
        }))
      : shares.map((s) => ({
          key: s.name,
          title: s.name,
          comment: s.comment,
          icon: FOLDER,
          open: () => openShare(computer, s.name),
        }));
  const paneH = Math.max(40, height - TOOL_H - ADDRESS_H - STATUS_H);
  const perLine = Math.max(1, Math.floor((width - 8) / ICON_W));
  const chosen = items.find((i) => i.key === sel);
  useGlassTop(id, PAGE_BAR_H);
  if (seven) {
    const here = computer === null ? [] : [computer];
    return (
      <View style={{ width, height, fontFamily: FAMILY, fontSize: FONT }}>
        <PageBar
          width={width}
          icon="dev_network"
          crumbs={[
            { label: all, go: () => setComputer(null) },
            ...here.map((label) => ({ label, go: refresh })),
          ]}
          back={computer === null ? null : () => setComputer(null)}
          address={{ text: address, go }}
          refresh={refresh}
          testID="network"
        />
        <CommandBar
          commands={[
            ...(chosen === undefined
              ? []
              : [
                  {
                    label: "Open",
                    onClick: chosen.open,
                    testID: "network-open",
                  },
                ]),
            ...(__JSOS_ARCH__ === "web"
              ? [
                  {
                    label: "Network Connections",
                    onClick: () => wm.open("dialup"),
                    testID: "network-connections",
                  },
                ]
              : []),
          ]}
          right={[]}
        />
        <View
          testID="network-pane"
          style={{
            flexGrow: 1,
            flexShrink: 1,
            backgroundColor: 0xffffff,
          }}
          onMouseDown={() => setSel(null)}
        >
          <ScrollView>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 4,
                padding: 7,
                paddingLeft: 14,
              }}
            >
              {items.map((it) => (
                <PageTile
                  key={it.key}
                  icon={it.icon}
                  name={it.title}
                  facts={it.comment === "" ? [] : [it.comment]}
                  on={it.key === sel}
                  onPick={() => setSel(it.key)}
                  onOpen={it.open}
                  testID={`network-item-${it.key}`}
                />
              ))}
              {items.length === 0 && busy === "" ? (
                <View style={{ width: width - 60, paddingTop: 8 }}>
                  <Text style={{ fontSize: FONT, color: 0x6d6d6d }}>
                    {computer === null
                      ? LOOKING
                      : `\\\\${computer} shares nothing.`}
                  </Text>
                </View>
              ) : null}
            </View>
          </ScrollView>
        </View>
        <DetailsPane
          icon={chosen?.icon ?? "dev_network"}
          title={
            busy !== ""
              ? busy
              : (chosen?.title ??
                `${items.length} item${items.length === 1 ? "" : "s"}`)
          }
          kind={
            chosen === undefined
              ? ""
              : computer === null
                ? "Computer"
                : "Shared folder"
          }
          facts={
            chosen !== undefined && chosen.comment !== ""
              ? [["Comments:", chosen.comment]]
              : []
          }
          testID="network-status"
        />
        {message !== null ? (
          <MessageBox
            spec={message}
            area={{ w: width, h: height }}
            onClose={() => setMessage(null)}
          />
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ width, height, backgroundColor: FACE, fontFamily: FAMILY }}>
      <View
        style={{
          height: TOOL_H,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingX: 4,
          flexShrink: 0,
        }}
      >
        <PushButton
          label="Up"
          onClick={() => setComputer(null)}
          disabled={computer === null}
          width={60}
          testID="network-up"
        />
        <PushButton
          label="Refresh"
          onClick={refresh}
          width={70}
          testID="network-refresh"
        />
      </View>
      <View style={{ height: ADDRESS_H, paddingX: 6, flexShrink: 0 }}>
        <FormView
          form={form}
          onEnter={() => go(address)}
          onEscape={() => form.setFocus("none")}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Text style={{ fontSize: FONT }}>Address</Text>
          <TextInput
            form={form}
            name="address"
            value={address}
            onChange={setAddress}
            width={Math.max(60, width - 58)}
            testID="network-address"
          />
        </FormView>
      </View>
      <View
        testID="network-pane"
        style={{
          width,
          height: paneH,
          backgroundColor: WHITE,
          ...SUNKEN,
        }}
        onMouseDown={() => setSel(null)}
      >
        {items.map((it, i) => {
          const on = it.key === sel;
          return (
            <View
              key={it.key}
              testID={`network-item-${it.key}`}
              style={{
                position: "absolute",
                left: 4 + (i % perLine) * ICON_W,
                top: 4 + Math.floor(i / perLine) * ICON_H,
                width: ICON_W,
                height: ICON_H,
                alignItems: "center",
                gap: 3,
                ...(seven ? { ...rowStyle({ on }), paddingTop: 3 } : {}),
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                setSel(it.key);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                it.open();
              }}
            >
              <AppIcon icon={it.icon} size={32} select={on ? 1 : undefined} />
              <View
                style={{
                  backgroundColor: seven ? undefined : on ? NAVY : WHITE,
                  paddingX: 2,
                  maxWidth: ICON_W - 4,
                }}
              >
                <Text
                  numberOfLines={2}
                  style={{ fontSize: FONT, color: on && !seven ? WHITE : 0 }}
                >
                  {it.title}
                </Text>
              </View>
            </View>
          );
        })}
        {items.length === 0 && busy === "" ? (
          <View style={{ position: "absolute", left: 14, top: 14, right: 14 }}>
            <Text style={{ fontSize: FONT, color: 0x808080 }}>
              {computer === null ? LOOKING : `\\\\${computer} shares nothing.`}
            </Text>
          </View>
        ) : null}
      </View>
      <View
        style={{
          height: STATUS_H,
          flexDirection: "row",
          alignItems: "center",
          paddingX: 2,
          flexShrink: 0,
        }}
      >
        <View
          style={{
            height: 18,
            flexGrow: 1,
            flexShrink: 1,
            ...STATUS,
            paddingX: 5,
            justifyContent: "center",
          }}
        >
          <Text
            testID="network-status"
            numberOfLines={1}
            style={{ fontSize: FONT }}
          >
            {busy !== ""
              ? busy
              : chosen !== undefined && chosen.comment !== ""
                ? chosen.comment
                : `${items.length} object(s)`}
          </Text>
        </View>
      </View>
      {message !== null ? (
        <MessageBox
          spec={message}
          area={{ w: width, h: height }}
          onClose={() => setMessage(null)}
        />
      ) : null}
    </View>
  );
}
