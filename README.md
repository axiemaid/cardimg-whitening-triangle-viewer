# cardimg-whitening-triangle-viewer

Read-only card image viewer that displays whitening spots as triangles pointing inward from outside the card edge. Forked from [cardimg-whitening-viewer-v2](https://github.com/axiemaid/cardimg-whitening-viewer-v2).

## Features

- **Triangle markers** — Each whitening spot is rendered as a triangle outside the card edge, apex on the card boundary, pointing inward toward the whitening location.
  - **Edge regions** (top/right/bottom/left): perpendicular to the edge
  - **Corner regions** (TL/TR/BR/BL): radial from the corner arc center
- **Uniform triangle size** — All triangles the same dimensions for clean visual comparison.
- **Severity color scale** — Yellow-gold `rgb(255,210,40)` (least whitening) → red `rgb(248,81,73)` (most). Scale is dynamic — max `areaRatio` is computed from loaded data at page load, so it adapts as new measurements are added.
- **Spot clustering** — Nearby whitening spots within the same or adjacent regions are merged into a single triangle:
  - Cluster position is area-weighted (leans toward the largest spot)
  - Cluster `areaRatio` = sum of merged spots (total whitening)
  - Merge threshold adjustable via slider (0–10% of card width, default 3%)
  - Adjacent region pairs allowed (e.g. top↔TL, right↔BR), opposite edges never merge
- **Relative ranking** — Each card shows rank fraction (`1/N`) and percentile alongside absolute whitening numbers. Computed from front cards only.
- **Centering overlay** — Red bands showing artwork offset from 50/50 (requires edge annotations).
- **Two views** — Grid (thumbnails with overlays) and Detail (full-size image with zoom/pan, spot list, geometry stats).

## Data Sources

- **Whitening spots:** `~/.openclaw/cardimg-whitening-spotter/data/`
- **Edge annotations (centering):** `~/.openclaw/cardimg-chain-annotator/data/`
- **Card images:** served via cardimg API proxy

## Defaults

- **Port:** 3061
- **Side:** Front cards only
- **Sort:** Cleanest first (ascending by total whitening)
- **Merge threshold:** 3% of card width

## Running

```bash
node server.cjs
```

Or via PM2:

```bash
pm2 start server.cjs --name cardimg-whitening-triangle-viewer
```

## Tech

Single-file Node.js HTTP server (`server.cjs`) — no build step, no frontend framework. Canvas 2D for all overlay rendering. Reads JSON annotation files directly from disk.
