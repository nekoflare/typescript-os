// Strings: Concatenate, the conversions to text, Mid, SizeOf and
// comparisons.
DefinitionBlock ("", "DSDT", 2, "JSOS", "STRINGS", 1)
{
    Method (MAIN, 0)
    {
        Local0 = 0
        Local3 = 0
        While (Local0 < 500)
        {
            Local1 = Concatenate ("DEV", ToHexString (Local0))
            Local1 = Concatenate (Local1, ToDecimalString (Local0 * 7))
            Local2 = Mid (Local1, 3, 4)
            If (Local2 == "0x00")
            {
                Local3++
            }
            Local3 += SizeOf (Local1)
            Local4 = ToString (ToBuffer (Local1), 6)
            If (Local4 > "DEV0x1")
            {
                Local3++
            }
            Local0++
        }
        Return (Local3)
    }
}
