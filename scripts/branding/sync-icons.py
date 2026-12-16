#!/usr/bin/env python3
"""Export MultiZen's approved PNG to its UI and desktop icon formats.

Requires Pillow. Run from any directory; --source accepts a replacement PNG.
The canonical source is resources/icons/icon.png. No artwork is redrawn.
"""

import argparse
from pathlib import Path
import shutil

from PIL import Image


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "resources/icons/icon.png"
PNG_SIZES = (16, 32, 64, 128, 256, 512, 1024)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=SOURCE)
    args = parser.parse_args()
    source = args.source.resolve()
    with Image.open(source) as original:
        if original.format != "PNG" or original.width != original.height:
            parser.error("Source must be a square PNG.")
        if original.width < 1024:
            parser.error("Source must be at least 1024 x 1024.")
        master = original.convert("RGBA")

    if source != SOURCE:
        shutil.copyfile(source, SOURCE)
    for relative in (
        "apps/desktop/src/renderer/public/logo.png",
        ".github/assets/logo.png",
    ):
        shutil.copyfile(SOURCE, ROOT / relative)

    def export_png(relative, size):
        resized = master.resize((size, size), Image.Resampling.LANCZOS)
        resized.save(ROOT / relative, format="PNG", optimize=True)

    export_png("build/icon.png", 1024)
    export_png("apps/desktop/src/renderer/public/icon.png", 1024)
    export_png("apps/desktop/resources/tray/icon.png", 32)
    for size in PNG_SIZES:
        export_png(f"build/icons/icon-{size}.png", size)

    master.save(
        ROOT / "apps/desktop/resources/tray/icon.ico",
        format="ICO",
        sizes=[(size, size) for size in ICO_SIZES],
    )
    master.resize((1024, 1024), Image.Resampling.LANCZOS).save(
        ROOT / "build/icon.icns", format="ICNS"
    )
    print("Updated 15 brand assets from resources/icons/icon.png.")


if __name__ == "__main__":
    main()
