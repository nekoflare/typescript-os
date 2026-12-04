# The JavaScript name of a function jsosc compiled, from its C name (the
# name debug information and the symbol table have; compiler/src/cbuild.ts,
# mangle): js_ZMixer_002efill_Z123 is Mixer.fill, and jsf_Zaud_002fmixer_Zfill
# (a module's function other modules call) is fill. Anything else stays as
# it is.


def parts(name):
    """The parts of a mangled name after its prefix, or None if it isn't one."""
    prefix, sep, rest = name.partition("_Z")
    if not sep or not prefix.isalnum():
        return None
    out, cur, i = [], "", 0
    while i < len(rest):
        ch = rest[i]
        if ch != "_":
            cur += ch
            i += 1
        elif rest[i + 1 : i + 2] == "_":
            cur += "_"
            i += 2
        elif rest[i + 1 : i + 2] == "Z":
            out.append(cur)
            cur = ""
            i += 2
        else:
            try:
                cur += chr(int(rest[i + 1 : i + 5], 16))
            except ValueError:
                return None
            i += 5
    out.append(cur)
    return prefix, out


def js_name(name):
    # Without what compilers append to a local's name (LLVM's ".llvm.N",
    # GCC's ".lto_priv.N", ".constprop.N", ".isra.N", ".cold"): a mangled
    # name has no dots of its own.
    p = parts(name.split(".")[0])
    if p is None:
        return name
    prefix, rest = p
    if prefix == "js":
        return rest[0]
    if prefix == "jsf" and len(rest) == 2:
        return rest[1]
    return name
