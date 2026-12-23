// compile(): ASL to AML, against what iasl (ACPICA 20251212) makes of the
// same source, with its optimizations (its default but -on, which compile()
// doesn't do: it writes names as they're written) and without (-oa). The
// expected bytes are iasl's, after the header; iasl isn't a dependency.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AslError, compile, disassemble } from "../dist/index.js";

const hex = (b) => Buffer.from(b).toString("hex");

/** compile()'s AML, after the header, against iasl's. */
function same(source, optimized, plain) {
  assert.equal(hex(compile(source).subarray(36)), optimized);
  assert.equal(hex(compile(source, { optimize: false }).subarray(36)), plain);
}

test("compiles data: integers, strings, packages, buffers, Unicode, EISAID, ToUUID, ToPLD, folding as iasl does", () => {
  same(
    'DefinitionBlock ("", "SSDT", 2, "OEM", "TEST", 0x1)\n{\n    Name (I0, 0)\n    Name (I1, 1)\n    Name (I2, 0xFFFFFFFF)\n    Name (I3, 0xFFFFFFFFFFFFFFFF)\n    Name (I4, 0x1234)\n    Name (I5, 010)\n    Name (S0, "a\\"b\\x41\\n")\n    Name (P0, Package () {1, "two", Package (3) {Zero}, \\_SB})\n    Name (P1, Package (300) {1})\n    Name (B0, Buffer () {1, 2, 3})\n    Name (B1, Buffer (8) {"ab"})\n    Name (U0, Unicode ("ab"))\n    Name (E0, EISAID ("PNP0C0A"))\n    Name (G0, ToUUID ("e5c937d0-3553-4d7a-9117-ea4d19c3434d"))\n    Name (L0, Package () {ToPLD (PLD_Revision = 2, PLD_IgnoreColor = 1, PLD_Panel = "FRONT", PLD_VerticalPosition = "CENTER", PLD_Shape = "ROUND", PLD_GroupToken = 3, PLD_Bay = 1, PLD_VerticalOffset = 0xFFFF)})\n    Name (F0, ShiftLeft (1, 4))\n    Mutex (MX0, 3)\n    Event (EV0)\n    Alias (I0, I6)\n}\n',
    "0849305f5f000849315f5f010849325f5f0cffffffff0849335f5fff0849345f5f0b34120849355f5f0a080853305f5f0d612262410a000850305f5f121104010d74776f00120303005c5f53425f0850315f5f13050b2c01010842305f5f11060a030102030842315f5f11060a086162000855305f5f11090a066100620000000845305f5f0c41d00c0a0847305f5f11130a10d037c9e553357a4d9117ea4d19c3434d084c305f5f121a0111170a1482000000000000006080018000000000ffff00000846305f5f0a105b014d58305f035b024556305f0649305f5f49365f5f",
    "0849305f5f0a000849315f5f0a010849325f5f0cffffffff0849335f5f0effffffffffffffff0849345f5f0b34120849355f5f0a080853305f5f0d612262410a000850305f5f1212040a010d74776f00120303005c5f53425f0850315f5f13060b2c010a010842305f5f11060a030102030842315f5f11060a086162000855305f5f11090a066100620000000845305f5f0c41d00c0a0847305f5f11130a10d037c9e553357a4d9117ea4d19c3434d084c305f5f121a0111170a1482000000000000006080018000000000ffff00000846305f5f790a010a04005b014d58305f035b024556305f0649305f5f49365f5f",
  );
});

test("compiles ASL 2.0's operators, If/ElseIf/Else, Switch, While, folding, a method's call as iasl does", () => {
  same(
    'DefinitionBlock ("", "DSDT", 2, "OEM", "TEST", 0x1)\n{\n    Method (M1, 2)\n    {\n        Local0 = Arg0 + 2\n        Local1 = Arg1[2]\n        Local1 += 2\n        Local1++\n        Local2 = (Arg0 + 1) * Arg1\n        Local3 = Arg0 / 3\n        Arg1[1] = 5\n        Local4 = ~Arg0 | (Arg1 ^ 0x0F) & 0x0100\n        Local5 = !(Local0 == 3) || (Local1 >= 4) && (Local2 != Local3)\n        Local6 = (1 << 3) + (0x10 % 3) - 1\n        If (Arg0) { Local0-- } ElseIf (Arg1 < 2) { Noop } Else { Return (Local0) }\n        Switch (ToInteger (Arg0))\n        {\n            Case (1) { Local0 = 2 }\n            Case (Package () {3, 4}) { Local0 = 3 }\n            Default { Switch (Arg1) { Case ("x") { Break } } }\n        }\n        While (Local0 < 10) { Local0++\n            If (Local0 == 5) { Continue } }\n        Return (Concatenate (ToHexString (Local0), ToString (Arg1, 4)))\n    }\n    Method (M2, 0, Serialized, 3)\n    {\n        Store (M1 (1, 2), Local0)\n        Return (DerefOf (Index (Package () {1, 2}, 1)))\n    }\n}\n',
    "14440d4d315f5f0a085f545f3100085f545f300072680a026088690a026172610a026175617772680100696278680a030063700a05886901007d8068007b7f690a0f000b0001006470919293600a03909295610a049293626365700a0866a004687660a10ca00695690a02a3a103a460a24a0401709968005f545f30a00b935f545f3001700a0260a131a0189293891206020a030a04015f545f30000000ff700a0360a116a2140170695f545f31a00a935f545f310d7800a5a5a5a20e95600a0a7560a00693600a059fa4739860009c690a040000141a4d325f5f38704d315f5f010a0260a48388120502010a020100",
    "14450e4d315f5f0a085f545f3100085f545f300072680a026088690a026172610a026175617772680a0100696278680a030063700a0588690a01007d8068007b7f690a0f000b0001006470919293600a03909295610a0492936263657472790a010a0300850a100a0300000a0166a004687660a10ca00695690a02a3a103a460a24b0401709968005f545f30a00c935f545f300a01700a0260a131a0189293891206020a030a04015f545f30000000ff700a0360a116a2140170695f545f31a00a935f545f310d7800a5a5a5a20e95600a0a7560a00693600a059fa4739860009c690a040000141d4d325f5f38704d315f5f0a010a0260a483881206020a010a020a0100",
  );
});

test("compiles fields (Offset, AccessAs, Connection), regions, Create*Field, scopes and named objects as iasl does", () => {
  same(
    'DefinitionBlock ("", "SSDT", 2, "OEM", "TEST", 0x1)\n{\n    Scope (\\_SB)\n    {\n        OperationRegion (OPR0, SystemIO, 0x72, 2)\n        Field (OPR0, ByteAcc, NoLock, Preserve)\n        {\n            IDX0, 8,\n            DAT0, 8\n        }\n        IndexField (IDX0, DAT0, ByteAcc, NoLock, Preserve)\n        {\n            Offset (0x10),\n            F1, 4,\n            , 4,\n            AccessAs (WordAcc),\n            F2, 16\n        }\n        OperationRegion (OPR1, SystemMemory, 0xFED00000, 0x1000)\n        Field (OPR1, DWordAcc, Lock, WriteAsZeros)\n        {\n            Offset (0x100),\n            BNK0, 8\n        }\n        BankField (OPR1, BNK0, 2, AnyAcc, NoLock, WriteAsOnes)\n        {\n            Offset (0x200),\n            BF0, 32\n        }\n        Device (GPI0) { Name (_HID, "INT34C5") }\n        OperationRegion (GPR0, GeneralPurposeIo, Zero, 0x10)\n        Field (GPR0, ByteAcc, NoLock, Preserve)\n        {\n            Connection (GpioIo (Exclusive, PullUp, 0, 0, IoRestrictionNone, "\\\\_SB.GPI0", 0, ResourceConsumer, , ) {5}),\n            PIN5, 1\n        }\n        OperationRegion (SMB0, SMBus, Zero, 0x100)\n        Field (SMB0, BufferAcc, NoLock, Preserve)\n        {\n            AccessAs (BufferAcc, AttribByte),\n            SB00, 8,\n            AccessAs (BufferAcc, AttribBytes (4)),\n            SB01, 8\n        }\n        CreateDWordField (Buffer (8) {}, 4, CF0)\n        CreateField (Buffer (8) {}, 3, 7, CF1)\n        Processor (CPU0, 1, 0x810, 6) {}\n        PowerResource (PR0, 0, 1) { Method (_STA) { Return (One) } }\n        ThermalZone (TZ0) {}\n        DataTableRegion (DTR0, "OEM1", "", "")\n    }\n}\n',
    "1040145c5f53425f5b804f505230010a720a025b81104f50523001494458300844415430085b861c49445830444154300100400846315f5f04000401020046325f5f105b804f505231000c0000d0fe0b00105b810e4f50523153004080424e4b30085b87154f505231424e4b300a0220008000014246305f205b821347504930085f4849440d494e5433344335005b804750523008000a105b813347505230010211260a238c2000010101000000010000000017000019002300000005005c5f53422e475049300050494e35015b80534d423004000b00015b8117534d423005010506534230300803050b0453423031088a11030a080a044346305f5b1311030a080a030a074346315f5b830b435055300110080000065b84115052305f00010014085f53544100a4015b8505545a305f5b88445452300d4f454d31000d000d00",
    "1040145c5f53425f5b804f505230010a720a025b81104f50523001494458300844415430085b861c49445830444154300100400846315f5f04000401020046325f5f105b804f505231000c0000d0fe0b00105b810e4f50523153004080424e4b30085b87154f505231424e4b300a0220008000014246305f205b821347504930085f4849440d494e5433344335005b804750523008000a105b813347505230010211260a238c2000010101000000010000000017000019002300000005005c5f53422e475049300050494e35015b80534d423004000b00015b8117534d423005010506534230300803050b0453423031088a11030a080a044346305f5b1311030a080a030a074346315f5b830b435055300110080000065b84115052305f00010014085f53544100a4015b8505545a305f5b88445452300d4f454d31000d000d00",
  );
});

test("compiles every resource macro, StartDependentFn, and resource tags in Create*Field as iasl does", () => {
  same(
    'DefinitionBlock ("", "SSDT", 2, "OEM", "TEST", 0x1)\n{\n    Device (\\_SB.RES)\n    {\n        Name (_HID, "ACPI0000")\n        Name (BUF0, ResourceTemplate ()\n        {\n            IO (Decode16, 0x60, 0x60, 0x01, 0x01, IO0)\n            IRQNoFlags () {1}\n            IRQ (Edge, ActiveLow, Shared, IRQ0) {3, 4}\n            DMA (Compatibility, NotBusMaster, Transfer8, ) {2}\n            FixedIO (0x70, 2, )\n            FixedDMA (0x10, 2, Width32bit, )\n            Memory24 (ReadWrite, 0x100, 0x200, 0x10, 0x100, )\n            Memory32 (ReadOnly, 0x1000, 0x2000, 4, 0x1000, )\n            Memory32Fixed (ReadWrite, 0xFED40000, 0x5000, MF0)\n            Interrupt (ResourceConsumer, Level, ActiveHigh, Exclusive, , , INT0) {0x20}\n            Interrupt (ResourceConsumer, Edge, ActiveLow, Shared, 2, "\\\\_SB.PCI0") {0x21, 0x22}\n            WordBusNumber (ResourceProducer, MinFixed, MaxFixed, PosDecode, 0, 0, 0xFF, 0, 0x100, , , BUS0)\n            WordIO (ResourceProducer, MinFixed, MaxFixed, PosDecode, EntireRange, 0, 0, 0xCF7, 0, 0xCF8, , , , TypeStatic, DenseTranslation)\n            DWordMemory (ResourceProducer, PosDecode, MinFixed, MaxFixed, Cacheable, ReadWrite, 0, 0xA0000, 0xBFFFF, 0, 0x20000, , , DM0, AddressRangeMemory, TypeStatic)\n            QWordMemory (ResourceConsumer, PosDecode, MinNotFixed, MaxNotFixed, NonCacheable, ReadOnly, 0, 0x100000000, 0x1FFFFFFFF, 0, 0x100000000, , , QM0)\n            DWordSpace (0xC0, ResourceConsumer, PosDecode, MinFixed, MaxFixed, 0x12, 0, 1, 2, 0, 2, , , )\n            ExtendedMemory (ResourceConsumer, PosDecode, MinFixed, MaxFixed, Cacheable, ReadWrite, 0, 0x1000, 0x1FFF, 0, 0x1000, 0x7, EM0)\n            Register (SystemIO, 8, 0, 0x0000000000000080, 1, REG0)\n            Register (FFixedHW, 0x7F, 2, 0x10, 3, )\n            VendorShort () {1, 2, 3}\n            VendorLong () {1, 2, 3, 4, 5, 6, 7, 8, 9}\n            GpioInt (Edge, ActiveLow, ExclusiveAndWake, PullUp, 500, "\\\\_SB.GPI0", 0, ResourceConsumer, GI0, ) {12}\n            GpioIo (Shared, PullNone, 0, 10, IoRestrictionOutputOnly, "\\\\_SB.GPI0", 0, ResourceConsumer, , RawDataBuffer (2) {0xAA, 0xBB}) {1, 2}\n            I2cSerialBusV2 (0x50, ControllerInitiated, 400000, AddressingMode7Bit, "\\\\_SB.I2C0", 0, ResourceConsumer, I2C0, Exclusive, )\n            SpiSerialBusV2 (1, PolarityLow, FourWireMode, 8, ControllerInitiated, 1000000, ClockPolarityLow, ClockPhaseFirst, "\\\\_SB.SPI0", 0, ResourceConsumer, , Exclusive, )\n            UartSerialBusV2 (115200, DataBitsEight, StopBitsOne, 0xC0, LittleEndian, ParityTypeNone, FlowControlHardware, 64, 64, "\\\\_SB.URT0", 0, ResourceConsumer, UAR0, Exclusive, )\n            I2cSerialBus (0x10, DeviceInitiated, 100000, AddressingMode10Bit, "\\\\_SB.I2C1", 0, ResourceProducer, , )\n            PinFunction (Exclusive, PullDefault, 0x5, "\\\\_SB.GPI0", 0, ResourceConsumer, PF0, ) {10, 11}\n            PinConfig (Shared, 0x01, 0x2710, "\\\\_SB.GPI0", 0, ResourceConsumer, , ) {12}\n            PinGroup ("group1", ResourceProducer, , ) {1, 2, 3}\n            PinGroupFunction (Exclusive, 0x2, "\\\\_SB.GPI0", 0, "group1", ResourceConsumer, , )\n            PinGroupConfig (Exclusive, 0x0A, 3, "\\\\_SB.GPI0", 0, "group1", ResourceConsumer, , )\n            ClockInput (32768, 1, Hz, Fixed, "\\\\_SB.CLK0", 1)\n            Csi2Bus (DeviceInitiated, 0x01, 0x05, "\\\\_SB.CSI0", 0, ResourceConsumer, , )\n            StartDependentFn (0, 1) { IO (Decode10, 0x3F8, 0x3F8, 8, 8, ) }\n            StartDependentFnNoPri () { IO (Decode16, 0x2F8, 0x2F8, 8, 8, ) }\n            EndDependentFn ()\n        })\n        Method (_CRS)\n        {\n            CreateWordField (BUF0, ^IO0._MIN, IMIN)\n            CreateBitField (BUF0, ^IRQ0._HE_, IHE)\n            CreateWordField (BUF0, ^IRQ0._INT, IINT)\n            CreateDWordField (BUF0, \\_SB.RES.MF0._BAS, MBAS)\n            CreateDWordField (BUF0, ^INT0._INT, IN0)\n            CreateWordField (BUF0, ^BUS0._MAX, BMAX)\n            CreateQWordField (BUF0, ^QM0._LEN, QLEN)\n            CreateField (BUF0, ^DM0._MEM, 2, DMEM)\n            CreateQWordField (BUF0, ^EM0._ATT, EATT)\n            CreateQWordField (BUF0, ^REG0._ADR, RADR)\n            CreateWordField (BUF0, ^GI0._PIN, GPIN)\n            CreateDWordField (BUF0, ^I2C0._SPE, ISPE)\n            CreateByteField (BUF0, ^UAR0._LIN, ULIN)\n            CreateWordField (BUF0, ^PF0._PIN, FPIN)\n            Return (BUF0)\n        }\n    }\n}\n',
    "5b824e3c5c2e5f53425f5245535f085f4849440d4143504930303030000842554630114c2f0bf7024701600060000101220200231800192a04004b7000025510000200028109000100010002100000018511000000100000002000000400000000100000860900010000d4fe005000008906000101200000008915000f022100000022000000025c5f53422e5043493000880d00020c0000000000ff0000000001880d00010c0300000000f70c0000f80c871700000c030000000000000a00ffff0b0000000000000002008a2b0000010000000000000000000000000001000000ffffffff0100000000000000000000000000000001000000871700c00d1200000000010000000200000000000000020000008b3500000d03010000000000000000000010000000000000ff1f000000000000000000000000000000100000000000000700000000000000820c00010800018000000000000000820c007f7f02031000000000000000730102038409000102030405060708098c2000010001001300010000f4011700001900230000000c005c5f53422e47504930008c2400010101000a00030a0000001700001b0025000200010002005c5f53422e4750493000aabb8e1900020001020000010600801a060050005c5f53422e49324330008e1c0002000202000001090040420f0008000001005c5f53422e53504930008e1d00020003023500010a0000c201004000400000c05c5f53422e55525430008e1900010001010100010600a086010010005c5f53422e49324331008d1d000100000005001200001600200000000a000b005c5f53422e47504930008f1d0001030001102700001400001600200000000c005c5f53422e47504930009018000100000e0014001b00000001000200030067726f75703100911f0001020002000011001b00220000005c5f53422e475049300067726f757031009222000102000a030000000014001e00250000005c5f53422e475049300067726f75703100931400010000010000800000015c5f53422e434c4b30008e13000100040315000100005c5f53422e435349300031044700f803f8030808304701f802f802080838790014400b5f435253008b425546300a02494d494e8d425546300a704948455f8b425546300a0c49494e548a425546300a404d4241538a425546300a4d494e305f8b425546300a73424d41588f425546300ac9514c454e5b13425546300b71040a02444d454d8f425546300b1b01454154548f425546300b2a01524144528b425546300b68014750494e8a425546300ba701495350458c425546300beb01554c494e8b425546300b24024650494ea442554630",
    "5b824e3c5c2e5f53425f5245535f085f4849440d4143504930303030000842554630114c2f0bf7024701600060000101220200231800192a04004b7000025510000200028109000100010002100000018511000000100000002000000400000000100000860900010000d4fe005000008906000101200000008915000f022100000022000000025c5f53422e5043493000880d00020c0000000000ff0000000001880d00010c0300000000f70c0000f80c871700000c030000000000000a00ffff0b0000000000000002008a2b0000010000000000000000000000000001000000ffffffff0100000000000000000000000000000001000000871700c00d1200000000010000000200000000000000020000008b3500000d03010000000000000000000010000000000000ff1f000000000000000000000000000000100000000000000700000000000000820c00010800018000000000000000820c007f7f02031000000000000000730102038409000102030405060708098c2000010001001300010000f4011700001900230000000c005c5f53422e47504930008c2400010101000a00030a0000001700001b0025000200010002005c5f53422e4750493000aabb8e1900020001020000010600801a060050005c5f53422e49324330008e1c0002000202000001090040420f0008000001005c5f53422e53504930008e1d00020003023500010a0000c201004000400000c05c5f53422e55525430008e1900010001010100010600a086010010005c5f53422e49324331008d1d000100000005001200001600200000000a000b005c5f53422e47504930008f1d0001030001102700001400001600200000000c005c5f53422e47504930009018000100000e0014001b00000001000200030067726f75703100911f0001020002000011001b00220000005c5f53422e475049300067726f757031009222000102000a030000000014001e00250000005c5f53422e475049300067726f75703100931400010000010000800000015c5f53422e434c4b30008e13000100040315000100005c5f53422e435349300031044700f803f8030808304701f802f802080838790014400b5f435253008b425546300a02494d494e8d425546300a704948455f8b425546300a0c49494e548a425546300a404d4241538a425546300a4d494e305f8b425546300a73424d41588f425546300ac9514c454e5b13425546300b71040a02444d454d8f425546300b1b01454154548f425546300b2a01524144528b425546300b68014750494e8a425546300ba701495350458c425546300beb01554c494e8b425546300b24024650494ea442554630",
  );
});

test("compiles Externals: a method only if called, as many arguments as its first call; a revision 1 table as iasl does", () => {
  same(
    'DefinitionBlock ("", "SSDT", 1, "OEM", "TEST", 0x1)\n{\n    External (\\_SB.PCI0, DeviceObj)\n    External (\\_SB.PCI0.MCAL, MethodObj)\n    External (\\_SB.PCI0.MUNU, MethodObj)\n    External (GNVS, OpRegionObj)\n    External (\\_SB.PCI0.MCAL, MethodObj)\n    Scope (\\_SB.PCI0)\n    {\n        External (LOCL, BuffFieldObj)\n        Method (M0, 0)\n        {\n            If (CondRefOf (MCAL)) { Return (MCAL (1, 2)) }\n            Return (0xFFFFFFFF)\n        }\n        Name (Q0, 0x1FFFFFFFF)\n    }\n}\n',
    "a03b00155c2e5f53425f504349300600155c2f035f53425f504349304d43414c0802155c474e56530a00155c2f035f53425f504349304c4f434c0e00102b5c2e5f53425f5043493014194d305f5f00a0105b124d43414c00a44d43414c010a02a4ff0851305f5fff",
    "a03b00155c2e5f53425f504349300600155c2f035f53425f504349304d43414c0802155c474e56530a00155c2f035f53425f504349304c4f434c0e0010345c2e5f53425f50434930141e4d305f5f00a0115b124d43414c00a44d43414c0a010a02a40cffffffff0851305f5f0cffffffff",
  );
});

test("the header: the signature, revision, IDs, length and checksum", () => {
  const t = compile(
    'DefinitionBlock ("", "SSDT", 2, "OEMID", "TABLE", 0x1234) { Name (X, 5) }',
    {
      creatorId: "TEST",
      creatorRevision: 7,
    },
  );
  assert.equal(Buffer.from(t.subarray(0, 4)).toString(), "SSDT");
  assert.equal(t[4] | (t[5] << 8), t.length);
  assert.equal(t[8], 2);
  assert.equal(Buffer.from(t.subarray(10, 16)).toString(), "OEMID\0");
  assert.equal(Buffer.from(t.subarray(16, 24)).toString(), "TABLE\0\0\0");
  assert.equal(t[24] | (t[25] << 8), 0x1234);
  assert.equal(Buffer.from(t.subarray(28, 32)).toString(), "TEST");
  assert.equal(t[32], 7);
  assert.equal(
    t.reduce((a, b) => (a + b) & 0xff, 0),
    0,
  );
});

test("what disassemble() writes compiles to the same AML", () => {
  const source = `DefinitionBlock ("", "DSDT", 2, "OEM", "T", 1)
{
    Scope (\\_SB)
    {
        Device (PCI0)
        {
            Name (_HID, EISAID ("PNP0A08"))
            Name (_CRS, ResourceTemplate () { WordBusNumber (ResourceProducer, MinFixed, MaxFixed, PosDecode, 0, 0, 0xFF, 0, 0x100, , , ) })
            Method (_OSC, 4, Serialized)
            {
                CreateDWordField (Arg3, 0, CDW1)
                If (Arg0 == ToUUID ("33db4d5b-1ff7-401c-9657-7441c03dd766")) { CDW1 |= 4 } Else { CDW1 |= 2 }
                Return (Arg3)
            }
        }
    }
}`;
  for (const optimize of [true, false]) {
    const aml = compile(source, { optimize });
    assert.equal(hex(compile(disassemble(aml), { optimize })), hex(aml));
  }
});

test("errors say what and where", () => {
  const where = (source) => {
    try {
      compile(source);
    } catch (e) {
      assert.ok(e instanceof AslError, String(e));
      return [e.line, e.column, e.message];
    }
    assert.fail("it compiled");
  };
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n${body}\n}`;
  assert.deepEqual(where(block("    Name (X, 1")).slice(0, 2), [4, 1]);
  // iasl's lexer reads TOOL and ONG: the error's at ONG.
  assert.deepEqual(where(block("    Name (TOOLONG, 1)")).slice(0, 2), [3, 15]);
  // A Case outside a Switch is one of iasl's grammar's.
  assert.match(
    where(block("    Method (M) { Case (1) {} }"))[2],
    /syntax error/,
  );
  assert.match(
    where(block("    Name (P, Package (1) {1, 2})"))[2],
    /Initializer list longer than declared package length/,
  );
  assert.match(
    where(
      block(
        "    Name (R, ResourceTemplate () { IO (Decode16, 0x10000, 0, 1, 1) })",
      ),
    )[2],
    /Constant out of range \(0x10000, allowable: 0x0-0xFFFF\)/,
  );
  assert.match(
    where(
      block(
        "    OperationRegion (R, SystemIO, 0, 8)\n    Field (R, ByteAcc, NoLock, Preserve) { Offset (2), A, 8, Offset (1) }",
      ),
    )[2],
    /Invalid backwards offset/,
  );
  // No DefinitionBlock: a data table, whose source this isn't, as iasl says.
  assert.match(
    where("Name (X, 1)")[2],
    /does not appear to be an ASL or data table/,
  );
  assert.match(
    where(block('    Name (X, "unterminated)'))[2],
    /Premature end-of-file reached/,
  );
});

test("a Switch outside a method has its temporary at the table's start", () => {
  const aml = compile(
    'DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (V, 1) Switch (V) { Case (1) { Name (W, 2) } } }',
  );
  // Name (_T_0, Zero) first.
  assert.equal(hex(aml.subarray(36, 42)), "085f545f3000");
});

test("`^` is XOr after a term, and a name's prefix before one", () => {
  const body = (s) =>
    hex(
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M, 1) { ${s} } }`,
        // ^^FOO isn't there.
        { force: true },
      ).subarray(36 + 7),
    );
  assert.equal(body("Local0 = Arg0 ^ 3"), "7f680a0360");
  assert.equal(
    body("Local0 = (Arg0)\n^^FOO = 1"),
    "706860" + "70015e5e464f4f5f",
  );
  assert.equal(body("Notify (^, 0x80)"), "865e000a80");
});

test("terms nested too deeply are an AslError, not a stack overflow", () => {
  const block = (x) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M) { Local0 = ${x} } }`;
  for (const x of [
    "(".repeat(1e5) + "1" + ")".repeat(1e5),
    "Arg0" + " + Arg0".repeat(1e5),
    "!".repeat(1e5) + "Arg0",
    "Arg0" + "[0]".repeat(1e5),
  ])
    assert.throws(
      () => compile(block(x)),
      // Bison's stack's limit, as iasl's, or this compiler's own.
      (e) =>
        e instanceof AslError &&
        /nested too deeply|memory exhausted/.test(e.message),
    );
  compile(block("(".repeat(900) + "1" + ")".repeat(900)));
});

test("a unary operator before an assignment: `!x = y` is `!(x = y)`, `~x |= y` is `(~x) |= y`", () => {
  const body = (s) =>
    hex(
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M, 1) { ${s} } }`,
        { optimize: false },
      ).subarray(36 + 7),
    );
  // iasl -oa's bytes.
  assert.equal(body("Local2 = !Local1 = (Arg0 & 3)"), "70927b680a036162");
  assert.equal(body("Local2 = ~Local1 = (Arg0 & 3)"), "807b680a036162");
  // What iasl -d writes for Store (Or (Not (Local0), 0x10, Not (Local0)), Local0).
  assert.equal(
    body("Local0 = 1\nLocal0 = ~Local0 |= 0x10"),
    "700a0160707d8060000a1080600060",
  );
});

test("Printf and Fprintf are a Store of Concatenates, as iasl makes them", () => {
  same(
    'DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n    Method (M, 2)\n    {\n        Local1 = 0\n        Printf ("Hello %o and %X, %s!\\n", Arg0, Arg1, "str")\n        Printf ("%x", Arg0)\n        Printf ("%x%o", Arg0, Arg1)\n        Printf ("plain")\n        Fprintf (Local1, "v=%o", Arg0 + 1)\n        Local1 = 0\n        Local0 = 1\n        Return (Local0)\n    }\n}\n',
    "1448064d5f5f5f02700061707373737373730d48656c6c6f200068000d20616e6420000069000d2c2000000d73747200000d210a00005b3170730d0068005b317073730d00680069005b31700d706c61696e005b3170730d763d00726801000061700061700160a460",
    "144c064d5f5f5f02700a0061707373737373730d48656c6c6f200068000d20616e6420000069000d2c2000000d73747200000d210a00005b3170730d0068005b317073730d00680069005b31700d706c61696e005b3170730d763d0072680a01000061700a0061700a0160a460",
  );
  // Nothing to print is a Noop (iasl writes two bytes no AML opcode is).
  const body = (s) =>
    hex(
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M, 1) { ${s} } }`,
      ).subarray(36 + 7),
    );
  assert.equal(body('Printf ("")'), "a3");
  assert.throws(
    () =>
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M, 1) { Printf ("%o %o", Arg0) } }`,
      ),
    AslError,
  );
  assert.throws(
    () =>
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (M, 1) { Printf ("%d", Arg0) } }`,
      ),
    AslError,
  );
});

test("the preprocessor: #define, #if, #ifdef, #undef, #include, #includebuffer and Include, as iasl does them", () => {
  const files = {
    ...{
      "inc.asl": "#define INCD 7\nName (I0, INCD)\n",
      "inc2.asl": 'Name (I1, 3)\nInclude ("inc3.asl")\n',
      "inc3.asl": "Name (I3, 4)\n",
    },
    "blob.bin": new Uint8Array([1, 2, 0xff, 0, 0x61, 0x62]),
  };
  const include = (path, from) => files[path] ?? null;
  // iasl's bytes.
  assert.equal(
    hex(
      compile(
        '// A comment with X in it\n#define X 5\n#define Y 0x10\n#define Z X\n#define EMPTY\n/* #define NOT 1\n*/\nDefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n    Name (A, X)\n    Name (B, "X")\n    Name (D, Y)\n    Name (E, Package () {X,Y})\n#if X > 3 && Y\n    Name (F, 1)\n#else\n    Name (F, 3)\n#endif\n#if UNDEF\n    Name (G, 1)\n#endif\n#ifdef EMPTY\n  #ifndef NOT\n    Name (H, 1)\n  #endif\n  #if 0\n    Name (H2, 1)\n  #else\n    Name (H3, 1)\n  #endif\n#endif\n#undef X\n#ifdef X\n    Name (UU, 1)\n#endif\n#include "inc.asl"\n    Include ("inc2.asl")\n#includebuffer "blob.bin" BLB0\n    Name (J, INCD)\n    Method (M) { Local0 = Y + (Y << 2) }\n}\n',
        { include },
      ).subarray(36),
    ),
    "08415f5f5f0a0508425f5f5f0d580008445f5f5f0a1008455f5f5f1206020a050a1008465f5f5f0108485f5f5f010848335f5f010849305f5f0a070849315f5f0a030849335f5f0a0408424c423011090a060102ff006162084a5f5f5f0a07140a4d5f5f5f00700a5060",
  );
});

test("the preprocessor is C's where iasl's isn't: macros expand again, not in strings, and #elif", () => {
  const names = (source, options) =>
    disassemble(
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n${source}\n}`,
        options,
      ),
    )
      .split("\n")
      .filter((l) => /Name/.test(l))
      .map((l) => l.trim())
      .join(" | ");
  assert.equal(
    names('#define X 5\n#define Z X\nName (A, Z)\nName (B, "a X b")'),
    'Name (A___, 0x05) | Name (B___, "a X b")',
  );
  assert.equal(
    names(
      "#if 0\nName (A, 1)\n#elif 1\nName (A, 2)\n#else\nName (A, 3)\n#endif",
    ),
    "Name (A___, 0x02)",
  );
  assert.equal(
    names(
      "#if defined(D) && D * 2 == 0x0C && !defined X\nName (A, 1)\n#endif",
      { defines: { D: "6" } },
    ),
    "Name (A___, One)",
  );
  assert.equal(
    names("#define ADD(a, b) Add (a, b)\nName (A, ADD (1, ADD (2, 3)))"),
    "Name (A___, 0x06)",
  );
  assert.equal(
    names(
      "#define R R + 1\n#define S T\n#define T S\nName (S, 1)\nName (A, Package () {S})",
    ),
    "Name (S___, One) | Name (A___, Package (0x01) {S___})",
  );
});

test("the preprocessor's errors say which file, and where", () => {
  const files = {
    "a.asl": "Name (Q, 1)\nName (\n",
    "self.asl": '#include "self.asl"\n',
  };
  const error = (source) => {
    try {
      compile(`DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n${source}\n}`, {
        include: (p) => files[p] ?? null,
      });
    } catch (e) {
      assert.ok(e instanceof AslError, String(e));
      return e.message;
    }
    assert.fail("it compiled");
  };
  assert.equal(
    error('Name (A, 1)\n#include "nope.asl"'),
    "4:1: nope.asl can't be found",
  );
  assert.equal(
    error('#include "self.asl"'),
    "self.asl:1:1: includes nested too deeply",
  );
  assert.equal(error("#if 1 / 0\n#endif"), "3:1: a division by zero in #if");
  assert.equal(error("#ifdef A"), "3:1: #if without #endif");
  assert.equal(error("#error stop"), "3:1: #error stop");
  assert.equal(error("#line 100\nName (A, ))"), "100:10: syntax error");
  assert.equal(
    error("#define F(a, b) a\nName (A, F (1))"),
    "4:10: F takes 2 arguments, not 1",
  );
  assert.equal(error('Include ("x")'), "3:1: x can't be found");
  assert.throws(
    () => compile('#include "a"\n'),
    /compile\(\) was given no include\(\)/,
  );
});

test("a DSDT's names are shortened as iasl shortens them: by search, with carets, at the root; not CondRefOf's", () => {
  const source =
    'DefinitionBlock ("", "DSDT", 2, "O", "T", 1)\n{\n    External (\\_SB.EXT0, IntObj)\n    Scope (\\_SB)\n    {\n        Device (PCI0)\n        {\n            Name (_ADR, Zero)\n            Device (LPCB)\n            {\n                Name (_ADR, 0x001F0000)\n                Name (VAL0, 1)\n                Device (EC0)\n                {\n                    Name (_HID, "PNP0C09")\n                    Method (M0, 0)\n                    {\n                        Local0 = \\_SB.PCI0.LPCB.VAL0\n                        Local0 = \\_SB.PCI0.VAL1\n                        Local0 = \\_SB.PCI0.LPCB.DUP0\n                        Local0 = \\_SB.PCI0.DUP0\n                        Local0 = \\_SB.VAL2.SUB0\n                        Local0 = ^^^VAL1\n                        If (CondRefOf (\\_SB.PCI0.LPCB.VAL0)) { Local0 = \\_SB.EXT0 }\n                        Notify (\\_SB.PCI0, 0x80)\n                        Return (Package () {\\_SB.PCI0.LPCB.EC0, \\_SB.PCI0.LPCB})\n                    }\n                }\n                Name (DUP0, 1)\n            }\n            Name (VAL1, 2)\n            Name (DUP0, 3)\n            Name (\\_SB.PCI0.LPCB.EC0.ABS0, 4)\n            Scope (\\_SB.PCI0.LPCB) { Name (IN0, 5) }\n        }\n        Device (VAL2) { Name (_ADR, 1) Name (SUB0, 6) }\n    }\n    Name (\\ROOT, 7)\n    Name (\\_SB.PCI0.LPCB.ABS1, 8)\n    Scope (\\_SB.PCI0) { Method (\\_SB.PCI0.LPCB.M1) { Return (\\_SB.PCI0.LPCB.VAL0) } }\n}\n';
  // iasl's bytes: by default, with -on, and with -oa.
  assert.equal(
    hex(compile(source).subarray(36)),
    "a00f00155c2e5f53425f45585430010010410f5f53425f5b82450d50434930085f414452005b824b094c504342085f4144520c00001f000856414c30015b824d074543305f085f4849440d504e5030433039001448064d305f5f007056414c30607056414c3160704455503060705e5e5e4455503060705e5e5e5e2e56414c3253554230607056414c3160a01d5b125c2f045f53425f504349304c50434256414c300070455854306086504349300a80a4120a024543305f4c5043420844555030010856414c310a0208445550300a03082f034c5043424543305f414253300a04100c4c50434208494e305f0a055b821256414c32085f4144520108535542300a0608524f4f540a07082f045f53425f504349304c504342414253310a08101b2e5f53425f5043493014102e4c5043424d315f5f00a456414c30",
  );
  assert.equal(
    hex(compile(source, { optimizeNames: false }).subarray(36)),
    "a00f00155c2e5f53425f4558543001001042165c5f53425f5b82451450434930085f414452005b82470f4c504342085f4144520c00001f000856414c30015b82490d4543305f085f4849440d504e50304330390014440c4d305f5f00705c2f045f53425f504349304c50434256414c3060705c2f035f53425f5043493056414c3160705c2f045f53425f504349304c5043424455503060705c2f035f53425f504349304455503060705c2f035f53425f56414c325355423060705e5e5e56414c3160a0235b125c2f045f53425f504349304c50434256414c3000705c2e5f53425f4558543060865c2e5f53425f504349300a80a41224025c2f045f53425f504349304c5043424543305f5c2f035f53425f504349304c5043420844555030010856414c310a0208445550300a03085c2f055f53425f504349304c5043424543305f414253300a0410175c2f035f53425f504349304c50434208494e305f0a055b821256414c32085f4144520108535542300a06085c524f4f540a07085c2f045f53425f504349304c504342414253310a0810355c2e5f53425f5043493014295c2f045f53425f504349304c5043424d315f5f00a45c2f045f53425f504349304c50434256414c30",
  );
  assert.equal(
    hex(compile(source, { optimize: false }).subarray(36)),
    "a00f00155c2e5f53425f4558543001001045165c5f53425f5b82471450434930085f414452005b82490f4c504342085f4144520c00001f000856414c300a015b82490d4543305f085f4849440d504e50304330390014440c4d305f5f00705c2f045f53425f504349304c50434256414c3060705c2f035f53425f5043493056414c3160705c2f045f53425f504349304c5043424455503060705c2f035f53425f504349304455503060705c2f035f53425f56414c325355423060705e5e5e56414c3160a0235b125c2f045f53425f504349304c50434256414c3000705c2e5f53425f4558543060865c2e5f53425f504349300a80a41224025c2f045f53425f504349304c5043424543305f5c2f035f53425f504349304c50434208445550300a010856414c310a0208445550300a03085c2f055f53425f504349304c5043424543305f414253300a0410175c2f035f53425f504349304c50434208494e305f0a055b821356414c32085f4144520a0108535542300a06085c524f4f540a07085c2f045f53425f504349304c504342414253310a0810355c2e5f53425f5043493014295c2f045f53425f504349304c5043424d315f5f00a45c2f045f53425f504349304c50434256414c30",
  );
  // An SSDT's aren't: it may not be loaded at the root.
  const ssdt = source.replace('"DSDT"', '"SSDT"');
  assert.equal(
    hex(compile(ssdt).subarray(36)),
    hex(compile(ssdt, { optimizeNames: false }).subarray(36)),
  );
});

test("iasl's checks: names that don't exist, argument counts, names declared twice, locals read before they're set", () => {
  const error = (body, options) => {
    try {
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n${body}\n}`,
        options,
      );
    } catch (e) {
      assert.ok(e instanceof AslError, String(e));
      return e.message;
    }
    return null;
  };
  // What iasl says of each.
  assert.equal(
    error("Method (M) { Return (NOPE) }"),
    "3:22: Object does not exist (NOPE)",
  );
  assert.equal(
    error("Name (P, Package () {NOPE, 1})"),
    "3:22: Object does not exist (NOPE)",
  );
  assert.equal(
    error("Method (M) { Return (\\_SB.NOPE.X) }"),
    "3:22: Object does not exist (\\_SB.NOPE.X)",
  );
  assert.equal(error("Method (M) { Return (CondRefOf (NOPE)) }"), null);
  assert.equal(
    error("Method (M, 2) { Return (Arg0) } Method (N) { Return (M (1)) }"),
    "3:54: Too few arguments (M___ requires 2)",
  );
  assert.equal(
    error(
      "Method (M, 2) { Return (Arg0) } Method (N) { Return (M (1, 2, 3)) }",
    ),
    "3:54: Too many arguments (M___ requires 2)",
  );
  assert.equal(
    error(
      "Method (M, 2) { Return (Arg0) } Method (N) { Local0 = M\nReturn (Local0) }",
    ),
    "3:55: Too few arguments (M___ requires 2)",
  );
  assert.equal(error("Method (M) { Return (RefOf (M)) }"), null);
  assert.equal(
    error("External (E, MethodObj)\nMethod (N) { E (1)\nE (1, 2) }"),
    "5:1: Too many arguments (according to previous use, E___ requires 1)",
  );
  assert.equal(
    error("Name (A, 1) Name (A, 2)"),
    "3:19: Name already exists in scope (\\A)",
  );
  assert.equal(
    error("Method (M, 1) { If (Arg0) { Name (X, 1) } Else { Name (X, 2) } }"),
    "3:56: Name already exists in scope (\\M.X)",
  );
  assert.equal(error("External (A, IntObj) Name (A, 2)"), null);
  assert.equal(error("Name (A, 2) External (A, IntObj)"), null);
  assert.equal(
    error("Method (M) { Local0++\nReturn (Local0) }"),
    "3:14: Method local variable is not initialized (Local0)",
  );
  assert.equal(
    error("Method (M) { Return (Arg3) }"),
    "3:22: Method argument is not initialized (Arg3)",
  );
  assert.equal(error("Method (M) { Arg3 = 1\nReturn (Arg3) }"), null);
  assert.equal(
    error("Method (M) { Local0 = RefOf (Local1)\nReturn (Local0) }"),
    null,
  );
  assert.equal(error("Method (M) { Return (ObjectType (Local1)) }"), null);
  assert.equal(
    error("Method (M) { Local0 = 1 } Method (N) { Return (Local0) }"),
    "3:48: Method local variable is not initialized (Local0)",
  );
  // force compiles them all, as iasl's -f.
  assert.equal(
    error("Method (M) { Return (Local0 + NOPE (1)) } Name (M, 1)", {
      force: true,
    }),
    null,
  );
});

test('ToPLD takes a word\'s beginning, as iasl does ("" is the first), and rotations in degrees', () => {
  // iasl's bytes.
  assert.equal(
    hex(
      compile(
        'DefinitionBlock ("", "SSDT", 2, "O", "T", 1)\n{\n    Name (P0, Package () {ToPLD (PLD_Revision = 2, PLD_VerticalPosition = "", PLD_HorizontalPosition = "c", PLD_Panel = "Fr", PLD_Shape = "V", PLD_Rotation = 270)})\n    Name (P1, Package () {ToPLD (PLD_Revision = 1, PLD_VerticalPosition = 2, PLD_Shape = 8, PLD_Rotation = 7, PLD_Panel = 6)})\n}\n',
      ).subarray(36),
    ),
    "0850305f5f121a0111170a140200000000000000200d000000003000000000000850315f5f121a0111170a140100000000000000b02000000000380000000000",
  );
  assert.throws(
    () =>
      compile(
        'DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (P, ToPLD (PLD_Rotation = 50)) }',
      ),
    AslError,
  );
  assert.throws(
    () =>
      compile(
        'DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (P, ToPLD (PLD_Panel = 7)) }',
      ),
    AslError,
  );
});

test("compile folds conversions and strings as iasl does, with 32-bit integers below revision 2", () => {
  const source = (
    revision,
  ) => `DefinitionBlock ("", "SSDT", ${revision}, "O", "T", 1)
{
    Name (A, ToBCD (99999999))
    Name (B, FromBCD (0x40))
    Name (C, ToHexString (0xFFFFFFFF))
    Name (D, ToDecimalString (1234))
    Name (E, ToBuffer (7))
    Name (F, ToBuffer ("ab"))
    Name (G, ToInteger ("0x1FFFFFFFF"))
    Name (H, ToInteger (" 12ab"))
    Name (I, ToString ("abcd", 2))
    Name (J, Concatenate ("a", 5))
    Name (K, Concatenate (5, "1F"))
    Name (L, Add ("12", 1))
    Name (M, Mod (0x8000000000000000, 3))
    Name (N, ShiftLeft (1, 32))
    Method (O, 1)
    {
        Local0 = Mid ("abcdef", 1, 3)
        ToHexString (5, Local1)
        Mid ("abc", 1, 1, Local2)
        ToBuffer (0, Local3)
        Local4 = ToBuffer (0, Local5)
        Local6 = (3 != 3) || 1
        Return (Concatenate (Concatenate (Local0, Local1), Local2))
    }
}`;
  const iasl = {
    2:
      "535344541d01000002bb4f0000000000540000000000000001000000494e544c" +
      "1212252008415f5f5f0c9999999908425f5f5f0a2808435f5f5f0d3078464646" +
      "46464646460008445f5f5f0d313233340008455f5f5f110b0a08070000000000" +
      "000008465f5f5f11060a0361620008475f5f5f0effffffff0100000008485f5f" +
      "5f0a0c08495f5f5f0d616200084a5f5f5f0d6130303030303030303030303030" +
      "30303500084b5f5f5f11130a1005000000000000001f00000000000000084c5f" +
      "5f5f0a13084d5f5f5f0a02084e5f5f5f0e00000000010000001443044f5f5f5f" +
      "01700d62636400609d0d30783500619e0d61626300010162960063709d110b0a" +
      "0800000000000000006564709192930a030a030166a473736061006200",
    1:
      "53534454f7000000018a4f0000000000540000000000000001000000494e544c" +
      "1212252008415f5f5f0c9999999908425f5f5f0a2808435f5f5f0d3078464646" +
      "46464646460008445f5f5f0d313233340008455f5f5f11070a04070000000846" +
      "5f5f5f11060a0361620008475f5f5f0cffffff1f08485f5f5f0a0c08495f5f5f" +
      "0d616200084a5f5f5f0d61303030303030303500084b5f5f5f110b0a08050000" +
      "001f000000084c5f5f5f0a13084d5f5f5f00084e5f5f5f00143e4f5f5f5f0170" +
      "0d62636400609d0d30783500619e0d61626300010162960063709d11070a0400" +
      "0000006564709192930a030a030166a473736061006200",
  };
  for (const revision of [2, 1])
    assert.equal(
      Buffer.from(
        compile(source(revision), {
          creatorId: "INTL",
          creatorRevision: 0x20251212,
        }),
      ).toString("hex"),
      iasl[revision],
    );
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  // What iasl can't evaluate, or won't reduce in a Name, is an error.
  for (const [body, reason] of [
    ["Name (X, ToBCD (0xFFFFFFFFFFFFFFFF))", "AE_AML_NUMERIC_OVERFLOW"],
    ["Name (X, FromBCD (0xFF))", "AE_AML_NUMERIC_OVERFLOW"],
    ["Method (M) { Local0 = 1 / 0 }", "AE_AML_DIVIDE_BY_ZERO"],
    ["Name (X, (3 != 3))", "Non-reducible expression"],
    ["Name (X, Index (Package () {1, 2}, 1))", "Non-reducible expression"],
    ["Name (X, Arg0)", "syntax error"],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.message.includes(reason),
      body,
    );
  // Without optimization, or forced, they're compiled as they are.
  compile(block("Name (X, (3 != 3))"), { optimize: false });
  compile(block("Method (M) { Local0 = 1 / 0 }"), { force: true });
});

test("compile makes iasl's checks of reserved names: their objects, packages and IDs", () => {
  // The first error iasl 20251212 gives of each, null where it gives none.
  const cases = [
    [
      'Name (_STA, "a")',
      "Invalid object type for reserved name (_STA: found String, Integer required)",
    ],
    [
      "Name (_HID, Buffer () {1})",
      "Invalid object type for reserved name (_HID: found Buffer, Integer/String required)",
    ],
    [
      "Method (_HID) { Return (Package () {1}) }",
      "Invalid object type for reserved name (_HID: found Package, Integer/String required)",
    ],
    [
      'Method (_STA) { Return (Concatenate ("a", "b")) }',
      "Invalid object type for reserved name (_STA: found String, Integer required)",
    ],
    ["Method (_STA) { Return (1 + 1) }", null],
    [
      "Method (_STA) { Return (Local0) }",
      "Method local variable is not initialized (Local0)",
    ],
    ['Name (_STA, EISAID ("PNP0A03"))', null],
    [
      "Name (_STA, ResourceTemplate () {})",
      "Invalid object type for reserved name (_STA: found Buffer, Integer required)",
    ],
    [
      "Name (_INI, 1)",
      "Reserved name must be a control method (with zero arguments)",
    ],
    [
      "Name (_L01, 1)",
      "Reserved name must be a control method (with zero arguments)",
    ],
    [
      "Name (_DSM, 1)",
      "Reserved name must be a control method (with arguments)",
    ],
    [
      "Name (_PRW, Package () {1})",
      "Invalid package length for reserved name (_PRW: length 1, required minimum is 2)",
    ],
    [
      "Name (_PRW, Package () {})",
      "Invalid package length for reserved name (_PRW: length is zero)",
    ],
    [
      'Name (_PRW, Package () {"a", 3})',
      "Invalid object type for reserved name (_PRW: found String at index 0, Integer/Package required)",
    ],
    [
      'Name (_PRW, Package () {1, 2, D, "x"})',
      "Invalid object type for reserved name (_PRW: found String at index 3, Reference required)",
    ],
    [
      "Name (_PRW, Package () {Revision, 1})",
      "Invalid object type for reserved name (_PRW: found REVISION at index 0, Integer/Package required)",
    ],
    [
      "Name (_PRW, Package (2) {})",
      "Invalid object type for reserved name (_PRW: found DEFAULT_ARG at index 0, Integer/Package required)",
    ],
    ["Name (_PRW, Package () {D, 2})", null],
    [
      "Name (_PSS, Package () {Package () {1, 2, 3}})",
      "Invalid package length for reserved name (_PSS: length 3, required minimum is 6)",
    ],
    ["Name (_PSS, Package () {Package () {1, 2, 3, 4, 5, 6, 7}})", null],
    ["Name (_PSS, Package () {FOO})", null],
    [
      "Name (_CST, Package () {2, Package () {Buffer () {1}, 1, 2, 3}})",
      "Invalid package length for reserved name (_CST: length 2, required minimum is 2)",
    ],
    [
      'Name (_PSD, Package () {Package () {"a", 0}})',
      "Invalid object type for reserved name (_PSD: found String at index 0, Integer required)",
    ],
    [
      'Name (_PRT, Package () {Package () {1, 2, FOO, 3}, Package () {1, 2, "x", 3}})',
      "Invalid object type for reserved name (_PRT: found String at index 2, Integer/Reference required)",
    ],
    [
      "Name (_LPI, Package () {1, 2, 3, Package () {1}})",
      "Invalid package length for reserved name (_LPI: length 1, required minimum is 1)",
    ],
    [
      'Name (_DSD, Package () {ToUUID ("e5c937d0-3553-4d7a-9117-ea4d19c3434d"), Package () {}, 1})',
      "Invalid package length for reserved name (_DSD: Package length, 3, must be even.)",
    ],
    [
      "Name (_BIX, Package () {0, 1})",
      "Invalid package length for reserved name (_BIX: length 2, required minimum is 20)",
    ],
    ['Name (_HID, "*PNP0A03")', "Invalid leading asterisk (*PNP0A03)"],
    ['Name (_HID, "pnp0a03")', "Non-hex letters must be upper case (pnp0a03)"],
    ['Name (_HID, "PNP0A0G")', "_HID suffix must be all hex digits (G)"],
    [
      'Name (_HID, "PNP_A03")',
      "String must be entirely alphanumeric (PNP_A03)",
    ],
    ['Name (_HID, "")', "Invalid zero-length (null) string"],
    ['Name (_HID, "ACPI000E")', null],
    [
      'Name (_CID, Package () {"PNP0A03", ""})',
      "Invalid zero-length (null) string",
    ],
    ["Mutex (_STA, 0)", "Invalid use of reserved name (_STA)"],
    ["Event (_L01)", null],
    [
      "Method (_PTS, 1) { Name (_S3, Package () {0}) }",
      "declaration of this named object outside root scope is illegal (_PTS)",
    ],
    [
      "External (\\_SB.FOO._WAK, MethodObj)",
      "declaration of this named object outside root scope is illegal (\\_SB.FOO._WAK)",
    ],
  ];
  for (const [line, error] of cases) {
    const source = `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (FOO, 1) Device (D) { Name (_ADR, 0) ${line} } }`;
    if (error === null) compile(source);
    else
      assert.throws(
        () => compile(source),
        (e) => e instanceof AslError && e.reason === error,
        line,
      );
    // Forced, it compiles.
    if (error !== null && !/Local0/.test(line))
      compile(source, { force: true });
  }
});

test("compile makes iasl's checks of what a declaration's path and a Scope name, and takes a Buffer's and a Package's lengths as it does", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  // The first error iasl 20251212 gives of each.
  for (const [body, reason] of [
    [
      "Name (\\_SB.NONE.X, 1)",
      "One or more prefix Scopes do not exist (\\_SB.NONE.X)",
    ],
    [
      "Name (\\A.X, 1) Device (A) {}",
      "One or more prefix Scopes do not exist (\\A.X)",
    ],
    [
      "Device (A) { Name (^^X, 1) }",
      "One or more prefix Scopes do not exist (^^X)",
    ],
    [
      "Alias (\\_SB, \\NONE.X)",
      "One or more prefix Scopes do not exist (\\NONE.X)",
    ],
    [
      "Scope (NONE) {}",
      "Object not found or not accessible from current scope (NONE)",
    ],
    [
      "Device (A) { Scope (B) {} } Device (B) {}",
      "Object not found or not accessible from current scope (B___)",
    ],
    [
      "Scope (\\_SB.NONE) {}",
      "One or more objects within the Pathname do not exist (\\_SB.NONE)",
    ],
    [
      "Device (A) { Device (B) {} } Device (C) { Scope (A.B) {} }",
      "One or more objects within the Pathname do not exist (A.B)",
    ],
    ["Scope (^) {}", "One or more prefix Scopes do not exist (^)"],
    [
      "External (\\NONE.X, IntObj) Scope (\\NONE) {}",
      "Existing object has invalid type for Scope operator (\\NONE [Untyped])",
    ],
    ["Name (X, 1) Name (X, 2)", "Name already exists in scope (\\X)"],
    [
      "Name (P, Package (2 - 1) {1, 2})",
      "Initializer list longer than declared package length",
    ],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  // What iasl compiles, as it compiles it: a NameSeg a Scope names is
  // found toward the root, an External's path exists, a Buffer's number
  // smaller than what it's given is that length, and a Package's Zero,
  // One or Ones is no count.
  for (const [body, aml] of [
    [
      "External (\\NONE.X, IntObj) Name (\\NONE.Y, 1)",
      "a00f00155c2e4e4f4e45585f5f5f0100085c2e4e4f4e45595f5f5f01",
    ],
    ["Name (B, Buffer (1) {1, 2})", "08425f5f5f11050a020102"],
    ["Name (B, Buffer (One) {1, 2})", "08425f5f5f1104010102"],
    ["Name (P, Package (One) {1, 2, 3})", "08505f5f5f120703010a020a03"],
    ["Name (P, Package (Ones) {1})", "08505f5f5f12030101"],
  ])
    assert.equal(
      Buffer.from(compile(block(body)).subarray(36)).toString("hex"),
      aml,
      body,
    );
  // In a DSDT, whose names iasl shortens, \B.X is X in \B.
  assert.equal(
    Buffer.from(
      compile(
        `DefinitionBlock ("", "DSDT", 2, "O", "T", 1) { Device (B) { Name (_ADR, 0) } Device (A) { Name (_ADR, 0) Scope (B) { Name (X, 1) Name (Y, Package () {\\B.X}) } } }`,
      ).subarray(36),
    ).toString("hex"),
    "5b820b425f5f5f085f414452005b8223415f5f5f085f414452001017425f5f5f08585f5f5f0108595f5f5f120601585f5f5f",
  );
});

test("compile refuses what iasl refuses as a statement: data, names, results that go nowhere, Zero for a target", () => {
  const method = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (FOO, 1) Method (M) {} Method (N, 1) { Local0 = 1\n${body}\n} }`;
  for (const [body, reason] of [
    ["Zero", "syntax error"],
    ["0x04", "syntax error"],
    ["Local0", "syntax error"],
    ["Package () {}", "syntax error"],
    ["FOO", "syntax error"],
    ["Add (Local0, 1)", "Result is not used, operator has no effect"],
    ["Local0 + 1", "Result is not used, operator has no effect"],
    [
      "If (Arg0) { LEqual (Local0, 1) }",
      "Result is not used, operator has no effect",
    ],
    [
      "Switch (Arg0) { Case (1) { Index (Local0, 1) } }",
      "Result is not used, operator has no effect",
    ],
    ["Divide (Local0, 2)", "Result is not used, operator has no effect"],
    ["Timer", "Result is not used, operator has no effect"],
    ["Add (Local0, 1, Zero)", "syntax error"],
    ["Store (1, Zero)", "syntax error"],
    ["Local1 = Not (Local0, Zero)", "syntax error"],
  ])
    assert.throws(
      () => compile(method(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  // What iasl takes: a target, a call, Increment, Acquire, and what it
  // folds to a constant (which it leaves in the method, as iasl does).
  for (const body of [
    "Add (Local0, 1, Local1)",
    "Divide (Local0, 2, , Local1)",
    "M ()",
    "Local0++",
    "CondRefOf (FOO, Local1)",
  ])
    compile(method(body));
  assert.equal(
    Buffer.from(
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (N) { Add (1, 2) } }`,
      ).subarray(36),
    ).toString("hex"),
    "14084e5f5f5f000a03",
  );
});

test("compile refuses a call whose value is used of a method that returns none, as iasl does", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { External (EX, MethodObj) ${body} }`;
  for (const body of [
    "Method (M) {} Method (N) { Local0 = M () }",
    "Method (M) { Return } Method (N) { If (M ()) {} }",
    "Method (N) { Return (M ()) } Method (M) { Return () }",
    "Method (M) { Method (I) { Return (1) } } Method (N) { Local0 = M () + 1 }",
    "Method (M) {} Method (N) { Switch (M ()) { Case (1) {} } }",
  ])
    assert.throws(
      () => compile(block(body)),
      (e) =>
        e instanceof AslError &&
        e.reason === "Called method returns no value (\\M)",
      body,
    );
  // A value some of the time, a call's argument, a statement, an
  // External's: not checked.
  for (const body of [
    "Method (M, 1) { If (Arg0) { Return (1) } } Method (N) { Local0 = M (1) }",
    "Method (M) {} Method (N, 1) { N (M ()) }",
    "Method (M) {} Method (N) { M () }",
    "Method (N) { Local0 = EX () }",
  ])
    compile(block(body));
});

test("compile refuses a Case's value that a Case before it has, as iasl tells", () => {
  const cases = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Method (N, 1) { Switch (Arg0) { ${body} } } }`;
  for (const body of [
    "Case (0x10) {} Case (16) {}",
    "Case (One) {} Case (One) {}",
    'Case ("a") {} Default {} Case ("a") {}',
    "Case (Buffer () {1}) {} Case (Buffer (1) {1}) {}",
    "Case (Buffer (4) {}) {} Case (Buffer () {0, 0}) {}",
  ])
    assert.throws(
      () => compile(cases(body)),
      (e) =>
        e instanceof AslError && e.reason === "Case value already specified",
      body,
    );
  // What iasl doesn't compare: 0 and Zero, expressions, Packages.
  for (const body of [
    "Case (0) {} Case (Zero) {}",
    "Case (2) {} Case (1 + 1) {}",
    "Case (Package () {1}) {} Case (Package () {1}) {}",
    "Case (Buffer (2) {}) {} Case (Buffer (4) {}) {}",
  ])
    compile(cases(body));
});

test("compile refuses what iasl does of methods' objects: another's, recursion, Scope", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  for (const [body, reason] of [
    [
      "Method (M) { Name (X, 1) } Method (N) { Local0 = \\M.X }",
      "Object is created temporarily in another method and cannot be accessed (\\M.X)",
    ],
    [
      "Method (M) { Name (X, 1) Method (I) { Local0 = X } }",
      "Object is created temporarily in another method and cannot be accessed (X___)",
    ],
    [
      "External (\\M.X, UnknownObj) Method (M) {}",
      "Object is created temporarily in another method and cannot be accessed (\\M.X)",
    ],
    [
      "Method (M) { Mutex (X, 0) M () }",
      "Illegal recursive call to method that creates named objects (M___)",
    ],
    [
      "Method (\\_SB.MM) { Name (X, 1) \\_SB.MM () }",
      "Illegal recursive call to method that creates named objects (\\._SB_MM__)",
    ],
    [
      "Mutex (X, 0) Scope (X) {}",
      "Existing object has invalid type for Scope operator (X___ [Mutex])",
    ],
    [
      "External (X, DeviceObj) Name (X, Package () {}) Scope (X) {}",
      "Existing object has invalid type for Scope operator (X___ [Package])",
    ],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    "Method (M) { Name (X, 1) Local0 = X }",
    "Method (M) { M () Name (X, 1) }",
    "Method (M) { CreateByteField (Buffer () {1}, 0, X) M () }",
    "Method (M) { Method (I) { Return (1) } } Method (N) { Local0 = \\M.I () }",
    "Name (X, Buffer () {}) Scope (X) {}",
    "External (X, UnknownObj) Processor (X, 1, 0, 0) {} Scope (X) {}",
  ])
    compile(block(body));
});

test("compile refuses _BIX's revision as a keyword, a defined method's count, a Processor's string _UID", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  const bix = (v) =>
    `Device (B) { Name (_HID, "PNP0C0A") Name (_BIX, Package () { ${v}, ${Array(15).fill(0).join(", ")}, "", "", "", "", 0 }) }`;
  for (const [body, reason] of [
    [
      bix("One"),
      "Invalid object type for reserved name (_BIX: found One at index 0, an Integer constant required)",
    ],
    [
      "External (M, MethodObj) Method (N) { M (1, 2) } Method (M, 1) {}",
      "Too many arguments (M___ requires 1)",
    ],
    [
      "Device (D) { Method (M, 1) {} } Method (N) { \\D.M (1, 2) }",
      "Too many arguments (\\D.M requires 1)",
    ],
    [
      'Processor (P, 1, 0, 0) {} Scope (P) { Name (_UID, "x") }',
      "_UID inside processor declaration must be an integer (found a string)",
    ],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    bix("1"),
    'Processor (P, 1, 0, 0) { Method (_UID) { Return ("x") } }',
  ])
    compile(block(body));
});

test("compile checks address descriptors' values as iasl does", () => {
  const rt = (d) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (RT, ResourceTemplate () {\n${d}\n}) }`;
  for (const [d, reason, line] of [
    [
      "DWordIO (ResourceProducer, MinFixed, MaxFixed, PosDecode, EntireRange, 0xFFF, 0x200, 0x200, 0x0, 0x0,,)",
      "Invalid combination of Length and Min/Max fixed flags",
      2,
    ],
    [
      "Memory32 (ReadWrite, 0x0, 0xFFFFFFFF, 0x0, 0x1)",
      "Length is larger than Min/Max window",
      2,
    ],
    [
      "Memory32 (ReadWrite, 0x0, 0x0, 0x0, 0x0)",
      "Min/Max/Length/Gran are all zero, but no resource tag",
      2,
    ],
    [
      "QWordMemory (ResourceProducer, PosDecode, MinNotFixed, MaxFixed, Cacheable, ReadWrite, 0xFFF, 0x0, 0x1FFE, 0x0, 0x0,,,)",
      "Must be a multiple of alignment/granularity value (-1)",
      2,
    ],
    [
      "DWordMemory (ResourceProducer, PosDecode, MinFixed, MaxFixed, Cacheable, ReadWrite,\n 0x0,\n 0x0,\n 0xFFF,\n 0x0,\n 0xFFE,,,)",
      "Length is not equal to fixed Min/Max window",
      7,
    ],
    [
      "IO (Decode16,\n 0x11,\n 0x13,\n 0x02,\n 0x01)",
      "Must be a multiple of alignment/granularity value",
      3,
    ],
  ])
    assert.throws(
      () => compile(rt(d)),
      (e) => e instanceof AslError && e.reason === reason && e.line === line,
      d,
    );
  for (const d of [
    "Memory32 (ReadWrite, 0x0, 0x0, 0x0, 0x0, _Y00)",
    "WordBusNumber (ResourceProducer, MinFixed, MaxFixed, PosDecode, 0x0, 0x0, 0xFF, 0x0, 0x100,,,)",
  ])
    compile(rt(d));
});

test("compile checks resource descriptors' lists and ranges as iasl does", () => {
  const rt = (d) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (RT, ResourceTemplate () {\n${d}\n}) }`;
  for (const [d, reason, line] of [
    ["IRQNoFlags () {1, 1}", "Duplicate value in list", 2],
    ["IRQNoFlags () {16}", "Invalid interrupt number (must be 0-15)", 2],
    [
      "DMA (Compatibility, BusMaster, Transfer8) {8}",
      "Invalid DMA channel (must be 0-7)",
      2,
    ],
    [
      "Interrupt (ResourceConsumer, Edge, ActiveHigh, Exclusive) {}",
      "Too few interrupts (1 minimum required)",
      2,
    ],
    [
      'PinFunction (Exclusive, PullUp, 0, "\\G", 0) {1,\n1}',
      "Duplicate value in list",
      3,
    ],
    [
      'Interrupt (ResourceConsumer, Edge, ActiveHigh, Exclusive, , "\\X") {1}',
      "Missing ResourceSourceIndex (required)",
      2,
    ],
    [
      "StartDependentFn (3, 0) {}\nEndDependentFn ()",
      "Invalid priority value",
      2,
    ],
    [
      "StartDependentFn (0, 0) {\nIRQNoFlags () {1}\n}\n",
      "Missing EndDependentFn() macro in dependent resource list",
      6,
    ],
    [
      "EndDependentFn ()",
      "Missing StartDependentFn() macro in dependent resource list",
      2,
    ],
    [
      "StartDependentFn (0, 0) { StartDependentFn (0, 0) {} }\nEndDependentFn ()",
      "Dependent function macros cannot be nested",
      2,
    ],
    [
      "Register (SystemMemory, 8, 0, 0x1000, 5)",
      "Invalid AccessSize (Maximum is 4 - QWord access)",
      2,
    ],
    [
      "VendorShort () {1, 2, 3, 4, 5, 6, 7, 8}",
      "Too many vendor data bytes (7 max)",
      2,
    ],
  ])
    assert.throws(
      () => compile(rt(d)),
      (e) => e instanceof AslError && e.reason === reason && e.line === line,
      d,
    );
  // What iasl takes: FixedIO's 16 bits, no vendor bytes, empty sources,
  // pins past 16 bits (it keeps 16).
  for (const d of [
    "FixedIO (0x400, 1)",
    "VendorShort () {}",
    'I2cSerialBusV2 (0x10, ControllerInitiated, 100000, AddressingMode7Bit, "", 0, ResourceConsumer)',
    'GpioIo (Exclusive, PullUp, 0, 0, IoRestrictionNone, "\\G") {0x10001, 1}',
  ])
    compile(rt(d));
  assert.throws(
    () =>
      compile(
        `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Mutex (MX, 16) }`,
      ),
    (e) => e.reason === "SyncLevel must be in the range 0-15",
  );
});

test("compile checks operands' types as iasl does", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { OperationRegion (OPR, SystemIO, 0, 8) ${body} }`;
  for (const [body, reason] of [
    [
      "Name (X, 1) Method (N) { Local0 = Match (X, MEQ, 1, MTR, 0, 0) }",
      "Invalid type ([Integer|String|Buffer|DdbHandle] found, Match operator requires [Package])",
    ],
    [
      "Name (P, Package () {1}) Method (N) { Local0 = (P == 1) }",
      "Invalid type ([Package] found, LEqual operator requires [Integer|String|Buffer])",
    ],
    // iasl types a Name by its value's operator, rounding up: Concatenate's
    // Integer|String|Buffer is a Package.
    [
      'Name (X, Concatenate ("a", "b")) Method (N) { Local0 = X + 1 }',
      "Invalid type ([Package] found, Add operator requires [Integer|String|Buffer])",
    ],
    [
      "Alias (OPR, AL) Method (N) { Local0 = AL + 1 }",
      "Invalid type ([Region] found, Add operator requires [Integer|String|Buffer])",
    ],
    [
      "Mutex (MX, 0) Method (N) { Acquire (OPR, 1) }",
      "Invalid type ([Region] found, Acquire operator requires [Mutex])",
    ],
    [
      "Name (P, Package () {1}) OperationRegion (OP2, SystemMemory, P, 1)",
      "Invalid type ([Package] found, OperationRegion operator requires [Integer|String|Buffer])",
    ],
    // Folded to a Store of 3 into a package.
    [
      "Name (P, Package () {1}) Method (N) { Add (1, 2, P) }",
      "Invalid type (Target is [Package], Source must be a package also)",
    ],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    "Name (P, Package () {1}) Method (N) { Local0 = (P != 1) }",
    'Method (N) { Local0 = "a" + 1 }',
    "Name (B, Buffer () {1}) Method (N) { Local0 = DerefOf (B) }",
    "Name (P, Package () {1}) Method (N) { CopyObject (1, P) }",
    // What a method returns is a warning's now (ACPICA's newer than 20251212).
    "Method (MP) { Return (Package () {1}) } Method (N) { Sleep (MP ()) }",
  ])
    compile(block(body));
});

test("compile refuses a NameSeg alone that iasl's lexer takes for a keyword", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  for (const body of ["Name (OR, 1)", "Name (mod, 1)", "Device (IF) {}"])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason.startsWith("syntax error"),
      body,
    );
  // With a prefix, in a path, padded, or IO, DMA, IRQ and For: names.
  for (const body of [
    "Name (\\OR, 1)",
    "Name (OR__, 1)",
    "Name (IO, 1) Name (DMA, 1) Name (IRQ, 1) Name (FOR, 1)",
    "Device (D) { Name (_ADR, 0) Name (LOR_, 1) } Method (M) { Return (\\D.LOR) }",
    "Method (M, 1) { Return (Match (Package () {1}, MEQ, Arg0, MTR, 0, 0)) }",
  ])
    compile(block(body));
});

test("compile folds comparisons, Mid, ToString, BCD and EISAID as iasl does", () => {
  const method = (body, revision = 2) =>
    compile(
      `DefinitionBlock ("", "SSDT", ${revision}, "O", "T", 1) { Method (M) { Local0 = 1 Store (${body}, Local0) } }`,
    );
  for (const [body, folded, revision] of [
    // A string first: the other is a string too, an integer's hex digits.
    ['LGreater ("a", "12")', "Ones"],
    ['LLess ("12", "a")', "Ones"],
    ['LEqual ("0000000000000012", 0x12)', "Ones"],
    ['LEqual ("00000012", 0x12)', "Ones", 1],
    ['LGreater ("12", 0x12)', "Ones"],
    ['LGreater ("", 0x12)', "Zero"],
    // An integer first: the other is an integer, a string's hex.
    ['LGreater (0x12, "a")', "Ones"],
    ['LEqual (0x12, "12")', "Ones"],
    ['LGreaterEqual ("abc", "ab")', "Ones"],
    ['LNotEqual ("", "")', "Zero"],
    // An integer's Mid is its bytes'.
    ["Mid (0x1234, 0, 1)", "Buffer (One) {0x34}"],
    ["Mid (0x1234, 1, 8)", "Buffer (0x07) {0x12, 0, 0, 0, 0, 0, 0}"],
    ["Mid (0x12345678, 2, 8)", "Buffer (0x02) {0x34, 0x12}", 1],
    ["Mid (0x1234, Ones, 1)", "Buffer (Zero) {}"],
    ['Mid ("abc", "1", 1)', '"b"'],
    // An integer's ToString is its bytes' up to a NUL.
    ["ToString (0x4142, Ones)", '"BA"'],
    ["ToString (0x4100420043, Ones)", '"C"'],
    ['ToString ("abc", "2")', '"ab"'],
    ['FromBCD ("12")', "0x0C"],
    ['ToBCD ("12")', "0x18"],
    ['(0x7F + EISAID ("PNP0A03"))', "0x030AD0C0"],
    ['LEqual (0x7F, EISAID ("PNP0A03"))', "Zero"],
  ])
    assert.deepEqual(method(body, revision), method(folded, revision), body);
  // A buffer's comparison and Mid aren't folded.
  assert.notDeepEqual(
    method("LEqual (Buffer () {1}, Buffer () {1})"),
    method("Ones"),
  );
  assert.notDeepEqual(
    method("Mid (Buffer () {1, 2, 3}, 1, 1)"),
    method("Buffer () {2}"),
  );
});

test("compile checks Stall's time, Ones's width and Load's object as iasl", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { Name (NB, Buffer () {1}) ${body} }`;
  for (const [body, reason] of [
    ["Method (N) { Stall (0x100) }", "Time parameter too long (255 max)"],
    ["Method (N) { Stall (0x80 + 0x80) }", "Time parameter too long (255 max)"],
    ["Method (M, Ones) {}", "Constant out of range (0xFF, allowable: 0x0-0x7)"],
    ["Mutex (MX, Ones)", "SyncLevel must be in the range 0-15"],
    ["Method (N) { Load (Local0, Local2) }", "syntax error"],
    [
      "Method (N) { Local0 = (NB [0] >= 1) }",
      "Invalid type ([Reference] found, LLess operator requires [Integer|String|Buffer])",
    ],
    [
      'Method (N) { Local0 = FromBCD ("abc") }',
      "Could not evaluate constant expression (AE_AML_NUMERIC_OVERFLOW)",
    ],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    "Method (N) { Stall (0xFF) Stall (Ones) }",
    "Name (B, Buffer () {Ones, 1})",
    "PowerResource (PR, Ones, Ones) {}",
    "Name (R, ResourceTemplate () { Memory32Fixed (ReadOnly, Ones, Ones) })",
  ])
    compile(block(body));
  assert.deepEqual(
    compile(block("Name (B, Buffer () {Ones, 1})")),
    compile(block("Name (B, Buffer () {0xFF, 1})")),
  );
});

test("compile checks fields against their regions as iasl does", () => {
  const block = (body, revision = 2) =>
    `DefinitionBlock ("", "SSDT", ${revision}, "O", "T", 1) { ${body} }`;
  const region = (space, length, access, units) =>
    `OperationRegion (R, ${space}, 0, ${length}) Field (R, ${access}, NoLock, Preserve) { ${units} }`;
  for (const [body, reason, revision] of [
    [
      region("SystemMemory", 2, "ByteAcc", "A, 8, B, 9"),
      "Field Unit extends beyond region limit",
    ],
    [
      region("SystemMemory", 2, "ByteAcc", "Offset (2), A, 1"),
      "Field Unit extends beyond region limit",
    ],
    [
      region("SystemMemory", 3, "WordAcc", "A, 17"),
      "Access width of Field Unit extends beyond region limit",
    ],
    [
      region("SystemMemory", 3, "ByteAcc", "A, 8, AccessAs (DWordAcc), B, 8"),
      "Access width of Field Unit extends beyond region limit",
    ],
    [
      region("SystemMemory", 1, "WordAcc", "A, 8"),
      "Access width is greater than region size",
    ],
    [
      region("EmbeddedControl", 0x100, "AnyAcc", "A, 8"),
      "Host Operation Region requires ByteAcc access",
    ],
    [
      region("SMBus", 0x100, "ByteAcc", "A, 8"),
      "Host Operation Region requires BufferAcc access",
    ],
    [
      "OperationRegion (R, SystemMemory, 0, 0)",
      "Operation Region declared with zero length",
    ],
    [
      "OperationRegion (R, SystemMemory, 0, 0x100000000)",
      "Operation Region declared with zero length",
      1,
    ],
    // A backwards Offset is found before the region's name is looked up.
    [
      "Field (NX, ByteAcc, NoLock, Preserve) { A, 16, Offset (1) }",
      "Invalid backwards offset",
    ],
    [
      "Name (P, Package (0x100000000) {1})",
      "Initializer list longer than declared package length",
      1,
    ],
  ])
    assert.throws(
      () => compile(block(body, revision)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    region("SystemMemory", 2, "ByteAcc", "A, 16, , 8"),
    // Only a literal length is checked.
    region("SystemMemory", "One", "ByteAcc", "A, 16"),
    region("SystemMemory", "1 + 1", "ByteAcc", "A, 17"),
    "OperationRegion (R, SystemMemory, 0, Zero)",
    "OperationRegion (R, FFixedHW, 0, 0)",
    "OperationRegion (R, SystemMemory, 0, 2) IndexField (R, R, ByteAcc, NoLock, Preserve) { A, 32 }",
    "Name (P, Package (0x100000000) {1})",
  ])
    compile(block(body));
});

test("compile's messages for names not found and Debug are iasl's", () => {
  const block = (body) =>
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) { ${body} }`;
  for (const [body, reason] of [
    ["Method (N) { Local0 = nx }", "Object does not exist (NX__)"],
    [
      "Device (DQ) { Name (XY, 1) } Method (N) { Local0 = XY }",
      "Object is not accessible from this scope (XY__)",
    ],
    ["Method (N) { Local0 = \\NX.AB }", "Object does not exist (\\NX.AB)"],
    [
      "Method (N) { Local0 = NX.AB }",
      "One or more objects within the Pathname do not exist (NX.AB)",
    ],
    [
      "Method (N) { Local0 = ^NXY }",
      "Object not found or not accessible from current scope (^NXY)",
    ],
    [
      "Alias (NX, AB)",
      "Object not found or not accessible from current scope (NX__)",
    ],
    [
      "Alias (\\NX, AB)",
      "One or more objects within the Pathname do not exist (\\NX)",
    ],
    [
      'Name (X, EISAID ("PNP0A0G"))',
      'EISAID string must be of the form "UUUXXXX" (3 uppercase, 4 hex digits) (PNP0A0G)',
    ],
    ["Method (N) { If (Debug) {} }", "syntax error and premature End-Of-File"],
    ["Method (N) { Return (Debug) }", "syntax error"],
  ])
    assert.throws(
      () => compile(block(body)),
      (e) => e instanceof AslError && e.reason === reason,
      body,
    );
  for (const body of [
    'Name (X, EISAID ("PNP0a03"))',
    "Method (N) { Debug = 1 Debug++ Local0 = ObjectType (Debug) }",
  ])
    compile(block(body));
  assert.deepEqual(
    compile(block('Name (X, EISAID ("PNP0a03"))')),
    compile(block('Name (X, EISAID ("PNP0A03"))')),
  );
});

test("compile gives iasl's warnings and remarks, by line", () => {
  const warnings = (body) => {
    const out = [];
    compile(
      `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {\nMutex (MX, 0) Event (EV)\n${body}\n}`,
      { warn: (w) => out.push(`${w.line} ${w.level} ${w.id} ${w.reason}`) },
    );
    return out;
  };
  assert.deepEqual(
    warnings(
      [
        "Scope (\\_PR) { Processor (CPU0, 1, 0, 0) {} }",
        "Method (N, 1) { Acquire (MX, 0xFFFF) Acquire (MX, 5) Wait (EV, Arg0) }",
        "Method (_PS0) { Return (1)",
        "Local0 = 1 }",
        "Method (M) { OperationRegion (R, SystemIO, 0x80, 1) }",
        'Device (D) { Name (_HID, "PNP0A03") Method (_REG, 2) {} }',
        "Name (_XYZ, 1) Name (_T_0, 1) Method (_STA, 1) { Return (0) }",
        "Scope (\\_GPE) { Method (_L01, 1) {} }",
      ].join("\n"),
    ),
    [
      "3 warning 3168 Legacy Processor() keyword detected. Use Device() keyword instead.",
      "4 warning 3130 Result is not used, possible operator timeout will be missed",
      "4 warning 3130 Result is not used, possible operator timeout will be missed",
      "5 warning 3141 Missing dependency (_PS0 requires one of _PS1/_PS2/_PS3 in same scope)",
      "5 warning 3104 Reserved method should not return a value (_PS0)",
      "6 warning 3134 Statement is unreachable",
      "6 warning 3144 Method Local is set but never used (Local0)",
      "7 warning 3175 Static OperationRegion should be declared outside control method",
      "7 remark 2120 Control Method should be made Serialized due to creation of named objects within (\\M)",
      "7 remark 2089 Object is not referenced (Name [R___] is within a method [M___])",
      "8 warning 3079 _REG has no corresponding Operation Region",
      "9 warning 3133 Unknown reserved name (_XYZ)",
      "9 remark 2011 Use of compiler reserved name (_T_0)",
      "9 warning 3101 Reserved method has too many arguments (_STA requires 0)",
      "10 warning 3101 Reserved method has too many arguments (_L01 requires 0)",
    ],
  );
  // A local outside a method stops iasl's method analysis, and its
  // warnings of what follows.
  assert.deepEqual(
    warnings("Name (X, 0)\nLocal0 = 1\nLocal1 = 2\nMethod (_XYZ) {}"),
    ["4 remark 2067 Local or Arg used outside a control method"],
  );
  // Given when the compilation fails, too.
  const out = [];
  assert.throws(() =>
    compile(
      `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {\nName (_XYZ, 1)\nName (A, NOPE)\n}`,
      { warn: (w) => out.push(w.id) },
    ),
  );
  assert.deepEqual(out, [3133]);
});

test("compile gives iasl's warnings of methods' control paths", () => {
  const warnings = (body) => {
    const out = [];
    compile(`DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {\n${body}\n}`, {
      warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`),
    });
    return out;
  };
  assert.deepEqual(
    warnings(
      [
        "Method (M, 1) { If (Arg0) { Return (1) } }",
        "Method (N) { Local0 = M (1) }",
        "Method (_STA) { If (One) { Return (0xF) } }",
        "Method (A, 1) { If (Arg0) { Return } Return (1) }",
      ].join("\n"),
    ),
    [
      "2 3115 Not all control paths return a value (\\M)",
      "3 3122 Called method may not always return a value (\\M)",
      "3 3144 Method Local is set but never used (Local0)",
      "4 3115 Not all control paths return a value (\\_STA)",
      "4 3107 Reserved method must return a value (Integer required for _STA)",
      "5 3115 Not all control paths return a value (\\A)",
    ],
  );
  // Paths that all return: an If with an Else, a Switch with a Default,
  // and a While (iasl doesn't look at its predicate).
  assert.deepEqual(
    warnings(
      [
        "Method (B, 1) { If (Arg0) { Return (1) } ElseIf (Arg0 == 2) { Return (2) } Else { Return (3) } }",
        "Method (C, 1) { Switch (Arg0) { Case (1) { Return (1) } Default { Return (2) } } }",
        "Method (D, 1) { While (Arg0) { Return (1) } }",
      ].join("\n"),
    ),
    [
      "3 2119 Control Method marked Serialized (Due to use of Switch operator)",
      "3 3124 Switch expression is not a static Integer/Buffer/String data type, defaulting to Integer",
    ],
  );
});

test("compile gives iasl's warnings of what's unused", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Method (M, 2) {
  Local0 = 1
  Name (X, 1)
  Device (D) {}
  OperationRegion (R, SystemIO, 0x80, 1)
  Field (R, ByteAcc, NoLock, Preserve) { F, 8 }
  Name (Y, 2)
  Return (Arg1 + Y)
}
Method (_PS0, 1) {}
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  assert.deepEqual(
    out.filter((w) => !/ 3175 /.test(w)),
    [
      "2 2120 Control Method should be made Serialized due to creation of named objects within (\\M)",
      "2 2146 Method Argument is never used (Arg0)",
      "3 3144 Method Local is set but never used (Local0)",
      "4 2089 Object is not referenced (Name [X___] is within a method [M___])",
      // An error of iasl 20251212's (6141), a warning since.
      "5 3141 Missing dependency (Device object requires a _HID or _ADR)",
      "11 3141 Missing dependency (_PS0 requires one of _PS1/_PS2/_PS3 in same scope)",
      "11 3101 Reserved method has too many arguments (_PS0 requires 0)",
    ],
  );
});

test("compile gives iasl's remarks of named objects in methods", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Method (M) {
  Name (ABCD, 1)
  Name (ATXY, 2)
  Return (ABCD + ATXY)
}
Method (S, 0, Serialized) { Name (EFGH, 1) Return (EFGH) }
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  // iasl's test of compiler names leaves out ATXY (a T second).
  assert.deepEqual(out, [
    "2 2120 Control Method should be made Serialized due to creation of named objects within (\\M)",
    "3 2173 Creation of named objects within a method is highly inefficient, use globals or method local variables instead (\\M)",
    "7 2173 Creation of named objects within a method is highly inefficient, use globals or method local variables instead (\\S)",
  ]);
});

test("compile gives iasl's remarks of UUIDs, Sleeps and lengths", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Name (U0, ToUUID ("4f248f40-d5e2-499f-834c-27758ea1cd3f"))
Name (U1, ToUUID ("00000000-0000-0000-0000-000000000001"))
Name (P0, Package () {})
Name (P1, Package (2) {1})
Name (P2, Package (One) {})
Name (B0, Buffer (0) {})
Name (B1, Buffer (Zero) {})
Name (SL, 1)
Method (M) { Sleep (1000) Sleep (1001) Sleep (SL) }
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  // A name's Sleep is long to iasl: it reads where the name's text is.
  assert.deepEqual(out, [
    "3 2184 Unknown UUID string",
    "4 2095 Effective AML package length is zero",
    "5 2063 Initializer list shorter than declared package length",
    "7 2008 Effective AML buffer length is zero",
    "10 2159 Very long Sleep, greater than 1 second",
    "10 2159 Very long Sleep, greater than 1 second",
  ]);
});

test("compile gives iasl's warnings of Devices' objects", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Device (A) { Name (_HID, "PNP0C09") Name (_ADR, 0) }
Device (B) { Name (_ADR, 0) Method (_SRS, 1) {} }
Device (C) { If (One) { Name (_ADR, 0) } Method (_PS3) {} }
}`,
    { warn: (w) => out.push(`${w.line} ${w.level} ${w.id} ${w.reason}`) },
  );
  assert.deepEqual(out, [
    "2 warning 3073 Multiple types (Device object requires either a _HID or _ADR, but not both)",
    "3 warning 3141 Missing dependency (Device has a _SRS, missing a _PRS, required)",
    "3 remark 2141 Missing dependency (Device has a _SRS, no corresponding _DIS)",
    "4 warning 3141 Missing dependency (_PS3 requires _PS0 in same scope)",
  ]);
});

test("compile warns of resource tags used as fields of another size", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Device (DV) {
  Name (_HID, "PNP0C09")
  Name (RT, ResourceTemplate () { IO (Decode16, 0x60, 0x60, 1, 1, IOT0) })
  Method (M) {
    CreateWordField (RT, ^IOT0._MIN, A)
    CreateByteField (RT, ^IOT0._MIN, B)
    CreateDWordField (RT, ^IOT0._MAX, C)
    Return (A + B + C)
  }
}
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  assert.deepEqual(out, [
    "7 3128 ResourceTag larger than Field (Size mismatch, Tag: 16 bits, Field: 8 bits)",
    "8 3129 ResourceTag smaller than Field (Size mismatch, Tag: 16 bits, Field: 32 bits)",
  ]);
});

test("compile warns of Externals of other types and stores to themselves", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
External (E1, IntObj)
External (E1, StrObj)
External (N1, IntObj)
Name (N1, "abc")
External (D1, DeviceObj)
Method (D1) { N1 = N1 }
OperationRegion (R, SystemIO, 0, 1)
External (F1, IntObj)
Field (R, ByteAcc, NoLock, Preserve) { F1, 8 }
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  // A field isn't compared with an External before it.
  assert.deepEqual(out, [
    "3 3178 Type mismatch between multiple external declarations detected",
    "4 3176 Type mismatch between external declaration and actual object declaration detected",
    "6 3176 Type mismatch between external declaration and actual object declaration detected",
    "7 3023 Duplicate value in list (Source is the same as Target)",
  ]);
});

test("compile leaves out escapes of NUL and past ASCII, with iasl's warnings", () => {
  const out = [];
  const aml = compile(
    `DefinitionBlock ("", "SSDT", 1, "O", "T", 1) {
Name (S1, "a\\xFFb\\377c\\x7Fd\\177e\\qf")
Name (S2, "\\x")
Method (MA) { MA () Return (Timer) }
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  const s1 = [
    0x08,
    ...Buffer.from("S1__"),
    0x0d,
    ...Buffer.from("abc\x7fd\x7feqf"),
    0,
  ];
  assert.ok(Buffer.from(aml).includes(Buffer.from(s1)));
  assert.deepEqual(out, [
    "2 3055 Invalid Hex/Octal Escape - Non-ASCII or NULL",
    "2 3055 Invalid Hex/Octal Escape - Non-ASCII or NULL",
    "2 3046 Invalid or unknown escape sequence",
    "3 3055 Invalid Hex/Octal Escape - Non-ASCII or NULL",
    "4 2098 Recursive method call (MA__)",
    "4 2132 64-bit return value will be truncated to 32 bits (DSDT or SSDT version < 2)",
  ]);
});

test("compile warns of buffer fields past their buffer's end", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Name (B4, Buffer (4) {})
Name (BD, Buffer () {1, 2})
Method (M, 1) {
  CreateDWordField (B4, 0, F1)
  CreateDWordField (B4, 1, F2)
  CreateWordField (BD, 1, F3)
  CreateField (B4, 25, 8, F4)
  CreateField (B4, 0, 0, F5)
  CreateByteField (Arg0, 9, F6)
  Return (F1 + F2 + F3 + F4 + F5 + F6)
}
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  // A Buffer's length is its initializers' when it has none.
  assert.deepEqual(out, [
    "6 3165 Buffer field extends beyond end of target buffer",
    "7 3165 Buffer field extends beyond end of target buffer",
    "8 3165 Buffer field extends beyond end of target buffer",
    "9 3083 Field length must be non-zero",
  ]);
});

test("compile remarks on reserved names' packages longer than they need", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Device (D) {
  Name (_ADR, 0)
  Name (_UPC, Package () {1, 2, 3, 4, 5})
  Name (_PRT, Package () { Package () {1, 2, 3, 4, 5} })
  Name (_PSD, Package () { Package () {5, 0, 1, 2, 3, 4} })
}
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  assert.deepEqual(out, [
    "4 2106 Invalid package length for reserved name (_UPC: length is 5, only 4 required)",
    "5 2106 Invalid package length for reserved name (_PRT: length is 5, only 4 required)",
    "6 2106 Invalid package length for reserved name (_PSD: length is 6, only 5 required)",
  ]);
});

test("compile warns of empty resource templates, where they end", () => {
  const out = [];
  compile(
    `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Name (R1, ResourceTemplate () {})
Name (R2, ResourceTemplate () {
})
}`,
    { warn: (w) => out.push(`${w.line} ${w.id} ${w.reason}`) },
  );
  assert.deepEqual(out, [
    "2 3150 Empty Resource Template (END_TAG only)",
    "4 3150 Empty Resource Template (END_TAG only)",
  ]);
});

test("compile gives its warnings with force too, as iasl -f does", () => {
  const src = `DefinitionBlock ("", "SSDT", 2, "O", "T", 1) {
Name (XX, 1)
Method (M, 1) { If (Arg0) { Return (1) } }
Method (N) { XX = XX Return (M (1)) }
Device (D) { Name (_ADR, 0) Name (_UPC, Package () {1, 2, 3, 4, 5}) }
}`;
  const with_ = (force) => {
    const out = [];
    compile(src, { force, warn: (w) => out.push(`${w.line} ${w.id}`) });
    return out;
  };
  assert.deepEqual(with_(true), with_(false));
  assert.deepEqual(with_(true), ["3 3115", "4 3023", "4 3122", "5 2106"]);
});

// Data tables, as iasl compiles them: every byte below is iasl 20251212's.

const IASL = { creatorId: "INTL", creatorRevision: 0x20251212 };
const DT_HEADER =
  '[0004]                          Signature : "OEMX"\n[0004]                       Table Length : 00000000\n[0001]                           Revision : 01\n[0001]                           Checksum : 00\n[0006]                             Oem ID : "ACME"\n[0008]                       Oem Table ID : "GENERIC"\n[0004]                       Oem Revision : 00000001\n[0004]                    Asl Compiler ID : "XXXX"\n[0004]              Asl Compiler Revision : 00000000';

test("compile compiles a data table, as iasl does when there's no DefinitionBlock", () => {
  const src =
    '[0004]                          Signature : "OEMX"\n[0004]                       Table Length : 00000000\n[0001]                           Revision : 01\n[0001]                           Checksum : 00\n[0006]                             Oem ID : "ACME"\n[0008]                       Oem Table ID : "GENERIC"\n[0004]                       Oem Revision : 00000001\n[0004]                    Asl Compiler ID : "XXXX"\n[0004]              Asl Compiler Revision : 00000000\n\n                                  Label : Start\n                                  UINT8 : 12\n                                 UINT16 : ($End - $Start) * 2\n                                 UINT24 : 0x123456\n                                 UINT32 : (1 << 4) | 3   // a comment\n                                 String : "ab"\n                                Unicode : "A"\n                                 Buffer : 01 02 [03] 04\n                                   GUID : 12345678-9abc-def0-1122-334455667788\n                                  Label : End\n                                 UINT64 : FFFFFFFFFFFFFFFF\n';
  assert.equal(
    hex(compile(src, IASL)),
    "4f454d584f000000012141434d45000047454e455249430001000000494e544c121225201246005634121300000061620041000000010278563412bc9af0de1122334455667788ffffffffffffffff",
  );
  // The compiler's ID and revision are its own, as iasl's are.
  assert.equal(hex(compile(src).subarray(28, 36)), "41434a5301000000");
});

test("compile compiles a data table's subtables, flags and checksum", () => {
  assert.equal(
    hex(
      compile(
        'Signature : "HPET"\nTable Length : 0\nRevision : 01\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "HPETTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nHardware Block ID : 8086A201\nSpace ID : 00\nBit Width : 40\nBit Offset : 00\nEncoded Access Width : 00\nAddress : FED00000\nSequence Number : 00\nMinimum Clock Ticks : 0080\nFlags (decoded below) : 00\n4K Page Protect : 1\n64K Page Protect : 0\n',
        IASL,
      ),
    ),
    "4850455438000000019441434d4500004850455454424c0001000000494e544c1212252001a28680004000000000d0fe0000000000800001",
  );
  assert.equal(
    hex(
      compile(
        '[0008] Signature : "RSD PTR "\n[0001] Checksum : 00\n[0006] Oem ID : "ACME"\n[0001] Revision : 02\n[0004] RSDT Address : 7FFE1234\n[0004] Length : 00000000\n[0008] XSDT Address : 000000007FFE5678\n[0001] Extended Checksum : 00\n[0003] Reserved : 000000\n',
        IASL,
      ),
    ),
    "52534420505452200641434d450000023412fe7f240000007856fe7f0000000091000000",
  );
  assert.equal(
    hex(
      compile(
        '[0004] Signature : "FACS"\n[0004] Length : 00000040\n[0004] Hardware Signature : 12345678\n[0004] 32 Firmware Waking Vector : 00000000\n[0004] Global Lock : 00000000\n[0004] Flags (decoded below) : 00000000\n       S4BIOS Support Present : 1\n   64-bit Wake Supported (V2) : 0\n[0008] 64 Firmware Waking Vector : 0000000000000000\n[0001] Version : 02\n[0003] Reserved : 000000\n[0004] OspmFlags (decoded below) : 00000000\n       64-bit Wake Env Required (V2) : 1\n',
        IASL,
      ),
    ),
    "46414353400000007856341200000000000000000100000000000000000000000200000001000000000000000000000000000000000000000000000000000000",
  );
});

test("compile refuses what iasl refuses in a data table, with its first error", () => {
  const cases = [
    [
      "UINT8 : 100",
      10,
      "Integer too large for target (0000000000000100 - max 1 bytes)",
    ],
    ["UINT16 : $Nope", 10, "Label is undefined ($Nope)"],
    ["UINT8 : 4 / 0", 10, "Expression contains divide-by-zero"],
    ["UINT8 : (1", 10, "syntax error"],
    [
      "GUID : 1234",
      10,
      'UUID string must be of the form "aabbccdd-eeff-gghh-iijj-kkllmmnnoopp" (1234)',
    ],
    [
      "BUF16 : 01 02",
      10,
      "Invalid buffer initializer list (Found 2 values, must match expected count: 16)",
    ],
    [
      "Buffer : 01 2 03",
      10,
      "Invalid element in buffer initializer list (2 03)",
    ],
    ["Frob : 1", 10, 'Invalid Field Name (Generic data type "Frob" not found)'],
  ];
  for (const [body, line, reason] of cases) {
    assert.throws(
      () => compile(`${DT_HEADER}\n${body}\n`, IASL),
      (e) => e instanceof AslError && e.line === line && e.reason === reason,
      body,
    );
  }
  assert.throws(
    () =>
      compile(
        'Signature : "SLIT"\nTable Length : 0\nRevision : 01\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "SLITTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nLocalities : 0000000000000002\nLocality   0 : 0A 14\nLocality   1 : 14 0A\nLocality   2 : 14 0A\n',
        IASL,
      ),
    (e) =>
      e.line === 13 &&
      e.reason ===
        "Invalid entry initializer list (Found 3 entries, must match LocalityCount: 2)",
  );
  // With force, what's refused is compiled as iasl -f compiles it: an
  // expression that isn't one is the last one's value.
  assert.equal(
    hex(
      compile(`${DT_HEADER}\nUINT8 : (1\n`, { ...IASL, force: true }).subarray(
        36,
      ),
    ),
    "12",
  );
});

test("compile compiles data tables' typed subtables, as iasl: MADT, DMAR", () => {
  assert.equal(
    hex(
      compile(
        'Signature : "APIC"\nTable Length : 0\nRevision : 05\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "MADTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nLocal Apic Address : FEE00000\nFlags (decoded below) : 00000001\nPC-AT Compatibility : 1\nSubtable Type : 00\nLength : 08\nProcessor ID : 00\nLocal Apic ID : 00\nFlags (decoded below) : 00000001\nProcessor Enabled : 1\nRuntime Online Capable : 0\nSubtable Type : 01\nLength : 0C\nI/O Apic ID : 02\nReserved : 00\nAddress : FEC00000\nInterrupt : 00000000\n',
        IASL,
      ),
    ),
    "4150494340000000052a41434d4500004d41445454424c0001000000494e544c121225200000e0fe010000000008000001000000010c02000000c0fe00000000",
  );
  // A device scope, its PCI path, and the lengths of what holds them.
  assert.equal(
    hex(
      compile(
        'Signature : "DMAR"\nTable Length : 0\nRevision : 01\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "MADTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nHost Address Width : 26\nFlags : 05\nReserved : 00 00 00 00 00 00 00 00 00 00\nSubtable Type : 0000\nLength : 0018\nFlags : 00\nSize (decoded below) : 00\nSize (pages, log2) : 0\nPCI Segment Number : 0000\nRegister Base Address : 00000000FED90000\nDevice Scope Type : 01\nEntry Length : 08\nFlags : 00\nReserved : 00\nEnumeration ID : 00\nPCI Bus Number : 00\nPCI Path : 02,00\n',
        IASL,
      ),
    ),
    "444d41524800000001af41434d4500004d41445454424c0001000000494e544c1212252026050000000000000000000000001800000000000000d9fe000000000108000000000200",
  );
});

test("a data table's errors are reported by line, as iasl lists them", () => {
  // The header's Reserved is found wrong first, but its type is on the line before.
  assert.throws(
    () =>
      compile(
        'Signature : "ASF!"\nTable Length : 0\nRevision : 20\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "MADTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nSubtable Type : 76\nReserved : 01\nLength : 0010\n',
        IASL,
      ),
    (e) => e.line === 10 && e.reason === "Unknown subtable type (ASF!)",
  );
});

test("compile compiles data tables whose fields count or place their subtables, as iasl", () => {
  // A machine check source with the bank its count says it has.
  assert.equal(
    hex(
      compile(
        'Signature : "HEST"\nTable Length : 0\nRevision : 1\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "TESTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nError Source Count : 00000001\nSubtable Type : 0000\nSource Id : 0001\nReserved1 : 00\nFlags (decoded below) : 00\nFirmware First : 0\nGHES Assist : 0\nEnabled : 01\nRecords To Preallocate : 00\nMax Sections Per Record : 00\nGlobal Capability Data : 00\nGlobal Control Data : 00\nNum Hardware Banks : 01\nReserved2 : 00\nBank Number : 03\nClear Status On Init : 00\nStatus Format : 00\nReserved : 00\nControl Register : 00\nControl Data : 00\nStatus Register : 00\nAddress Register : 00\nMisc Register : 00\n',
        IASL,
      ),
    ),
    "484553546c000000017f41434d4500005445535454424c0001000000494e544c12122520010000000000010000000001000000000000000000000000000000000000000000000000010000000000000003000000000000000000000000000000000000000000000000000000",
  );
  // A PCIe endpoint: its path's and vendor data's offsets and lengths are iasl's to set.
  assert.equal(
    hex(
      compile(
        'Signature : "SDEV"\nTable Length : 0\nRevision : 1\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "TESTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nSubtable Type : 01\nFlags (decoded below) : 00\nAllow handoff to unsecure OS : 0\nSecure access components present : 0\nLength : 0000\nSegment : 0000\nStart Bus : 00\nPath Offset : 00\nPath Length : 00\nVendor Data Offset : 00\nVendor Data Length : 00\nDevice : 1F\nFunction : 03\nDevice : 00\nFunction : 01\nVendor Data : 0A 0B 0C\n',
        IASL,
      ),
    ),
    "534445563b000000013241434d4500005445535454424c0001000000494e544c12122520010017000000000010000400140003001f0300010a0b0c",
  );
});

test("compile's SLIT is iasl's: one row's buffer for every row, and no more memory than it may have", () => {
  // The second row is in error, and keeps the first's bytes, as iasl's does under force.
  assert.equal(
    hex(
      compile(
        'Signature : "SLIT"\nTable Length : 0\nRevision : 01\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "TESTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nLocalities : 0000000000000002\nLocality   0 : 0A 14\nLocality   1 : 14\n',
        { ...IASL, force: true },
      ),
    ),
    "534c495430000000017c41434d4500005445535454424c0001000000494e544c1212252002000000000000000a140a14",
  );
  // A count of localities past what may be allocated fails, at the source's end, as iasl's allocator does.
  assert.throws(
    () =>
      compile(
        'Signature : "SLIT"\nTable Length : 0\nRevision : 01\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "TESTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nLocalities : 00000000FFFFFFF0\nLocality   0 : 0A 14\n',
        IASL,
      ),
    (e) => e.line === 11 && e.reason === "Memory allocation failure",
  );
});

test("compile compiles VIOT, PPTT and DRTM as iasl, counts and lengths included", () => {
  // VIOT
  assert.equal(
    hex(
      compile(
        'Signature : "VIOT"\nTable Length : 00000080\nRevision : 00\nChecksum : 52\nOem ID : "INTEL "\nOem Table ID : "Template"\nOem Revision : 00000000\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20210105\nNode count : 0004\nNode offset : 0030\nReserved : 0000000000000000\nType : 01\nReserved : 00\nLength : 0018\nEndpoint start : 00000000\nPCI Segment start : 0000\nPCI Segment end : 0000\nPCI BDF start : 0000\nPCI BDF end : FFFF\nOutput node : 0060\nReserved : 000000000000\nType : 02\nReserved : 00\nLength : 0018\nEndpoint : 00010000\nBase address : 000000001C000000\nOutput node : 0070\nReserved : 000000000000\nType : 03\nReserved : 00\nLength : 0010\nPCI Segment : 0000\nPCI BDF number : 0000\nReserved : 0000000000000000\nType : 04\nReserved : 00\nLength : 0010\nReserved : 00000000\nBase address : 000000001D000000\n',
        IASL,
      ),
    ),
    "56494f54800000000030494e54454c2054656d706c61746500000000494e544c121225200400300000000000000000000100180000000000000000000000ffff600000000000000002001800000001000000001c0000000070000000000000000300100000000000000000000000000004001000000000000000001d00000000",
  );
  // PPTT
  assert.equal(
    hex(
      compile(
        'Signature : "PPTT"\nTable Length : 00000076\nRevision : 03\nChecksum : CB\nOem ID : "INTEL "\nOem Table ID : "TEMPLATE"\nOem Revision : 00000001\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20250807\nSubtable Type : 00\nLength : 18\nReserved : 0000\nFlags (decoded below) : 00000000\nPhysical package : 0\nACPI Processor ID valid : 0\nProcessor is a thread : 0\nNode is a leaf : 0\nIdentical Implementation : 0\nParent : 00000000\nACPI Processor ID : 00000000\nPrivate Resource Number : 00000001\nPrivate Resource : 00000000\nSubtable Type : 01\nLength : 1C\nReserved : 0000\nFlags (decoded below) : 00000080\nSize valid : 0\nNumber of Sets valid : 0\nAssociativity valid : 0\nAllocation Type valid : 0\nCache Type valid : 0\nWrite Policy valid : 0\nLine Size valid : 0\nCache ID valid : 1\nNext Level of Cache : 00000000\nSize : 00000000\nNumber of Sets : 00000000\nAssociativity : 00\nAttributes : 00\nAllocation Type : 0\nCache Type : 0\nWrite Policy : 0\nLine Size : 0000\nCache ID : 0C00010D\nSubtable Type : 02\nLength : 1E\nReserved : 0000\nVendor ID : 00000000\nLevel1 ID : 0000000000000000\nLevel2 ID : 0000000000000000\nMajor revision : 0000\nMinor revision : 0000\nSpin revision : 0000\n',
        IASL,
      ),
    ),
    "505054547600000003b6494e54454c2054454d504c41544501000000494e544c12122520001800000000000000000000000000000100000000000000011c000080000000000000000000000000000000000000000d01000c021e00000000000000000000000000000000000000000000000000000000",
  );
  // DRTM
  assert.equal(
    hex(
      compile(
        'Signature : "DRTM"\nTable Length : 00000094\nRevision : 01\nChecksum : B9\nOem ID : "INTEL "\nOem Table ID : "TEMPLATE"\nOem Revision : 00000001\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20150410\nEntry Base Address : 0000000000000000\nEntry Length : 0000000000000000\nEntry 32 : 00000000\nEntry 64 : 0000000000000000\nExit Address : 0000000000000000\nLog Area Start : 0000000000000000\nLog Area Length : 00000000\nArch Dependent Address : 0000000000000000\nFlags (decoded below) : 00000000\nNamespace in TCB : 0\nGap Code on S3 Resume : 0\nGap Code on DLME_Exit : 0\nPCR_Authorities Changed : 0\nValidated Table Count : 00000001\nTable Address : 0000000000000000\nResource Count : 00000001\nSize : 00000000000000\nType : 00\nResource Type : 0\nProtections : 0\nAddress : 0000000000000000\nDLME Platform Id Length : 00000000\nDLME Platform Id : 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00\n',
        IASL,
      ),
    ),
    "4452544d940000000199494e54454c2054454d504c41544501000000494e544c1212252000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000",
  );
});

test("compile compiles RHCT and ERDT as iasl, and refuses MPAM's unknown locator type as it does", () => {
  // RHCT
  assert.equal(
    hex(
      compile(
        'Signature : "RHCT"\nTable Length : 00000096\nRevision : 01\nChecksum : 6D\nOem ID : "OEMCA"\nOem Table ID : "TEMPLATE"\nOem Revision : 00000001\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20250404\nFlags : 00000000\nTimer Base Frequency : 0000000000989680\nNumber of nodes : 00000004\nOffset to the node array : 00000038\nSubtable Type : 0000\nLength : 0034\nRevision : 0001\nISA string length : 002B\nISA string : "rv64imafdch_zicsr_zifencei_zba_zbb_zbc_zbs"\nOptional Padding : 00\nSubtable Type : 0001\nLength : 000A\nRevision : 0001\nReserved : 00\nCBOM Block Size : 06\nCBOP Block Size : 06\nCBOZ Block Size : 06\nSubtable Type : 0002\nLength : 0008\nRevision : 0001\nReserved : 00\nMMU Type : 02\nSubtable Type : FFFF\nLength : 0018\nRevision : 0001\nNumber of offsets : 0003\nProcessor UID : 00000000\nNodes : 0000003B\nNodes : 0000006C\nNodes : 00000076\n',
        IASL,
      ),
    ),
    "524843549600000001514f454d43410054454d504c41544501000000494e544c1212252000000000809698000000000004000000380000000000340001002b0072763634696d61666463685f7a696373725f7a6966656e6365695f7a62615f7a62625f7a62635f7a6273000001000a000100000606060200080001000002ffff180001000300000000003b0000006c00000076000000",
  );
  // ERDT
  assert.equal(
    hex(
      compile(
        'Signature : "ERDT"\nTable Length : 00000644\nRevision : 01\nChecksum : 78\nOem ID : "INTEL"\nOem Table ID : "INTEL ID"\nOem Revision : 00000002\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20230628\nMaximum supported CLOSID : 0000000F\nReserved : 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 \\\n00 00 00 00 00 00 00 00\nType : 00\nLength : 00D2\nFlags (decoded below) : 0001\nL3 Domain : 1\nI/O L3 Domain : 0\nI/O L3 Slices : 0000\nI/O L3 Sets : 00\nI/O L3 Ways : 00\nReserved : 0000000000000000\nDomain ID : 0000\nMaximum supported RMID : 0000010F\nControl Register Base Address : 00001FFFF7FC0000\nControl Register Base Size : 0001\nType : 01\nLength : 0018\nReserved : 0000\nDomain ID : 0000\nX2ApicID : 00000000\nX2ApicID : 00000002\nX2ApicID : 00000008\nX2ApicID : 0000000A\nType : 03\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMT Register Base Address : 00001FFFF7FB1000\nCMT Register Size : 00000004\nClump Size : 0008\nClump Stride : 0200\nUpscale factor : 0000000000011000\nType : 04\nLength : 0038\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nMBM Register Base Address : 00001FFFF7FC8000\nMBM Register Size : 00000010\nMBM Counter Width : 18\nUpscale factor : 0000000000011000\nReserved : 00000000000000\nCorr Factor List Length : 00000000\nType : 05\nLength : 0030\nReserved : 0000\nFlags : 0007\nRegister Index Function : 01\nReserved : 00000000000000\nMBA Register Opt Base Address : 00001FFFF7FC1000\nMBA Register Min Base Address : 00001FFFF7FC3000\nMBA Register Max Base Address : 00001FFFF7FC2000\nMBA Register Size : 00000001\nMBA Control Range : 00000008\nType : 00\nLength : 00D2\nFlags (decoded below) : 0001\nL3 Domain : 1\nI/O L3 Domain : 0\nI/O L3 Slices : 0000\nI/O L3 Sets : 00\nI/O L3 Ways : 00\nReserved : 0000000000000000\nDomain ID : 0001\nMaximum supported RMID : 0000010F\nControl Register Base Address : 00001FFFF7EC0000\nControl Register Base Size : 0001\nType : 01\nLength : 0018\nReserved : 0000\nDomain ID : 0001\nX2ApicID : 00000100\nX2ApicID : 00000102\nX2ApicID : 00000108\nX2ApicID : 0000010A\nType : 03\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMT Register Base Address : 00001FFFF7EB1000\nCMT Register Size : 00000004\nClump Size : 0008\nClump Stride : 0200\nUpscale factor : 0000000000011000\nType : 04\nLength : 0038\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nMBM Register Base Address : 00001FFFF7EC8000\nMBM Register Size : 00000010\nMBM Counter Width : 18\nUpscale factor : 0000000000011000\nReserved : 00000000000000\nCorr Factor List Length : 00000000\nType : 05\nLength : 0030\nReserved : 0000\nFlags : 0007\nRegister Index Function : 01\nReserved : 00000000000000\nMBA Register Opt Base Address : 00001FFFF7EC1000\nMBA Register Min Base Address : 00001FFFF7EC3000\nMBA Register Max Base Address : 00001FFFF7EC2000\nMBA Register Size : 00000001\nMBA Control Range : 00000008\nType : 00\nLength : 00D2\nFlags (decoded below) : 0001\nL3 Domain : 1\nI/O L3 Domain : 0\nI/O L3 Slices : 0000\nI/O L3 Sets : 00\nI/O L3 Ways : 00\nReserved : 0000000000000000\nDomain ID : 0002\nMaximum supported RMID : 0000010F\nControl Register Base Address : 00001FFFF7DC0000\nControl Register Base Size : 0001\nType : 01\nLength : 0018\nReserved : 0000\nDomain ID : 0002\nX2ApicID : 00000200\nX2ApicID : 00000202\nX2ApicID : 00000208\nX2ApicID : 0000020A\nType : 03\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMT Register Base Address : 00001FFFF7DB1000\nCMT Register Size : 00000004\nClump Size : 0008\nClump Stride : 0200\nUpscale factor : 0000000000011000\nType : 04\nLength : 0038\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nMBM Register Base Address : 00001FFFF7DC8000\nMBM Register Size : 00000010\nMBM Counter Width : 18\nUpscale factor : 0000000000011000\nReserved : 00000000000000\nCorr Factor List Length : 00000000\nType : 05\nLength : 0030\nReserved : 0000\nFlags : 0007\nRegister Index Function : 01\nReserved : 00000000000000\nMBA Register Opt Base Address : 00001FFFF7DC1000\nMBA Register Min Base Address : 00001FFFF7DC3000\nMBA Register Max Base Address : 00001FFFF7DC2000\nMBA Register Size : 00000001\nMBA Control Range : 00000008\nType : 00\nLength : 00D2\nFlags (decoded below) : 0001\nL3 Domain : 1\nI/O L3 Domain : 0\nI/O L3 Slices : 0000\nI/O L3 Sets : 00\nI/O L3 Ways : 00\nReserved : 0000000000000000\nDomain ID : 0003\nMaximum supported RMID : 0000010F\nControl Register Base Address : 00001FFFF7CC0000\nControl Register Base Size : 0001\nType : 01\nLength : 0018\nReserved : 0000\nDomain ID : 0003\nX2ApicID : 00000300\nX2ApicID : 00000302\nX2ApicID : 00000308\nX2ApicID : 0000030A\nType : 03\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMT Register Base Address : 00001FFFF7CB1000\nCMT Register Size : 00000004\nClump Size : 0008\nClump Stride : 0200\nUpscale factor : 0000000000011000\nType : 04\nLength : 0038\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nMBM Register Base Address : 00001FFFF7CC8000\nMBM Register Size : 00000010\nMBM Counter Width : 18\nUpscale factor : 0000000000011000\nReserved : 00000000000000\nCorr Factor List Length : 00000000\nType : 05\nLength : 0030\nReserved : 0000\nFlags : 0007\nRegister Index Function : 01\nReserved : 00000000000000\nMBA Register Opt Base Address : 00001FFFF7CC1000\nMBA Register Min Base Address : 00001FFFF7CC3000\nMBA Register Max Base Address : 00001FFFF7CC2000\nMBA Register Size : 00000001\nMBA Control Range : 00000008\nType : 00\nLength : 0192\nFlags (decoded below) : 0002\nL3 Domain : 0\nI/O L3 Domain : 1\nI/O L3 Slices : 0010\nI/O L3 Sets : 0B\nI/O L3 Ways : 08\nReserved : 0000000000000000\nDomain ID : 0010\nMaximum supported RMID : 0000007F\nControl Register Base Address : 00001FFFF6B8B000\nControl Register Base Size : 0001\nType : 02\nLength : 00D8\nReserved : 0000\nDomain ID : 0010\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 02\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 02\nPath : 01\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 03\nPath : 00\nPCIType : 02\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 04\nPath : 00\nPCIType : 01\nLength : 0A\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 04\nPath : 00\nPath : 00\nPath : 00\nPCIType : 02\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 05\nPath : 00\nPCIType : 01\nLength : 0A\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 05\nPath : 00\nPath : 00\nPath : 00\nPCIType : 02\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 06\nPath : 00\nPCIType : 01\nLength : 0A\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 06\nPath : 00\nPath : 00\nPath : 00\nPCIType : 02\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 07\nPath : 00\nPCIType : 01\nLength : 0A\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 07\nPath : 00\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 1F\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 1F\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 00\nPath : 1F\nPath : 05\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 0D\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 0E\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 0F\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 10\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 10\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 60\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : 60\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : B0\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0000\nReserved : 00\nStartBus : B0\nPath : 00\nPath : 04\nType : 07\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMRD Register Base Address : 00001FFFF6B8B000\nCMRD Register Size : 00000010\nRegister Offset : 0500\nClump Size : 0008\nUpscale factor : 000000000007FFF8\nType : 08\nLength : 0040\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nIBRD Register Base Address : 00001FFFF6B8B000\nIBRD Register Size : 00000010\nTotalBw Offset : 0300\nIO Miss Offset : 0400\nTotalBw Clump : 0008\nIO Miss Clump : 0008\nReserved : 00000000000000\nCounter Width : 28\nUpscale factor : 000000000007FFF8\nCorr Factor List Length : 00000000\nType : 0A\nLength : 0028\nReserved : 00000000\nFlags : 00000002\nContentionMask : 00000000\nRegister Index Function : 01\nRegister Index Function : 00000000000000\nCARD Register Base Address : 00001FFFF6B8B000\nCARD Register Size : 00000010\nCARD Register Offset : 0200\nCARD Register Block Size : 0010\nType : 00\nLength : 012A\nFlags (decoded below) : 0002\nL3 Domain : 0\nI/O L3 Domain : 1\nI/O L3 Slices : 0010\nI/O L3 Sets : 0B\nI/O L3 Ways : 08\nReserved : 0000000000000000\nDomain ID : 0011\nMaximum supported RMID : 0000007F\nControl Register Base Address : 00001FFFF638B000\nControl Register Base Size : 0001\nType : 02\nLength : 0070\nReserved : 0000\nDomain ID : 0011\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 00\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 00\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 00\nPath : 02\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 00\nPath : 02\nPath : 01\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 0D\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 0E\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 0F\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 10\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 10\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 60\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : 60\nPath : 00\nPath : 04\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : B0\nPath : 00\nPath : 00\nPCIType : 01\nLength : 08\nSegment : 0001\nReserved : 00\nStartBus : B0\nPath : 00\nPath : 04\nType : 07\nLength : 0030\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nCMRD Register Base Address : 00001FFFF638B000\nCMRD Register Size : 00000010\nRegister Offset : 0500\nClump Size : 0008\nUpscale factor : 000000000007FFF8\nType : 08\nLength : 0040\nReserved : 00000000\nFlags : 00000000\nRegister Index Function : 01\nReserved : 00 00 00 00 00 00 00 00 00 00 00\nIBRD Register Base Address : 00001FFFF638B000\nIBRD Register Size : 00000010\nTotalBw Offset : 0300\nIO Miss Offset : 0400\nTotalBw Clump : 0008\nIO Miss Clump : 0008\nReserved : 00000000000000\nCounter Width : 28\nUpscale factor : 000000000007FFF8\nCorr Factor List Length : 00000000\nType : 0A\nLength : 0028\nReserved : 00000000\nFlags : 00000002\nContentionMask : 00000000\nRegister Index Function : 01\nRegister Index Function : 00000000000000\nCARD Register Base Address : 00001FFFF638B000\nCARD Register Size : 00000010\nCARD Register Offset : 0200\nCARD Register Block Size : 0010\n',
        IASL,
      ),
    ),
    "45524454440600000180494e54454c00494e54454c20494402000000494e544c121225200f0000000000000000000000000000000000000000000000000000000000d200010000000000000000000000000000000f0100000000fcf7ff1f0000010001001800000000000000000002000000080000000a0000000300300000000000000000000100000000000000000000000010fbf7ff1f0000040000000800000200100100000000000400380000000000000000000100000000000000000000000080fcf7ff1f0000100000001800100100000000000000000000000000000000050030000000070001000000000000000010fcf7ff1f00000030fcf7ff1f00000020fcf7ff1f000001000000080000000000d200010000000000000000000000000001000f0100000000ecf7ff1f0000010001001800000001000001000002010000080100000a0100000300300000000000000000000100000000000000000000000010ebf7ff1f0000040000000800000200100100000000000400380000000000000000000100000000000000000000000080ecf7ff1f0000100000001800100100000000000000000000000000000000050030000000070001000000000000000010ecf7ff1f00000030ecf7ff1f00000020ecf7ff1f000001000000080000000000d200010000000000000000000000000002000f0100000000dcf7ff1f0000010001001800000002000002000002020000080200000a0200000300300000000000000000000100000000000000000000000010dbf7ff1f0000040000000800000200100100000000000400380000000000000000000100000000000000000000000080dcf7ff1f0000100000001800100100000000000000000000000000000000050030000000070001000000000000000010dcf7ff1f00000030dcf7ff1f00000020dcf7ff1f000001000000080000000000d200010000000000000000000000000003000f0100000000ccf7ff1f0000010001001800000003000003000002030000080300000a0300000300300000000000000000000100000000000000000000000010cbf7ff1f0000040000000800000200100100000000000400380000000000000000000100000000000000000000000080ccf7ff1f0000100000001800100100000000000000000000000000000000050030000000070001000000000000000010ccf7ff1f00000030ccf7ff1f00000020ccf7ff1f0000010000000800000000009201020010000b08000000000000000010007f00000000b0b8f6ff1f000001000200d80000001000010800000000000001080000000000040108000000000200010800000000020101080000000003000208000000000400010a00000000040000000208000000000500010a00000000050000000208000000000600010a00000000060000000208000000000700010a00000000070000000108000000001f000108000000001f040108000000001f0501080000000d000001080000000e000001080000000f000001080000001000000108000000100004010800000060000001080000006000040108000000b000000108000000b0000407003000000000000000000001000000000000000000000000b0b8f6ff1f00001000000000050800f8ff07000000000008004000000000000000000001000000000000000000000000b0b8f6ff1f00001000000000030004080008000000000000000028f8ff070000000000000000000a002800000000000200000000000000010000000000000000b0b8f6ff1f0000100000000002100000002a01020010000b08000000000000000011007f00000000b038f6ff1f000001000200700000001100010801000000000001080100000000040108010000000200010801000000020101080100000d000001080100000e000001080100000f000001080100001000000108010000100004010801000060000001080100006000040108010000b000000108010000b0000407003000000000000000000001000000000000000000000000b038f6ff1f00001000000000050800f8ff07000000000008004000000000000000000001000000000000000000000000b038f6ff1f00001000000000030004080008000000000000000028f8ff070000000000000000000a002800000000000200000000000000010000000000000000b038f6ff1f00001000000000021000",
  );
  // iasl's case for type 0xFF falls into its error for a type it doesn't know.
  assert.throws(
    () =>
      compile(
        'Signature : "MPAM"\nTable Length : 000000FC\nRevision : 02\nChecksum : 35\nOem ID : "HISI  "\nOem Table ID : "TEMPLATE"\nOem Revision : 00000002\nAsl Compiler ID : "INTL"\nAsl Compiler Revision : 20230628\nLength : 0060\nInterface type : 00\nReserved : 00\nIdentifier : 00000001\nBase address : 00000000C0000000\nMMIO size : 00010000\nOverflow interrupt : 00000000\nOverflow interrupt flags : 00000000\nReserved1 : 00000000\nOverflow interrupt affinity : 00000000\nError interrupt : 00000000\nError interrupt flags : 00000000\nReserved2 : 00000000\nError interrupt affinity : 00000000\nMAX_NRDY_USEC : 00000032\nHardware ID of linked device : ""\nInstance ID of linked device : 00000000\nNumber of resource nodes : 00000001\nIdentifier : 00000011\nRIS Index : 00\nReserved1 : 0000\nLocator type : FF\nProximity domain : 0000000000000020\nReserved : 00000000\nNumber of functional dependencies : 00000000\nLength : 0078\nInterface type : 00\nReserved : 00\nIdentifier : 00000002\nBase address : 00000000D0000000\nMMIO size : 00010000\nOverflow interrupt : 00000000\nOverflow interrupt flags : 00000000\nReserved1 : 00000000\nOverflow interrupt affinity : 00000000\nError interrupt : 00000000\nError interrupt flags : 00000000\nReserved2 : 00000000\nError interrupt affinity : 00000000\nMAX_NRDY_USEC : 00000032\nHardware ID of linked device : ""\nInstance ID of linked device : 00000000\nNumber of resource nodes : 00000002\nIdentifier : 00000012\nRIS Index : 00\nReserved1 : 0000\nLocator type : 00\nCache reference : 0000000000000001\nReserved : 00000000\nNumber of functional dependencies : 00000000\nIdentifier : 00000013\nRIS Index : 01\nReserved1 : 0000\nLocator type : 00\nCache reference : 0000000000000002\nReserved : 00000000\nNumber of functional dependencies : 00000000\n',
        IASL,
      ),
    (e) =>
      e.line === 10 &&
      e.reason === "Unknown subtable type (Resource Locator Type)",
  );
});

test("compile compiles IORT as iasl, its offsets and counts included, and refuses its unsupported revisions", () => {
  // iasl -T IORT's template, as it writes it.
  const iort =
    '/*\n * Intel ACPI Component Architecture\n * iASL Compiler/Disassembler version 20251212 (64-bit version)\n * Copyright (c) 2000 - 2025 Intel Corporation\n * \n * Template for [IORT] ACPI Table (static data table)\n * Format: [ByteLength]  FieldName : HexFieldValue\n */\n[0004]                          Signature : "IORT"    [IO Remapping Table]\n[0004]                       Table Length : 0000023C\n[0001]                           Revision : 05\n[0001]                           Checksum : CB\n[0006]                             Oem ID : "INTEL "\n[0008]                       Oem Table ID : "Template"\n[0004]                       Oem Revision : 00000000\n[0004]                    Asl Compiler ID : "INTL"\n[0004]              Asl Compiler Revision : 20211217\n\n[0004]                         Node Count : 00000007\n[0004]                        Node Offset : 00000034\n[0004]                           Reserved : 00000000\n[0004]                   Optional Padding : 49 4F 52 54                                     /* IORT */\\\n\n[0001]                               Type : 00\n[0002]                             Length : 0018\n[0001]                           Revision : 01\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000000\n[0004]                     Mapping Offset : 00000000\n\n[0004]                           ItsCount : 00000001\n[0004]                        Identifiers : 00000000\n\n[0001]                               Type : 01\n[0002]                             Length : 0080\n[0001]                           Revision : 04\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 0000006C\n\n[0004]                         Node Flags : 00000000\n[0008]                  Memory Properties : [IORT Memory Access Properties]\n[0004]                    Cache Coherency : 00000000\n[0001]              Hints (decoded below) : 00\n                                Transient : 0\n                           Write Allocate : 0\n                            Read Allocate : 0\n                                 Override : 0\n[0002]                           Reserved : 0000\n[0001]       Memory Flags (decoded below) : 00\n                                Coherency : 0\n                         Device Attribute : 0\n            Ensured Coherency of Accesses : 0\n[0001]                  Memory Size Limit : 00\n[0015]                        Device Name : "\\_SB.PCI0.DEV0"\n[0064]                            Padding : 49 4F 52 54 3C 02 00 00 05 CB 49 4E 54 45 4C 20 /* IORT<.....INTEL  */\\\n/* 088h 0136  16 */                            54 65 6D 70 6C 61 74 65 00 00 00 00 49 4E 54 4C /* Template....INTL */\\\n/* 098h 0152  16 */                            17 12 21 20 07 00 00 00 34 00 00 00 00 00 00 00 /* ..! ....4....... */\\\n/* 0A8h 0168  16 */                            49 4F 52 54 00 18 00 01 00 00 00 00 00 00 00 00 /* IORT............ */\\\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000000\n                           Single Mapping : 0\n\n[0001]                               Type : 02\n[0002]                             Length : 0038\n[0001]                           Revision : 04\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 00000024\n\n[0008]                  Memory Properties : [IORT Memory Access Properties]\n[0004]                    Cache Coherency : 00000000\n[0001]              Hints (decoded below) : 00\n                                Transient : 0\n                           Write Allocate : 0\n                            Read Allocate : 0\n                                 Override : 0\n[0002]                           Reserved : 0000\n[0001]       Memory Flags (decoded below) : 00\n                                Coherency : 0\n                         Device Attribute : 0\n            Ensured Coherency of Accesses : 0\n[0004]                      ATS Attribute : 00000000\n[0004]                 PCI Segment Number : 00000000\n[0001]                  Memory Size Limit : 00\n[0002]                 PASID Capabilities : 0000\n[0001]                           Reserved : 00\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000000\n                           Single Mapping : 0\n\n[0001]                               Type : 03\n[0002]                             Length : 0060\n[0001]                           Revision : 03\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 0000004C\n\n[0008]                       Base Address : 0000000000000000\n[0008]                               Span : 0000000000000000\n[0004]                              Model : 00000000\n[0004]              Flags (decoded below) : 00000000\n                            DVM Supported : 0\n                            Coherent Walk : 0\n[0004]            Global Interrupt Offset : 0000003C\n[0004]            Context Interrupt Count : 00000000\n[0004]           Context Interrupt Offset : 0000004C\n[0004]                PMU Interrupt Count : 00000000\n[0004]               PMU Interrupt Offset : 0000004C\n\n[0004]                            NSgIrpt : 00000000\n[0004]      NSgIrpt Flags (decoded below) : 00000000\n                           Edge Triggered : 0\n[0004]                         NSgCfgIrpt : 00000000\n[0004]   NSgCfgIrpt Flags (decoded below) : 00000000\n                           Edge Triggered : 0\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000000\n                           Single Mapping : 0\n\n[0001]                               Type : 04\n[0002]                             Length : 0058\n[0001]                           Revision : 04\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 00000044\n\n[0008]                       Base Address : 0000000000000000\n[0004]              Flags (decoded below) : 00000000\n                          COHACC Override : 0\n                            HTTU Override : 0\n                   Proximity Domain Valid : 0\n                           DeviceID Valid : 0\n[0004]                           Reserved : 00000000\n[0008]                      VATOS Address : 0000000000000000\n[0004]                              Model : 00000000\n[0004]                         Event GSIV : 00000000\n[0004]                           PRI GSIV : 00000000\n[0004]                          GERR GSIV : 00000000\n[0004]                          Sync GSIV : 00000000\n[0004]                   Proximity Domain : 00000000\n[0004]            Device ID Mapping Index : 00000000\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000000\n                           Single Mapping : 0\n\n[0001]                               Type : 05\n[0002]                             Length : 003C\n[0001]                           Revision : 02\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 00000028\n\n[0008]                Page 0 Base Address : 0000000000000000\n[0004]            Overflow Interrupt GSIV : 00000000\n[0004]                     Node Reference : 00000000\n[0008]                Page 1 Base Address : 0000000000000000\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000001\n                           Single Mapping : 1\n\n[0001]                               Type : 06\n[0002]                             Length : 0044\n[0001]                           Revision : 03\n[0004]                         Identifier : 00000000\n[0004]                      Mapping Count : 00000001\n[0004]                     Mapping Offset : 00000030\n\n[0004]              Flags (decoded below) : 00000000\n                      Remapping Permitted : 0\n                        Access Privileged : 0\n                        Access Attributes : 00\n[0004]          Number of RMR Descriptors : 00000001\n[0004]              RMR Descriptor Offset : 0000001C\n\n[0008]                Base Address of RMR : 0000000000000000\n[0008]                      Length of RMR : 0000000000000000\n[0004]                           Reserved : 00000000\n\n[0004]                         Input base : 00000000\n[0004]                           ID Count : 00000000\n[0004]                        Output Base : 00000000\n[0004]                   Output Reference : 00000000\n[0004]              Flags (decoded below) : 00000000\n                           Single Mapping : 0\n';
  assert.equal(
    hex(compile(iort, IASL)),
    "494f52543002000005aa494e54454c2054656d706c61746500000000494e544c12122520070000003400000000000000494f525400180001000000000000000000000000010000000000000001740004000000000100000060000000000000000000000000000000005c5f53494f52543c02000005cb494e54454c2054656d706c61746500000000494e544c17122120070000003400000000000000494f5254001800010000000000000000000000000000000000000000000000000000000002380004000000000100000024000000000000000000000000000000000000000000000000000000000000000000000000000000000000000360000300000000010000004c0000000000000000000000000000000000000000000000000000003c000000000000004c000000000000004c00000000000000000000000000000000000000000000000000000000000000000000000000000004580004000000000100000044000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000053c000200000000010000002800000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000644000300000000010000003000000000000000010000001c00000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  );
  assert.throws(
    () =>
      compile(
        'Signature : "IORT"\nTable Length : 0\nRevision : 04\nChecksum : 00\nOem ID : "ACME"\nOem Table ID : "TESTTBL"\nOem Revision : 1\nAsl Compiler ID : "XXXX"\nAsl Compiler Revision : 0\nNode Count : 0\nNode Offset : 0\nReserved : 0\n',
        IASL,
      ),
    (e) => e.reason === "Unsupported feature IORT table revision",
  );
});

test("compile compiles RIMT as iasl, its node count and ID mappings' offsets and counts included", () => {
  // iasl -T RIMT's template, as it writes it.
  assert.equal(
    hex(
      compile(
        '/*\n * Intel ACPI Component Architecture\n * iASL Compiler/Disassembler version 20251212 (64-bit version)\n * Copyright (c) 2000 - 2025 Intel Corporation\n * \n * Template for [RIMT] ACPI Table (static data table)\n * Format: [ByteLength]  FieldName : HexFieldValue\n */\n[0004]                          Signature : "RIMT"    \n[0004]                       Table Length : 00000080\n[0001]                           Revision : 01\n[0001]                           Checksum : E1\n[0006]                             Oem ID : "BOCHS "\n[0008]                       Oem Table ID : "BXPC    "\n[0004]                       Oem Revision : 00000001\n[0004]                    Asl Compiler ID : "BXPC"\n[0004]              Asl Compiler Revision : 00000001\n\n[0004]               Number of RIMT Nodes : 00000002\n[0004]          Offset to RIMT Node Array : 00000030\n[0004]                           Reserved : 00000000\n\n[0001]                               Type : 00\n[0001]                           Revision : 01\n[0002]                             Length : 0028\n[0002]                           Reserved : 0000\n[0002]                                 ID : 0000\n[0008]                        Hardware ID : "RSCV0004"\n[0008]                       Base Address : 0000000003010000\n[0004]                              Flags : 00000000\n[0004]                   Proximity Domain : 00000000\n[0002]                PCIe Segment number : 0000\n[0002]                         PCIe B/D/F : 0000\n[0002]          Number of interrupt wires : 0000\n[0002]        Interrupt wire array offset : 0028\n\n[0001]                               Type : 01\n[0001]                           Revision : 01\n[0002]                             Length : 0028\n[0002]                           Reserved : 0000\n[0002]                                 ID : 0001\n[0004]                              Flags : 00000000\n[0002]                           Reserved : 0000\n[0002]                PCIe Segment number : 0000\n[0002]            ID mapping array offset : 0014\n[0002]              Number of ID mappings : 0001\n\n[0004]                     Source ID Base : 00000000\n[0004]                      Number of IDs : 0000FFFF\n[0004]         Destination Device ID Base : 00000000\n[0004]           Destination IOMMU Offset : 00000030\n[0004]                              Flags : 00000000\n',
        IASL,
      ),
    ),
    "52494d5480000000016f424f43485320425850432020202001000000494e544c1212252002000000300000000000000000012800000000005253435630303034000001030000000000000000000000000000000000002800010128000000010000000000000000001400010000000000ffff0000000000003000000000000000",
  );
});

test("compile compiles AEST as iasl, its nodes' offsets included", () => {
  // iasl -T AEST's template, as it writes it.
  assert.equal(
    hex(
      compile(
        '/*\n * Intel ACPI Component Architecture\n * iASL Compiler/Disassembler version 20251212 (64-bit version)\n * Copyright (c) 2000 - 2025 Intel Corporation\n * \n * Template for [AEST] ACPI Table (static data table)\n * Format: [ByteLength]  FieldName : HexFieldValue\n */\n[0004]                          Signature : "AEST"    [Arm Error Source Table]\n[0004]                       Table Length : 00000390\n[0001]                           Revision : 02\n[0001]                           Checksum : E6\n[0006]                             Oem ID : "INTEL "\n[0008]                       Oem Table ID : "Template"\n[0004]                       Oem Revision : 00000001\n[0004]                    Asl Compiler ID : "INTL"\n[0004]              Asl Compiler Revision : 20230628\n\n[0001]                      Subtable Type : 00 [Processor Error Node]\n[0002]                             Length : 00A0\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000044\n[0004]        Node Interrupt Array Offset : 00000094\n[0004]         Node Interrupt Array Count : 00000001\n[0008]                     Timestamp Rate : 0123456789ABCDEF\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0000000000000000\n\n[0004]                       Processor ID : 0000FECD\n[0001]                      Resource Type : 00 [Cache Resource]\n[0001]                           Reserved : 00\n[0001]              Flags (decoded Below) : 00\n                                   Global : 0\n                                   Shared : 0\n[0001]                           Revision : 00\n[0008]       Processor Affinity Structure : 0123456789ABCDEF\n\n[0004]                    Cache Reference : 22223333\n[0004]                           Reserved : 00000000\n\n[0001]                     Interface Type : 01 [Memory Mapped Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000002\n                         Shared Interface : 0\n                    Clear MISCx Registers : 1\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0123456789ABCDEF\n\n[0001]                     Interrupt Type : 01 [Error Recovery Interrupt]\n[0002]                           Reserved : 0000\n[0001]              Flags (decoded below) : 00\n                          Level Triggered : 0\n[0004]                               Gsiv : 78ABCDEF\n[0004]                           Reserved : 00000000\n\n[0001]                      Subtable Type : 00 [Processor Error Node]\n[0002]                             Length : 0094\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000044\n[0004]        Node Interrupt Array Offset : 00000000\n[0004]         Node Interrupt Array Count : 00000000\n[0008]                     Timestamp Rate : 0123456789ABCDEF\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0000000000000000\n\n[0004]                       Processor ID : 00001111\n[0001]                      Resource Type : 01 [TLB Resource]\n[0001]                           Reserved : 00\n[0001]              Flags (decoded Below) : 01\n                                   Global : 1\n                                   Shared : 0\n[0001]                           Revision : 00\n[0008]       Processor Affinity Structure : 0123456789ABCDEF\n\n[0004]                          TLB Level : 67676767\n[0004]                           Reserved : 00000000\n\n[0001]                     Interface Type : 00 [System Register Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000003\n                         Shared Interface : 1\n                    Clear MISCx Registers : 1\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0123456789ABCDEF\n\n[0001]                      Subtable Type : 01 [Memory Error Node]\n[0002]                             Length : 0080\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000030\n[0004]        Node Interrupt Array Offset : 00000000\n[0004]         Node Interrupt Array Count : 00000000\n[0008]                     Timestamp Rate : 0000000000000000\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0123456789ABCDEF\n\n[0004]              Srat Proximity Domain : 0000AAAA\n\n[0001]                     Interface Type : 01 [Memory Mapped Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000001\n                         Shared Interface : 1\n                    Clear MISCx Registers : 0\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0000000000000000\n\n[0001]                      Subtable Type : 02 [SMMU Error Node]\n[0002]                             Length : 0084\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000034\n[0004]        Node Interrupt Array Offset : 00000000\n[0004]         Node Interrupt Array Count : 00000000\n[0008]                     Timestamp Rate : 0000000000000000\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0123456789ABCDEF\n\n[0004]                Iort Node Reference : 55555555\n[0004]             Subcomponent Reference : 66666666\n\n[0001]                     Interface Type : 01 [Memory Mapped Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000003\n                         Shared Interface : 1\n                    Clear MISCx Registers : 1\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0123456789ABCDEF\n\n[0001]                      Subtable Type : 03 [Vendor-defined Error Node]\n[0002]                             Length : 0098\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000048\n[0004]        Node Interrupt Array Offset : 00000000\n[0004]         Node Interrupt Array Count : 00000000\n[0008]                     Timestamp Rate : 0000000000000000\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0123456789ABCDEF\n\n[0008]                           ACPI HID : 2222222233333333\n[0004]                           ACPI UID : 44444444\n[0016]               Vendor Specific Data : 12 23 34 45 56 67 78 89 9A AB BC CD DE EF FF 55\n\n[0001]                     Interface Type : 01 [Memory Mapped Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000002\n                         Shared Interface : 0\n                    Clear MISCx Registers : 1\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0123456789ABCDEF\n\n[0001]                      Subtable Type : 04 [GIC Error Node]\n[0002]                             Length : 009C\n[0001]                           Reserved : 00\n[0004]               Node Specific Offset : 0000002C\n[0004]              Node Interface Offset : 00000034\n[0004]        Node Interrupt Array Offset : 00000084\n[0004]         Node Interrupt Array Count : 00000002\n[0008]                     Timestamp Rate : 0000000000000000\n[0008]                           Reserved : 0000000000000000\n[0008]               Error Injection Rate : 0123456789ABCDEF\n\n[0004]                 GIC Interface Type : 00000003 [GIC ITS]\n[0004]                        Instance ID : 77778888\n\n[0001]                     Interface Type : 00 [System Register Interface]\n[0001]                       Group Format : 00\n[0002]                           Reserved : 0000\n[0004]              Flags (decoded below) : 00000003\n                         Shared Interface : 1\n                    Clear MISCx Registers : 1\n                  Error Node Device Valid : 0\n                            Affinity Type : 0\n                Error group Address Valid : 0\n            Fault Injection Address Valid : 0\n           Interrupt Config Address valid : 0\n[0008]                            Address : 0123456789ABCDEF\n[0004]                 Error Record Index : 00000000\n[0004]                 Error Record Count : 00000001\n[0008]           Error Record Implemented : 0000000000000001\n[0008]             Error Status Reporting : 0000000000000000\n[0008]                    Addressing Mode : 0000000001111111\n[0004]              Arm Error Node Device : 00000001\n[0004]                 Processor Affinity : 78ABCDEF\n[0008]            Err-Group Register Addr : 0123456789ABCDEF\n[0008]           Err-Inject Register Addr : 0123456789ABCDEF\n[0008]           IRQ-Config Register Addr : 0000000000000000\n\n[0001]                     Interrupt Type : 00 [Fault Handling Interrupt]\n[0002]                           Reserved : 0000\n[0001]              Flags (decoded below) : 00\n                          Level Triggered : 0\n[0004]                               Gsiv : AAAABBBB\n[0004]                           Reserved : 00000000\n\n[0001]                     Interrupt Type : 01 [Error Recovery Interrupt]\n[0002]                           Reserved : 0000\n[0001]              Flags (decoded below) : 01\n                          Level Triggered : 1\n[0004]                               Gsiv : 78ABCDEF\n[0004]                           Reserved : 00000000\n\n',
        IASL,
      ),
    ),
    "414553549003000002ee494e54454c2054656d706c61746501000000494e544c1212252000a000002c000000440000009400000001000000efcdab896745230100000000000000000000000000000000cdfe000000000000efcdab896745230133332222000000000100000002000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab8967452301efcdab896745230101000000efcdab7800000000009400002c000000440000000000000000000000efcdab8967452301000000000000000000000000000000001111000001000100efcdab896745230167676767000000000000000003000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab8967452301efcdab8967452301018000002c00000030000000000000000000000000000000000000000000000000000000efcdab8967452301aaaa00000100000001000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab89674523010000000000000000028400002c00000034000000000000000000000000000000000000000000000000000000efcdab896745230155555555666666660100000003000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab8967452301efcdab8967452301039800002c00000048000000000000000000000000000000000000000000000000000000efcdab896745230133333333222222224444444412233445566778899aabbccddeefff550100000002000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab8967452301efcdab8967452301049c00002c00000034000000840000000200000000000000000000000000000000000000efcdab896745230103000000888877770000000003000000efcdab8967452301000000000100000001000000000000000000000000000000111111010000000001000000efcdab78efcdab8967452301efcdab8967452301000000000000000000000000bbbbaaaa0000000001000001efcdab7800000000",
  );
});

test("compile compiles a CDAT as iasl, its own header, length and checksum included", () => {
  // iasl -T CDAT's template, as it writes it.
  assert.equal(
    hex(
      compile(
        "/*\n * Intel ACPI Component Architecture\n * iASL Compiler/Disassembler version 20251212 (64-bit version)\n * Copyright (c) 2000 - 2025 Intel Corporation\n * \n * Template for [CDAT] ACPI Table (AML byte code table)\n */\n[0004]                  CDAT Table Length : 000000E4\n[0001]                           Revision : 01\n[0001]                           Checksum : 0C\n[0006]                           Reserved : 000000000000\n[0004]                           Sequence : 00000004\n\n[0001]                      Subtable Type : 03 [Device Scoped Initiator Structure (DSIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0008\n[0001]                              Flags : 04\n[0001]                             Handle : 56\n[0002]                           Reserved : 0000\n\n[0001]                      Subtable Type : 00 [Device Scoped Memory Affinity Structure (DSMAS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0018\n[0001]                       DSMAD Handle : EF\n[0001]                              Flags : 01\n[0002]                           Reserved : 0000\n[0008]                   DPA Base Address : 0000000123456789\n[0008]                         DPA Length : 00000000000000AB\n\n[0001]                      Subtable Type : 03 [Device Scoped Initiator Structure (DSIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0008\n[0001]                              Flags : 04\n[0001]                             Handle : 56\n[0002]                           Reserved : 0000\n\n[0001]                      Subtable Type : 01 [Device scoped Latency and Bandwidth Information Structure (DSLBIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0018\n[0001]                             Handle : 44\n[0001]                              Flags : 04\n[0001]                          Data Type : 64\n[0001]                           Reserved : 00\n[0008]                    Entry Base Unit : 000123456789ABCD\n[0002]                             Entry0 : 2233\n[0002]                             Entry1 : 3344\n[0002]                             Entry2 : 4455\n[0002]                           Reserved : 0000\n\n[0001]                      Subtable Type : 02 [Device Scoped Memory Side Cache Information Structure (DSMSCIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0014\n[0001]                       DSMAS Handle : 99\n[0003]                           Reserved : 000000\n[0008]                    Side Cache Size : 1234567800000000\n[0004]                   Cache Attributes : 44445555\n\n[0001]                      Subtable Type : 04 [Device Scoped EFI Memory Type Structure (DSEMTS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0018\n[0001]                       DSMAS Handle : 88\n[0001]                        Memory Type : 32\n[0002]                           Reserved : 0000\n[0008]                         DPA Offset : 1111111177777777\n[0008]                   DPA Range Length : 2222222288888888\n\n[0001]                      Subtable Type : 05 [Switch Scoped Latency and Bandwidth Information Structure (SSLBIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0020\n[0001]                          Data Type : 04\n[0003]                           Reserved : 000000\n[0008]                    Entry Base Unit : 3333333344444444\n\n[0002]                          Port X Id : 4444\n[0002]                          Port Y Id : 5555\n[0002]               Latency or Bandwidth : 6666\n[0002]                           Reserved : 0000\n\n[0002]                          Port X Id : 7777\n[0002]                          Port Y Id : 8888\n[0002]               Latency or Bandwidth : 9999\n[0002]                           Reserved : 0000\n\n[0001]                      Subtable Type : 05 [Switch Scoped Latency and Bandwidth Information Structure (SSLBIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0018\n[0001]                          Data Type : 04\n[0003]                           Reserved : 000000\n[0008]                    Entry Base Unit : 1111111122222222\n\n[0002]                          Port X Id : 1234\n[0002]                          Port Y Id : 7856\n[0002]               Latency or Bandwidth : 1111\n[0002]                           Reserved : 0000\n\n[0001]                      Subtable Type : 05 [Switch Scoped Latency and Bandwidth Information Structure (SSLBIS)]\n[0001]                           Reserved : 00\n[0002]                             Length : 0030\n[0001]                          Data Type : 08\n[0003]                           Reserved : 000000\n[0008]                    Entry Base Unit : 5555555566666666\n\n[0002]                          Port X Id : 4444\n[0002]                          Port Y Id : 5555\n[0002]               Latency or Bandwidth : 6666\n[0002]                           Reserved : 0000\n\n[0002]                          Port X Id : 7777\n[0002]                          Port Y Id : 8888\n[0002]               Latency or Bandwidth : 9999\n[0002]                           Reserved : 0000\n\n[0002]                          Port X Id : AAAA\n[0002]                          Port Y Id : BBBB\n[0002]               Latency or Bandwidth : CCCC\n[0002]                           Reserved : 0000\n\n[0002]                          Port X Id : 5555\n[0002]                          Port Y Id : 4444\n[0002]               Latency or Bandwidth : 3333\n[0002]                           Reserved : 0000\n",
        IASL,
      ),
    ),
    "e4000000010c00000000000004000000030008000456000000001800ef0100008967452301000000ab0000000000000003000800045600000100180044046400cdab8967452301003322443355440000020014009900000000000000785634125555444404001800883200007777777711111111888888882222222205002000040000004444444433333333444455556666000077778888999900000500180004000000222222221111111134125678111100000500300008000000666666665555555544445555666600007777888899990000aaaabbbbcccc00005555444433330000",
  );
});

test("compile goes on past an error, as iasl does, and gives every error it found, by line", () => {
  // iasl's errors of these, in its order: every one of them.
  const cases = [
    [
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Method (M1, 0) { Store (Local0, Local1) Return (FOO) }\n    Name (N1, 1)\n    Name (N1, 2)\n    Method (M2, 1) { M1 (1, 2) }\n    Method (M3) { Return (Arg3) }\n}\n',
      [
        [3, "Object does not exist (FOO_)"],
        [3, "Method local variable is not initialized (Local0)"],
        [5, "Name already exists in scope (\\N1)"],
        [6, "Too many arguments (M1__ requires 0)"],
        [7, "Method argument is not initialized (Arg3)"],
      ],
    ],
    [
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Name (AB, 1)\n    Device (DEV) { Name (_ADR, 0) OperationRegion (R, SystemIO, 0, 4) Field (R, ByteAcc, NoLock, Preserve) { FF, 8 } }\n    External (EX, UnknownObj)\n    Alias (AB, AL)\n    Mutex (MX, 0)\n    Name (BF, Buffer (2) {})\n    CreateByteField (BF, 0, BB)\n    Method (M) { AB () \\DEV () \\DEV.FF () EX () AL () MX () BB () }\n}\n',
      [
        [10, "Not a control method, cannot invoke (AB__ is a Integer)"],
        [10, "Not a control method, cannot invoke (\\DEV is a Device)"],
        [10, "Not a control method, cannot invoke (\\DEV.FF is a RegionField)"],
        [10, "Not a control method, cannot invoke (EX__ is a Untyped)"],
        [10, "Not a control method, cannot invoke (AL__ is a Integer)"],
        [10, "Not a control method, cannot invoke (MX__ is a Mutex)"],
        [10, "Not a control method, cannot invoke (BB__ is a BufferField)"],
      ],
    ],
    [
      // Forward references, and a Scope of what doesn't exist, which is
      // made, with what's in it (whose names are then found).
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Store (LATE, Local0)\n    If (CondRefOf (\\_SB.LAT2)) { }\n    Name (LATE, 1)\n    Scope (\\_SB.NONE)\n    {\n        Name (INSD, 1)\n        Method (M) { Return (INSD) }\n    }\n    Notify (\\_SB.NONE, 0x80)\n    Method (M2) { Store (LAT3, Local0) Name (LAT3, 1) Return (Local0) }\n    Device (\\_SB.LAT2) { Name (_HID, "ACPI0001") }\n}\n',
      [
        [3, "Illegal forward reference (LATE)"],
        [4, "Illegal forward reference (\\_SB.LAT2)"],
        [
          6,
          "One or more objects within the Pathname do not exist (\\_SB.NONE)",
        ],
        [11, "Internal compiler error (could not map type)"],
        [
          11,
          "Invalid type ([NoReturnValue] found, Notify operator requires [Device|Processor|Thermal])",
        ],
        [12, "Illegal forward reference (LAT3)"],
      ],
    ],
    [
      // The root's objects have ACPICA's types: _OS a String, _REV an
      // Integer, _GL a Mutex, _SB a Device, _GPE a scope.
      'DefinitionBlock ("", "DSDT", 2, "T", "T", 1)\n{\n    Method (M)\n    {\n        _OS = "x"\n        _REV = 5\n        _OS = Package () {1}\n        _GL = 1\n        _SB = 1\n        _GPE = 1\n    }\n}\n',
      [
        [
          7,
          "Invalid type (Source is [Package], Target must be a package also)",
        ],
        [
          8,
          "Invalid type ([Mutex] found, Store operator requires [Integer|String|Buffer|Package|DebugObject|Reference])",
        ],
        [
          9,
          "Invalid type ([Device] found, Store operator requires [Integer|String|Buffer|Package|DebugObject|Reference])",
        ],
        [10, "Internal compiler error (could not map type)"],
        [
          10,
          "Invalid type ([NoReturnValue] found, Store operator requires [Integer|String|Buffer|Package|DebugObject|Reference])",
        ],
        [10, "Internal compiler error (could not map type)"],
      ],
    ],
  ];
  for (const [source, want] of cases) {
    assert.throws(
      () => compile(source),
      (e) => {
        assert.deepEqual(
          e.errors.map((x) => [x.line, x.reason]),
          want,
        );
        assert.equal(e, e.errors[0]);
        return true;
      },
    );
  }
});

test("compile stops at iasl's 201st error, as iasl stops", () => {
  const uses = Array.from(
    { length: 250 },
    (_, i) => `Store (Q${String(i).padStart(3, "0")}, Local0)`,
  );
  const source = `DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Method (M) {\n${uses.join("\n")}\n    }\n}\n`;
  assert.throws(
    () => compile(source),
    (e) =>
      e.errors.length === 201 &&
      e.errors[200].reason === "Object does not exist (Q200)",
  );
});

test("compile gives iasl's warnings and remarks of 32-bit tables, Unload, DDBHandleObj, Args past a method's, a Scope of data, lower case names and ISA addresses", () => {
  // iasl's, of these sources (its errors too).
  const got = (source) => {
    const out = [];
    try {
      compile(source, { warn: (w) => out.push([w.line, w.id, w.reason]) });
    } catch (e) {
      for (const x of e.errors) out.push([x.line, "error", x.reason]);
    }
    return out;
  };
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 1, "T", "T", 1)\n{\n    Name (BIGN, 0x123456789)\n    Method (SI, 0) { Return (1) }\n    Method (T1, 0) { Notify (SI (), 0x80) }\n    Name (RT, ResourceTemplate () { IO (Decode10, 0x0400, 0x0400, 1, 1) })\n    Method (T2, 1) { Store (Arg3, Local0) Return (Local0) }\n    Name (INTN, 1)\n    Scope (INTN) { }\n    Method (T3, 1) { Store (1, Arg4) Return (Arg0) }\n    Method (T4, 1) { Unload (Arg0) }\n    Name (abcd, 1)\n    Name (\\Efgh, 1)\n    External (DDBX, DDBHandleObj)\n}\n',
    ),
    [
      [3, 3038, "Truncating 64-bit constant found in 32-bit table"],
      [
        5,
        3058,
        "Invalid type (Method returns [Integer], Notify operator requires [Device|Processor|Thermal])",
      ],
      [7, 2087, "Not a parameter, used as local only (Arg3)"],
      [7, 2146, "Method Argument is never used (Arg0)"],
      [
        9,
        2117,
        "Existing object has invalid type for Scope operator (INTN [Integer], changing type to [Scope])",
      ],
      [10, 2087, "Not a parameter, used as local only (Arg4)"],
      [11, 3157, "Unload is not supported by all operating systems"],
      [
        12,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (ABCD)",
      ],
      [
        13,
        2183,
        "At least one lower case letter found in NamePath, ASL is case insensitive - converting to upper case (\\EFGH)",
      ],
      [
        14,
        3185,
        "DDBHandleObj has been deprecated along with the Unload operator. DDBHandlObj objects are only used in Unload",
      ],
      [7, "error", "Method argument is not initialized (Arg3)"],
    ],
  );
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Method (SI, 0) { Return (1) }\n    Method (SS, 0) { Return ("a") }\n    Method (SP, 0) { Return (Package () {1}) }\n    Mutex (MX, 0)\n    Method (T1, 0) {\n        Notify (SI (), 0x80)\n        Local0 = SizeOf (SI ())\n\n        Local1 = ToInteger (SP ())\n        Local2 = DerefOf (SS ())\n        Release (SI ())\n        Return (Local0 + Local1 + Local2)\n    }\n}\n',
    ),
    [
      [
        8,
        3058,
        "Invalid type (Method returns [Integer], Notify operator requires [Device|Processor|Thermal])",
      ],
      [
        9,
        3058,
        "Invalid type (Method returns [Integer], SizeOf operator requires [String|Buffer|Package|Reference])",
      ],
      [
        11,
        3058,
        "Invalid type (Method returns [Package], ToInteger operator requires [Integer|String|Buffer])",
      ],
      [
        13,
        3058,
        "Invalid type (Method returns [Integer], Release operator requires [Mutex])",
      ],
    ],
  );
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Name (ab, 1)\n    Name (\\_SB.cD, 2)\n    Method (Mx) { Return (ab + ^cD) }\n    Name (Ab_, Package () { aB })\n}\n',
    ),
    [
      [
        3,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (AB__)",
      ],
      [
        4,
        2183,
        "At least one lower case letter found in NamePath, ASL is case insensitive - converting to upper case (\\_SB.CD)",
      ],
      [
        5,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (MX__)",
      ],
      [
        5,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (AB__)",
      ],
      [
        5,
        2183,
        "At least one lower case letter found in NamePath, ASL is case insensitive - converting to upper case (^CD)",
      ],
      [
        6,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (AB__)",
      ],
      [
        6,
        2182,
        "At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (AB__)",
      ],
      [
        5,
        "error",
        "One or more objects within the Pathname do not exist (^CD)",
      ],
      [6, "error", "Name already exists in scope (\\AB)"],
    ],
  );
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Name (R, ResourceTemplate () {\n        FixedIO (0x0400, 0x10)\n        FixedIO (0x03FF, 0x10)\n    })\n}\n',
    ),
    [[4, 3060, "Maximum 10-bit ISA address (0x3FF)"]],
  );
});

test("compile gives iasl's warnings of Printf and of pin groups' empty labels", () => {
  const got = (source) => {
    const out = [];
    compile(source, { warn: (w) => out.push([w.line, w.id, w.reason]) });
    return out;
  };
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Method (M) {\n        Printf ("")\n        Printf ("a %o", 1, 2)\n        Fprintf (Local0, "")\n        Local0 = 1\n    }\n}\n',
    ),
    [
      [4, 3091, "Invalid zero-length (null) string (Converted to NOOP)"],
      [5, 3004, "Too many arguments (Extra arguments ignored)"],
      [6, 3091, "Invalid zero-length (null) string (Converted to NOOP)"],
      [7, 3144, "Method Local is set but never used (Local0)"],
    ],
  );
  assert.deepEqual(
    got(
      'DefinitionBlock ("", "SSDT", 2, "T", "T", 1)\n{\n    Name (R, ResourceTemplate () {\n        PinGroup ("", ResourceProducer, ) {1}\n        PinGroupFunction (Exclusive, 0x0, "\\\\_SB.GPI0", 0, "", ResourceConsumer, )\n        PinGroupConfig (Exclusive, 0x01, 0x02, "\\\\_SB.GPI0", 0, "", ResourceConsumer, )\n    })\n}\n',
    ),
    [
      [4, 3091, "Invalid zero-length (null) string"],
      [5, 3091, "Invalid zero-length (null) string"],
      [6, 3091, "Invalid zero-length (null) string"],
    ],
  );
});
