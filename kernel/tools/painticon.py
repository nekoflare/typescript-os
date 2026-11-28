#!/usr/bin/env python3
"""Draws icons/paint.ico: Paint's icon in Windows 95's style (16 colors, 32x32
and 16x16, black outlines), an artist's palette with a brush across it.

    python3 tools/painticon.py icons/paint.ico
"""
import struct
import sys

# The 16 VGA colors Windows 95's icons use.
VGA = [
    0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xC0C0C0,
    0x808080, 0xFF0000, 0x00FF00, 0xFFFF00, 0x0000FF, 0xFF00FF, 0x00FFFF, 0xFFFFFF,
]
K, MAROON, GREEN, OLIVE, NAVY, PURPLE, TEAL, SILVER, GRAY, RED, LIME, YELLOW, BLUE, MAGENTA, CYAN, WHITE = range(16)


def draw(n):
    """The icon at n x n: a grid of VGA indices, None where transparent."""
    s = n / 32
    g = [[None] * n for _ in range(n)]

    def ellipse(cx, cy, rx, ry, c, clear=False):
        for y in range(n):
            for x in range(n):
                if ((x + 0.5 - cx * s) / (rx * s)) ** 2 + ((y + 0.5 - cy * s) / (ry * s)) ** 2 <= 1:
                    g[y][x] = None if clear else c

    def line(x0, y0, x1, y1, r, c):
        for y in range(n):
            for x in range(n):
                px, py = (x + 0.5) / s, (y + 0.5) / s
                dx, dy = x1 - x0, y1 - y0
                t = max(0, min(1, ((px - x0) * dx + (py - y0) * dy) / (dx * dx + dy * dy)))
                if (px - x0 - t * dx) ** 2 + (py - y0 - t * dy) ** 2 <= r * r:
                    g[y][x] = c

    # The palette: olive wood, lit on its upper left, a thumb hole, blobs of paint.
    ellipse(14, 20, 13, 9.5, OLIVE)
    ellipse(13, 19, 11.5, 8, YELLOW)
    ellipse(15, 21, 11.5, 8, OLIVE)
    ellipse(14, 20, 11, 7.5, YELLOW)
    ellipse(7, 24, 2.2, 2.2, None, clear=True)
    for cx, cy, c in [(8, 17, RED), (13, 15, BLUE), (19, 16, LIME), (21, 22, MAGENTA), (14, 25, WHITE)]:
        ellipse(cx, cy, 2.4, 2.1, c)
    # The brush: a red handle, a silver ferrule, black bristles with blue paint.
    line(30, 2, 21, 12, 1.7, MAROON)
    line(29.4, 2.6, 22, 11, 0.7, RED)
    line(21, 12, 18.5, 14.5, 1.9, SILVER)
    line(18.5, 14.5, 15.5, 18.5, 1.6, K)
    line(16.5, 17.2, 15, 19.3, 1.2, BLUE)
    # Black outlines around everything.
    out = [row[:] for row in g]
    for y in range(n):
        for x in range(n):
            if g[y][x] is None:
                continue
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                xx, yy = x + dx, y + dy
                if not (0 <= xx < n and 0 <= yy < n) or g[yy][xx] is None:
                    out[y][x] = K
    return out


def bmp(grid):
    """A 4-bit icon image: BITMAPINFOHEADER, palette, XOR bitmap, AND mask (bottom-up)."""
    n = len(grid)
    xstride = (n * 4 + 31) // 32 * 4
    astride = (n + 31) // 32 * 4
    head = struct.pack("<IiiHHIIiiII", 40, n, 2 * n, 1, 4, 0, (xstride + astride) * n, 0, 0, 16, 0)
    pal = b"".join(struct.pack("<BBBB", c & 255, c >> 8 & 255, c >> 16, 0) for c in VGA)
    xor = b""
    mask = b""
    for row in reversed(grid):
        bits = bytearray(xstride)
        m = bytearray(astride)
        for x, c in enumerate(row):
            if c is None:
                m[x >> 3] |= 0x80 >> (x & 7)
                c = 0
            bits[x >> 1] |= c << (0 if x & 1 else 4)
        xor += bytes(bits)
        mask += bytes(m)
    return head + pal + xor + mask


def main():
    images = [bmp(draw(16)), bmp(draw(32))]
    out = struct.pack("<HHH", 0, 1, len(images))
    off = 6 + 16 * len(images)
    for img, n in zip(images, (16, 32)):
        out += struct.pack("<BBBBHHII", n, n, 16, 0, 1, 4, len(img), off)
        off += len(img)
    out += b"".join(images)
    with open(sys.argv[1], "wb") as f:
        f.write(out)


if __name__ == "__main__":
    main()
