# MultiZen brand assets

The approved logo is the blue-violet M/Z mark selected on 2026-12-09 from
`artifacts/multizen-logo-v2-a83f2c.png`. Its unchanged, transparent 1254 x 1254
PNG is tracked as `resources/icons/icon.png`; the artifacts folder is not
needed for subsequent builds.

With Python and Pillow installed, regenerate the derived icons from the
repository root:

```sh
python scripts/branding/sync-icons.py
```

To adopt a new approved square PNG of at least 1024 x 1024 pixels:

```sh
python scripts/branding/sync-icons.py --source /path/to/approved-logo.png
```

The script copies the original into the interface and README logo locations,
and exports 1024-pixel application PNGs, 16–1024-pixel Linux icons, a 32-pixel
tray PNG, a Windows ICO containing seven sizes, and a macOS ICNS. It preserves
the original composition and transparency without cropping or recoloring.

`apps/desktop/electron-builder.yml` packages the runtime PNG as
`resources/icon.png`, matching the main process icon resolver. Application
packages must be rebuilt to include new assets; replacing repository images
does not alter already installed applications. Windows executable resource
editing is enabled so the application EXE embeds the same icon. This also
works for local builds without a code-signing certificate. The isolated
packaging workflow copies the runtime icon alongside the tray resources.
