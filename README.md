# HTML to Figma Importer

Convert HTML, screenshots, SVGs, and live frontend pages into Figma-ready imports.

This project includes:
- a Figma development plugin
- a browser-based `.h2d` creator
- a Chrome extension for full-page capture

The current import format is H2D v2. It prioritizes pixel fidelity by importing a preserved preview first, while still attaching editable reconstruction layers for follow-up design work.

## Features

- Import HTML into Figma through a local creator workflow
- Capture live pages from Chrome as full-page H2D packages
- Preserve the rendered page as a locked pixel preview
- Keep editable reconstruction layers available inside the imported frame
- Support images, SVGs, borders, text, and data URL assets
- Keep backward compatibility for older H2D v1 packages

## Project Structure

- `manifest.json`: Figma plugin manifest
- `code.js`: Figma plugin controller
- `ui.html`: Figma plugin UI
- `h2d-creator.html`: local H2D package creator
- `chrome-extension/`: Chrome extension for viewport and full-page capture

## Quick Start

### Figma Plugin

1. Open Figma desktop.
2. Go to `Plugins` -> `Development` -> `Import plugin from manifest...`
3. Select `manifest.json`
4. Run `Plugins` -> `Development` -> `HTML to Figma Importer`

### Chrome Extension

Use this when your frontend already renders correctly in Chrome and you want the cleanest visual result.

1. Open `chrome://extensions`
2. Enable `Developer mode`
3. Click `Load unpacked`
4. Select the `chrome-extension/` folder
5. Open your frontend page in a normal Chrome tab
6. Click the `H2D Capture for Figma` extension
7. Keep `Full page` selected and click `Create H2D`
8. Import the generated `.h2d` file from the Figma plugin `H2D` tab

Use `Viewport` only when you want the current visible browser area instead of the full scroll page.

### Local H2D Creator

Use this when you want to package local HTML files or a local project folder without going through Chrome capture.

1. Open `h2d-creator.html` in a browser
2. Choose an HTML file, an HTML project folder, or a design file
3. Click `Create H2D`
4. Import the generated `.h2d` file in Figma from the `H2D` tab

## H2D v2 Format

HTML `.h2d` files are JSON packages:

```json
{
  "format": "h2d",
  "version": 2,
  "kind": "html",
  "name": "landing-page",
  "viewport": { "width": 1440, "height": 900 },
  "preview": {
    "mimeType": "image/png",
    "width": 1440,
    "height": 4200,
    "tiled": true,
    "tiles": [
      {
        "x": 0,
        "y": 0,
        "width": 1440,
        "height": 900,
        "data": "..."
      }
    ]
  },
  "editable": {
    "background": { "r": 1, "g": 1, "b": 1, "a": 1 },
    "layers": []
  },
  "diagnostics": { "warnings": [] }
}
```

Supported v2 `kind` is `html`. H2D v1 `html`, `image`, and `svg` packages are still supported for backward compatibility.

## Notes

- Chrome extension mode is best for live apps, localhost builds, and pages where the browser rendering is already correct.
- Full-page Chrome captures are stitched from viewport-height tiles and imported into Figma as a locked tiled preview.
- H2D imports default to the preserved preview. Turn on editable reconstruction only when you want the approximation visible immediately.
- In `h2d-creator.html`, remote CSS, fonts, and images are not fetched. They are listed in diagnostics instead.
- In Chrome extension captures, remote assets that already render in the page are preserved in the preview.
- Text is imported using the closest available Inter style so it stays editable in Figma.
- Large bitmap imports are scaled down automatically to stay inside Figma image limits.

## Open Source

This project is released under the Apache License 2.0.

See `LICENSE` for the full license text.
