#!/bin/sh
# Renders the illustration screenshots and the demo GIF from mock.html with headless Chrome.
# Needs Google Chrome and ffmpeg. Output: docs/img/.
set -e
cd "$(dirname "$0")"
CHROME=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
out=../img
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
shot() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
  --window-size="$2" --screenshot="$3" "file://$PWD/mock.html?$1" >/dev/null 2>&1; }
shot "s=live" 1280,800 "$out/screenshot-live.png"
for s in live paused last; do shot "s=$s&compact" 820,180 "$tmp/state-$s.png"; done
shot "s=cold&compact" 820,240 "$tmp/state-cold.png"
ffmpeg -y -loglevel error -i "$tmp/state-live.png" -i "$tmp/state-paused.png" -i "$tmp/state-cold.png" -i "$tmp/state-last.png" \
  -filter_complex "[0][1][2][3]vstack=inputs=4" "$out/states.png"
n=0; for f in $(seq 0 13); do shot "f=$f" 1280,800 "$tmp/frame-$(printf %02d $f).png"; done
ffmpeg -y -loglevel error -framerate 1.4 -i "$tmp/frame-%02d.png" \
  -vf "scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none" "$out/demo.gif"
echo "rendered to docs/img"
