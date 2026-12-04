# Dart, art of the day

A Chrome new-tab extension: one public-domain artwork from The Met and a short story about it on every new tab.

- Artwork from [The Met Collection API](https://metmuseum.github.io/), story from Wikipedia (localized when the browser runs in Turkish or Dutch)
- Page colors are derived from the painting itself
- One artwork per day, with a refresh button capped at 25 extra picks a day

## Layout

- `extension/` — the extension source (Manifest V3)
- `store/` — Chrome Web Store screenshots, promo tiles and icon

## Run locally

1. Open `chrome://extensions` and turn on Developer mode
2. Click **Load unpacked** and pick the `extension/` folder
3. Open a new tab

## Package for the store

```bash
cd extension && zip -r ../dart-$(jq -r .version manifest.json).zip . -x '.*'
```
