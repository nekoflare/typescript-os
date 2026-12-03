// Integer arithmetic in a While loop: the interpreter's dispatch, locals,
// and 64-bit operators.
DefinitionBlock ("", "DSDT", 2, "JSOS", "ARITH", 1)
{
    Method (MAIN, 0)
    {
        Local0 = 0
        Local1 = 0
        While (Local0 < 5000)
        {
            Local1 = (Local1 + (Local0 * 3)) ^ (Local0 << 2)
            Local1 = (Local1 & 0xFFFFFFFFFFFF) | (Local0 >> 1)
            Divide (Local1, 7, Local2, Local3)
            Local1 += Local2 - (Local3 % 5)
            Local0++
        }
        Return (Local1)
    }
}
