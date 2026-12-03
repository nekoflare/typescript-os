// Method calls: recursion (arguments, return values, frames), and many
// calls to a small method, plain and Serialized (its mutex).
DefinitionBlock ("", "DSDT", 2, "JSOS", "CALLS", 1)
{
    Method (FIB, 1)
    {
        If (Arg0 < 2)
        {
            Return (Arg0)
        }
        Return (FIB (Arg0 - 1) + FIB (Arg0 - 2))
    }

    Method (INC, 2)
    {
        Return (Arg0 + Arg1)
    }

    Method (SINC, 2, Serialized)
    {
        Return (Arg0 + Arg1)
    }

    Method (MAIN, 0)
    {
        Local0 = FIB (14)
        Local1 = 0
        While (Local1 < 500)
        {
            Local0 = INC (Local0, Local1)
            Local0 = SINC (Local0, 1)
            Local1++
        }
        Return (Local0)
    }
}
