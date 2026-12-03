// Names: deep paths, names found by searching up from a nested scope,
// stores to named objects, CondRefOf and DerefOf of a reference.
DefinitionBlock ("", "DSDT", 2, "JSOS", "NAMES", 1)
{
    Name (TOP0, 0)
    Scope (\_SB)
    {
        Device (PCI0)
        {
            Name (_HID, EisaId ("PNP0A08"))
            Device (LPCB)
            {
                Name (_ADR, 0x001F0000)
                Device (EC0)
                {
                    Name (_HID, EisaId ("PNP0C09"))
                    Device (BAT0)
                    {
                        Name (_HID, EisaId ("PNP0C0A"))
                        Name (VAL0, 0)
                        Name (VAL1, 0)
                        Method (UPD, 1)
                        {
                            // TOP0 is three scopes up: searched for.
                            TOP0 += Arg0
                            VAL0 = TOP0 & 0xFF
                            Return (VAL0 + VAL1)
                        }
                    }
                }
            }
        }
    }

    Method (MAIN, 0)
    {
        Local0 = 0
        Local1 = 0
        Local2 = RefOf (\_SB.PCI0.LPCB.EC0.BAT0.VAL1)
        While (Local0 < 500)
        {
            \_SB.PCI0.LPCB.EC0.BAT0.VAL1 = Local0
            Local1 += \_SB.PCI0.LPCB.EC0.BAT0.UPD (1)
            If (CondRefOf (\_SB.PCI0.LPCB.EC0.BAT0.VAL0))
            {
                Local1 += DerefOf (Local2)
            }
            Local0++
        }
        Return (Local1)
    }
}
