"""What a device's console shows while it boots, as the real one's does:
its ROM monitor or boot loader, the image loading, IOS's banner and the
hardware it found, and at last "Press RETURN to get started!", when it's
up. A script is [(when, text)], `when` a fraction of the model's boot
time (rack.py's), 1 being up: the time it takes is the model's."""

import hashlib

import net

LEGEND = """
              Restricted Rights Legend

Use, duplication, or disclosure by the Government is
subject to restrictions as set forth in subparagraph
(c) of the Commercial Computer Software - Restricted
Rights clause at FAR sec. 52.227-19 and subparagraph
(c) (1) (ii) of the Rights in Technical Data and Computer
Software clause at DFARS sec. 252.227-7013.

           cisco Systems, Inc.
           170 West Tasman Drive
           San Jose, California 95134-1706

"""

# By kind: the platform, image and version (show version's), and the
# processor and memory it reports.
IMAGES = {
    "access-server": ("5300", "c5300-is-mz", "12.2(13)T"),
    "router": ("C2600", "c2600-is-mz", "12.2(13)"),
    "switch": ("C2950", "c2950-i6q4l2-mz", "12.1(22)EA1"),
    "terminal-server": ("2500", "c2500-is-l", "12.2(13)"),
    "telco": ("INF-ETH0", "inf-eth0d", "12.2(13)"),
}

PRESS_RETURN = "\r\n\r\nPress RETURN to get started!\r\n\r\n"


def serial(id: str) -> str:
    """A device's serial number, from its name (stable, not secret)."""
    h = hashlib.sha1(("board:" + id).encode()).hexdigest()
    return "JAB%04d%04d" % (int(h[:4], 16) % 10000, int(h[4:8], 16) % 10000)


def crlf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\n", "\r\n")


def image_name(image: str) -> str:
    """IOS's name for an image's file: C2600-IS-M for c2600-is-mz (compressed,
    run from RAM), C2500-IS-L for c2500-is-l (run from flash)."""
    return image[:-3].upper() + "-M" if image.endswith("-mz") else image.upper()


def ios_banner(kind: str) -> str:
    plat, image, version = IMAGES[kind]
    return (
        "Cisco Internetwork Operating System Software \n"
        "IOS (tm) %s Software (%s), Version %s, RELEASE SOFTWARE (fc1)\n"
        "Copyright (c) 1986-2003 by cisco Systems, Inc.\n"
        "Compiled Tue 11-Mar-03 17:47 by ccai\n"
        "Image text-base: 0x8000808C, data-base: 0x81A0E8E0\n\n" % (plat, image_name(image), version)
    )


def interfaces(model) -> str:
    """The lines saying what interfaces it has, as IOS counts them."""
    eth = [p for p in model.ports if p.family == "ethernet"]
    fast = sum(1 for p in eth if 100 in p.speeds)
    out = ""
    if len(eth) - fast:
        out += "%d Ethernet/IEEE 802.3 interface(s)\n" % (len(eth) - fast)
    if fast:
        out += "%d FastEthernet/IEEE 802.3 interface(s)\n" % fast
    t1 = sum(1 for p in model.ports if p.family == "t1")
    if t1:
        out += "%d Channelized T1/PRI port(s)\n" % t1
    lines = model.modems or sum(1 for p in model.ports if p.family == "console" and p.name.startswith("Line"))
    if lines:
        out += "%d terminal line(s)\n" % lines
    return out


def progress(start: float, end: float, n: int, mark: str) -> list:
    return [(start + (end - start) * i / n, mark) for i in range(n)]


def rommon(id: str, model) -> list:
    """A router's or an access server's: its ROM monitor, the image
    decompressing, IOS."""
    if model.kind == "access-server":
        plat, cpu = "AS5300", "cisco AS5300 (R4K) processor (revision A.32) with 65536K/16384K bytes of memory.\nR4700 CPU at 150Mhz, Implementation 33, Rev 1.0, 512KB L2 Cache\n"
        extra = "Bridging software.\nPrimary Rate ISDN software, Version 1.1.\n"
        mem = "128K bytes of non-volatile configuration memory.\n16384K bytes of processor board System flash (Read/Write)\n8192K bytes of processor board Boot flash (Read/Write)\n"
    elif model.kind == "terminal-server":
        plat, cpu = "2500", "cisco 2511 (68030) processor (revision L) with 14336K/2048K bytes of memory.\n"
        extra = "Bridging software.\nX.25 software, Version 3.0.0.\n"
        mem = "32K bytes of non-volatile configuration memory.\n16384K bytes of processor board System flash (Read ONLY)\n"
    else:
        plat, cpu = "C2600", "cisco %s (MPC860) processor (revision 0x200) with 60416K/5120K bytes of memory.\n" % model.name.split()[-2]
        extra = "Bridging software.\nX.25 software, Version 3.0.0.\n"
        mem = "32K bytes of non-volatile configuration memory.\n16384K bytes of processor board System flash (Read/Write)\n"
    s = [
        (0.0, "\nSystem Bootstrap, Version 11.3(2)XA4, RELEASE SOFTWARE (fc1)\nCopyright (c) 1999 by cisco Systems, Inc.\n"),
        (0.01, "%s platform with 65536 Kbytes of main memory\n\n" % plat),
        (0.04, "program load complete, entry point: 0x80008000, size: 0xa5d3c8\n"),
        (0.05, "Self decompressing the image : "),
    ]
    s += progress(0.06, 0.55, 48, "#")
    s += [
        (0.56, " [OK]\n"),
        (0.58, LEGEND),
        (0.62, ios_banner(model.kind)),
        (0.72, cpu + "Processor board ID %s\n" % serial(id) + extra + interfaces(model) + mem),
    ]
    return s


def boot_loader(id: str, model) -> list:
    """A Catalyst's: its boot loader, the image loading, POST, IOS."""
    mac = ":".join("%02X" % b for b in net.device_mac(id, 0))
    image = "c2950-i6q4l2-mz.121-22.EA1.bin"
    s = [
        (0.0, "\nC2950 Boot Loader (C2950-HBOOT-M) Version 12.1(11r)EA1, RELEASE SOFTWARE (fc1)\n"
              "Compiled Mon 22-Jul-02 18:57 by antonino\n"
              "WS-C2950-24 starting...\n"
              "Base ethernet MAC Address: %s\n"
              "Xmodem file system is available.\n"
              "Initializing Flash...\n" % mac),
        (0.06, "flashfs[0]: 19 files, 2 directories\n"
               "flashfs[0]: 0 orphaned files, 0 orphaned directories\n"
               "flashfs[0]: Total bytes: 7741440\n"
               "flashfs[0]: Bytes used: 4704768\n"
               "flashfs[0]: Bytes available: 3036672\n"
               "flashfs[0]: flashfs fsck took 6 seconds.\n"
               "...done Initializing Flash.\n"
               "Boot Sector Filesystem (bs:) installed, fsid: 3\n"
               "Setting console baud rate to 9600...\n"
               'Loading "flash:/%s"...' % image),
    ]
    s += progress(0.12, 0.45, 40, "@")
    s += [
        (0.46, '\n\nFile "flash:/%s" uncompressed and installed, entry point: 0x80010000\nexecuting...\n' % image),
        (0.48, LEGEND),
        (0.52, ios_banner(model.kind)),
        (0.6, "Initializing flashfs...\nflashfs[1]: 19 files, 2 directories\nflashfs[1]: flashfs fsck took 1 seconds.\nflashfs[1]: Initialization complete.\nDone initializing flashfs.\n"),
        (0.66, "POST: System Board Test : Passed\nPOST: Ethernet Controller Test : Passed\nASIC Initialization Passed\n\n"),
        (0.74, "POST: FRONT-END LOOPBACK TEST : Passed\n"),
        (0.82, "cisco WS-C2950-24 (RC32300) processor (revision C0) with 21039K bytes of memory.\n"
               "Processor board ID %s\nLast reset from system-reset\nRunning Standard Image\n" % serial(id)
               + interfaces(model)
               + "\n32K bytes of flash-simulated non-volatile configuration memory.\n"
               "Base ethernet MAC Address: %s\nMotherboard assembly number: 73-5781-09\n"
               "Model number: WS-C2950-24\nSystem serial number: %s\n" % (mac, serial(id))),
    ]
    return s


def script(id: str, model) -> list:
    """[(when, text)]: what device `id` (of `model`) prints as it boots,
    with CR LF line ends."""
    s = boot_loader(id, model) if model.kind == "switch" else rommon(id, model)
    s.append((1.0, PRESS_RETURN))
    return [(t, crlf(text)) for t, text in s]
