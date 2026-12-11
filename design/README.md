# Listing assets

All assets are generated from the HTML/SVG sources in this folder. The screenshots use sample data
and a generic `studio-mac` host; no user paths, hostnames or private files appear in them.

| File | Size | Use |
| --- | --- | --- |
| `assets/icon.png` | 512×512 | Plugin icon in `paseo-plugin.json` and the registry |
| `assets/preview.png` | 2400×1500 (16:10) | First `media` image: catalog card thumbnail and README hero |
| `assets/screenshot-overview.png` | 1600×1000 (16:10) | Overview view |
| `assets/screenshot-caches.png` | 1600×1000 (16:10) | Cache findings view |
| `assets/screenshot-worktrees.png` | 1600×1000 (16:10) | Worktree detail dialog |
| `assets/social-preview.png` | 1280×640 (2:1) | GitHub social preview |

The registry renders card media in a `16 / 10` frame, and the first image in `media` is the card
thumbnail. Keep every `media` image at 16:10. `assets/preview.png` follows the palette and layout of the other
dutchakdev plugin previews (violet glow on a dotted ground, eyebrow, two-line headline with one
accent word, a three-step flow, the Paseo version pill) and shows the real `screenshot-caches.png`, so regenerate the screenshots first.

## Regenerate

```bash
# icon
rsvg-convert -w 512 -h 512 design/icon.svg -o assets/icon.png

# screenshots
for s in overview caches worktrees; do
  chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
    --force-device-scale-factor=1 --window-size=1600,1000 \
    --screenshot="assets/screenshot-$s.png" \
    "file://$PWD/design/mockup.html?screen=$s"
done

# listing preview (2x)
chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --default-background-color=00000000 --force-device-scale-factor=2 --window-size=1200,750 \
  --screenshot="assets/preview.png" "file://$PWD/design/preview.html"

# social preview
chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --force-device-scale-factor=1 --window-size=1280,640 \
  --screenshot="assets/social-preview.png" "file://$PWD/design/social.html"
```

`design/social.html` is `design/banner.html` with `class="social"` on the body; the CSS compacts
the layout for the 2:1 frame. `banner.html` is kept only as the source of the social preview. If you
edit it, copy the change into `social.html`.
