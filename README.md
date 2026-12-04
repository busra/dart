# Dart, art of the day

A Chrome new-tab extension: one public-domain artwork and a short story about it on every new tab.

- Paintings from [The Met Collection API](https://metmuseum.github.io/) (European Paintings and the Lehman Collection) and the [Cleveland Museum of Art Open Access API](https://openaccess-api.clevelandart.org/) (paintings from every region)
- Story from the museum's own text where it has one, otherwise from Wikipedia (localized when the browser runs in Turkish or Dutch)
- Page colors are derived from the painting's own dominant color
- One artwork per day, with a refresh button capped at 25 extra picks a day

## Layout

- `extension/` — the extension source (Manifest V3); `sources.js` lists the museums and departments artworks are drawn from
- `store/` — Chrome Web Store screenshots, promo tiles and icon

## Run locally

1. Open `chrome://extensions` and turn on Developer mode
2. Click **Load unpacked** and pick the `extension/` folder
3. Open a new tab

## Package for the store

```bash
cd extension && zip -r ../dart-$(jq -r .version manifest.json).zip . -x '.*'
```
