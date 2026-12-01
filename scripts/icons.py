#!/usr/bin/env python
"""Draw the home-screen icons.

The workbench's mark is a search tree that has already backtracked once, and
it is drawn here in the same strokes the rail draws it in — see `Mark()` in
`components/Shell.tsx`. Kept as a generator rather than as four checked-in
binaries so that changing the mark is one edit and `make icons`, not a round
trip through a drawing program.

Written against nothing but `zlib` on purpose. The alternative was adding
Pillow to a backend that otherwise has no reason to know what an image is, in
order to produce four files that change roughly never.

    python scripts/icons.py
"""

from __future__ import annotations

import pathlib
import struct
import sys
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "frontend" / "public" / "icons"

INK = (0x0A, 0x0E, 0x14)
PAPER = (0xE9, 0xE5, 0xDB)
FAINT = (0x67, 0x73, 0x7F)
CYAN = (0x4B, 0xC3, 0xD6)
RED = (0xE4, 0x61, 0x5C)
BRANCH = (0x3E, 0x4E, 0x62)

#: Every shape is described in the same 20x20 space the SVG uses, then scaled.
#: Coverage is sampled on a 4x4 grid per pixel, which is enough anti-aliasing
#: for a 1.2-unit stroke and cheap enough to stay pure Python.
VIEW = 20.0
SS = 4


class Canvas:
    def __init__(self, size: int, bg: tuple[int, int, int] | None) -> None:
        self.size = size
        self.px = [list(bg or (0, 0, 0)) + [255 if bg else 0] for _ in range(size * size)]

    def _blend(self, i: int, colour: tuple[int, int, int], a: float) -> None:
        if a <= 0:
            return
        a = min(1.0, a)
        dst = self.px[i]
        da = dst[3] / 255.0
        out_a = a + da * (1 - a)
        if out_a <= 0:
            return
        for c in range(3):
            dst[c] = round((colour[c] * a + dst[c] * da * (1 - a)) / out_a)
        dst[3] = round(out_a * 255)

    def draw(self, shapes) -> None:
        """Paint a list of (coverage_fn, colour) over the canvas."""
        scale = self.size / VIEW
        step = 1.0 / SS
        offset = step / 2.0
        weight = 1.0 / (SS * SS)
        for y in range(self.size):
            row = y * self.size
            for x in range(self.size):
                # Sample once for the whole pixel first; most pixels are empty
                # and this is what keeps a 512px icon under a second.
                cx, cy = (x + 0.5) / scale, (y + 0.5) / scale
                for hit, colour in shapes:
                    if not hit(cx, cy, 1.5 / scale):
                        continue
                    covered = 0.0
                    for sy in range(SS):
                        py = (y + offset + sy * step) / scale
                        for sx in range(SS):
                            px_ = (x + offset + sx * step) / scale
                            if hit(px_, py, 0.0):
                                covered += weight
                    self._blend(row + x, colour, covered)

    def png(self) -> bytes:
        raw = b"".join(
            b"\x00" + bytes(v for i in range(self.size) for v in self.px[y * self.size + i])
            for y in range(self.size)
        )

        def chunk(tag: bytes, data: bytes) -> bytes:
            return (struct.pack(">I", len(data)) + tag + data
                    + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", self.size, self.size, 8, 6, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9))
                + chunk(b"IEND", b""))


# --------------------------------------------------------------------------
# shapes, in the mark's own 20-unit coordinates
# --------------------------------------------------------------------------

def disc(cx: float, cy: float, r: float):
    def hit(x: float, y: float, slack: float) -> bool:
        return (x - cx) ** 2 + (y - cy) ** 2 <= (r + slack) ** 2
    return hit


def segment(x1: float, y1: float, x2: float, y2: float, w: float):
    dx, dy = x2 - x1, y2 - y1
    length_sq = dx * dx + dy * dy or 1e-9
    half = w / 2.0

    def hit(x: float, y: float, slack: float) -> bool:
        t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / length_sq))
        px, py = x1 + t * dx, y1 + t * dy
        return (x - px) ** 2 + (y - py) ** 2 <= (half + slack) ** 2
    return hit


def rounded(pad: float, radius: float):
    lo, hi = pad, VIEW - pad

    def hit(x: float, y: float, slack: float) -> bool:
        s = slack
        if not (lo - s <= x <= hi + s and lo - s <= y <= hi + s):
            return False
        qx = max(lo + radius - x, x - (hi - radius), 0.0)
        qy = max(lo + radius - y, y - (hi - radius), 0.0)
        return qx * qx + qy * qy <= (radius + s) ** 2
    return hit


def mark(stroke: float = 1.35) -> list:
    """The tree itself: a root, a branch that died, a branch that carried on."""
    return [
        (segment(10, 3, 10, 7, stroke), BRANCH),
        (segment(10, 7, 5.5, 11, stroke), BRANCH),
        (segment(10, 7, 14.5, 11, stroke), BRANCH),
        (segment(5.5, 11, 5.5, 14, stroke), BRANCH),
        (segment(14.5, 11, 14.5, 16, stroke), CYAN),
        (disc(10, 3, 1.9), PAPER),
        (disc(5.5, 11, 1.9), RED),
        (disc(14.5, 11, 1.9), CYAN),
        (disc(14.5, 16, 1.9), CYAN),
    ]


def render(size: int, *, bleed: bool, inset: float = 0.0, pad: float = 1.0) -> bytes:
    """`bleed` fills the square edge to edge — what iOS wants, since it rounds
    the corners itself and a transparent margin becomes a white one.

    `pad` is the margin, in the mark's own 20-unit space, for the cases that
    round their own corners. macOS wants more of it than the web does: a Dock
    icon drawn to its full square stands visibly taller than every Apple icon
    beside it, because theirs are all inset into the same squircle."""
    canvas = Canvas(size, INK if bleed else None)
    shapes = []
    if not bleed:
        shapes.append((rounded(pad, 4.5 * (1 - pad / 20)), INK))
    if inset:
        # A maskable icon may be cropped to a circle, so the tree is shrunk
        # toward the middle to keep every node inside the safe zone.
        k = 1.0 - inset
        shapes += [(_shrink(hit, k), colour) for hit, colour in mark(1.35)]
    else:
        shapes += mark()
    canvas.draw(shapes)
    return canvas.png()


def _shrink(hit, k: float):
    mid = VIEW / 2.0

    def scaled(x: float, y: float, slack: float) -> bool:
        return hit(mid + (x - mid) / k, mid + (y - mid) / k, slack / k)
    return scaled


ICNS_SIZES = [
    ("16x16", 16), ("16x16@2x", 32),
    ("32x32", 32), ("32x32@2x", 64),
    ("128x128", 128), ("128x128@2x", 256),
    ("256x256", 256), ("256x256@2x", 512),
    ("512x512", 512), ("512x512@2x", 1024),
]


def icns(dest: pathlib.Path) -> int:
    """Build a macOS .icns from one big render.

    The master is drawn once at 1024 and everything below it is `sips`, not a
    fresh rasterisation. Downscaling a large render is both faster than
    supersampling ten times and *better* — the small sizes end up as proper
    mipmaps of the same artwork rather than ten separate drawings that
    disagree about where a 1.2-unit stroke falls.
    """
    import shutil
    import subprocess
    import tempfile

    work = pathlib.Path(tempfile.mkdtemp(prefix="workbench-icon-"))
    iconset = work / "workbench.iconset"
    iconset.mkdir()
    master = work / "master.png"
    # 2.2 of 20 units ≈ 11% margin, which is what sits level with the system
    # icons either side of it in the Dock.
    master.write_bytes(render(1024, bleed=False, pad=2.2))

    for name, size in ICNS_SIZES:
        out = iconset / f"icon_{name}.png"
        shutil.copyfile(master, out)
        subprocess.run(["sips", "-z", str(size), str(size), str(out)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(dest)], check=True)
    shutil.rmtree(work, ignore_errors=True)
    print(f"  {dest}  {dest.stat().st_size:,}B")
    return 0


def main() -> int:
    if "--icns" in sys.argv:
        where = sys.argv[sys.argv.index("--icns") + 1]
        return icns(pathlib.Path(where))

    OUT.mkdir(parents=True, exist_ok=True)
    wanted = [
        ("apple-touch-icon.png", 180, True, 0.0),   # iOS: no transparency, no rounding
        ("icon-192.png", 192, False, 0.0),
        ("icon-512.png", 512, False, 0.0),
        ("icon-maskable-512.png", 512, True, 0.22),
    ]
    for name, size, bleed, inset in wanted:
        path = OUT / name
        path.write_bytes(render(size, bleed=bleed, inset=inset))
        print(f"  {path.relative_to(OUT.parent.parent.parent)}  {size}x{size}  {path.stat().st_size:,}B")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
