// Packages: reading a static one by Index and DerefOf, Match, building a
// VarPackage, and packages of packages.
DefinitionBlock ("", "DSDT", 2, "JSOS", "PACKAGES", 1)
{
    Name (PKG0, Package ()
    {
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
        17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32
    })
    Name (PRT0, Package ()
    {
        Package () { 0x0001FFFF, 0, LNKA, 0 },
        Package () { 0x0001FFFF, 1, LNKB, 0 },
        Package () { 0x0002FFFF, 0, LNKC, 0 },
        Package () { 0x0002FFFF, 1, LNKD, 0 },
        Package () { 0x0003FFFF, 0, Zero, 16 },
        Package () { 0x0003FFFF, 1, Zero, 17 },
        Package () { 0x0004FFFF, 0, Zero, 18 },
        Package () { 0x0004FFFF, 1, Zero, 19 }
    })
    Device (LNKA) { Name (_HID, EisaId ("PNP0C0F")) }
    Device (LNKB) { Name (_HID, EisaId ("PNP0C0F")) }
    Device (LNKC) { Name (_HID, EisaId ("PNP0C0F")) }
    Device (LNKD) { Name (_HID, EisaId ("PNP0C0F")) }

    Method (MAIN, 0)
    {
        Local0 = 0
        Local1 = 0
        While (Local0 < 32)
        {
            Local1 += DerefOf (PKG0 [Local0])
            Local1 += Match (PKG0, MEQ, Local0 + 1, MTR, 0, 0)
            Local0++
        }
        Local2 = Package (Local0) {}
        Local0 = 0
        While (Local0 < SizeOf (Local2))
        {
            Local4 = Package () { 0, "x", Buffer () { 1, 2 } }
            Local4 [0] = Local0
            Local2 [Local0] = Local4
            Local0++
        }
        Local0 = 0
        While (Local0 < SizeOf (PRT0))
        {
            Local3 = DerefOf (PRT0 [Local0])
            Local1 += DerefOf (Local3 [1]) + DerefOf (Local3 [3])
            Local1 += ObjectType (DerefOf (Local3 [2]))
            Local0++
        }
        // SizeOf (DerefOf (...)) is refused by uACPI (a SuperName only).
        Local5 = DerefOf (Local2 [5])
        Return (Local1 + SizeOf (Local5))
    }
}
