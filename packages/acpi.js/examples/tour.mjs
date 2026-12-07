// A tour of acpi.js on a machine's tables: `node examples/tour.mjs DUMP`,
// where DUMP is `acpidump`'s output. It reads the static tables, loads and
// runs the AML on a host whose hardware reads as nothing (memory and I/O as
// zeros, PCI as absent), so what's read from hardware is made up, and
// disassembles the DSDT and compiles it back. tour.log is what it prints for
// a ThinkPad T14s Gen 3 (AMD).
import { readFileSync } from "node:fs";
import * as A from "../dist/index.js";

// acpidump's text: "SIG @ 0xADDRESS", then rows of hex.
const tables = [];
let cur = null;
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  const h = /^(\S{4}) @ 0x([0-9A-Fa-f]+)/.exec(line);
  if (h) {
    cur = { address: parseInt(h[2], 16), bytes: [] };
    tables.push(cur);
    continue;
  }
  const row = /^\s+[0-9A-Fa-f]+: ((?:[0-9A-Fa-f]{2} ){1,16})/.exec(line);
  if (row && cur)
    for (const b of row[1].trim().split(" ")) cur.bytes.push(parseInt(b, 16));
}
for (const t of tables) t.bytes = new Uint8Array(t.bytes);
const sig = (t) => String.fromCharCode(...t.bytes.subarray(0, 4));
const bySig = (s) => tables.filter((t) => sig(t) === s);

console.log("== Tables");
for (const t of tables) {
  if (sig(t) === "FACS") {
    console.log(`  FACS  ${t.bytes.length} bytes`);
    continue;
  }
  const h = A.tableHeader(t.bytes);
  console.log(
    `  ${h.signature}  rev ${h.revision}  ${h.oemId.padEnd(6)} ${h.oemTableId.padEnd(8)}  ` +
      `${String(h.length).padStart(6)} bytes  checksum ${h.checksumOk ? "ok" : "BAD"}`,
  );
}

console.log("\n== FADT");
const fadt = A.parseFadt(bySig("FACP")[0].bytes);
console.log(
  `  revision ${fadt.revision}, SCI ${fadt.sciInterrupt}, ` +
    `PM1a event block ${JSON.stringify(fadt.pm1aEvent)}`,
);
console.log(
  `  hardware-reduced: ${fadt.hardwareReduced}, ` +
    `low-power S0 idle: ${fadt.lowPowerS0Idle}`,
);

console.log("\n== MADT");
const madt = A.parseMadt(bySig("APIC")[0].bytes);
console.log(
  `  local APIC at 0x${madt.localApicAddress.toString(16)}, ${madt.cpus.length} processors`,
);
for (const io of madt.ioApics) {
  console.log(
    `  I/O APIC ${io.id} at 0x${io.address.toString(16)}, GSI base ${io.gsiBase}`,
  );
}

console.log("\n== MCFG, HPET");
for (const r of A.parseMcfg(bySig("MCFG")[0].bytes))
  console.log("  ECAM", JSON.stringify(r));
console.log("  HPET", JSON.stringify(A.parseHpet(bySig("HPET")[0].bytes)));

const logs = [];
let clock = 0;
const host = {
  now: () => (clock += 1),
  sleep() {},
  stall() {},
  log: (m) => logs.push(m),
  readMemory: () => 0,
  writeMemory() {},
  readIo: () => 0,
  writeIo() {},
  readPciConfig: () => 0xffffffff,
  writePciConfig() {},
  findTable: () => null,
};
const aml = new A.Interpreter(host);
const asTable = (t) => {
  const h = A.tableHeader(t.bytes);
  return {
    signature: h.signature,
    oemId: h.oemId,
    oemTableId: h.oemTableId,
    address: t.address,
    bytes: t.bytes,
  };
};

console.log("\n== Loading the AML");
for (const t of [...bySig("DSDT"), ...bySig("SSDT")]) aml.load(asTable(t));
const init = A.initialize(aml);
console.log(
  `  ${bySig("DSDT").length} DSDT and ${bySig("SSDT").length} SSDTs loaded and initialized; ` +
    `load errors ${aml.loadErrors}, initialize ${JSON.stringify(init)}`,
);
let objects = 0;
const devices = [];
A.walk(aml.root, (n) => {
  objects++;
  if (n.child("_HID") || n.child("_ADR")) devices.push(n);
  return true;
});
console.log(`  namespace: ${objects} objects, ${devices.length} devices`);

console.log("\n== Devices with a _HID: _STA and _CRS");
let shown = 0;
for (const d of devices) {
  const hid = d.child("_HID");
  if (!hid || shown >= 25 || (!d.child("_CRS") && shown > 4)) continue;
  let crs = "";
  const c = d.child("_CRS") ? A.evaluateNode(aml, d.child("_CRS")) : null;
  if (c && c.type === A.BUFFER) {
    crs = A.decodeResources(c.data)
      .map((r) =>
        r.kind === "irq"
          ? `IRQ ${r.irq ?? r.gsi ?? ""}`
          : r.base === undefined
            ? r.kind
            : `${r.kind} 0x${r.base.toString(16)}+0x${r.size.toString(16)}`,
      )
      .join("; ");
  }
  const sta = A.deviceStatus(aml, d).toString(16).padStart(2, "0");
  const id = A.hardwareId(A.evaluateNode(aml, hid));
  console.log(
    `  ${d.path().padEnd(24)} ${id.padEnd(9)} STA 0x${sta}  ${crs.slice(0, 90)}`,
  );
  shown++;
}

console.log("\n== Sleep states (\\_Sx: SLP_TYPa, SLP_TYPb)");
for (let s = 0; s <= 5; s++) {
  const v = A.sleepType(aml, s);
  if (v) console.log(`  S${s}: ${v.join(", ")}`);
}

const pci = aml.find("\\_SB.PCI0");
if (pci) {
  const prt = A.routingTable(aml, pci) ?? [];
  console.log(`\n== \\_SB.PCI0._PRT: ${prt.length} routes (the first 6)`);
  for (const r of prt.slice(0, 6)) {
    console.log(
      "  " + JSON.stringify({ ...r, link: r.link?.path?.() ?? r.link }),
    );
  }
}

console.log("\n== Calling methods");
const calls = [
  ["\\_OSI", [new A.Str("Windows 2022")]],
  ["\\_TZ.THM0._TMP", []],
  ["\\_SB.LID._LID", []],
];
for (const [path, args] of calls) {
  if (!aml.find(path)) continue;
  const v = A.evaluate(aml, path, args);
  console.log(`  ${path} -> ${v === null ? "null" : A.describe(v)}`);
}

console.log("\n== The DSDT disassembled: _PTS");
const dsdt = bySig("DSDT")[0].bytes;
const asl = A.disassemble(dsdt);
const pts = /\n( *)Method \(_PTS, 1[^\n]*\n\1\{[\s\S]*?\n\1\}/.exec(asl);
if (pts) console.log(pts[0].split("\n").slice(1, 26).join("\n") + "\n    ...");
console.log(`  (${asl.split("\n").length} lines of ASL in all)`);
// force, as iasl -f: real DSDTs often have what iasl calls errors.
const back = A.compile(asl, { force: true });
console.log(
  `\n== compile(disassemble(DSDT)): ${back.length} bytes (the DSDT is ${dsdt.length})`,
);

console.log("\n== The interpreter's log");
for (const m of logs) console.log(`  ${m}`);
