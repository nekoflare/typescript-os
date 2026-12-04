// Buffers: Index stores and reads, buffer fields of every size, CreateField,
// and Concatenate of buffers.
DefinitionBlock ("", "DSDT", 2, "JSOS", "BUFFERS", 1)
{
    Method (MAIN, 0)
    {
        Local0 = Buffer (256) {}
        CreateDWordField (Local0, 16, DW00)
        CreateWordField (Local0, 32, WD00)
        CreateByteField (Local0, 48, BY00)
        CreateBitField (Local0, 400, BI00)
        CreateField (Local0, 404, 12, FL00)
        CreateQWordField (Local0, 64, QW00)
        Local1 = 0
        Local3 = 0
        While (Local1 < 256)
        {
            Local0 [Local1] = Local1 ^ 0x5A
            Local1++
        }
        Local1 = 0
        While (Local1 < 300)
        {
            DW00 = DW00 + Local1
            WD00 ^= Local1
            BY00 = Local1
            BI00 = ~BI00
            FL00 = Local1
            QW00 += DW00
            // ToInteger: uACPI reads a CreateField's field as a Buffer and
            // won't take one where an Integer is (acpi.js and ACPICA do).
            Local3 += DerefOf (Local0 [Local1 & 0xFF]) + ToInteger (FL00)
            Local1++
        }
        Local2 = Concatenate (Local0, Local0)
        Return (Local3 + SizeOf (Local2))
    }
}
