#!/usr/bin/env python3
# Builds kernel/fonts/SansSerif8-*.ttf etc. from Wine's MS Sans Serif
# replacement (kernel/fonts/ms_sans_serif.sfd, LGPL 2.1+), and
# kernel/fonts/Fixedsys-*.ttf from its Fixedsys (fixedsys.sfd, the same): their
# bitmap strikes (MS Sans Serif's 13, 16 and 20 pixel cells, the 8, 10 and 12
# point sizes at 96 DPI; Fixedsys's 8x15) become TrueType fonts whose outlines
# are the pixels, one font per strike and style, so stb_truetype rasterizes
# them pixel for pixel at their native size and kb_text_shape can fall back
# to DejaVu for what they lack. Fixedsys gets the box drawing and block
# characters a console needs (DOS code page 437's), drawn to its cell. Bold and
# italic are made the way Windows simulated them: bold draws each glyph twice,
# a pixel apart (one pixel wider); italic slants rows right as they go up.
#
# Needs fontTools (pip install fonttools). Run from anywhere:
#   python3 kernel/tools/pixelfont.py
import os
import re
import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

UNIT = 64  # font units per pixel
HERE = os.path.dirname(os.path.abspath(__file__))
FONTS = os.path.join(HERE, "..", "fonts")
# Source -> {cell height: (output file stem, family name, em in pixels: the
# cell less its internal leading)}.
SOURCES = {
    "ms_sans_serif.sfd": {13: ("SansSerif8", "Sans Serif 8", 11), 16: ("SansSerif10", "Sans Serif 10", 13),
                          20: ("SansSerif12", "Sans Serif 12", 16)},
    "fixedsys.sfd": {15: ("Fixedsys", "Fixedsys", 12)},
}
STYLES = ["Regular", "Bold", "Italic", "BoldItalic"]


def a85(s):
    """FontForge's ASCII85 ('z' for four zero bytes, short final group)."""
    out = bytearray()
    group = []
    for ch in s:
        if ch == "z" and not group:
            out += b"\0\0\0\0"
            continue
        group.append(ord(ch) - 33)
        if len(group) == 5:
            v = 0
            for g in group:
                v = v * 85 + g
            out += v.to_bytes(4, "big")
            group = []
    if group:
        n = len(group) - 1
        group += [84] * (5 - len(group))
        v = 0
        for g in group:
            v = v * 85 + g
        out += v.to_bytes(4, "big")[:n]
    return bytes(out)


def parse(path):
    text = open(path, encoding="latin-1").read()
    unicode_of = {}
    for m in re.finditer(r"^StartChar: (\S+)\nEncoding: (-?\d+) (-?\d+) (\d+)", text, re.M):
        if int(m.group(2)) >= 0:
            unicode_of[int(m.group(4))] = int(m.group(2))
    strikes = {}
    parts = re.split(r"^BitmapFont: ", text, flags=re.M)[1:]
    for part in parts:
        head, _, body = part.partition("\n")
        cell, _, ascent, descent = (int(x) for x in head.split()[:4])
        glyphs = {}
        lines = body.split("\n")
        i = 0
        while i < len(lines):
            line = lines[i]
            i += 1
            if not line.startswith("BDFChar: "):
                if line.startswith("EndBitmapFont"):
                    break
                continue
            orig, _, width, xmin, xmax, ymin, ymax = (int(x) for x in line.split()[1:8])
            data = ""
            while i < len(lines) and not re.match(r"^(BDFChar|EndBitmapFont|BDFRefChar)", lines[i]):
                data += lines[i]
                i += 1
            raw = a85(data)
            stride = (xmax - xmin) // 8 + 1
            rows = []  # top row first; each a set of x
            for r in range(ymax - ymin + 1):
                row = raw[r * stride : (r + 1) * stride]
                rows.append({xmin + b for b in range(xmax - xmin + 1) if b // 8 < len(row) and row[b // 8] & (0x80 >> (b % 8))})
            pixels = {(x, ymax - r) for r, row in enumerate(rows) for x in row}  # (x, y up from the baseline)
            if orig in unicode_of:
                glyphs[unicode_of[orig]] = (width, pixels)
        strikes[cell] = (ascent, descent, glyphs)
    return strikes


def style(width, pixels, bold, italic):
    if bold:
        pixels = pixels | {(x + 1, y) for x, y in pixels}
        width += 1
    if italic:
        # Rows above the baseline move right a pixel every four rows.
        pixels = {(x + (y + 1) // 4 if y >= 0 else x - (-y + 2) // 4, y) for x, y in pixels}
    return width, pixels


def box_drawing(width, ascent, descent):
    """Code page 437's single-line box drawing, blocks and shades, for a cell
    `width` wide: lines through its middle, blocks filling it."""
    top, bottom = ascent - 1, -descent
    cx, cy = width // 2 - 1, (top + bottom + 1) // 2  # where the lines cross
    out = {}
    # Arms: left, right, up, down.
    arms = {0x2500: "lr", 0x2502: "ud", 0x250C: "rd", 0x2510: "ld", 0x2514: "ru", 0x2518: "lu", 0x251C: "rud",
            0x2524: "lud", 0x252C: "lrd", 0x2534: "lru", 0x253C: "lrud", 0x2574: "l", 0x2576: "r", 0x2575: "u", 0x2577: "d"}
    for u, a in arms.items():
        px = {(cx, cy)}
        if "l" in a: px |= {(x, cy) for x in range(0, cx + 1)}
        if "r" in a: px |= {(x, cy) for x in range(cx, width)}
        if "u" in a: px |= {(cx, y) for y in range(cy, top + 1)}
        if "d" in a: px |= {(cx, y) for y in range(bottom, cy + 1)}
        out[u] = px
    cell = {(x, y) for x in range(width) for y in range(bottom, top + 1)}
    out[0x2588] = cell  # full block
    out[0x2580] = {(x, y) for x, y in cell if y >= cy}  # upper half
    out[0x2584] = {(x, y) for x, y in cell if y < cy}  # lower half
    out[0x258C] = {(x, y) for x, y in cell if x < width // 2}  # left half
    out[0x2590] = {(x, y) for x, y in cell if x >= width // 2}  # right half
    out[0x2591] = {(x, y) for x, y in cell if x % 2 == 0 and (y - bottom) % 4 in (0, 2) and (x + (y - bottom) // 2 * 2) % 4 == 0}  # light shade
    out[0x2592] = {(x, y) for x, y in cell if (x + y) % 2 == 0}  # medium shade
    out[0x2593] = {(x, y) for x, y in cell if not ((y - bottom) % 2 == 0 and (x + (y - bottom) // 2 * 2) % 4 == 0)}  # dark shade
    out[0x25A0] = {(x, y) for x in range(1, width - 1) for y in range(cy - 2, cy + 4)}  # black square
    return {u: (width, px) for u, px in out.items()}


def outline(pixels):
    """Each row's runs of pixels as rectangles (clockwise, TrueType's direction)."""
    pen = TTGlyphPen(None)
    for y in sorted({y for _, y in pixels}):
        xs = sorted(x for x, yy in pixels if yy == y)
        start = prev = None
        for x in xs + [None]:
            if x is not None and prev is not None and x == prev + 1:
                prev = x
                continue
            if start is not None:
                x0, x1, y0, y1 = start * UNIT, (prev + 1) * UNIT, y * UNIT, (y + 1) * UNIT
                pen.moveTo((x0, y0))
                pen.lineTo((x0, y1))
                pen.lineTo((x1, y1))
                pen.lineTo((x1, y0))
                pen.closePath()
            start = prev = x
    return pen.glyph()


def build(stem, family, em, ascent, descent, glyphs, st):
    bold, italic = st in ("Bold", "BoldItalic"), st in ("Italic", "BoldItalic")
    fb = FontBuilder(em * UNIT, isTTF=True)
    names = [".notdef"] + [f"uni{u:04X}" for u in sorted(glyphs)]
    fb.setupGlyphOrder(names)
    fb.setupHead(unitsPerEm=em * UNIT, macStyle=(1 if bold else 0) | (2 if italic else 0))
    fb.setupCharacterMap({u: f"uni{u:04X}" for u in glyphs})
    outlines = {".notdef": TTGlyphPen(None).glyph()}
    metrics = {".notdef": (0, 0)}
    for u, (width, pixels) in glyphs.items():
        w, px = style(width, pixels, bold, italic)
        g = outline(px)
        outlines[f"uni{u:04X}"] = g
        metrics[f"uni{u:04X}"] = (w * UNIT, min((x for x, _ in px), default=0) * UNIT)
    fb.setupGlyf(outlines)
    for name, g in outlines.items():
        if hasattr(g, "recalcBounds"):
            g.recalcBounds(fb.font["glyf"])
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=ascent * UNIT, descent=-descent * UNIT, lineGap=0)
    fb.setupNameTable({
        "familyName": family,
        "styleName": {"BoldItalic": "Bold Italic"}.get(st, st),
        "copyright": "Copyright (C) 2004-2013 Huw D M Davies, Dmitry Timoshkov, et al. (Wine's fonts)",
        "licenseDescription": "GNU Lesser General Public License, version 2.1 or later",
    })
    fb.setupOS2(sTypoAscender=ascent * UNIT, sTypoDescender=-descent * UNIT, sTypoLineGap=0,
                usWinAscent=ascent * UNIT, usWinDescent=descent * UNIT, usWeightClass=700 if bold else 400,
                fsSelection=(0x20 if bold else 0) | (0x01 if italic else 0) or 0x40)
    fb.setupPost()
    path = os.path.join(FONTS, f"{stem}-{st}.ttf")
    fb.save(path)
    return path


def main():
    for source, outputs in SOURCES.items():
        strikes = parse(os.path.join(FONTS, source))
        for cell, (ascent, descent, glyphs) in sorted(strikes.items()):
            stem, family, em = outputs[cell]
            if source == "fixedsys.sfd":
                glyphs = {**box_drawing(8, ascent, descent), **glyphs}
            for st in STYLES:
                print(build(stem, family, em, ascent, descent, glyphs, st), len(glyphs), "glyphs")
    if "--show" in sys.argv:
        ascent, descent, glyphs = strikes[15]
        glyphs = {**box_drawing(8, ascent, descent), **glyphs}
        for ch in "Ag├░▓":
            w, px = glyphs[ord(ch)]
            for y in range(ascent - 1, -descent - 1, -1):
                print("".join("#" if (x, y) in px else "." for x in range(w)))


if __name__ == "__main__":
    main()
