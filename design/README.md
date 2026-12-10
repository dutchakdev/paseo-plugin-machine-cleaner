# Listing assets

All assets are generated from the HTML/SVG sources in this folder. The screenshots use sample data
and a generic `studio-mac` host; no user paths, hostnames or private files appear in them.

| File | Size | Use |
| --- | --- | --- |
| `assets/icon.png` | 512×512 | Plugin icon in `paseo-plugin.json` and the registry |
| `assets/screenshot-overview.png` | 1600×1000 (16:10) | First card / catalog thumbnail |
| `assets/screenshot-caches.png` | 1600×1000 (16:10) | Cache findings view |
| `assets/screenshot-worktrees.png` | 1600×1000 (16:10) | Worktree detail dialog |
| `assets/banner.png` | 1600×900 (16:9) | Repository README banner |
| `assets/social-preview.png` | 1280×640 (2:1) | GitHub social preview |

The registry renders card media in a `16 / 10` frame, and the first image in `media` is the card
thumbnail. Keep screenshots at 16:10.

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

# banner and social preview
chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --force-device-scale-factor=1 --window-size=1600,900 \
  --screenshot="assets/banner.png" "file://$PWD/design/banner.html"
chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --force-device-scale-factor=1 --window-size=1280,640 \
  --screenshot="assets/social-preview.png" "file://$PWD/design/social.html"
```

`design/social.html` is `banner.html` with `class="social"` on the body; the CSS compacts the
layout for the 2:1 frame. If you edit the banner, copy the change into `social.html` or regenerate
it from the banner with the `social` class.
