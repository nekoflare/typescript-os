// What Display Properties has of the adapter and its monitor, and where the
// refresh rate is chosen, for a display whose driver knows its rates:
// Advanced Display Properties as in Windows 95 OSR2 and 98, where it's on
// the Adapter tab, and Windows 7's, where it's on the Monitor tab.
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { ratesOf, useDisplay } from "@/display";
import type { Mode } from "@/display";
import { monitorName } from "@/hw/display/edid";
import { Text, View } from "@/react-fb";
import type { IconName } from "@/fb";
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { Dialog, Group, PushButton, TabControl } from "../paint/widgets";
import { ComboBox, OriginContext } from "./controls";

/** A rate as Windows lists it. */
export const rateName = (hz: number, seven: boolean): string =>
  `${Math.round(hz)} ${seven ? "Hertz" : "Hz"}`;

const COLORS: Record<number, string> = {
  15: "High Color (15 bit)",
  16: "High Color (16 bit)",
  24: "True Color (24 bit)",
  32: "True Color (32 bit)",
};

export function AdvancedDisplay({
  area,
  mode,
  onOk,
  onClose,
}: {
  area: { w: number; h: number };
  /** The mode that's picked, not in effect until it's applied. */
  mode: Mode;
  onOk: (m: Mode) => void;
  onClose: () => void;
}) {
  const seven = useSeven();
  const { FONT } = useControlColors();
  const adapter = useDisplay((d) => d.adapter);
  const monitor = useDisplay((d) => d.monitor);
  const [tab, setTab] = useState(seven ? "Monitor" : "Adapter");
  const rates = ratesOf(adapter?.modes ?? [], mode);
  const [picked, setPicked] = useState(mode.rate);
  const origin = useRef({ x: 0, y: 0 });
  const at = Math.max(
    0,
    rates.findIndex((m) => m.rate === picked),
  );
  const ok = (): void => onOk(rates[at] ?? mode);

  const head = (icon: IconName, name: string, button: string) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      <View style={{ width: 32, height: 32, icon, flexShrink: 0 }} />
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: FONT }}>
          {name}
        </Text>
      </View>
      <PushButton label={button} disabled />
    </View>
  );
  const field = (k: string, v: string) => (
    <View style={{ flexDirection: "row", height: 16 }}>
      <View style={{ width: 90 }}>
        <Text style={{ fontSize: FONT }}>{k}</Text>
      </View>
      <Text numberOfLines={1} style={{ fontSize: FONT, flexShrink: 1 }}>
        {v}
      </Text>
    </View>
  );
  const box = (
    <ComboBox
      testID="display-rate"
      items={rates.map((m) => rateName(m.rate!, seven))}
      value={at}
      width={seven ? 200 : 150}
      disabled={rates.length < 2}
      onChange={(i) => setPicked(rates[i].rate)}
    />
  );
  const adapterName = adapter?.name ?? "Standard Display Adapter (VGA)";
  const about = (
    <Group
      label={seven ? "Adapter Information" : "Adapter / Driver information"}
    >
      {field("Manufacturer:", "TypeScriptOS")}
      {field("Current files:", adapter?.file ?? "fb.c")}
    </Group>
  );
  const page: ReactNode =
    tab === "Adapter" ? (
      <>
        {seven ? (
          <Group label="Adapter Type">
            {head("dev_display", adapterName, "Properties")}
          </Group>
        ) : (
          head("dev_display", adapterName, "C&hange...")
        )}
        {about}
        {seven ? null : <Group label="&Refresh rate">{box}</Group>}
      </>
    ) : (
      <>
        {seven ? (
          <Group label="Monitor Type">
            {head("dev_monitor", monitorName(monitor ?? null), "Properties")}
          </Group>
        ) : (
          head("dev_monitor", monitorName(monitor ?? null), "Ch&ange...")
        )}
        {seven ? (
          <Group label="Monitor Settings">
            <Text style={{ fontSize: FONT }}>Screen refresh rate:</Text>
            <View style={{ height: 6 }} />
            {box}
            <View style={{ height: 10 }} />
            <Text style={{ fontSize: FONT }}>
              Only modes that this monitor says it can display are listed.
            </Text>
          </Group>
        ) : null}
        {seven ? (
          <Text style={{ fontSize: FONT }}>
            {`Colors: ${COLORS[mode.bpp] ?? `${mode.bpp} bit`}`}
          </Text>
        ) : null}
      </>
    );
  return (
    <Dialog
      title={
        seven
          ? `${monitorName(monitor ?? null)} and ${adapterName} Properties`
          : "Advanced Display Properties"
      }
      area={area}
      width={seven ? 420 : 366}
      height={seven ? 400 : 330}
      onClose={onClose}
      onEnter={ok}
      testID="display-advanced"
      bodyStyle={{ padding: 0 }}
    >
      <OriginContext.Provider value={origin}>
        <View
          style={{ flexGrow: 1, padding: 7 }}
          // Lists are placed from this window's content, which this box is.
          onMouseDownCapture={(e) => {
            origin.current = { x: e.rect.x, y: e.rect.y };
          }}
        >
          <TabControl
            tabs={["Adapter", "Monitor"]}
            selected={tab}
            onSelect={setTab}
            testID="display-advanced-tabs"
          >
            <View style={{ flexGrow: 1, padding: 12, gap: 10 }}>{page}</View>
          </TabControl>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "end",
              gap: 6,
              paddingTop: 8,
              flexShrink: 0,
            }}
          >
            <PushButton
              label="OK"
              isDefault
              onClick={ok}
              testID="display-advanced-ok"
            />
            <PushButton
              label="Cancel"
              onClick={onClose}
              testID="display-advanced-cancel"
            />
          </View>
        </View>
      </OriginContext.Provider>
    </Dialog>
  );
}
