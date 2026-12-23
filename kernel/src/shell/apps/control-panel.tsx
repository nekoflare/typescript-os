// Settings in the aero look: Windows 7's Control Panel. Its home has the
// system's programs for settings, by category, as links; what has no program
// of its own (the clock, the keyboard layouts) is a page here.
import { useState } from "react";
import type { ReactNode } from "react";
import { wallClock } from "jsos:intrinsics";
import { Text, View } from "@/react-fb";
import { useSystem } from "@/store";
import { SEVEN_TEXT, VIEW_EDGE } from "@/shell/aero/controls";
import {
  PAGE_BAR_H,
  PageBar,
  PageCategory,
  PageStrip,
  PageText,
  PageTitle,
  openPage,
  usePages,
} from "@/shell/aero/controls-pages";
import { useGlassTop } from "@/shell/aero/windows";
import type { AppProps } from "@/shell/app-list";
import { APPEARANCE, USERS } from "@/shell/art";
import { formatTime } from "@/shell/clock";
import { log } from "@/shell/log";
import { ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { CheckBox, PushButton, Radio } from "./paint/widgets";

const PAGES = ["home", "clock", "keyboard"] as const;
type Page = (typeof PAGES)[number];
const NAMES: Record<Page, string> = {
  home: "Control Panel",
  clock: "Clock",
  keyboard: "Keyboards and Languages",
};

function Home({ go }: { go: (p: Page) => void }) {
  const wm = useWM();
  const app = (label: string, id: string, page?: string) => ({
    label,
    go: () => (page === undefined ? wm.open(id) : openPage(wm, id, page)),
    testID: `panel-${id}${page === undefined ? "" : `-${page}`}`,
  });
  const system = [
    app("View basic information about your computer", "devices"),
    app("Watch memory, the CPU and the renderer", "monitor"),
    app("See what is running", "taskmgr"),
  ];
  const network = [
    ...(__JSOS_ARCH__ === "web"
      ? [app("Connect to the Internet", "dialup")]
      : []),
    app("View network computers and their files", "network"),
  ];
  const hardware = [
    app("Device Manager", "devmgr"),
    app("Adjust system volume", "volume"),
    app("See what draws, and how fast", "gpuinfo"),
  ];
  const programs = [
    app("View the packages TypeScriptOS is made of", "packages"),
  ];
  const people = [app("Add or remove user accounts", "users")];
  const looks = [
    app("Change the theme", "display", "home"),
    app("Change desktop background", "display", "background"),
    app("Adjust screen resolution", "display", "resolution"),
    app("Preview fonts", "fonts"),
  ];
  const clock = [
    {
      label: "Set the time's format",
      go: () => go("clock"),
      testID: "panel-clock",
    },
    {
      label: "Change keyboard layouts",
      go: () => go("keyboard"),
      testID: "panel-keyboard",
    },
  ];
  return (
    <ScrollView testID="settings">
      <View
        style={{
          paddingLeft: 72,
          paddingTop: 21,
          paddingBottom: 20,
          gradient: [
            { at: 0, color: 0xedf3fa, alpha: 255 },
            { at: 0.14, color: 0xffffff, alpha: 255 },
            { at: 1, color: 0xffffff, alpha: 255 },
          ],
        }}
      >
        <PageTitle>Adjust your computer's settings</PageTitle>
        <View style={{ height: 27 }} />
        <View style={{ flexDirection: "row" }}>
          <View>
            <PageCategory
              icon="dev_computer"
              name="System"
              go={system[0].go}
              links={system}
            />
            <PageCategory
              icon="dialup"
              name="Network and Internet"
              go={network[0].go}
              links={network}
            />
            <PageCategory
              icon="dev_printer"
              name="Hardware and Sound"
              go={hardware[0].go}
              links={hardware}
            />
            <PageCategory
              icon="package"
              name="Programs"
              go={programs[0].go}
              links={programs}
            />
          </View>
          <View>
            <PageCategory
              icon={USERS}
              name="User Accounts"
              go={people[0].go}
              links={people}
            />
            <PageCategory
              icon={APPEARANCE}
              name="Appearance and Personalization"
              go={looks[0].go}
              links={looks}
            />
            <PageCategory
              icon="dev_keyboard"
              name="Clock, Language, and Region"
              go={clock[0].go}
              links={clock}
            />
          </View>
        </View>
      </View>
    </ScrollView>
  );
}

/** A page's text and controls, 109 pixels from the left as those without a pane are. */
function Sheet({ children }: { children: ReactNode }) {
  return (
    <View style={{ width: 566, marginLeft: 109, paddingTop: 19 }}>
      {children}
    </View>
  );
}

function Clock({ h24, set }: { h24: boolean; set: (h24: boolean) => void }) {
  const now = wallClock();
  return (
    <Sheet>
      <PageTitle>Choose how the time is shown</PageTitle>
      <View style={{ height: 6 }} />
      <PageText>The taskbar's clock, and times everywhere else.</PageText>
      <View style={{ height: 14 }} />
      {[false, true].map((on) => (
        <View key={`${on}`} style={{ height: 24, marginLeft: 20 }}>
          <Radio
            label={`${on ? "24-hour" : "12-hour"}: ${formatTime(now, false, on)}`}
            on={h24 === on}
            onPick={() => set(on)}
            testID={`clock-${on ? 24 : 12}`}
          />
        </View>
      ))}
    </Sheet>
  );
}

function Keyboards({
  chosen,
  set,
}: {
  chosen: string[];
  set: (ids: string[]) => void;
}) {
  const layouts = useSystem((s) => s.layouts);
  const keyboard = useSystem((s) => s.keyboard);
  // (One there has to be.)
  const toggle = (id: string): void => {
    if (!chosen.includes(id)) set([...chosen, id]);
    else if (chosen.length > 1) set(chosen.filter((k) => k !== id));
  };
  return (
    <View
      style={{
        flexGrow: 1,
        width: 566,
        marginLeft: 109,
        paddingTop: 19,
        paddingBottom: 19,
      }}
    >
      <PageTitle>Choose your keyboard layouts</PageTitle>
      <View style={{ height: 6 }} />
      <PageText>
        The Windows key and Space, or the taskbar, goes to the next of those
        chosen.
      </PageText>
      <View style={{ height: 14 }} />
      <View style={{ ...VIEW_EDGE, flexGrow: 1, flexShrink: 1 }}>
        <ScrollView testID="keyboards">
          <View style={{ paddingY: 8 }}>
            {layouts.map((l) => (
              <View
                key={l.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  height: 22,
                  paddingLeft: 12,
                }}
              >
                <View style={{ width: 300 }}>
                  <CheckBox
                    label={l.name}
                    on={chosen.includes(l.id)}
                    onToggle={() => toggle(l.id)}
                    testID={`keyboard-${l.id}`}
                  />
                </View>
                <View style={{ width: 60 }}>
                  <Text style={SEVEN_TEXT}>{l.short}</Text>
                </View>
                {l.id === keyboard ? (
                  <PageText gray>Typed with now</PageText>
                ) : null}
              </View>
            ))}
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

export function ControlPanel({ id, width }: AppProps) {
  useGlassTop(id, PAGE_BAR_H);
  const pages = usePages("settings", PAGES);
  const { page, go } = pages;
  const clock24 = useSystem((s) => s.clock24);
  const setClock24 = useSystem((s) => s.setClock24);
  const keyboards = useSystem((s) => s.keyboards);
  const keyboard = useSystem((s) => s.keyboard);
  const setKeyboards = useSystem((s) => s.setKeyboards);
  // What the page says, not in effect until it's saved (null: nothing yet).
  const [h24, setH24] = useState<boolean | null>(null);
  const [ids, setIds] = useState<string[] | null>(null);
  const leave = (): void => {
    setH24(null);
    setIds(null);
    go("home");
  };
  const save = (): void => {
    if (h24 !== null && h24 !== clock24) {
      log("settings", `clock ${h24 ? 24 : 12}h`);
      setClock24(h24);
    }
    if (ids !== null) {
      log("settings", `keyboards ${ids.join(" ")}`);
      setKeyboards(ids, ids.includes(keyboard) ? keyboard : ids[0]);
    }
    leave();
  };
  return (
    <View testID="control-panel" style={{ flexGrow: 1, ...SEVEN_TEXT }}>
      <PageBar
        width={width}
        icon="settings"
        crumbs={[
          { label: NAMES.home, go: () => go("home") },
          ...(page === "home"
            ? []
            : [{ label: NAMES[page], go: () => go(page) }]),
        ]}
        back={pages.back}
        forward={pages.forward}
        testID="panel"
      />
      <View style={{ flexGrow: 1, flexShrink: 1, backgroundColor: 0xffffff }}>
        {page === "home" ? (
          <Home go={go} />
        ) : page === "clock" ? (
          <Clock h24={h24 ?? clock24} set={setH24} />
        ) : (
          <Keyboards chosen={ids ?? keyboards} set={setIds} />
        )}
      </View>
      {page === "home" ? null : (
        <PageStrip to={675}>
          <PushButton
            label="Save changes"
            width={101}
            isDefault
            onClick={save}
            testID="panel-save"
          />
          <PushButton label="Cancel" onClick={leave} testID="panel-cancel" />
        </PageStrip>
      )}
    </View>
  );
}
