#!/usr/bin/env python3
"""Turns the raw pictures the image model made (web/art-src/raw/*.png, not in git) into what the game loads:
web/public/art/<key>.webp and web/public/art/manifest.json (each picture's size and kind).

    python3 web/art/process.py            everything in web/art/manifest.mjs
    python3 web/art/process.py vault inn  only these

  sprite    faint leftovers around the figure are cleared, the picture is cut to the figure and sized so its
            longest side is the manifest's `max`. A sprite stands on the bottom edge of its file.
  texture   made to repeat without a visible seam, toned down so sprites stand out on it, sized to `max`.
  cover     sized to `max` wide.

Needs Pillow and numpy (pip install pillow numpy) and node (to read the manifest)."""
import json
import os
import subprocess
import sys

import numpy as np
from PIL import Image, ImageEnhance

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
RAW = os.path.join(REPO, "web/art-src/raw")
OUT = os.path.join(REPO, "web/public/art")

# Ground textures are the background of everything: a little less colour and light than the model paints them.
TONE = {"grass": (0.80, 0.97), "meadow": (0.82, 0.98), "forest": (0.88, 1.0), "water": (0.92, 1.0), "sand": (0.9, 1.0), "dirt": (0.9, 1.02), "cobble": (0.92, 1.03), "paving": (0.9, 1.0)}


def manifest():
    script = "import('./web/art/manifest.mjs').then(m => console.log(JSON.stringify(Object.fromEntries(Object.entries(m.ASSETS).map(([k, a]) => [k, { kind: a.kind, max: a.max }])))))"
    return json.loads(subprocess.run(["node", "-e", script], cwd=REPO, check=True, capture_output=True, text=True).stdout)


def sprite(im, longest):
    im = im.convert("RGBA")
    px = np.array(im)
    alpha = px[..., 3]
    px[alpha < 28] = 0  # the model leaves a faint haze around the figure
    im = Image.fromarray(px)
    box = im.getbbox()
    if not box:
        raise ValueError("empty picture")
    im = im.crop(box)
    scale = longest / max(im.size)
    if scale < 1:
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
    return im


def seamless(im, band=0.14):
    """What the model calls seamless usually is not quite. The picture is blended, near its edges only, with
    itself shifted by half: the shifted copy runs unbroken across the edges, and its own seam (a cross through
    the middle) falls where the original is kept."""
    a = np.asarray(im.convert("RGB"), dtype=np.float32)
    h, w = a.shape[:2]
    shifted = np.roll(a, (h // 2, w // 2), axis=(0, 1))

    def ramp(n):
        t = np.minimum(np.arange(n), np.arange(n)[::-1]) / (n * band)
        return np.clip(t, 0, 1)

    keep = np.minimum.outer(ramp(h), ramp(w))
    keep = keep * keep * (3 - 2 * keep)  # ease in and out
    out = a * keep[..., None] + shifted * (1 - keep[..., None])
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


def texture(key, im, size):
    # stones have edges of their own: a narrow blend, or two of them show through each other
    im = seamless(im, 0.07 if key in ("cobble", "paving") else 0.14).resize((size, size), Image.LANCZOS)
    colour, light = TONE.get(key, (1, 1))
    return ImageEnhance.Brightness(ImageEnhance.Color(im).enhance(colour)).enhance(light)


def main():
    assets = manifest()
    wanted = sys.argv[1:] or list(assets)
    unknown = [k for k in wanted if k not in assets]
    if unknown:
        sys.exit(f"Not in the manifest: {', '.join(unknown)}")
    os.makedirs(OUT, exist_ok=True)
    index_file = os.path.join(OUT, "manifest.json")
    index = json.load(open(index_file)) if os.path.exists(index_file) else {}
    missing, total = [], 0
    for key in wanted:
        src = os.path.join(RAW, f"{key}.png")
        if not os.path.exists(src):
            missing.append(key)
            continue
        a = assets[key]
        im = Image.open(src)
        if a["kind"] == "sprite":
            out = sprite(im, a["max"])
            options = dict(quality=90, alpha_quality=92, method=6)
        elif a["kind"] == "texture":
            out = texture(key, im, a["max"])
            options = dict(quality=86, method=6)
        else:
            out = im.convert("RGB")
            out = out.resize((a["max"], round(out.height * a["max"] / out.width)), Image.LANCZOS)
            options = dict(quality=84, method=6)
        dst = os.path.join(OUT, f"{key}.webp")
        out.save(dst, "WEBP", **options)
        total += os.path.getsize(dst)
        index[key] = {"kind": a["kind"], "w": out.width, "h": out.height}
    index = {k: index[k] for k in assets if k in index}  # the manifest's order, and nothing it no longer names
    with open(index_file, "w") as f:
        json.dump(index, f, indent=1)
        f.write("\n")
    print(f"{len(wanted) - len(missing)} pictures, {total / 1e6:.1f} MB → web/public/art/")
    if missing:
        print(f"no raw picture yet for: {', '.join(missing)}  (node web/art/generate.mjs)")


if __name__ == "__main__":
    main()
