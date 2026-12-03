// Fields: in SystemMemory, whole and in pieces (read-modify-write), an
// IndexField and a BankField.
DefinitionBlock ("", "DSDT", 2, "JSOS", "FIELDS", 1)
{
    OperationRegion (MEM0, SystemMemory, 0x100000, 0x100)
    Field (MEM0, DWordAcc, NoLock, Preserve)
    {
        F0, 32,
        F1, 8,
        F2, 4,
        F3, 4,
        F4, 16,
        Offset (0x10),
        IDX0, 8,
        Offset (0x14),
        DAT0, 32,
        BNK0, 8
    }
    IndexField (IDX0, DAT0, ByteAcc, NoLock, Preserve)
    {
        I0, 8,
        I1, 8,
        I2, 16
    }
    BankField (MEM0, BNK0, 1, DWordAcc, NoLock, Preserve)
    {
        Offset (0x20),
        B0, 32
    }

    Method (MAIN, 0)
    {
        Local0 = 0
        Local1 = 0
        While (Local0 < 300)
        {
            F0 = Local0
            F2 = Local0 & 0xF
            F3 = F2 ^ 0x3
            Local1 += F0 + F1 + F4
            I1 = Local0
            Local1 += I2
            B0 = Local0
            Local1 += B0
            Local0++
        }
        Return (Local1)
    }
}
