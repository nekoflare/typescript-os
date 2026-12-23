// System Properties in the aero look, as Windows 7 has it: the System page of
// the Control Panel, and the Device Manager in a window of its own, a console
// with a menu bar and a tool bar over the tree of devices. What the tree has,
// and what can be done with it, is ./devices.tsx's.
import { useState } from "react";
import type { ReactNode } from "react";
import { machineInfo } from "jsos:intrinsics";
import { useHostname } from "@/config";
import type { IconName } from "@/fb";
import { View } from "@/react-fb";
import { ARCH_NAME } from "@/archname";
import { SEVEN_TEXT, toolStyle } from "@/shell/aero/controls";
import {
  OurBadge,
  PAGE_BAR_H,
  PageBar,
  PageFact,
  PagePane,
  PageSection,
  PageText,
  PageTitle,
  StatusBar,
} from "@/shell/aero/controls-pages";
import { useGlassTop } from "@/shell/aero/windows";
import type { AppProps } from "@/shell/app-list";
import { formatDuration } from "@/shell/clock";
import { AppIcon, ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { TreeView, useDevices } from "./devices";
import type { Area } from "./devices";
import { canInstall } from "./have-disk";
import { MenuBar, MenuPopup } from "./paint/widgets";
import type { Menu } from "./paint/widgets";

/** 17179869184 -> "16.0 GB" */
const gigabytes = (n: number): string => `${(n / 2 ** 30).toFixed(2)} GB`;

export function System7({ id, width }: AppProps) {
  useGlassTop(id, PAGE_BAR_H);
  const wm = useWM();
  const name = useHostname((s) => s.name);
  const m = machineInfo();
  const panel = (): void => wm.open("settings");
  return (
    <View testID="system-page" style={{ flexGrow: 1, ...SEVEN_TEXT }}>
      <PageBar
        width={width}
        icon="dev_computer"
        crumbs={[
          { label: "Control Panel", go: panel },
          { label: "System", go: () => {} },
        ]}
        testID="system"
      />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexDirection: "row",
          backgroundColor: 0xffffff,
        }}
      >
        <PagePane
          home={{ label: "Control Panel Home", go: panel }}
          links={[
            {
              label: "Device Manager",
              go: () => wm.open("devmgr"),
              testID: "system-manager",
            },
          ]}
          also={[
            { label: "Personalization", go: () => wm.open("display") },
            { label: "System Monitor", go: () => wm.open("monitor") },
            { label: "Task Manager", go: () => wm.open("taskmgr") },
          ]}
        />
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
          <ScrollView testID="system-facts">
            <View
              style={{
                paddingLeft: 23,
                paddingRight: 12,
                paddingTop: 19,
                paddingBottom: 14,
              }}
            >
              <PageTitle>View basic information about your computer</PageTitle>
              <View style={{ height: 12 }} />
              <PageSection label="TypeScriptOS edition">
                <View style={{ flexDirection: "row", paddingTop: 8 }}>
                  <View
                    style={{
                      flexGrow: 1,
                      flexShrink: 1,
                      paddingLeft: 20,
                      gap: 7,
                    }}
                  >
                    <PageText>TypeScriptOS 0.1</PageText>
                    <PageText>
                      An operating system in TypeScript. Its desktop is React.
                    </PageText>
                  </View>
                  <View style={{ paddingRight: 14, paddingTop: 8 }}>
                    <OurBadge size={116} />
                  </View>
                </View>
              </PageSection>
              <View style={{ height: 26 }} />
              <PageSection label="System">
                <View style={{ paddingTop: 9 }}>
                  <PageFact label="Processor:">{m.cpu}</PageFact>
                  <PageFact label="Installed memory (RAM):">
                    {gigabytes(m.memory)}
                  </PageFact>
                  <PageFact label="System type:">
                    {__JSOS_ARCH__ === "web"
                      ? "In a web browser's engine"
                      : `64-bit Operating System, ${ARCH_NAME}`}
                  </PageFact>
                  <PageFact label="Running for:">
                    {formatDuration(performance.now())}
                  </PageFact>
                </View>
              </PageSection>
              <View style={{ height: 8 }} />
              <PageSection label="Computer name and workgroup settings">
                <View style={{ paddingTop: 9 }}>
                  <PageFact label="Computer name:" testID="system-name">
                    {name}
                  </PageFact>
                  <PageFact label="Workgroup:">WORKGROUP</PageFact>
                </View>
              </PageSection>
            </View>
          </ScrollView>
        </View>
      </View>
    </View>
  );
}

// ------------------------------------------------------------ the Device Manager

/** What Windows 7 calls the classes that Windows 95 has another name for. */
const CLASS_NAMES: Readonly<Record<string, string>> = {
  "class:cdrom": "DVD/CD-ROM drives",
  "class:floppy": "Floppy disk drives",
  "class:hdc": "IDE ATA/ATAPI controllers",
  "class:infrared": "Infrared devices",
  "class:keyboard": "Keyboards",
  "class:modem": "Modems",
  "class:monitor": "Monitors",
  "class:mouse": "Mice and other pointing devices",
  "class:pcmcia": "PCMCIA adapters",
  "class:printer": "Printers",
  "class:scsi": "Storage controllers",
  "class:sound": "Sound, video and game controllers",
  "class:usb": "Universal Serial Bus controllers",
};

function Tool({
  icon,
  onClick,
  disabled,
  testID,
}: {
  icon: IconName;
  onClick: () => void;
  disabled?: boolean;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 24,
        height: 22,
        alignItems: "center",
        justifyContent: "center",
        ...toolStyle(disabled || !hover ? "rest" : down ? "pressed" : "hover"),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => (setHover(false), setDown(false))}
      onMouseDown={(e) => {
        e.stopPropagation();
        setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      <AppIcon icon={icon} size={16} />
    </View>
  );
}

export function DeviceManager7({ id }: AppProps) {
  const wm = useWM();
  const [overlay, setOverlay] = useState<((area: Area) => ReactNode) | null>(
    null,
  );
  const d = useDevices((n) => setOverlay(() => n));
  const name = useHostname((s) => s.name);
  // The computer goes by its name there.
  const top = {
    ...d.tree.top,
    label: name.toUpperCase(),
    children: d.tree.top.children.map((c) => ({
      ...c,
      label: CLASS_NAMES[c.key] ?? c.label,
    })),
  };
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [help, setHelp] = useState<string | null>(null);
  const properties = {
    label: "P&roperties",
    help: "Opens the property sheet for the current selection.",
    disabled: d.sel.device === null,
    onClick: () => d.properties(d.sel),
    testID: "dm-menu-properties",
  };
  const menus: Menu[] = [
    {
      name: "&File",
      testID: "dm-menu-file",
      items: [{ label: "E&xit", onClick: () => wm.close(id) }],
    },
    {
      name: "&Action",
      testID: "dm-menu-action",
      items: [
        ...(d.isDevice
          ? [
              {
                label: "U&pdate Driver Software...",
                help: "Installs a driver for the selected device.",
                disabled: !canInstall,
                onClick: d.update,
                testID: "dm-menu-update",
              },
              {
                label: "&Uninstall",
                help: "Uninstalls the driver for the selected device.",
                onClick: d.remove,
                testID: "dm-menu-uninstall",
              },
              { label: "", separator: true },
            ]
          : []),
        {
          label: "Sc&an for hardware changes",
          help: "Scans for changed or new Plug and Play devices.",
          onClick: d.refresh,
          testID: "dm-menu-scan",
        },
        {
          label: "Add &hardware...",
          help: "Installs a driver from a disk.",
          disabled: !canInstall,
          onClick: d.add,
          testID: "dm-menu-add",
        },
        { label: "", separator: true },
        properties,
      ],
    },
    {
      name: "&View",
      testID: "dm-menu-view",
      items: [
        {
          label: "D&evices by type",
          help: "Displays devices by hardware type.",
          checked: d.view === "type",
          onClick: () => d.show("type"),
          testID: "dm-bytype",
        },
        {
          label: "De&vices by connection",
          help: "Displays devices by connection.",
          checked: d.view === "connection",
          onClick: () => d.show("connection"),
          testID: "dm-byconnection",
        },
        { label: "", separator: true },
        {
          label: "&Resources by type",
          help: "Displays resources by type.",
          onClick: d.resources,
          testID: "dm-menu-resources",
        },
      ],
    },
    {
      name: "&Help",
      testID: "dm-menu-help",
      items: [
        { label: "&About TypeScriptOS", onClick: () => wm.open("about") },
      ],
    },
  ];
  const open = menus.find((m) => m.name === menu);
  return (
    <View
      testID="device-manager"
      autoFocus
      style={{ flexGrow: 1, backgroundColor: 0xf0f0f0, ...SEVEN_TEXT }}
      onMouseDown={() => setMenu(null)}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || menu === null) return;
        e.stopPropagation();
        setMenu(null);
      }}
    >
      <MenuBar
        menus={menus}
        open={menu}
        setOpen={setMenu}
        onPlace={(n, x) => setMenuX((p) => (p[n] === x ? p : { ...p, [n]: x }))}
      />
      <View
        style={{
          height: 28,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 4,
          gap: 1,
        }}
      >
        <Tool
          icon="text_file"
          onClick={() => d.properties(d.sel)}
          disabled={d.sel.device === null}
          testID="dm-properties-button"
        />
        <Tool
          icon="aero_help"
          onClick={() => wm.open("about")}
          testID="dm-help"
        />
        <View
          style={{
            width: 1,
            height: 18,
            marginX: 4,
            backgroundColor: 0xc8c8c8,
          }}
        />
        <Tool icon="aero_refresh" onClick={d.refresh} testID="dm-refresh" />
        {d.isDevice ? (
          <Tool icon="aero_cross" onClick={d.remove} testID="dm-remove" />
        ) : null}
      </View>
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          borderWidth: 1,
          borderColor: 0x828790,
        }}
      >
        <TreeView testID="devices" {...d.tree} top={top} />
      </View>
      <StatusBar parts={[{ text: help ?? "" }]} />
      {open === undefined ? null : (
        <MenuPopup
          menu={open}
          x={menuX[open.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={setHelp}
        />
      )}
      {overlay === null ? null : overlay(wm.state().area)}
    </View>
  );
}
