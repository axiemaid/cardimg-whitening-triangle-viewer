# Cardimg Whitening Viewer V2

Read-only card image viewer with overlay rendering for whitening dots, centering bands, ideal border outline, and edge annotations. Runs on port 3060.

## Overview

Displays real card scan images with five independent overlay layers, each toggleable via buttons in the header:

1. **Whitening dots** (orange) — positioned at the centroid of the whitening polygon (`polygon_px` from the spotter annotation), sized by `sqrt(areaRatio)`. Falls back to `region + posRatio` mapped to card edge geometry when polygon data is unavailable. Data from `cardimg-whitening-spotter`. Toggleable.

2. **Centering bands** (red) — semi-transparent bands on card edges where the artwork is offset from 50/50 centering. Computed on-the-fly from edge annotations. Front-only.

3. **Ideal border outline** (cyan dashed) — where the artwork border would sit in a perfectly centered card. Visual target to compare against the actual artwork edge.

4. **Edge annotations** (green + yellow) — connecting lines through annotation points from `cardimg-chain-annotator`. Outer edges and corner arcs in green, inner edges in yellow, corner apex points as red dots.

5. **Card image** (toggle) — shows/hides the underlying scan. When hidden, only overlays are visible against the black canvas background.

## Toggle Controls

| Button | Color (active) | Description |
|--------|----------------|-------------|
| Centering | Red | Red bands filling excess border area. Front-only. |
| Ideal Border | Blue | Cyan dashed 50/50 outline. Any card with edges. |
| Card Image | Dark gray | Toggle scan visibility. |
| Edges | Green | Continuous border lines + corner arcs. Any card with edges. |
| Whitening | Orange | Toggle whitening dots to see what's underneath. |

## Views

### Grid View (default)

All annotated cards as thumbnails with overlay rendering. Sortable by card ID, cleanest first, or worst whitening first. Side filter (front/back/all).

### Detail View

Full-size image with zoom/pan (scroll to zoom, drag to pan). Sidebar shows:
- Whitening summary (total area ratio, spot count, per-spot breakdown)
- Card geometry (pixel dimensions, area)
- **Centering panel** (front cards only):
  - L/R and T/B border percentages
  - Offset X/Y with directional arrows and visual bars
  - Red centerline at 0% offset, bar fills toward the offset direction

## Centering Overlay

### What it shows

A red semi-transparent band on each edge where the artwork is shifted toward. The band width represents how much border is "missing" from that side.

**Example:** A card with `offset_x = -3.1` (left-heavy) gets a red band on the left edge. The band width equals the physical pixel shift of the artwork relative to where it would sit in a perfectly centered card.

### How it's computed

The centering pipeline is ported from `cardimg-curve/lib/derive.js`:

1. **Build geometry** from edge annotation points (outer + inner):
   - Natural cubic splines fitted to each edge's annotation points
   - Card corners computed from outer fitted line intersections
   - Tangent points where edges meet corner curves (radius = 4.9% of card width)
   - Edge definitions: the straight portion of each edge between tangent points

2. **Perspective rectification** via homography:
   - Source: the 4 outer corner points (may not be perfectly rectangular due to scan rotation/wear)
   - Destination: a perfect rectangle using card aspect ratio (0.6872 for Pokémon-style cards)
   - 8×8 linear system solved via Gaussian elimination
   - All edge points warped into this rectified space before measurement

3. **Border measurement**:
   - For each edge (top/right/bottom/left), sample 40 points along the straight portion of the outer edge
   - At each sample point, find the nearest point on the inner edge spline (also warped)
   - Take the **median** distance (robust to annotation noise)
   - This gives 4 border measurements: `topB`, `bottomB`, `leftB`, `rightB` in rectified pixels

4. **Centering percentages**:
   - `top% = topB / (topB + bottomB) × 100`
   - `left% = leftB / (leftB + rightB) × 100`
   - 50% = perfect centering on that axis

5. **Offset**:
   - `offset_x = left% - 50` (negative = left-heavy, positive = right-heavy)
   - `offset_y = top% - 50` (negative = top-heavy, positive = bottom-heavy)

### Band width calculation

The offset values are percentage points of border share, not of card width. To convert to pixels:

```
band_px = |offset| / 100 × (borderPct / 100) × cardDimension_px
```

Where `borderPct` is the total border as a percentage of card dimension. This is effectively constant across all c20 cards:

| Metric | Value | Stdev (18 cards) |
|--------|-------|-------------------|
| Total horizontal border (L+R) | 10.81% of card width | ±0.14% |
| Total vertical border (T+B) | 8.50% of card height | ±0.09% |
| Ideal half-border per side (H) | 5.405% of card width | |
| Ideal half-border per side (V) | 4.25% of card height | |

These constants are hardcoded as `BORDER_PCT_H = 10.81` and `BORDER_PCT_V = 8.50`.

**Example:** v1 with `offset_x = -3.1`, card width 1642px:
```
band_px = 3.1 / 100 × (10.81 / 100) × 1642 = 5.5px
```
The artwork is shifted 5.5px to the left. The red band covers those 5.5px on the left edge.

### Visual rendering

The red fill is drawn between the actual inner border line (from annotation fitted lines) and the ideal inner border line (from constant border ratios). This precisely fills the area that should be artwork but is currently border — the exact misalignment zone.

For an up-shifted card, the band appears between the actual inner top border (too high) and the ideal inner top border (lower). Only the deficient side gets a band — the side where border is eating into artwork space.

Fill: `rgba(255, 30, 30, 0.35)` — semi-transparent so the card image remains visible.

If inner fitted lines are unavailable (e.g., back cards or missing annotations), falls back to legacy bands drawn on the outer card edge as a proxy.

### Front-only

Centering is only computed for front cards. Backs don't have a clear inner border. The viewer skips centering for any card where:
- `side !== "front"`
- No inner edge annotation exists
- Edge annotation is missing required fields

## Ideal Border Outline

### What it shows

A thin cyan dashed rectangle at the ideal centered position — where the inner artwork border would be if the card were perfectly 50/50 on both axes. The gap between this outline and the actual artwork edge is the centering offset.

This overlay answers "where should the artwork be?" rather than "which side is off?" — the viewer compares visually and sees the shift direction and magnitude at a glance.

### How it's computed

The ideal border rectangle is inset from the card's outer corners by the constant border ratios:

```
inset per side (horizontal) = BORDER_PCT_H / 2 / 100 × cardWidth  = 5.405% × cardWidth
inset per side (vertical)   = BORDER_PCT_V / 2 / 100 × cardHeight = 4.25% × cardHeight
```

Each ideal corner is derived by starting from the corresponding outer corner and moving inward along the two adjacent edge directions by the respective inset amounts:

```
ideal_TL = outer_TL + (top_edge_unit × insetL) + (left_edge_unit × insetT)
ideal_TR = outer_TR - (top_edge_unit × insetR) + (right_edge_unit × insetT)
ideal_BR = outer_BR - (bottom_edge_unit × insetR) - (right_edge_unit × insetB)
ideal_BL = outer_BL + (bottom_edge_unit × insetL) - (left_edge_unit × insetB)
```

This produces a quadrilateral that correctly represents the ideal border position in the card's perspective, even if the card edges aren't exactly perpendicular.

### Visual rendering

- Color: `#58a6ff` (blue)
- Line width: `2 × scale` (minimum 1px)
- Dash pattern: `[8, 4] × scale`
- Not clipped to card polygon (always sits inside)

### Works for backs too

Only needs outer card corners — no inner edge dependency. Works for any card with edge annotations.

## Edge Annotations

### What it shows

The annotation data from `cardimg-chain-annotator` rendered as lines and arcs:
- **Outer edges** (green) — polyline through annotation points on the cut edge, plus corner arcs
- **Inner edges** (yellow) — polyline through annotation points on the artwork border (front cards only)

Corner arcs are the rounded corners of the card, drawn using computed arc geometry (center, radius, start/end angles, direction). The radius is `CORNER_RATIO × cardWidth = 0.049 × cardWidth` (≈80px on a typical c20 card), matching what the centering math uses for tangent point detection.

Only connecting lines and arcs are drawn — the raw annotation points themselves are not displayed.

### Purpose

Verify annotation quality at a glance — are the lines on the actual card edge? Are the inner lines on the artwork border? Misplaced annotations would produce incorrect centering measurements, so seeing the edges alongside the computed overlays is useful for validation.

### Data source

Points and fitted lines are extracted from edge annotation JSON files in `~/.openclaw/cardimg-chain-annotator/data/`. Corner arcs are computed by the viewer's `computeGeometry()` function from the fitted lines and `CORNER_RATIO`. The API returns:

```json
{
  "edge_points": {
    "outer": {
      "top": [[148, 55], [463, 67], ...],
      "right": [[1701, 152], ...],
      "bottom": [...],
      "left": [...]
    },
    "inner": {
      "top": [[155, 129], ...],
      ...
    }
  },
  "geometry": {
    "corner_arcs": {
      "TL": { "center": [150.6, 134.6], "radius": 80.0, "startAngle": 3.14, "endAngle": 4.71, "ccw": false },
      ...
    }
  }
}
```

## Data Sources

| Source | Path | Purpose |
|--------|------|---------|
| Whitening spotter data | `~/.openclaw/cardimg-whitening-spotter/data/` | Whitening spot annotations (region, position, area) |
| Chain annotator data | `~/.openclaw/cardimg-chain-annotator/data/` | Edge annotations (outer + inner edge points, fitted lines) |
| Spotter cache | `~/.openclaw/cardimg-whitening-spotter/cache/` | Cached card images |
| Shared image caches | Multiple (spotter, chain-annotator, cardimg, indexer) | Fallback image lookup |
| Cardimg API | `http://localhost:3014` | Remote image fetch when not cached locally |
| Centering math | `~/.openclaw/cardimg-curve/lib/derive.js` | `computeCentering()` function (required at runtime) |

## API

### `GET /api/annotations`

Returns all whitening-annotated cards with dot positions, centering data, edge points, and geometry.

```json
{
  "items": [
    {
      "txid": "1fad21ea...",
      "card_id": "C20",
      "side": "front",
      "total_area_ratio": 0.000038,
      "whitening": "minimal",
      "spot_count": 3,
      "image_width_px": 1770,
      "image_height_px": 2500,
      "dots": [
        { "x": 100.5, "y": 55.2, "r": 12.3, "region": "top", "posRatio": 0.45, "areaRatio": 0.0002 }
      ],
      "centering": {
        "offset_x": -1.3,
        "offset_y": -12.0,
        "left": 48.7, "right": 51.3,
        "top": 38.0, "bottom": 62.0
      },
      "edge_points": {
        "outer": { "top": [...], "right": [...], "bottom": [...], "left": [...] },
        "inner": { "top": [...], "right": [...], "bottom": [...], "left": [...] }
      },
      "geometry": {
        "card_width_px": 1632,
        "card_height_px": 2381,
        "corners": { "tl": [70.7, 54.9], "tr": [1702.8, 50.0], "br": [1700.4, 2432.3], "bl": [68.3, 2435.5] },
        "corner_arcs": {
          "TL": { "center": [150.6, 134.6], "radius": 80.0, "startAngle": 3.14, "endAngle": 4.71, "ccw": false },
          ...
        },
        "edge_tangents": {
          "top":    { "start": [150.3, 54.7], "end": [1622.5, 50.2] },
          "right":  { "start": [1702.7, 130.3], "end": [1700.5, 2352.5] },
          "bottom": { "start": [148.5, 2435.4], "end": [1620.7, 2432.4] },
          "left":   { "start": [70.6, 134.5], "end": [68.4, 2355.3] }
        }
      }
    }
  ],
  "count": 4
}
```

### `GET /api/annotation?txid=<txid>`

Single card detail with all spot data, centering, edge points, and full geometry (including `card_area_px`).

### `GET /api/image/<txid>`

Serves the card image (from cache or remote fetch).

## Architecture

Single-file server (`server.cjs`) with inline HTML/CSS/JS. No build step, no dependencies beyond Node.js and the `derive.js` module from cardimg-curve.

### Server pipeline

1. Loads whitening annotations from the spotter data directory
2. For each annotated card, loads the corresponding edge annotation from chain-annotator
3. Computes geometry (corners, corner arcs, card dimensions, edge tangent points) for dot positioning and edge rendering
4. Computes centering by calling `derive.computeCentering(ann)` — the same function used by the bullseye chart on port 3096
5. Extracts raw edge annotation points for client-side line drawing
6. Returns everything as JSON

### Client rendering

- **Grid view**: `<img>` with `object-fit: contain` + overlaid `<canvas>` at same dimensions. Scale factor computed from image natural size vs display size. All overlays drawn in display space using `scale` and `offX/offY` offsets.
- **Detail view**: Two stacked canvases (main image + overlay) in image pixel space. Zoom/pan via CSS transform on the wrapper div. Overlay canvas redrawn on load.

### Key constants

| Constant | Value | Description |
|----------|-------|-------------|
| `CORNER_RATIO` | 0.049 | Corner radius as fraction of card width (4.9%) |
| `BORDER_PCT_H` | 10.81 | Total horizontal border as % of card width |
| `BORDER_PCT_V` | 8.50 | Total vertical border as % of card height |
| `CARD_ASPECT_RATIO` | 0.6872 | Width/height ratio for homography rectification |
| `DOT_K` | 14 | Whitening dot size coefficient |
| `DOT_MIN_R` | 2 | Minimum dot radius (outline units) |

## Limitations

- Only shows cards that have whitening annotations in the spotter data directory. Cards with edge annotations but no whitening annotations are not listed (by design — this is a whitening viewer with centering as a secondary overlay).
- Centering requires both outer AND inner edge annotations. Cards with only outer edges will show whitening dots, edge lines, and ideal border, but no centering bands.
- The `BORDER_PCT_H`, `BORDER_PCT_V`, and `CORNER_RATIO` constants are specific to c20 (1999 Hyper Battle One Piece) cards. Different card sets would need recalibration.
- The centering math depends on `~/.openclaw/cardimg-curve/lib/derive.js` being present. If the curve project is moved or deleted, centering will silently fail (returns `null`).
