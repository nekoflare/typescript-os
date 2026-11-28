// The hardware as the TypeScript drivers see it: PCI functions (from ECAM),
// interrupt controllers and ACPI tables. Everything here was found by
// TypeScript reading tables and configuration space.
import { useEffect, useState } from "react";
import { Text, View } from "../../react-fb";
import { interruptStats, interruptsRunning, unexpectedInterrupts } from "../../hw/irq";
import { acpi } from "../../hw/acpi";
import type { Acpi } from "../../hw/acpi";
import { hex } from "../../hw/io";
import { address, className, describeBars, deviceName, pciDevices, vendorName } from "../../hw/pci";
import type { PciFunction } from "../../hw/pci";
import type { AppProps } from "../apps";
import { C, mix, useClassic, useTheme } from "../theme";
import { Row, ScrollView, cardEdges, cardStyle, scrollContentWidth } from "../ui";

const PINS = ["", "INTA#", "INTB#", "INTC#", "INTD#"];
const hex4 = (v: number) => hex(v, 4).slice(2);

function Chip({ text, color }: { text: string; color: number }) {
  return (
    <View style={{ backgroundColor: mix(color, C.base, 0.75), borderRadius: 4, paddingX: 6 }}>
      <Text style={{ fontSize: 11, color }}>{text}</Text>
    </View>
  );
}

function Device({ f, width }: { f: PciFunction; width: number }) {
  const { theme } = useTheme();
  const classic = useClassic();
  const w = width - 20 - cardEdges(classic);
  return (
    <View testID={`pci-${address(f)}`} style={{ ...cardStyle(classic), padding: 10, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ fontFamily: "monospace", fontSize: 13, color: theme.accent }}>{address(f).slice(5)}</Text>
        <Text style={{ fontWeight: "bold" }}>{className(f)}</Text>
        <View style={{ flexGrow: 1 }} />
        <Text style={{ fontFamily: "monospace", fontSize: 12, color: C.subtext }}>
          {hex4(f.vendorId)}:{hex4(f.deviceId)}
        </Text>
      </View>
      <View style={{ width: w }}>
        <Text style={{ fontSize: 14 }}>
          {vendorName(f.vendorId)} {deviceName(f)}
        </Text>
      </View>
      {f.bars.length ? (
        <View style={{ width: w }}>
          <Text style={{ fontSize: 13, color: C.subtext, fontFamily: "monospace" }}>{describeBars(f)}</Text>
        </View>
      ) : null}
      {f.capabilities.length || f.interruptPin ? (
        <View style={{ flexDirection: "row", gap: 6 }}>
          {f.interruptPin ? <Chip text={PINS[f.interruptPin] ?? "INT?"} color={C.peach} /> : null}
          {f.capabilities.map((c) => (
            <Chip key={c.offset} text={c.name} color={c.id === 0x05 || c.id === 0x11 ? C.green : C.blue} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** Every vector with a handler and how often it ran, refreshed every second. */
function Interrupts({ width }: { width: number }) {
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
            <Text style={{ fontFamily: "monospace", fontSize: 13, color: C.subtext }}>{hex(s.vector, 2)}</Text>
          </View>
          <View style={{ width: 96 }}>
            <Text style={{ fontWeight: "bold", fontSize: 14 }}>{s.name}</Text>
          </View>
          <View style={{ width: Math.max(40, width - 256) }}>
            <Text style={{ color: C.subtext, fontSize: 14 }}>{s.source}</Text>
          </View>
          <View style={{ width: 80, alignItems: "end" }}>
            <Text style={{ fontFamily: "monospace", fontSize: 13 }}>{String(s.count)}</Text>
          </View>
        </View>
      ))}
      {unexpectedInterrupts() ? <Text style={{ color: C.red, fontSize: 13 }}>{`${unexpectedInterrupts()} on vectors nobody handles`}</Text> : null}
    </View>
  );
}

function Controllers({ a, width }: { a: Acpi; width: number }) {
  const m = a.madt;
  if (!m) return <Text style={{ color: C.subtext }}>No MADT</Text>;
  const cpus = m.cpus.filter((c) => c.enabled);
  return (
    <View style={{ gap: 2 }}>
      <Row width={width} label="Local APIC">{`${hex(m.lapicAddress)}, ${cpus.length} CPU${cpus.length === 1 ? "" : "s"}`}</Row>
      {m.ioApics.map((io) => (
        <Row key={io.id} width={width} label={`IOAPIC ${io.id}`}>{`${hex(io.address)}, GSIs from ${io.gsiBase}`}</Row>
      ))}
      {m.overrides.map((o) => (
        <Row key={o.source} width={width} label={`ISA IRQ ${o.source}`}>{`GSI ${o.gsi}, active ${o.polarity}, ${o.trigger}`}</Row>
      ))}
      <Row width={width} label="8259 PICs">{m.pcatCompat ? "present" : "none"}</Row>
    </View>
  );
}

export function Devices({ width }: AppProps) {
  const { theme } = useTheme();
  const a = acpi();
  const devs = pciDevices();
  // The content's width: the window's, less the padding around and inside the ScrollView and its bar.
  const w = scrollContentWidth(width - 16, useClassic()) - 12;
  return (
    <View style={{ flexGrow: 1, padding: 8 }}>
      <ScrollView testID="devices">
        <View style={{ padding: 6, gap: 8 }}>
          <View style={{ backgroundColor: mix(theme.accent, C.base, 0.85), borderRadius: 8, padding: 10, gap: 2 }}>
            <Text style={{ fontSize: 20, fontWeight: "bold" }}>
              {devs.length} PCI functions
            </Text>
            <View style={{ width: w - 20 }}>
              <Text style={{ color: C.subtext, fontSize: 14 }}>
                Found by TypeScript: ACPI tables from the RSDP, then every bus through PCI Express configuration space
                {a && a.ecam.length ? ` at ${hex(a.ecam[0].base)}` : ""}.
              </Text>
            </View>
          </View>
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>PCI</Text>
          {devs.map((f) => (
            <Device key={address(f)} f={f} width={w} />
          ))}
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Interrupts</Text>
          <Interrupts width={w} />
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Interrupt controllers</Text>
          {a ? <Controllers a={a} width={w} /> : <Text style={{ color: C.subtext }}>No ACPI</Text>}
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>ACPI tables</Text>
          {a
            ? a.tables.map((t) => (
                <Row key={t.signature + t.address} width={w} label={t.signature}>
                  {`${hex(t.address)}, ${t.length} bytes, rev ${t.revision}, ${t.oem} ${t.oemTable}${t.checksumOk ? "" : " (bad checksum)"}`}
                </Row>
              ))
            : null}
        </View>
      </ScrollView>
    </View>
  );
}
