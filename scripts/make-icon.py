#!/usr/bin/env python
# XIOM icon exporter (needs Pillow + numpy).
#
# Draws the mark at 1024 px and downsamples to every size the app and the site need:
#   build/icon.png  512      (window / tray / titlebar / favicon)
#   build/icon.ico  16..256  (Windows shortcut, taskbar, installer)
#   docs/icon.png   256      (site pages)
# Run: python scripts/make-icon.py
#
# The mark: the word XIOM in hand-built geometric capitals on an ink
# continuous-corner tile. Cream letters, and the O — the one address — in mint.
# build/icon.svg is the vector twin of this file; every number below matches it.
#   - tile bg:   vertical gradient rgb(34,41,50) -> rgb(9,11,15)
#   - top lift:  white overlay, alpha 0.07, linear radial falloff at (140,110) r=256
#   - caps:      y 182..330, stroke 32, gaps 14, from x=64 to x=448
#   - letters:   X w=82 (cut width 34), I w=32, O 118x148 ring, M w=110
#   - colours:   cream rgb(240,237,228); O mint rgb(95,211,154)
import math
import numpy as np
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
W = 1024                 # working canvas (2x of the 512 design space)
K = W / 512.0

# --- palette ---
BG_TOP, BG_BOT = (34, 41, 50), (9, 11, 15)
CREAM = (240, 237, 228)
MINT = (95, 211, 154)
LIFT_C, LIFT_R, LIFT_A = (140, 110), 256, 0.07

# --- wordmark geometry (512 design space) ---
YT, YB, T = 182, 330, 32
GAP = 14
X0, XW = 64, 82          # X
IW = 32                  # I
OW, OH = 118, 148        # O (ellipse bounding box)
MW = 110                 # M
CUT = 34                 # horizontal width of the X terminals


def grid():
    """Pixel centres in design units."""
    y, x = np.mgrid[0:W, 0:W].astype(np.float32)
    return (x + 0.5) / K, (y + 0.5) / K


def superellipse(X, Y, cx, cy, rx, ry, n=5, aa=18):
    r = (np.abs(X - cx) / rx) ** n + (np.abs(Y - cy) / ry) ** n
    return np.clip((1 - r) * aa + 0.5, 0, 1)


def rrect(X, Y, x0, y0, x1, y1, rad=0, aa=18):
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    hx, hy = (x1 - x0) / 2, (y1 - y0) / 2
    dx = np.abs(X - cx) - (hx - rad)
    dy = np.abs(Y - cy) - (hy - rad)
    d = np.sqrt(np.maximum(dx, 0) ** 2 + np.maximum(dy, 0) ** 2) + np.minimum(np.maximum(dx, dy), 0) - rad
    return np.clip(-d * aa + 0.5, 0, 1)


def ellipse(X, Y, cx, cy, rx, ry, aa=18):
    k = np.sqrt(((X - cx) / rx) ** 2 + ((Y - cy) / ry) ** 2)
    return np.clip((1 - k) * min(rx, ry) * aa / 6 + 0.5, 0, 1)


def seg(X, Y, p0, p1, w, aa=18):
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    L = math.hypot(dx, dy)
    d = np.abs((X - p0[0]) * dy - (Y - p0[1]) * dx) / L - w / 2
    return np.clip(-d * aa + 0.5, 0, 1)


def comp(base, col, alpha):
    a = alpha[..., None]
    return base * (1 - a) + col * a


def letter_x(X, Y, x0, x1, yt, yb):
    """X with flat horizontal terminals of width CUT at the four box corners."""
    dx, dy = (x1 - x0) - CUT, yb - yt
    t_perp = CUT * dy / math.hypot(dx, dy)
    h = CUT / 2
    a = seg(X, Y, (x0 + h, yt), (x1 - h, yb), t_perp) * rrect(X, Y, x0, yt, x1, yb)
    b = seg(X, Y, (x1 - h, yt), (x0 + h, yb), t_perp) * rrect(X, Y, x0, yt, x1, yb)
    return np.clip(a + b, 0, 1)


def letter_m(X, Y, x0, yt, yb, wd):
    stem_l = rrect(X, Y, x0, yt, x0 + T, yb)
    stem_r = rrect(X, Y, x0 + wd - T, yt, x0 + wd, yb)
    cx = x0 + wd / 2
    d1 = seg(X, Y, (x0 + T - 6, yt + 10), (cx, yb - 16), T * 0.9)
    d2 = seg(X, Y, (x0 + wd - T + 6, yt + 10), (cx, yb - 16), T * 0.9)
    m = np.clip(stem_l + stem_r + d1 + d2, 0, 1)
    return m * rrect(X, Y, x0, yt, x0 + wd, yb)


def render() -> Image.Image:
    X, Y = grid()
    # tile: ink, continuous corners, light from top-left
    tile = superellipse(X, Y, 256, 256, 256, 256, 5)
    t = np.clip(Y / 512, 0, 1)[..., None]
    bg = np.array(BG_TOP, dtype=np.float32) * (1 - t) + np.array(BG_BOT, dtype=np.float32) * t
    lift = np.clip(1 - np.sqrt((X - LIFT_C[0]) ** 2 + (Y - LIFT_C[1]) ** 2) / LIFT_R, 0, 1)[..., None]
    bg = bg + (np.float32(255) - bg) * lift * LIFT_A
    img = bg

    x_i = X0 + XW + GAP
    x_o = x_i + IW + GAP
    x_m = x_o + OW + GAP

    cream_mask = np.clip(
        letter_x(X, Y, X0, X0 + XW, YT, YB)
        + rrect(X, Y, x_i, YT, x_i + IW, YB)
        + letter_m(X, Y, x_m, YT, YB, MW),
        0, 1,
    )
    o_mask = np.clip(
        ellipse(X, Y, x_o + OW / 2, (YT + YB) / 2, OW / 2, OH / 2)
        - ellipse(X, Y, x_o + OW / 2, (YT + YB) / 2, OW / 2 - T, OH / 2 - T),
        0, 1,
    )
    img = comp(img, np.array(CREAM, dtype=np.float32), cream_mask)
    img = comp(img, np.array(MINT, dtype=np.float32), o_mask)

    out = np.dstack([np.clip(img, 0, 255), tile * 255]).astype(np.uint8)
    return Image.fromarray(out, "RGBA").resize((512, 512), Image.LANCZOS)


def main() -> None:
    master = render()

    def at(size: int) -> Image.Image:
        return master if size == 512 else master.resize((size, size), Image.LANCZOS)

    at(512).save(ROOT / "build" / "icon.png", optimize=True)
    at(256).save(ROOT / "docs" / "icon.png", optimize=True)
    at(256).save(
        ROOT / "build" / "icon.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    for p in ("build/icon.png", "docs/icon.png", "build/icon.ico"):
        print("[icon]", p, (ROOT / p).stat().st_size, "bytes")


if __name__ == "__main__":
    main()
