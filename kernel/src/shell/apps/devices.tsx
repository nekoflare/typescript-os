// The hardware as the TypeScript drivers see it: the device tree (hw/
// device.ts: what ACPI, PCI and a device tree describe, and
// the drivers bound), PCI functions (from ECAM), interrupt controllers and
// ACPI tables. Everything here was found by
// TypeScript reading tables and configuration space.
import { useEffect, useState } from "react";
import { Text, View } from "../../react-fb";
import { interruptStats, interruptsRunning, unexpectedInterrupts } from "../../hw/irq";
import { acpi } from "../../hw/acpi";
import { eachDevice } from "../../hw/device";
import type { Device as HwDevice } from "../../hw/device";
import { describeResource } from "../../hw/resource";
import type { Acpi } from "../../hw/acpi";
import { hex } from "../../hw/io";
import { address, className, describeBars, deviceName, pciDevices, vendorName } from "../../hw/pci";
import type { PciFunction } from "../../hw/pci";
import type { AppProps } from "../apps";
import { mix, useClassic, useTheme, useColors } from "../theme";
import { FILL, Row, ScrollView, cardStyle } from "../ui";

const PINS = ["", "INTA#", "INTB#", "INTC#", "INTD#"];
const hex4 = (v: number) => hex(v, 4).slice(2);
/** Numbers: monospace in the modern look; the classic look's pixel font (inherited) in the classic one. */
const useMono = () => (useClassic() ? {} : { fontFamily: "monospace" as const });

function Chip({ text, color }: { text: string; color: number }) {
  const C = useColors();
  return (
    <View style={{ backgroundColor: mix(color, C.base, 0.75), borderRadius: 4, paddingX: 6 }}>
      <Text style={{ fontSize: 11, color }}>{text}</Text>
    </View>
  );
}

function Device({ f }: { f: PciFunction }) {
  const C = useColors();
  const mono = useMono();
  const { theme } = useTheme();
  return (
    <View testID={`pci-${address(f)}`} style={{ ...cardStyle(C, useClassic()), padding: 10, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ ...mono, fontSize: 13, color: theme.accent }}>{address(f).slice(5)}</Text>
        <Text style={{ fontWeight: "bold", ...FILL }}>{className(f)}</Text>
        <Text style={{ ...mono, fontSize: 12, color: C.subtext }}>
          {hex4(f.vendorId)}:{hex4(f.deviceId)}
        </Text>
      </View>
      <Text style={{ fontSize: 14 }}>
        {vendorName(f.vendorId)} {deviceName(f)}
      </Text>
      {f.bars.length ? <Text style={{ fontSize: 13, color: C.subtext, ...mono }}>{describeBars(f)}</Text> : null}
      {f.capabilities.length || f.interruptPin ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, rowGap: 3 }}>
          {f.interruptPin ? <Chip text={PINS[f.interruptPin] ?? "INT?"} color={C.peach} /> : null}
          {f.capabilities.map((c) => (
            <Chip key={c.offset} text={c.name} color={c.id === 0x05 || c.id === 0x11 ? C.green : C.blue} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** A device in the tree: indented by depth, its driver (or that it has none), its resources. */
function TreeDevice({ d, depth }: { d: HwDevice; depth: number }) {
  const C = useColors();
  const mono = useMono();
  const { theme } = useTheme();
  const status = d.instance && d.instance.status ? d.instance.status() : "";
  const resources = d.resources.map(describeResource).join(", ");
  return (
    <View testID={`dev-${d.path()}`} style={{ marginLeft: (depth - 1) * 16, gap: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ ...mono, fontSize: 13, color: theme.accent }}>{d.name}</Text>
        <Text style={{ fontSize: 14, ...FILL }}>{d.description}</Text>
        {d.ids.length ? <Text style={{ ...mono, fontSize: 12, color: C.subtext }}>{d.ids[0]}</Text> : null}
        {d.driver !== null ? <Chip text={d.driver.name} color={C.green} /> : null}
      </View>
      {status ? <Text style={{ fontSize: 12, color: C.subtext }}>{status}</Text> : null}
      {d.problem !== null ? <Text style={{ fontSize: 12, color: C.red }}>{d.problem}</Text> : null}
      {resources ? <Text style={{ ...mono, fontSize: 12, color: C.subtext }}>{resources}</Text> : null}
    </View>
  );
}

function DeviceTree() {
  const rows: { d: HwDevice; depth: number }[] = [];
  eachDevice((d, depth) => {
    if (depth > 0) rows.push({ d, depth });
  });
  return (
    <View style={{ gap: 4 }}>
      {rows.map((r) => (
        <TreeDevice key={r.d.path()} d={r.d} depth={r.depth} />
      ))}
    </View>
  );
}

/** Every vector with a handler and how often it ran, refreshed every second. */
function Interrupts() {
  const C = useColors();
  const mono = useMono();
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (!interruptsRunning()) return <Text style={{ color: C.subtext }}>Not running (no APIC)</Text>;
  const stats = interruptStats();
  return (
    <View style={{ gap: 2 }}>
      {stats.map((s) => (
        <View key={s.vector} testID={`irq-${s.name}`} style={{ flexDirection: "row", gap: 12 }}>
          <View style={{ width: 44 }}>
            <Text style={{ ...mono, fontSize: 13, color: C.subtext }}>{hex(s.vector, 2)}</Text>
          </View>
          <View style={{ width: 96 }}>
            <Text style={{ fontWeight: "bold", fontSize: 14 }}>{s.name}</Text>
          </View>
          <View style={FILL}>
            <Text style={{ color: C.subtext, fontSize: 14 }}>{s.source}</Text>
          </View>
          <View style={{ width: 80, alignItems: "end" }}>
            <Text style={{ ...mono, fontSize: 13 }}>{String(s.count)}</Text>
          </View>
        </View>
      ))}
      {unexpectedInterrupts() ? <Text style={{ color: C.red, fontSize: 13 }}>{`${unexpectedInterrupts()} on vectors nobody handles`}</Text> : null}
    </View>
  );
}

function Controllers({ a }: { a: Acpi }) {
  const C = useColors();
  const m = a.madt;
  if (!m) return <Text style={{ color: C.subtext }}>No MADT</Text>;
  const cpus = m.cpus.filter((c) => c.enabled);
  return (
    <View style={{ gap: 2 }}>
      <Row label="Local APIC">{`${hex(m.lapicAddress)}, ${cpus.length} CPU${cpus.length === 1 ? "" : "s"}`}</Row>
      {m.ioApics.map((io) => (
        <Row key={io.id} label={`IOAPIC ${io.id}`}>{`${hex(io.address)}, GSIs from ${io.gsiBase}`}</Row>
      ))}
      {m.overrides.map((o) => (
        <Row key={o.source} label={`ISA IRQ ${o.source}`}>{`GSI ${o.gsi}, active ${o.polarity}, ${o.trigger}`}</Row>
      ))}
      <Row label="8259 PICs">{m.pcatCompat ? "present" : "none"}</Row>
    </View>
  );
}

export function Devices(_props: AppProps) {
  const C = useColors();
  const classic = useClassic();
  const { theme } = useTheme();
  const a = acpi();
  const devs = pciDevices();
  return (
    <View style={{ flexGrow: 1, padding: classic ? 0 : 8 }}>
      <ScrollView testID="devices">
        <View style={{ padding: 6, gap: 8 }}>
          <View style={{ backgroundColor: mix(theme.accent, C.base, 0.85), borderRadius: 8, padding: 10, gap: 2 }}>
            <Text style={{ fontSize: 20, fontWeight: "bold" }}>
              {devs.length} PCI functions
            </Text>
            <Text style={{ color: C.subtext, fontSize: 14 }}>
              Found by TypeScript: ACPI tables from the RSDP, then every bus through PCI Express configuration space
              {a && a.ecam.length ? ` at ${hex(a.ecam[0].base)}` : ""}.
            </Text>
          </View>
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Devices and drivers</Text>
          <DeviceTree />
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>PCI</Text>
          {devs.map((f) => (
            <Device key={address(f)} f={f} />
          ))}
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Interrupts</Text>
          <Interrupts />
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Interrupt controllers</Text>
          {a ? <Controllers a={a} /> : <Text style={{ color: C.subtext }}>No ACPI</Text>}
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>ACPI tables</Text>
          {a
            ? a.tables.map((t) => (
                <Row key={t.signature + t.address} label={t.signature}>
                  {`${hex(t.address)}, ${t.length} bytes, rev ${t.revision}, ${t.oem} ${t.oemTable}${t.checksumOk ? "" : " (bad checksum)"}`}
                </Row>
              ))
            : null}
        </View>
      </ScrollView>
    </View>
  );
}
